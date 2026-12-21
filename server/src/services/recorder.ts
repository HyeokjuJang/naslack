import { spawn, ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { types } from 'mediasoup'
import { config } from '../config'
import { q, insert, parseJSON } from '../db'
import { enqueue, registerJob } from '../lib/jobs'
import { newId, now, sleep } from '../lib/util'
import { getMeeting, MeetingRow } from './meetings'
import { internalDir, registerFile, ensureDirs, spaceRoot, uniqueRel, moveIntoStorage, getFile } from './storage'
import { probe, run, runOk } from './ffmpeg'
import { transcribe } from './transcribe'
import { chat } from './llm'
import { llmEnabled, settings, sttEnabled } from './settings'
import { queueIndex } from './indexer'
import { postMessage, notifyUser } from './chat'
import { SYSTEM_USER_ID } from '../lib/auth'
import type { Room } from './sfu'
import { sendToChannel, sendToUser } from '../lib/realtime'
import { meetingDTO } from './meetings'

/**
 * 회의 녹화: 각 producer(참가자별 마이크/카메라/화면) 를 PlainTransport → ffmpeg 로 받아 개별 파일로 저장.
 * 회의가 끝나면 후처리 작업이 오디오 믹스 / 화면 합성 / 화자별 전사 / 회의록 요약 / 임베딩을 수행한다.
 */
export interface TrackRecording {
  id: string
  meetingId: string
  transport: types.PlainTransport
  consumer: types.Consumer
  proc: ChildProcess
  port: number
  path: string
  keyframeTimer?: NodeJS.Timeout
}

const usedPorts = new Set<number>()
function allocPort() {
  const { recordPortMin, recordPortMax } = config.rtc
  for (let p = recordPortMin; p <= recordPortMax; p += 2) {
    if (!usedPorts.has(p)) {
      usedPorts.add(p)
      return p
    }
  }
  throw new Error('녹화 포트가 부족합니다')
}

export const rawDir = (meetingId: string) => internalDir('meetings', meetingId)

function sdpFor(consumer: types.Consumer, port: number) {
  const codec = consumer.rtpParameters.codecs[0]
  const pt = codec.payloadType
  const name = codec.mimeType.split('/')[1]
  const lines = ['v=0', 'o=- 0 0 IN IP4 127.0.0.1', 's=NASlack', 'c=IN IP4 127.0.0.1', 't=0 0']
  if (consumer.kind === 'audio') {
    lines.push(`m=audio ${port} RTP/AVP ${pt}`, `a=rtpmap:${pt} ${name}/${codec.clockRate}/${codec.channels ?? 2}`)
  } else {
    lines.push(`m=video ${port} RTP/AVP ${pt}`, `a=rtpmap:${pt} ${name}/${codec.clockRate}`)
    const fmtp = Object.entries(codec.parameters ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join(';')
    if (fmtp) lines.push(`a=fmtp:${pt} ${fmtp}`)
  }
  lines.push('a=recvonly', '')
  return lines.join('\n')
}

export async function startTrackRecording(room: Room, producer: types.Producer, userId: string): Promise<TrackRecording> {
  const port = allocPort()
  const transport = await room.router.createPlainTransport({ listenInfo: { protocol: 'udp', ip: '127.0.0.1' }, rtcpMux: true, comedia: false })
  await transport.connect({ ip: '127.0.0.1', port })
  const consumer = await transport.consume({ producerId: producer.id, rtpCapabilities: room.router.rtpCapabilities, paused: true })
  const id = newId('tr_')
  const source = (producer.appData as any).source ?? (producer.kind === 'audio' ? 'mic' : 'cam')
  const file = path.join(rawDir(room.meetingId), `${id}-${userId}-${source}.webm`)
  const args = [
    '-loglevel', 'error',
    '-protocol_whitelist', 'pipe,udp,rtp',
    '-fflags', '+genpts',
    '-analyzeduration', '5000000',
    '-probesize', '5000000',
    '-reorder_queue_size', '1024',
    '-f', 'sdp', '-i', 'pipe:0',
    '-map', '0', '-c', 'copy',
    '-flush_packets', '1',
    '-y', file,
  ]
  const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] })
  proc.stderr?.on('data', (d) => {
    const s = d.toString()
    if (!/max delay|RTP: missed|jitter buffer|Non-monotonous|Invalid timestamps/i.test(s)) console.warn('[rec ffmpeg]', s.trim().slice(0, 300))
  })
  proc.stdin?.end(sdpFor(consumer, port))
  await sleep(800) // ffmpeg 가 포트를 열 때까지 대기
  await consumer.resume()
  const startMs = now() - room.startedAt
  insert('meeting_tracks', { id, meeting_id: room.meetingId, user_id: userId, kind: producer.kind, source, path: file, start_ms: startMs })
  const rec: TrackRecording = { id, meetingId: room.meetingId, transport, consumer, proc, port, path: file }
  if (consumer.kind === 'video') {
    let n = 0
    void consumer.requestKeyFrame().catch(() => {})
    rec.keyframeTimer = setInterval(() => {
      void consumer.requestKeyFrame().catch(() => {})
      if (++n > 10) clearInterval(rec.keyframeTimer)
    }, 2000)
  }
  return rec
}

export async function stopTrackRecording(rec: TrackRecording) {
  clearInterval(rec.keyframeTimer)
  const room = getMeeting(rec.meetingId)
  const startedAt = room?.started_at ?? now()
  q.run('UPDATE meeting_tracks SET end_ms=? WHERE id=?', [now() - startedAt, rec.id])
  try {
    rec.consumer.close()
    rec.transport.close()
  } catch {}
  await new Promise<void>((resolve) => {
    if (rec.proc.exitCode !== null) return resolve()
    const t = setTimeout(() => {
      rec.proc.kill('SIGKILL')
      resolve()
    }, 5000)
    rec.proc.once('exit', () => {
      clearTimeout(t)
      resolve()
    })
    rec.proc.kill('SIGINT')
  })
  usedPorts.delete(rec.port)
}

export async function finalizeMeeting(meetingId: string) {
  q.run("UPDATE meetings SET status='processing' WHERE id=?", [meetingId])
  enqueue('meeting.process', { meetingId }, { dedupeKey: `meeting:${meetingId}` })
}

// ───────── 후처리 ─────────
interface TrackRow {
  id: string
  user_id: string
  kind: 'audio' | 'video' | 'chat'
  source: string
  path: string
  start_ms: number
  end_ms: number | null
}

const userName = (id: string) => {
  const u = q.get<{ name: string; role: string }>('SELECT name, role FROM users WHERE id=?', [id])
  if (!u) return '참가자'
  return u.role === 'visitor' ? `${u.name} (외부)` : u.name
}

async function validTrack(t: TrackRow) {
  if (!fs.existsSync(t.path)) return false
  const st = await fsp.stat(t.path)
  if (st.size < 2000) return false
  try {
    const info = await probe(t.path)
    return info.duration > 0.5 || info.hasAudio || info.hasVideo
  } catch {
    return false
  }
}

async function mixAudio(tracks: TrackRow[], out: string) {
  const args = ['-v', 'error', '-y']
  for (const t of tracks) args.push('-i', t.path)
  const filters = tracks.map((t, i) => `[${i}:a]aresample=48000:async=1,adelay=${Math.max(0, t.start_ms)}:all=1[a${i}]`)
  const mix = tracks.map((_, i) => `[a${i}]`).join('') + `amix=inputs=${tracks.length}:normalize=0:dropout_transition=0,alimiter=limit=0.95[out]`
  args.push('-filter_complex', [...filters, mix].join(';'), '-map', '[out]', '-c:a', 'aac', '-b:a', '128k', out)
  await runOk('ffmpeg', args, { timeoutMs: 6 * 3600_000 })
}

/** 비디오 트랙들을 격자로 합성 (화면 공유는 크게) + 믹스 오디오 → mp4 */
async function composeVideo(videos: TrackRow[], audio: string | null, totalMs: number, out: string) {
  const W = 1280
  const H = 720
  const list = videos.slice(0, 9)
  const screen = list.find((v) => v.source === 'screen')
  const cams = list.filter((v) => v !== screen)
  type Cell = { x: number; y: number; w: number; h: number }
  const cells: Cell[] = []
  if (screen) {
    // 왼쪽 큰 화면 + 오른쪽 세로 썸네일
    cells.push({ x: 0, y: 0, w: 960, h: 720 })
    const n = Math.max(1, cams.length)
    const ch = Math.floor(720 / Math.max(4, n))
    cams.forEach((_, i) => cells.push({ x: 960, y: i * ch, w: 320, h: ch }))
  } else {
    const n = Math.max(1, cams.length)
    const cols = Math.ceil(Math.sqrt(n))
    const rows = Math.ceil(n / cols)
    const cw = Math.floor(W / cols / 2) * 2
    const rh = Math.floor(H / rows / 2) * 2
    cams.forEach((_, i) => cells.push({ x: (i % cols) * cw, y: Math.floor(i / cols) * rh, w: cw, h: rh }))
  }
  const ordered = screen ? [screen, ...cams] : cams
  const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0x111827:s=${W}x${H}:r=25:d=${(totalMs / 1000).toFixed(2)}`]
  for (const v of ordered) args.push('-i', v.path)
  if (audio) args.push('-i', audio)
  const f: string[] = []
  ordered.forEach((v, i) => {
    const c = cells[i]
    f.push(
      `[${i + 1}:v]setpts=PTS-STARTPTS+${(Math.max(0, v.start_ms) / 1000).toFixed(3)}/TB,scale=${c.w}:${c.h}:force_original_aspect_ratio=decrease,pad=${c.w}:${c.h}:(ow-iw)/2:(oh-ih)/2:color=0x111827[v${i}]`,
    )
  })
  let last = '[0:v]'
  ordered.forEach((_, i) => {
    const c = cells[i]
    const o = i === ordered.length - 1 ? '[vout]' : `[o${i}]`
    f.push(`${last}[v${i}]overlay=${c.x}:${c.y}:eof_action=pass:shortest=0${o}`)
    last = o
  })
  if (!ordered.length) f.push('[0:v]null[vout]')
  args.push('-filter_complex', f.join(';'), '-map', '[vout]')
  if (audio) args.push('-map', `${ordered.length + 1}:a`, '-c:a', 'copy')
  const enc = settings().media.hwaccel ? ['-c:v', 'h264_videotoolbox', '-b:v', '2500k', '-allow_sw', '1'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24']
  args.push(...enc, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-t', (totalMs / 1000).toFixed(2), out)
  let r = await run('ffmpeg', args, { timeoutMs: 6 * 3600_000 })
  if (r.code !== 0 && settings().media.hwaccel) {
    const sw = args.map((a) => (a === 'h264_videotoolbox' ? 'libx264' : a)).filter((a, i, arr) => !(a === '-allow_sw' || arr[i - 1] === '-allow_sw'))
    r = await run('ffmpeg', sw, { timeoutMs: 6 * 3600_000 })
  }
  if (r.code !== 0) throw new Error(`영상 합성 실패: ${r.stderr.slice(-1200)}`)
}

const MINUTES_PROMPT = `너는 회사 회의록 작성자다. 화자 이름과 타임스탬프가 붙은 회의 전사본을 읽고 한국어 마크다운 회의록을 작성해라.
형식:
## 요약
(3~5문장)
## 주요 논의
- 주제별 핵심 내용 (발언자 포함)
## 결정 사항
- ...
## 액션 아이템
| 담당자 | 할 일 | 기한 |
|---|---|---|
## 다음 일정 / 미결 사항
- ...
전사본에 없는 내용은 지어내지 마라. 전사 오류로 보이는 단어는 문맥상 자연스럽게 바로잡되 의미를 바꾸지 마라.`

async function summarize(m: MeetingRow, segments: { start: number; name: string; text: string }[], chatLines: string[]) {
  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
  const transcript = segments.map((s) => `[${fmt(s.start)}] ${s.name}: ${s.text}`).join('\n')
  const participants = [...new Set(segments.map((s) => s.name))].join(', ')
  const header = `회의 제목: ${m.title}\n참석자: ${participants}\n`
  const chatPart = chatLines.length ? `\n\n[회의 중 채팅]\n${chatLines.join('\n')}` : ''
  const LIMIT = 150_000
  if (transcript.length <= LIMIT) {
    return chat(MINUTES_PROMPT, [{ role: 'user', content: `${header}\n[전사본]\n${transcript}${chatPart}` }], 4000)
  }
  // 아주 긴 회의는 구간별 요약 후 통합
  const parts: string[] = []
  for (let i = 0; i < transcript.length; i += LIMIT) parts.push(transcript.slice(i, i + LIMIT))
  const partials: string[] = []
  for (const [i, p] of parts.entries()) {
    const s = await chat('회의 전사본 일부를 사실 위주로 한국어 bullet 로 상세히 요약해라 (발언자, 결정, 할 일 포함).', [{ role: 'user', content: `${header}(${i + 1}/${parts.length})\n${p}` }], 3000)
    partials.push(s ?? '')
  }
  return chat(MINUTES_PROMPT, [{ role: 'user', content: `${header}\n[구간별 요약]\n${partials.join('\n\n')}${chatPart}` }], 4000)
}

async function processMeeting(meetingId: string, log: (s: string) => void) {
  const m = getMeeting(meetingId)
  if (!m) return
  const logs: string[] = []
  const L = (s: string) => {
    logs.push(`${new Date().toISOString()} ${s}`)
    log(s)
    q.run('UPDATE meetings SET process_log=? WHERE id=?', [logs.join('\n'), meetingId])
  }
  const all = q.all<TrackRow>('SELECT * FROM meeting_tracks WHERE meeting_id=? ORDER BY start_ms', [meetingId])
  const chatRows = all.filter((t) => t.kind === 'chat')
  const media: TrackRow[] = []
  for (const t of all.filter((t) => t.kind !== 'chat')) if (await validTrack(t)) media.push(t)
  const audios = media.filter((t) => t.kind === 'audio')
  const videos = media.filter((t) => t.kind === 'video')
  const totalMs = Math.max(1000, (m.ended_at ?? now()) - (m.started_at ?? m.created_at))
  const work = rawDir(meetingId)
  // 이미 처리된 회의를 다시 처리하는 경우(중복 작업/새 미디어 없음) 기존 결과를 유지한다
  if (!media.length && (m.transcript || m.minutes || m.recording_file_id || m.audio_file_id || m.process_log)) {
    q.run("UPDATE meetings SET status='ended' WHERE id=?", [meetingId])
    return
  }
  L(`트랙: 오디오 ${audios.length}, 비디오 ${videos.length}, 채팅 ${chatRows.length}`)

  const chatLines = chatRows.map((c) => `${userName(c.user_id)}: ${c.path}`)
  let mixed: string | null = null
  if (audios.length) {
    mixed = path.join(work, 'mixed.m4a')
    await mixAudio(audios, mixed)
    L('오디오 믹스 완료')
  }

  // 화자별 전사
  let segments: { start: number; end: number; userId: string; name: string; text: string }[] = []
  if (sttEnabled() && audios.length) {
    for (const t of audios) {
      try {
        const segs = await transcribe(t.path)
        for (const s of segs ?? []) segments.push({ start: s.start + t.start_ms / 1000, end: s.end + t.start_ms / 1000, userId: t.user_id, name: userName(t.user_id), text: s.text })
        L(`${userName(t.user_id)} 전사 ${segs?.length ?? 0}개 구간`)
      } catch (e: any) {
        L(`전사 실패 (${userName(t.user_id)}): ${e.message}`)
      }
    }
    // 같은 회의를 다시 열어 이어서 진행한 경우 이전 전사본과 합친다 (오프셋은 최초 시작 기준)
    segments = [...parseJSON<typeof segments>(m.transcript, []), ...segments]
    segments.sort((a, b) => a.start - b.start)
  } else if (audios.length) L('STT 미설정 → 전사 생략 (오디오 임베딩만 수행)')

  let minutes: string | null = null
  if (segments.length && llmEnabled()) {
    try {
      minutes = await summarize(m, segments, chatLines)
      L('회의록 요약 완료')
    } catch (e: any) {
      L(`회의록 요약 실패: ${e.message}`)
    }
  } else if (segments.length) {
    L('LLM 미설정 → 전사본만 저장')
  }

  // 결과 파일 저장 (모드별)
  const mode = m.record_mode
  const keepAudio = mode === 'audio' || (mode === 'minutes' && !segments.length) // 전사가 안 되면 녹음이라도 보관
  const dir = spaceRoot('meeting', meetingId)
  ensureDirs(dir, m.host_id)
  const stamp = new Date(m.started_at ?? m.created_at).toISOString().slice(0, 16).replace(/[:T]/g, '-')
  const safeTitle = m.title.replace(/[\/\\:*?"<>|]/g, '_').slice(0, 60)
  let recordingFileId: string | null = null
  let audioFileId: string | null = null

  if (mode === 'video' && videos.length) {
    const out = path.join(work, 'recording.mp4')
    await composeVideo(videos, mixed, totalMs, out)
    const rel = uniqueRel(dir, `${stamp} ${safeTitle}.mp4`)
    await moveIntoStorage(out, rel)
    recordingFileId = registerFile(rel, { ownerId: m.host_id }).id
    L('화면 녹화 합성/저장 완료')
  } else if (mode === 'video' && !videos.length && mixed) {
    L('비디오 트랙이 없어 음성만 저장')
  }
  if (mixed && (keepAudio || (mode === 'video' && !recordingFileId))) {
    const rel = uniqueRel(dir, `${stamp} ${safeTitle} (음성).m4a`)
    await moveIntoStorage(mixed, rel)
    audioFileId = registerFile(rel, { ownerId: m.host_id }).id
    L('음성 파일 저장 완료')
  }
  if (segments.length) {
    // 전사본 텍스트 파일도 NAS 에 보관
    const txt = segments.map((s) => `[${Math.floor(s.start / 60)}:${String(Math.floor(s.start % 60)).padStart(2, '0')}] ${s.name}: ${s.text}`).join('\n')
    const rel = uniqueRel(dir, `${stamp} ${safeTitle} 전사본.txt`)
    const tmp = path.join(work, 'transcript.txt')
    await fsp.writeFile(tmp, txt)
    await moveIntoStorage(tmp, rel)
    registerFile(rel, { ownerId: m.host_id, silent: true })
  }
  if (minutes) {
    const rel = uniqueRel(dir, `${stamp} ${safeTitle} 회의록.md`)
    const tmp = path.join(work, 'minutes.md')
    await fsp.writeFile(tmp, `# ${m.title}\n\n${minutes}\n`)
    await moveIntoStorage(tmp, rel)
    registerFile(rel, { ownerId: m.host_id, silent: true })
  }

  q.run("UPDATE meetings SET status='ended', transcript=?, minutes=?, recording_file_id=coalesce(?, recording_file_id), audio_file_id=coalesce(?, audio_file_id), error=NULL WHERE id=?", [
    segments.length ? JSON.stringify(segments) : m.transcript,
    minutes ?? m.minutes,
    recordingFileId,
    audioFileId,
    meetingId,
  ])
  // 원본 트랙 정리
  if (!settings().meetings.keepRawTracks) await fsp.rm(work, { recursive: true, force: true })
  q.run("DELETE FROM meeting_tracks WHERE meeting_id=? AND kind<>'chat'", [meetingId])
  queueIndex('meeting', meetingId)

  // 알림
  const fresh = getMeeting(meetingId)!
  const durMin = Math.round(totalMs / 60000)
  const what = [recordingFileId && '녹화', audioFileId && '녹음', segments.length && '전사본', minutes && '회의록'].filter(Boolean).join(' · ') || '기록 없음'
  const text = `*${m.title}* 회의가 종료되었습니다 (${durMin}분) — ${what}`
  if (m.channel_id) {
    postMessage({ channelId: m.channel_id, userId: SYSTEM_USER_ID, text, kind: 'bot', parentId: m.message_id ?? undefined, meta: { meetingId, card: 'meeting-summary' } })
    sendToChannel(m.channel_id, 'meeting.updated', meetingDTO(fresh))
  }
  for (const p of q.all<{ user_id: string }>(
    "SELECT p.user_id FROM meeting_participants p JOIN users u ON u.id=p.user_id WHERE p.meeting_id=? AND u.role<>'visitor'",
    [meetingId],
  )) {
    notifyUser(p.user_id, { kind: 'meeting', title: `회의 기록 준비됨: ${m.title}`, body: what, link: `/meetings/${meetingId}` })
    sendToUser(p.user_id, 'meeting.updated', meetingDTO(fresh))
  }
  L('후처리 완료')
}

export async function regenerateMinutes(meetingId: string) {
  const m = getMeeting(meetingId)
  if (!m) throw new Error('회의 없음')
  const segs = parseJSON<any[]>(m.transcript, [])
  if (!segs.length) throw new Error('전사본이 없습니다')
  if (!llmEnabled()) throw new Error('LLM API 가 설정되지 않았습니다')
  const chatLines = q.all<TrackRow>("SELECT * FROM meeting_tracks WHERE meeting_id=? AND kind='chat'", [meetingId]).map((c) => `${userName(c.user_id)}: ${c.path}`)
  const minutes = await summarize(m, segs, chatLines)
  q.run('UPDATE meetings SET minutes=? WHERE id=?', [minutes, meetingId])
  queueIndex('meeting', meetingId)
  return minutes
}

export function initRecorder() {
  registerJob(
    'meeting.process',
    async (p, ctx) => {
      try {
        await processMeeting(p.meetingId, ctx.log)
      } catch (e: any) {
        q.run("UPDATE meetings SET status='ended', error=? WHERE id=?", [e.message?.slice(0, 2000), p.meetingId])
        throw e
      }
    },
    { concurrency: 1, maxAttempts: 2 },
  )
  // 서버가 회의 중에 재시작된 경우: live 상태 회의를 정리
  for (const m of q.all<{ id: string }>("SELECT id FROM meetings WHERE status='live'")) {
    q.run('UPDATE meetings SET ended_at=coalesce(ended_at, ?) WHERE id=?', [now(), m.id])
    void finalizeMeeting(m.id)
  }
  void getFile
}
