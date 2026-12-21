/**
 * Lists demo strings that still show Korean in the English demo (seed/en.ts has no entry for them).
 *
 *   cd web && npm run check:demo-en          missing strings, then a summary; exits 1 if any
 *   cd web && npm run check:demo-en -- -v    also prints a sample of the English dataset (channels, #design, drive, search)
 *
 * It builds the demo dataset twice in Node (Korean, then English, exactly as db.ts does), walks every string in it
 * (text files inside data: URLs included) and prints the ones that still contain Hangul in English mode.
 * Not part of any bundle: it is run through esbuild by the npm script.
 */
/* eslint-disable no-console */
export {}
const g = globalThis as any
const mem = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k), clear: () => m.clear() }
}
g.sessionStorage = mem()
g.localStorage = mem()
g.window = g
g.document = { hidden: true, addEventListener() {} }
g.addEventListener = () => {}

const { setLang } = await import('../../lib/i18n')
const dbm = await import('../db')
/** live binding: reset() replaces db */
const D = () => dbm.db
const { hasHangul } = await import('../localize')
const { seedOnce } = await import('../routes/productivity')
const verbose = process.argv.includes('-v')

/** every string in the dataset with where it was found */
function strings(root: unknown) {
  const out: { path: string; s: string }[] = []
  const walk = (v: unknown, p: string) => {
    if (typeof v === 'string') {
      const m = /^data:([^;,]+);charset=utf-8,/.exec(v)
      if (m) {
        if (!m[1].startsWith('image/')) for (const line of decodeURIComponent(v.slice(m[0].length)).split('\n')) out.push({ path: `${p} (file text)`, s: line })
        return
      }
      out.push({ path: p, s: v })
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`))
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, p ? `${p}.${k}` : k)
  }
  walk(root, '')
  return out
}

function build() {
  if (D().meId) dbm.reset()
  else dbm.load()
  D().ext.productivitySeeded = false
  seedOnce()
  return strings(D())
}

const ko = build().filter((x) => hasHangul(x.s))
setLang('en')
const en = build().filter((x) => hasHangul(x.s))
const db = D()
if (db.ext.lang !== 'en') throw new Error('English dataset was not built')

const { ASSETS } = await import('../assets/assets')
const badAssets = Object.values(db.fileSrc).filter((v) => v.startsWith('asset:') && !(v.slice(6) in ASSETS))
if (badAssets.length) console.log(`Unknown assets: ${[...new Set(badAssets)].join(', ')}`)

const unique = new Map<string, string>()
for (const x of en) if (!unique.has(x.s)) unique.set(x.s, x.path)
for (const [s, p] of unique) console.log(`${p.replace(/\[\d+\]/g, '[]')}\n    ${JSON.stringify(s)}`)
console.log(`\nKorean strings in the Korean dataset: ${ko.length} (${new Set(ko.map((x) => x.s)).size} distinct)`)
console.log(`Still Korean in the English dataset: ${en.length} (${unique.size} distinct)`)

if (verbose) {
  const { dispatch } = await import('../router')
  const { registerSearch } = await import('../routes/search')
  registerSearch()
  db.loggedIn = true
  const ch = db.channels.filter((c) => c.name).map((c) => `#${c.name} — ${c.topic ?? ''}`)
  console.log('\n— channels\n' + ch.join('\n'))
  const me = db.users.find((u) => u.id === db.meId)!
  console.log(`\n— me: ${me.name} · ${me.title} · ${me.department} · workspace ${db.workspace.name}`)
  const design = db.channels.find((c) => c.id === 'c_demo_design')!
  const name = (id: string) => db.users.find((u) => u.id === id)?.name
  console.log(`\n— #${design.name} (last 8)\n` + db.messages.filter((m) => m.channelId === design.id && !m.parentId).slice(-8).map((m) => `${name(m.userId)}: ${m.text}`).join('\n'))
  console.log('\n— drive folders\n' + db.files.filter((f) => f.isDir).map((f) => f.path).join('\n'))
  for (const q of ['brand guide', 'PDF', 'onboarding', 'photo']) {
    const r: any = await dispatch('GET', `/search?q=${encodeURIComponent(q)}`)
    console.log(`\n— search "${q}": ${r.results.length} results\n` + r.results.slice(0, 5).map((x: any) => `[${x.type}] ${x.title} — ${String(x.match.text).replace(/\s+/g, ' ').slice(0, 90)}`).join('\n'))
  }
}
process.exit(unique.size || badAssets.length ? 1 : 0)
