import dayjs from 'dayjs'
import { getLang, isEn, onLang, tr } from './i18n'
import 'dayjs/locale/ko'
import 'dayjs/locale/en'
import relativeTime from 'dayjs/plugin/relativeTime'
import isToday from 'dayjs/plugin/isToday'
import isYesterday from 'dayjs/plugin/isYesterday'

dayjs.extend(relativeTime)
dayjs.extend(isToday)
dayjs.extend(isYesterday)
// the app may have set the language before this module loads
dayjs.locale(getLang())
onLang((l) => dayjs.locale(l))

export { dayjs }

export const fmtTime = (ts: number) => dayjs(ts).format(isEn() ? 'h:mm A' : 'A h:mm')
export const fmtDateTime = (ts: number) => dayjs(ts).format(isEn() ? 'MMM D, YYYY h:mm A' : 'YYYY.MM.DD A h:mm')
export const fmtDate = (ts: number | string) => dayjs(ts).format(isEn() ? 'ddd, MMM D, YYYY' : 'YYYY.MM.DD (dd)')
export const fmtDay = (ts: number) => {
  const d = dayjs(ts)
  if (d.isToday()) return tr('오늘')
  if (d.isYesterday()) return tr('어제')
  if (isEn()) return d.year() === dayjs().year() ? d.format('dddd, MMMM D') : d.format('dddd, MMMM D, YYYY')
  return d.year() === dayjs().year() ? d.format('M월 D일 dddd') : d.format('YYYY년 M월 D일 dddd')
}
export const fromNow = (ts: number) => dayjs(ts).fromNow()

export function fmtSize(n: number) {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`
}

export function fmtDuration(sec: number) {
  const s = Math.floor(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ')
