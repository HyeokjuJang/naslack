/**
 * 회의 녹화 파이프라인 자체 점검 (브라우저 없이).
 * ffmpeg 로 합성 음성(사인파)과 테스트 영상을 RTP 로 mediasoup 에 넣고 → 녹화 → 후처리(믹스/합성)까지 확인한다.
 *
 *   NASLACK_DATA=/tmp/naslack-test npx tsx scripts/test-meeting-pipeline.ts
 */
import { spawn } from 'node:child_process'
import * as mediasoup from 'mediasoup'
import { q, insert } from '../src/db'
import { createMeeting, getMeeting } from '../src/services/meetings'
import { startTrackRecording, stopTrackRecording, finalizeMeeting, initRecorder } from '../src/services/recorder'
import { startJobRunner } from '../src/lib/jobs'
import { probe } from '../src/services/ffmpeg'
import { abs, getFile } from '../src/services/storage'
import { updateSettings } from '../src/services/settings'
import { sleep } from '../src/lib/util'

async function main() {
  updateSettings({ media: { hwaccel: process.platform === 'darwin' } })
  for (const [id, handle, name] of [
    ['u_a', 'alice', '앨리스'],
    ['u_b', 'bob', '밥'],
  ])
    if (!q.get('SELECT 1 FROM users WHERE id=?', [id])) insert('users', { id, handle, name, role: 'member', created_at: Date.now() })

  const worker = await mediasoup.createWorker({ logLevel: 'warn' })
  const router = await worker.createRouter({
    mediaCodecs: [
      { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
      { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 },
    ],
  })
  const m = createMeeting({ title: '파이프라인 점검', hostId: 'u_a', recordMode: 'video' })
  const startedAt = Date.now()
  q.run("UPDATE meetings SET status='live', started_at=? WHERE id=?", [startedAt, m.id])
  const room: any = { meetingId: m.id, router, startedAt, peers: new Map(), recordings: new Map(), recordMode: 'video' }

  async function rtpProducer(kind: 'audio' | 'video', ssrc: number, pt: number, ffArgs: string[]) {
    const t = await router.createPlainTransport({ listenInfo: { protocol: 'udp', ip: '127.0.0.1' }, rtcpMux: true, comedia: true })
    const codec =
      kind === 'audio'
        ? { mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: pt, rtcpFeedback: [], parameters: {} }
        : { mimeType: 'video/VP8', clockRate: 90000, payloadType: pt, rtcpFeedback: [], parameters: {} }
    const producer = await t.produce({ kind, rtpParameters: { codecs: [codec as any], encodings: [{ ssrc }] }, appData: { source: kind === 'audio' ? 'mic' : 'cam' } })
    const port = t.tuple.localPort
    const ff = spawn('ffmpeg', ['-v', 'error', '-re', ...ffArgs, '-payload_type', String(pt), '-ssrc', String(ssrc), '-f', 'rtp', `rtp://127.0.0.1:${port}?pkt_size=1200`], { stdio: 'inherit' })
    return { producer, ff }
  }

  const DUR = 8
  const a1 = await rtpProducer('audio', 1111, 100, ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${DUR}`, '-c:a', 'libopus', '-ac', '2', '-ar', '48000'])
  const v1 = await rtpProducer('video', 2222, 101, ['-f', 'lavfi', '-i', `testsrc=size=640x360:rate=25:duration=${DUR}`, '-c:v', 'libvpx', '-deadline', 'realtime', '-b:v', '800k', '-g', '25'])
  const a2 = await rtpProducer('audio', 3333, 100, ['-f', 'lavfi', '-i', `sine=frequency=660:duration=${DUR}`, '-c:a', 'libopus', '-ac', '2', '-ar', '48000'])

  const recs = [
    await startTrackRecording(room, a1.producer, 'u_a'),
    await startTrackRecording(room, v1.producer, 'u_a'),
    await startTrackRecording(room, a2.producer, 'u_b'),
  ]
  console.log('녹화 중…')
  await sleep((DUR + 1) * 1000)
  for (const r of recs) await stopTrackRecording(r)
  for (const t of q.all('SELECT id, kind, user_id, start_ms, end_ms, path FROM meeting_tracks WHERE meeting_id=?', [m.id])) {
    const info = await probe((t as any).path).catch((e) => ({ error: e.message }))
    console.log('트랙', t, info)
  }
  q.run('UPDATE meetings SET ended_at=? WHERE id=?', [Date.now(), m.id])
  initRecorder()
  startJobRunner()
  await finalizeMeeting(m.id)
  for (let i = 0; i < 120; i++) {
    const cur = getMeeting(m.id)!
    if (cur.status === 'ended') break
    await sleep(1000)
  }
  const done = getMeeting(m.id)!
  console.log('상태:', done.status, '오류:', done.error)
  console.log('로그:\n' + done.process_log)
  if (done.recording_file_id) {
    const f = getFile(done.recording_file_id)!
    console.log('녹화 파일:', f.path, await probe(abs(f.path)))
  } else {
    console.error('녹화 파일이 없습니다')
    process.exitCode = 1
  }
  worker.close()
  setTimeout(() => process.exit(), 500)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
