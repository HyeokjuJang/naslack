import fsp from 'node:fs/promises'
import { q } from '../db'
import { now } from '../lib/util'
import { audit } from '../lib/auth'
import { sendToChannel } from '../lib/realtime'
import { getMeeting, MeetingRow } from './meetings'
import { closeRoom, getRoom } from './sfu'
import { rawDir } from './recorder'
import { abs, getFile, purgeFile, spaceRoot } from './storage'
import { removeFromIndex } from './indexer'
import { settings } from './settings'

const DAY = 86400_000

/** 회의와 그 기록(녹화·녹음·전사본·회의록·원본 트랙·외부 참가 링크)을 모두 지운다 */
export async function deleteMeeting(m: MeetingRow) {
  if (getRoom(m.id)) await closeRoom(m.id)
  for (const r of q.all<{ id: string }>("SELECT id FROM files WHERE space='meeting' AND space_id=?", [m.id])) {
    const f = getFile(r.id)
    if (f) await purgeFile(f)
  }
  await fsp.rm(rawDir(m.id), { recursive: true, force: true })
  // 남은 빈 회의 폴더 (meetings/<id>) 정리
  await fsp.rmdir(abs(spaceRoot('meeting', m.id))).catch(() => {})
  removeFromIndex('meeting', m.id)
  q.run('DELETE FROM sessions WHERE user_id IN (SELECT user_id FROM meeting_visitors WHERE meeting_id=?)', [m.id])
  q.run('DELETE FROM meeting_links WHERE meeting_id=?', [m.id])
  q.run('DELETE FROM meeting_tracks WHERE meeting_id=?', [m.id])
  q.run('DELETE FROM meeting_participants WHERE meeting_id=?', [m.id])
  q.run('DELETE FROM meetings WHERE id=?', [m.id])
  if (m.channel_id) sendToChannel(m.channel_id, 'meeting.updated', { id: m.id, deleted: true })
}

/** 회의 공간의 특정 종류 파일(video|audio)을 지운다. 지운 개수 */
async function purgeMeetingMedia(m: MeetingRow, kind: 'video' | 'audio') {
  let n = 0
  for (const r of q.all<{ id: string }>("SELECT id FROM files WHERE space='meeting' AND space_id=? AND kind=? AND is_dir=0", [m.id, kind])) {
    const f = getFile(r.id)
    if (!f) continue
    await purgeFile(f)
    n++
  }
  const col = kind === 'video' ? 'recording_file_id' : 'audio_file_id'
  const log = `${m.process_log ? m.process_log + '\n' : ''}[보관 기간 만료] ${kind === 'video' ? '녹화' : '녹음'} 파일 ${n}개 자동 삭제`
  q.run(`UPDATE meetings SET ${col}=NULL, media_purged_at=?, process_log=? WHERE id=?`, [now(), log, m.id])
  return n
}

/**
 * 보관 기간이 지난 회의 기록을 정리한다.
 *  - videoDays: 화면 녹화(영상) 삭제
 *  - audioDays: 음성 녹음 삭제
 *  - allDays:   회의록·전사본까지 회의 전체 삭제
 * '영구 보관' 표시된 회의와 아직 진행/후처리 중인 회의는 건드리지 않는다.
 */
export async function applyMeetingRetention(log: (s: string) => void = () => {}) {
  const r = settings().meetings.retention
  const t = now()
  const expired = (days: number, extra = '') =>
    days > 0
      ? q.all<MeetingRow>(`SELECT * FROM meetings WHERE status='ended' AND keep_forever=0 AND ended_at IS NOT NULL AND ended_at<? ${extra}`, [t - days * DAY])
      : []
  const out = { meetings: 0, videos: 0, audios: 0 }
  for (const m of expired(r.allDays)) {
    if (getRoom(m.id)) continue
    await deleteMeeting(m)
    out.meetings++
    audit(null, 'meeting.retention.delete', m.id, { title: m.title, endedAt: m.ended_at })
  }
  const hasKind = (kind: string) => `AND EXISTS(SELECT 1 FROM files f WHERE f.space='meeting' AND f.space_id=meetings.id AND f.kind='${kind}' AND f.is_dir=0)`
  for (const m of expired(r.videoDays, hasKind('video'))) {
    const cur = getMeeting(m.id)
    if (!cur || getRoom(m.id)) continue
    out.videos += await purgeMeetingMedia(cur, 'video')
    audit(null, 'meeting.retention.video', m.id, { title: m.title })
  }
  for (const m of expired(r.audioDays, hasKind('audio'))) {
    const cur = getMeeting(m.id)
    if (!cur || getRoom(m.id)) continue
    out.audios += await purgeMeetingMedia(cur, 'audio')
    audit(null, 'meeting.retention.audio', m.id, { title: m.title })
  }
  // 원본(참가자별) 트랙은 녹화/녹음 중 짧은 쪽 기간이 지나면 같이 정리
  const rawDays = [r.videoDays, r.audioDays, r.allDays].filter((d) => d > 0)
  if (rawDays.length) {
    for (const m of expired(Math.min(...rawDays))) await fsp.rm(rawDir(m.id), { recursive: true, force: true })
  }
  if (out.meetings || out.videos || out.audios) log(`회의 ${out.meetings}개 삭제, 녹화 ${out.videos}개 · 녹음 ${out.audios}개 삭제`)
  return out
}
