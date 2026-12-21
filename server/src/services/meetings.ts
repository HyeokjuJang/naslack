import { q, insert, parseJSON } from '../db'
import { newId, now } from '../lib/util'
import { settings } from './settings'

export type RecordMode = 'none' | 'minutes' | 'audio' | 'video'

export interface MeetingRow {
  id: string
  title: string
  channel_id: string | null
  message_id: string | null
  host_id: string
  record_mode: RecordMode
  status: 'scheduled' | 'live' | 'processing' | 'ended'
  scheduled_at: number | null
  started_at: number | null
  ended_at: number | null
  event_id: string | null
  transcript: string | null
  minutes: string | null
  recording_file_id: string | null
  audio_file_id: string | null
  process_log: string | null
  error: string | null
  created_at: number
  keep_forever: number
  media_purged_at: number | null
}

const DAY = 86400_000

/** 보관 기간 설정에 따른 자동 삭제 예정 시각 (없으면 null) */
export function purgeSchedule(m: Pick<MeetingRow, 'ended_at' | 'keep_forever' | 'status'>) {
  const r = settings().meetings.retention
  const at = (days: number) => (m.ended_at && !m.keep_forever && days > 0 ? m.ended_at + days * DAY : null)
  return { video: at(r.videoDays), audio: at(r.audioDays), all: at(r.allDays) }
}

export const getMeeting = (id: string) => q.get<MeetingRow>('SELECT * FROM meetings WHERE id=?', [id])

/** 회의 생성 (즉시 회의 / 캘린더 일정에 화상회의 추가 등에서 사용) */
export function createMeeting(o: { title: string; hostId: string; channelId?: string | null; recordMode?: RecordMode; scheduledAt?: number | null; eventId?: string | null }) {
  const id = newId('mt_')
  insert('meetings', {
    id,
    title: o.title,
    channel_id: o.channelId ?? null,
    host_id: o.hostId,
    record_mode: o.recordMode ?? settings().meetings.defaultRecordMode,
    status: 'scheduled',
    scheduled_at: o.scheduledAt ?? null,
    event_id: o.eventId ?? null,
    created_at: now(),
  })
  return getMeeting(id)!
}

export function meetingDTO(m: MeetingRow, full = false) {
  const participants = q
    .all<{ user_id: string; joined_at: number; left_at: number | null; name: string | null; role: string | null }>(
      `SELECT p.user_id, p.joined_at, p.left_at, u.name, u.role FROM meeting_participants p LEFT JOIN users u ON u.id=p.user_id
        WHERE p.meeting_id=? ORDER BY p.joined_at`,
      [m.id],
    )
    .map((p) => ({ userId: p.user_id, joinedAt: p.joined_at, leftAt: p.left_at, name: p.name ?? '참가자', visitor: p.role === 'visitor' }))
  return {
    id: m.id,
    title: m.title,
    channelId: m.channel_id,
    messageId: m.message_id,
    hostId: m.host_id,
    recordMode: m.record_mode,
    status: m.status,
    scheduledAt: m.scheduled_at,
    startedAt: m.started_at,
    endedAt: m.ended_at,
    eventId: m.event_id,
    recordingFileId: m.recording_file_id,
    audioFileId: m.audio_file_id,
    participants,
    error: m.error,
    createdAt: m.created_at,
    keepForever: !!m.keep_forever,
    mediaPurgedAt: m.media_purged_at,
    purgeAt: purgeSchedule(m),
    ...(full ? { transcript: parseJSON(m.transcript, []), minutes: m.minutes, processLog: m.process_log } : {}),
  }
}
