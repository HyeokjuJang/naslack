/**
 * UI language for the shared code (mobile app + demo). The web app stays Korean; the mobile app calls setLang() at
 * start-up from the device language (ko → Korean, anything else → English).
 *
 * Strings are written in Korean in the code and wrapped in tr(): tr('검색') → 'Search' when the language is English.
 * English text comes from dictionaries keyed by the exact Korean string (addDict). Placeholders use {name}:
 *   tr('멤버 {n}명', { n: 5 })  with  { '멤버 {n}명': '{n} members' }
 * A string with no English entry is shown in Korean, so a missing entry never breaks a screen.
 */
export type Lang = 'ko' | 'en'

let lang: Lang = 'ko'
const en: Record<string, string> = {}
const listeners = new Set<(l: Lang) => void>()

export const getLang = (): Lang => lang
export const isEn = () => lang === 'en'

export function setLang(l: Lang) {
  if (l === lang) return
  lang = l
  for (const f of listeners) f(l)
}

/** Called when the language changes (format.ts switches dayjs's locale with it) */
export function onLang(f: (l: Lang) => void) {
  listeners.add(f)
  return () => listeners.delete(f)
}

/** Adds English entries, keyed by the Korean source string */
export function addDict(d: Record<string, string>) {
  Object.assign(en, d)
}

const fill = (s: string, vars?: Record<string, string | number>) =>
  vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s

export function tr(ko: string, vars?: Record<string, string | number>): string {
  return fill(lang === 'en' ? (en[ko] ?? ko) : ko, vars)
}

/** Count-aware English: trN('파일 {n}개', n, '{n} file', '{n} files') when the plural differs */
export function trN(ko: string, n: number, one: string, many: string): string {
  return fill(lang === 'en' ? (n === 1 ? one : many) : ko, { n })
}

/** Korean strings that have no English entry yet (for the dictionary check script) */
export const hasEn = (ko: string) => ko in en
