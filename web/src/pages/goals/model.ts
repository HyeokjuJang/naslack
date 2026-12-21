import type { RepeatRule } from '../../../../shared/goalSchedule'
export { occursOn } from '../../../../shared/goalSchedule'
import { dayjs } from '../../lib/format'

export const periods = [
  { key: 'day', label: '하루', color: '#2563eb' },
  { key: 'week', label: '주간', color: '#07857b' },
  { key: 'month', label: '월간', color: '#b36214' },
  { key: 'year', label: '연간', color: '#8950be' },
  { key: 'life', label: '인생', color: '#c35176' },
] as const
export type Horizon = (typeof periods)[number]['key']
export type Draft = {
  title: string
  note: string
  horizon: Horizon
  date: string
  parentId: string | null
  onCalendar?: number
  startTime?: string | null
  endTime?: string | null
  repeatRule?: RepeatRule
  repeatUntil?: string | null
  boardId?: string | null
  channelId?: string | null
  threadId?: string | null
}
export type Goal = Draft & { id: string; done: number; completedDates?: string[] }

export function periodStart(date: string, horizon: Horizon) {
  const d = dayjs(date)
  if (horizon === 'life') return ''
  if (horizon === 'week') return d.subtract((d.day() + 6) % 7, 'day').format('YYYY-MM-DD')
  return d.startOf(horizon).format('YYYY-MM-DD')
}
export function periodLabel(date: string, horizon: Horizon) {
  const d = dayjs(date)
  if (horizon === 'life') return '평생'
  if (horizon === 'week') {
    const start = dayjs(periodStart(date, horizon))
    return start.format('YY.MM.DD') + ' – ' + start.add(6, 'day').format('MM.DD')
  }
  return d.format({ day: 'M월 D일 dddd', month: 'YYYY년 M월', year: 'YYYY년' }[horizon])
}
