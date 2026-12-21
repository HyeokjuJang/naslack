/**
 * 캘린더: 캘린더 목록과 일정 원본.
 * 일정 원본(DbEvent)은 서버의 events 행에 참석자와 제외일을 붙인 모양이고, 화면에 주는 CalEvent 는 routes/calendar.ts 가 펼친다.
 * 날짜 · 시간은 기기 시간대로 계산한다 (캘린더 화면이 기기 시간대로 그리기 때문).
 */
import type { Attendee, CalendarInfo, Visibility } from '../../pages/calendar/types'
import type { DemoDb } from '../types'
import { DAY, at } from '../util'
import { U } from './users'

/** 일정 원본 (db.events 의 한 칸) */
export interface DbEvent {
  id: string
  calendarId: string
  ownerId: string | null
  title: string
  description: string | null
  location: string | null
  startAt: number
  /** 종일 일정은 마지막 날 다음 날의 자정 (배타적) */
  endAt: number
  allDay: boolean
  /** 'FREQ=WEEKLY;BYDAY=MO' 같은 규칙만 (제외일은 exdates) */
  rrule: string | null
  /** 반복 중 지운 날의 시작 시각 */
  exdates: number[]
  visibility: Visibility | null
  /** 'local' | 'leave' */
  source: string
  meetingId: string | null
  attendees: Attendee[]
  createdAt: number
  updatedAt: number
}

/** 캘린더 id. 회사 일정 · 휴가 캘린더는 서버와 같은 id 다 */
export const CAL = {
  mine: 'cal_demo_review',
  side: 'cal_demo_review_study',
  team: 'cal_team',
  leave: 'cal_leave',
  lead: 'cal_demo_junho',
  designer: 'cal_demo_minji',
  dev1: 'cal_demo_woojin',
  ceo: 'cal_demo_seoyeon',
} as const

// ───────── 날짜 (기기 시간대) ─────────
const pad = (n: number) => String(n).padStart(2, '0')
/** 그 시각의 날짜 'YYYY-MM-DD' */
export const ymd = (ts: number) => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
/** 'YYYY-MM-DD' 의 자정 */
export const dayStart = (date: string) => new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))).getTime()
/** 날짜에 n 일을 더한다 */
export const addDaysStr = (date: string, n: number) => {
  const d = new Date(dayStart(date))
  d.setDate(d.getDate() + n)
  return ymd(d.getTime())
}

/** 오늘에서 평일로 n 번째 날이 며칠 뒤인지 (음수면 앞). 0 은 오늘 */
function workday(n: number) {
  let off = 0
  const step = n < 0 ? -1 : 1
  for (let left = Math.abs(n); left > 0; ) {
    off += step
    const w = new Date(Date.now() + off * DAY).getDay()
    if (w !== 0 && w !== 6) left--
  }
  return off
}

export function seedCalendar(db: DemoDb) {
  let calSeq = 0
  const cal = (id: string, name: string, color: string, kind: CalendarInfo['kind'], ownerId: string | null, visibility: Visibility = 'public'): CalendarInfo => ({
    id,
    name,
    color,
    kind,
    visibility,
    ownerId,
    // 아래 다섯 값은 보는 사람에 따라 달라서 routes/calendar.ts 가 다시 채운다
    mine: ownerId === U.me,
    company: !ownerId,
    writable: ownerId === U.me,
    manageable: ownerId === U.me,
    isDefault: id === CAL.mine,
    icsUrl: null,
    googleCalendarId: null,
    lastSyncedAt: null,
    lastError: null,
    createdAt: at(120) + calSeq++,
  })
  db.calendars = []
  for (const c of [
    cal(CAL.mine, '내 캘린더', '#4f46e5', 'personal', U.me),
    cal(CAL.side, '스터디 · 개인', '#ec4899', 'personal', U.me, 'busy'),
    cal(CAL.team, '회사 일정', '#0ea5e9', 'team', null),
    cal(CAL.leave, '휴가/부재', '#10b981', 'leave', null),
    cal(CAL.lead, '내 캘린더', '#0ea5e9', 'personal', U.lead),
    cal(CAL.designer, '내 캘린더', '#f97316', 'personal', U.designer),
    cal(CAL.dev1, '내 캘린더', '#22c55e', 'personal', U.dev1, 'busy'),
    cal(CAL.ceo, '내 캘린더', '#ec4899', 'personal', U.ceo),
  ])
    db.calendars.push(c)

  let seq = 0
  const ev = (calendarId: string, ownerId: string, title: string, startAt: number, endAt: number, o: Partial<DbEvent> = {}) => {
    const e: DbEvent = {
      id: `ev_demo_${String(++seq).padStart(4, '0')}`,
      calendarId,
      ownerId,
      title,
      description: null,
      location: null,
      startAt,
      endAt,
      allDay: false,
      rrule: null,
      exdates: [],
      visibility: null,
      source: 'local',
      meetingId: null,
      attendees: [],
      createdAt: at(20, 10, seq),
      updatedAt: at(20, 10, seq),
      ...o,
    }
    db.events.push(e)
    return e
  }
  /** 오늘에서 d 일 뒤의 hh:mm */
  const on = (d: number, hh: number, mm = 0) => at(-d, hh, mm)
  /** 오늘에서 d 일 뒤부터 days 일 동안의 종일 일정 */
  const allDay = (d: number, days = 1) => {
    const s = dayStart(ymd(Date.now() + d * DAY))
    return { startAt: s, endAt: dayStart(addDaysStr(ymd(s), days)), allDay: true }
  }
  /** 평일로 n 번째 날에서 시작하는 이틀짜리 일정의 시작 (금요일이면 주말에 걸치지 않게 다음 월요일로) */
  const twoDays = (n: number) => {
    const d = workday(n)
    return new Date(Date.now() + d * DAY).getDay() === 5 ? workday(n + 1) : d
  }
  const acc = (...ids: string[]): Attendee[] => ids.map((userId) => ({ userId, status: 'accepted' }))

  db.events = []
  // 이번 주 월요일이 며칠 전인지 (반복 일정의 시작을 요일에 맞춘다)
  const sinceMonday = (new Date().getDay() + 6) % 7

  // ───── 반복 일정 ─────
  ev(CAL.team, U.ceo, '전사 주간 회의', on(-sinceMonday - 28, 9, 30), on(-sinceMonday - 28, 10, 0), {
    rrule: 'FREQ=WEEKLY;BYDAY=MO',
    location: '대회의실',
    description: '지난주 진행 상황과 이번 주 목표를 팀별로 5분씩 공유합니다.',
  })
  ev(CAL.lead, U.lead, '주간 디자인 리뷰', on(-sinceMonday - 28 + 2, 10, 0), on(-sinceMonday - 28 + 2, 11, 0), {
    rrule: 'FREQ=WEEKLY;BYDAY=WE',
    location: '3층 회의실 A',
    description: '이번 주 시안을 같이 보고 피드백을 나눕니다. 시안은 전날까지 #디자인 채널에 올려 주세요.',
    attendees: acc(U.me, U.designer),
  })
  ev(CAL.mine, U.me, '주간 업무 정리', on(-sinceMonday - 28 + 4, 16, 30), on(-sinceMonday - 28 + 4, 17, 0), {
    rrule: 'FREQ=WEEKLY;BYDAY=FR',
    description: '이번 주에 한 일과 다음 주 할 일을 정리해 팀장님께 공유하기',
  })

  // ───── 응답을 기다리는 초대 ─────
  const inviteDay = workday(1)
  ev(CAL.lead, U.lead, '온보딩 시안 고객사 공유 미팅', on(inviteDay, 14, 0), on(inviteDay, 15, 0), {
    location: '화상회의',
    description: '고객사 담당자에게 온보딩 개편 시안을 소개합니다. 발표 자료는 김리뷰 님이 준비해 주세요.',
    attendees: [
      { userId: U.me, status: 'needs' },
      { userId: U.marketer, status: 'accepted' },
      { userId: U.ceo, status: 'tentative' },
    ],
    createdAt: at(0, 9, 5),
    updatedAt: at(0, 9, 5),
  })

  // ───── 내 일정 ─────
  ev(CAL.mine, U.me, '점심 · 최민지 님', on(0, 12, 0), on(0, 13, 0), { location: '회사 앞 국수집' })
  ev(CAL.mine, U.me, '온보딩 시안 2차 수정', on(0, 14, 0), on(0, 16, 0), { description: '리뷰에서 나온 의견 반영: 첫 화면 문구, 건너뛰기 버튼 위치' })
  ev(CAL.mine, U.me, '포트폴리오 리뷰', on(workday(-3), 15, 0), on(workday(-3), 16, 0), { attendees: acc(U.lead) })
  ev(CAL.mine, U.me, '사용성 테스트 세션', on(workday(2), 15, 0), on(workday(2), 17, 0), {
    location: '3층 회의실 B',
    description: '참가자 다섯 분, 한 분당 20분. 진행 대본과 녹화 동의서는 드라이브의 "사용성 테스트" 폴더에 있습니다.',
    attendees: [
      { userId: U.dev1, status: 'accepted' },
      { userId: U.designer, status: 'tentative' },
    ],
  })
  ev(CAL.mine, U.me, '디자인 시스템 워크숍', 0, 0, { ...allDay(twoDays(6), 2), location: '성수동 스튜디오', description: '색 · 글자 · 간격 규칙을 정리하는 이틀짜리 워크숍' })
  ev(CAL.side, U.me, '치과 예약', on(workday(4), 18, 30), on(workday(4), 19, 30), { visibility: 'private' })
  ev(CAL.side, U.me, 'UX 글쓰기 스터디', on(workday(3), 19, 30), on(workday(3), 21, 0), { location: '온라인' })

  // ───── 회사 일정 ─────
  ev(CAL.team, U.ceo, '월간 타운홀', on(workday(-5), 16, 0), on(workday(-5), 17, 0), { location: '대회의실', description: '분기 실적과 새 프로젝트 소개' })
  ev(CAL.team, U.office, '사무실 소독 (오후 재택근무)', 0, 0, { ...allDay(workday(5)), description: '오후 1시부터 소독 작업이 있어 오후에는 모두 재택근무합니다.' })
  ev(CAL.team, U.ceo, '전사 워크숍', 0, 0, { ...allDay(twoDays(11), 2), location: '강원도 평창', description: '1박 2일. 버스는 오전 8시 회사 앞에서 출발합니다.' })
  ev(CAL.team, U.office, '급여일', 0, 0, { ...allDay(workday(8)) })

  // ───── 동료 일정 ("동료 일정 보기" 에서 보인다) ─────
  ev(CAL.lead, U.lead, '1:1 · 김리뷰', on(workday(-1), 11, 0), on(workday(-1), 11, 30), { attendees: acc(U.me) })
  ev(CAL.designer, U.designer, '브랜드 화보 촬영', on(workday(1), 10, 0), on(workday(1), 13, 0), { location: '합정 스튜디오' })
  ev(CAL.dev1, U.dev1, '배포 점검', on(workday(2), 10, 0), on(workday(2), 11, 30))
  ev(CAL.ceo, U.ceo, '부산 출장', 0, 0, { ...allDay(0, 2), location: '부산 벡스코' })
}
