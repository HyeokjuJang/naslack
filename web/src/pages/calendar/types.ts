import { dayjs } from '../../lib/format'

export type CalKind = 'personal' | 'team' | 'ics' | 'google' | 'leave'
export type Visibility = 'private' | 'busy' | 'public'
export type AttendeeStatus = 'needs' | 'accepted' | 'declined' | 'tentative'

export interface CalendarInfo {
  id: string
  name: string
  color: string
  kind: CalKind
  visibility: Visibility
  ownerId: string | null
  mine: boolean
  company: boolean
  writable: boolean
  manageable: boolean
  isDefault: boolean
  icsUrl: string | null
  googleCalendarId: string | null
  lastSyncedAt: number | null
  lastError: string | null
  createdAt: number
}

export interface Attendee {
  userId: string
  status: AttendeeStatus
}

export interface CalEvent {
  id: string
  eventId: string
  calendarId: string
  calendarKind: CalKind
  calendarName: string
  color: string
  startAt: number
  endAt: number
  allDay: boolean
  /** 종일: 'YYYY-MM-DD' (end 는 배타적), 시간 일정: ISO */
  start: string
  end: string
  recurring: boolean
  occurrenceStart: number | null
  ownerId: string | null
  overlayUserId: string | null
  source: string
  title: string
  busy: boolean
  description: string | null
  location: string | null
  rrule: string | null
  recurrenceText: string | null
  seriesStartAt: number | null
  seriesEndAt: number | null
  /** 반복 시리즈 원본의 start/end (형식은 start/end 와 동일) */
  seriesStart: string | null
  seriesEnd: string | null
  visibility: Visibility | null
  effectiveVisibility: Visibility
  meetingId: string | null
  meetingUrl: string | null
  attendees: Attendee[]
  myStatus: AttendeeStatus | null
  canEdit: boolean
  canRespond: boolean
  invited: boolean
  createdAt: number | null
  updatedAt: number | null
}

export interface GoogleStatus {
  configured: boolean
  connected: boolean
  email: string | null
  calendarId: string | null
  lastSyncedAt: number | null
  lastError: string | null
  redirectUri: string
}

export const KIND_LABEL: Record<CalKind, string> = {
  personal: '개인',
  team: '회사',
  ics: 'ICS 구독',
  google: 'Google',
  leave: '휴가',
}

export const VIS_LABEL: Record<Visibility, string> = {
  public: '공개 (제목·내용 표시)',
  busy: '바쁨으로만 표시',
  private: '비공개 (표시 안 함)',
}

export const STATUS_LABEL: Record<AttendeeStatus, string> = {
  needs: '응답 대기',
  accepted: '참석',
  tentative: '미정',
  declined: '거절',
}

export const CAL_COLORS = ['#4f46e5', '#0ea5e9', '#14b8a6', '#22c55e', '#eab308', '#f97316', '#ef4444', '#ec4899', '#a855f7', '#64748b']

// ───────── 반복 프리셋 ─────────
export type RepeatPreset = 'none' | 'daily' | 'weekly' | 'monthly' | 'weekdays' | 'custom'
export const REPEAT_RULE: Record<Exclude<RepeatPreset, 'none' | 'custom'>, string> = {
  daily: 'FREQ=DAILY',
  weekly: 'FREQ=WEEKLY',
  monthly: 'FREQ=MONTHLY',
  weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
}
export const REPEAT_LABEL: Record<RepeatPreset, string> = {
  none: '반복 안 함',
  daily: '매일',
  weekly: '매주',
  monthly: '매월',
  weekdays: '평일 (월~금)',
  custom: '사용자 지정',
}

/** 저장된 RRULE → 프리셋 + 종료일 */
export function parseRule(rule: string | null): { preset: RepeatPreset; until: string; custom: string } {
  if (!rule) return { preset: 'none', until: '', custom: '' }
  const parts = rule.toUpperCase().split(';').filter(Boolean)
  const untilPart = parts.find((p) => p.startsWith('UNTIL='))
  const base = parts.filter((p) => !p.startsWith('UNTIL=')).join(';')
  let until = ''
  if (untilPart) {
    const v = untilPart.slice(6)
    const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/)
    if (m) until = m[4] ? dayjs(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`).format('YYYY-MM-DD') : `${m[1]}-${m[2]}-${m[3]}`
  }
  const preset = (Object.entries(REPEAT_RULE).find(([, r]) => r === base)?.[0] as RepeatPreset | undefined) ?? 'custom'
  return { preset, until, custom: preset === 'custom' ? rule : '' }
}

export function buildRule(preset: RepeatPreset, until: string, custom: string): string | null {
  if (preset === 'none') return null
  if (preset === 'custom') return custom || null
  return REPEAT_RULE[preset] + (until ? `;UNTIL=${until.replace(/-/g, '')}` : '')
}

export const addDays = (date: string, n: number) => dayjs(date).add(n, 'day').format('YYYY-MM-DD')
