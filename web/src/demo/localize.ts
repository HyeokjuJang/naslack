/**
 * English demo data. The seed files (seed/*.ts) stay the Korean source; when the UI language is English (mobile app on a
 * non-Korean device) db.ts runs localizeDb() on the freshly built dataset, replacing each Korean string with its entry
 * in seed/en.ts. A string with no entry stays Korean (check with `npm run check:demo-en` in web/).
 * On the web the language is always 'ko', so nothing here runs there.
 *
 * Lookup order for one string: the whole string → (multi-line) each line → each line without its list / heading
 * prefix ("- ", "## ", "1. ", "- [ ] ", "> ", "[p.2] " …). File paths are translated segment by segment.
 */
import { addDict, hasEn, isEn } from '../lib/i18n'
import { emojiSvg, textDataUrl } from './assets/assets'
import { ASSET_EN, CHANNEL_EN, EMOJI_EN, HANDLE_EN, PATH_EN, RUNTIME_EN, SEED_EN, TEXT_ASSET_EN } from './seed/en'
import type { DemoDb } from './types'

// tr() strings the demo routes make at run time (search, meetings, system messages). The app's own UI dictionary wins
// when it already has the same key
addDict(Object.fromEntries(Object.entries(RUNTIME_EN).filter(([k]) => !hasEn(k))))

const HANGUL = /[\u3131-\u318e\uac00-\ud7a3]/
export const hasHangul = (s: string) => HANGUL.test(s)

const PREFIX = /^(\s*(?:\[p\.\d+\]\s*)?(?:#{1,6}\s+|[-*•>]\s+(?:\[[ x]\]\s+)?|\d+\.\s+|[①②③④⑤]\s*)?)(.*?)(\s*)$/s

function line(s: string): string {
  if (!HANGUL.test(s)) return s
  const hit = SEED_EN[s]
  if (hit !== undefined) return hit
  const m = PREFIX.exec(s)
  if (m && m[2] && m[2] !== s) {
    const rest = SEED_EN[m[2]]
    if (rest !== undefined) return m[1] + rest + m[3]
  }
  return s
}

/** One seed string → English (unchanged when there is no entry) */
export function trSeed(s: string): string {
  if (!HANGUL.test(s)) return s
  const hit = SEED_EN[s]
  if (hit !== undefined) return hit
  if (s.includes('\n')) return s.split('\n').map(line).join('\n')
  return line(s)
}

/** 'users/review/디자인/온보딩' → 'users/review/Design/Onboarding' */
export function trPath(p: string): string {
  if (!HANGUL.test(p)) return p
  return p
    .split('/')
    .map((seg) => PATH_EN[seg] ?? trSeed(seg))
    .join('/')
}

/** Walks objects / arrays in place and translates every string */
export function trDeep<T>(v: T, key?: string): T {
  if (typeof v === 'string') return ((key === 'path' || key === 'parentPath' ? trPath(v) : trSeed(v)) as unknown) as T
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) v[i] = trDeep(v[i])
    return v
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    for (const k of Object.keys(o)) o[k] = trDeep(o[k], k)
  }
  return v
}

/** For data seeded later by routes (e.g. canvases in routes/productivity.ts): translated only in English */
export function localizeSeed<T>(v: T): T {
  return isEn() ? trDeep(v) : v
}

const TEXT_DATA = /^data:([^;,]+);charset=utf-8,/

/** Translates a whole built dataset in place (db.ts build() calls it when the language is English) */
export function localizeDb(d: DemoDb) {
  // names that differ from the same word elsewhere (channel 'design' vs label 'Design'), handles, emoji
  for (const c of d.channels) if (c.name) c.name = CHANNEL_EN[c.name] ?? c.name
  for (const m of d.messages) {
    const fw = m.meta?.forward
    if (fw?.channelName) fw.channelName = CHANNEL_EN[fw.channelName] ?? fw.channelName
  }
  for (const g of d.groups) g.handle = HANDLE_EN[g.handle] ?? g.handle
  for (const e of d.emoji) {
    const en = EMOJI_EN[e.name]
    if (en) Object.assign(e, { name: en.name, url: emojiSvg(en.label, en.bg) })
  }
  for (const f of d.files) {
    f.name = PATH_EN[f.name] ?? trSeed(f.name)
    f.path = trPath(f.path)
    f.parentPath = trPath(f.parentPath)
  }

  // file contents: bundled assets with Korean baked in → English variants; text files → translated text
  const sizes = new Map<string, number>()
  for (const [key, src] of Object.entries(d.fileSrc)) {
    if (src.startsWith('asset:')) {
      const name = src.slice(6)
      if (ASSET_EN[name]) d.fileSrc[key] = `asset:${ASSET_EN[name]}`
      else if (TEXT_ASSET_EN[name] !== undefined) {
        d.fileSrc[key] = textDataUrl(TEXT_ASSET_EN[name])
        sizes.set(key, new TextEncoder().encode(TEXT_ASSET_EN[name]).length)
      }
      continue
    }
    const m = TEXT_DATA.exec(src)
    if (!m) continue
    const text = decodeURIComponent(src.slice(m[0].length))
    if (!HANGUL.test(text)) continue
    const en = trSeed(text)
    d.fileSrc[key] = textDataUrl(en, m[1])
    sizes.set(key, new TextEncoder().encode(en).length)
  }
  for (const f of d.files) if (sizes.has(f.id)) f.size = sizes.get(f.id)!

  // everything else (fileSrc is done above)
  const { fileSrc, ...rest } = d
  trDeep(rest)
  Object.assign(d, rest, { fileSrc })
  d.ext.lang = 'en'
}
