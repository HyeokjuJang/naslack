#!/usr/bin/env node
/**
 * 데모(앱 심사용 · 둘러보기)가 화면의 모든 요청에 답하는지 확인한다. build:app 이 먼저 돌린다.
 *
 *   node scripts/demo-coverage.mjs        빠진 것이 있으면 목록을 찍고 1 로 끝난다
 *   node scripts/demo-coverage.mjs -v     맞춘 것도 모두 찍는다
 *
 * 하는 일 (글자만 읽는다. 코드를 실행하지 않는다):
 *   1. web/src 에서 api.get/post/put/patch/del('…') 의 경로와 rt.request('…') 의 이름을 모은다
 *      (관리 화면 pages/admin · pages/AdminPage.tsx 와 demo/ · shell/ 은 뺀다. 데모 계정은 관리자가 아니다)
 *   2. web/src/demo 의 route('METHOD', '/무늬', …) 와 rpc('이름', …) 등록과 맞춰 본다
 *   3. api.* 를 거치지 않고 '/api/…' 주소를 직접 쓰는 곳은 아래 RAW_ALLOWED 에 이유와 함께 적힌 것만 허용한다
 *
 * 빠진 것이 나오면 이 파일을 느슨하게 고치지 말고 web/src/demo/routes/ 에 처리기를 추가한다.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(WEB, 'src')
const DEMO = path.join(SRC, 'demo')
const verbose = process.argv.includes('-v') || process.argv.includes('--verbose')

/** 화면 쪽에서 살피지 않는 곳 (src 기준) */
const EXCLUDE = ['pages/admin/', 'pages/AdminPage.tsx', 'demo/', 'shell/']

/**
 * api.* 를 거치지 않는 '/api/…' 주소. 데모에서 닿지 않는 이유를 함께 적는다.
 * [파일(src 기준), 주소에 들어 있는 글자, 이유]
 */
const RAW_ALLOWED = [
  ['lib/api.ts', '/api', 'transport 가 있으면 request · uploadFile · 주소 만들기가 모두 demo 로 넘어간다 (demo/index.ts setTransport)'],
  ['pages/Auth.tsx', '/api/auth/sso/start', '데모의 /auth/status 는 sso: null 이라 SSO 버튼이 보이지 않는다'],
  ['pages/attendance/AdminTab.tsx', '/api/attendance/report.csv', '근태 관리 탭은 관리자만 본다 (데모 계정은 구성원)'],
  ['pages/DrivePage.tsx', '/api/s/', '복사해 주는 공유 주소의 글자일 뿐 요청하지 않는다 (shareOrigin 은 demo.invalid)'],
  ['pages/calendar/Sidebar.tsx', '/api/calendar/google/start', '데모에서는 Google 연결 버튼이 꺼져 있다'],
  ['lib/internalLinks.ts', '/api/', '링크 경로가 /api/ 로 시작하면 앱 안쪽 링크가 아니라고 판별하는 글자일 뿐 요청하지 않는다'],
]

const rel = (f) => path.relative(SRC, f).split(path.sep).join('/')

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

const lineOf = (text, i) => text.slice(0, i).split('\n').length

/** 주석을 같은 길이의 빈칸으로 바꾼다 (줄 번호 · 위치 유지). 문자열 안의 // 는 건드리지 않도록 앞이 빈칸일 때만 줄 주석으로 본다 */
function stripComments(text) {
  const blank = (s) => s.replace(/[^\n]/g, ' ')
  return text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[\s;{}()])\/\/[^\n]*/g, (m, a) => a + blank(m.slice(a.length)))
}

/**
 * i 에서 시작하는 문자열 · 템플릿 글자를 읽는다. `${…}` 는 '\u0000' 하나로 바꾼다.
 * 돌려주는 값: { value, end } 또는 null (글자가 아니면)
 */
function readLiteral(text, i) {
  const q = text[i]
  if (q !== "'" && q !== '"' && q !== '`') return null
  let out = ''
  const exprs = []
  let j = i + 1
  while (j < text.length) {
    const c = text[j]
    if (c === '\\') {
      out += text[j + 1] ?? ''
      j += 2
      continue
    }
    if (c === q) return { value: out, end: j + 1, exprs }
    if (q === '`' && c === '$' && text[j + 1] === '{') {
      const e = skipBalanced(text, j + 1, '{', '}')
      exprs.push(text.slice(j + 2, e - 1).trim())
      j = e
      out += '\u0000'
      continue
    }
    if (c === '\n' && q !== '`') return null
    out += c
    j++
  }
  return null
}

/**
 * `${…}` 안의 식이 몇 가지 글자 중 하나로 정해져 있으면 그 값들로 펼친다. 그 밖의 식은 '\u0000'(아무 값)으로 둔다.
 *   `${member ? 'leave' : 'join'}`           → leave, join
 *   `${kind}` 이고 같은 파일에 kind: 'a' | 'b' → a, b
 */
function expand(lit, text) {
  let outs = ['']
  const pieces = lit.value.split('\u0000')
  pieces.forEach((piece, n) => {
    outs = outs.map((o) => o + piece)
    if (n === pieces.length - 1) return
    const alts = choices(lit.exprs[n] ?? '', text)
    outs = outs.flatMap((o) => alts.map((a) => o + a))
  })
  return outs
}
const STR = `'([^'\\\\\\n]*)'`
function choices(expr, text) {
  const tern = new RegExp(`^[^?]+\\?\\s*${STR}\\s*:\\s*${STR}$`).exec(expr)
  if (tern) return [tern[1], tern[2]]
  if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
    const union = new RegExp(`\\b${expr.replace(/\$/g, '\\$')}\\??\\s*:\\s*(${STR}(?:\\s*\\|\\s*${STR})+)`).exec(text)
    if (union) return [...union[1].matchAll(new RegExp(STR, 'g'))].map((m) => m[1])
  }
  return ['\u0000']
}

/** text[i] 가 여는 괄호일 때 짝이 맞는 닫는 괄호 다음 위치. 안쪽의 문자열은 건너뛴다 */
function skipBalanced(text, i, open, close) {
  let depth = 0
  let j = i
  while (j < text.length) {
    const c = text[j]
    if (c === "'" || c === '"' || c === '`') {
      const lit = readLiteral(text, j)
      if (lit) {
        j = lit.end
        continue
      }
    }
    if (c === open) depth++
    else if (c === close) {
      depth--
      if (depth === 0) return j + 1
    }
    j++
  }
  return text.length
}

const skipSpace = (text, i) => {
  while (i < text.length && /\s/.test(text[i])) i++
  return i
}

// ───────── 1. 데모에 등록된 것 ─────────
const routes = [] // { method, parts, pattern, file }
const rpcs = new Set()

for (const file of walk(DEMO)) {
  const text = stripComments(fs.readFileSync(file, 'utf8'))

  // route('GET', '/무늬', …)
  for (const m of text.matchAll(/\broute\(\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*/g)) {
    const at = m.index + m[0].length
    const lit = readLiteral(text, at)
    if (lit) {
      if (lit.value.includes('\u0000')) fail(`${rel(file)}:${lineOf(text, at)} route 의 무늬에 \${…} 를 쓸 수 없습니다`)
      addRoute(m[1], lit.value, file)
      continue
    }
    // route('POST', p, …) : 바로 앞의 `for (const p of ['/a', '/b'])` 에서 값을 찾는다
    const id = /^[A-Za-z_$][\w$]*/.exec(text.slice(at))?.[0]
    const loops = id ? [...text.slice(0, at).matchAll(new RegExp(`for\\s*\\(\\s*const\\s+${id.replace(/\$/g, '\\$')}\\s+of\\s+\\[`, 'g'))] : []
    const loop = loops[loops.length - 1]
    if (!loop) {
      fail(`${rel(file)}:${lineOf(text, at)} route 의 무늬를 읽을 수 없습니다 (글자 그대로 적거나 for (const x of ['…']) 로 적어 주세요)`)
      continue
    }
    const start = loop.index + loop[0].length - 1
    const end = skipBalanced(text, start, '[', ']')
    let k = start + 1
    let n = 0
    while (k < end) {
      const l = readLiteral(text, k)
      if (l) {
        addRoute(m[1], l.value, file)
        n++
        k = l.end
      } else k++
    }
    if (!n) fail(`${rel(file)}:${lineOf(text, at)} route 의 무늬 목록이 비어 있습니다`)
  }

  // rpc('이름', …)
  for (const m of text.matchAll(/\brpc\(\s*/g)) {
    const lit = readLiteral(text, m.index + m[0].length)
    if (lit && !lit.value.includes('\u0000')) rpcs.add(lit.value)
  }
}

function addRoute(method, pattern, file) {
  routes.push({ method, pattern, parts: pattern.split('/').filter(Boolean), file: rel(file) })
}

// ───────── 2. 화면이 부르는 것 ─────────
const problems = []
function fail(msg) {
  problems.push(msg)
}
const METHOD = { get: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', del: 'DELETE' }
let nCalls = 0
let nRt = 0
let nRaw = 0

/**
 * 경로 글자를 칸으로 나눈다. 칸은 { lit: '글자' } · { any: true } · { lit, any: true }(글자 뒤에 ${…} 가 붙은 것: 대개 qs(…) 쿼리) 중 하나.
 * 분석할 수 없으면 null.
 */
function segments(value) {
  const q = value.indexOf('?')
  let p = q >= 0 ? value.slice(0, q) : value
  if (!p.startsWith('/')) return null // `${base}/…` 처럼 앞이 변수면 알 수 없다
  const segs = []
  const raw = p.split('/').slice(1)
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i]
    if (s === '' && i === raw.length - 1) continue
    if (!s.includes('\u0000')) segs.push({ lit: s })
    else if (/^[^\u0000]+\u0000+$/.test(s) && i === raw.length - 1) segs.push({ lit: s.replace(/\u0000+$/, ''), any: true })
    else segs.push({ any: true })
  }
  return segs
}

function matches(method, segs) {
  return routes.some((r) => {
    if (r.method !== method || r.parts.length !== segs.length) return false
    return r.parts.every((part, i) => {
      const s = segs[i]
      if (part.startsWith(':')) return true
      // 고정 칸: 화면도 같은 글자를 적었을 때만 맞는 것으로 본다 (`/channels/${id}` 가 '/channels/browse' 에 맞았다고 치지 않는다)
      return s.lit === part
    })
  })
}

const show = (value) => value.replace(/\u0000/g, '${…}')

for (const file of walk(SRC)) {
  const name = rel(file)
  if (EXCLUDE.some((x) => name.startsWith(x))) continue
  const text = stripComments(fs.readFileSync(file, 'utf8'))

  // api.get<…>('…')
  for (const m of text.matchAll(/\bapi\s*\.\s*(get|post|put|patch|del)\b\s*/g)) {
    let at = m.index + m[0].length
    if (text[at] === '<') at = skipSpace(text, skipBalancedType(text, at))
    if (text[at] !== '(') continue // api.get 을 값으로 넘기는 경우
    at = skipSpace(text, at + 1)
    const where = `${name}:${lineOf(text, m.index)}`
    const method = METHOD[m[1]]
    let values = []
    const lit = readLiteral(text, at)
    if (lit) {
      const after = skipSpace(text, lit.end)
      // '/a/' + id 꼴: 뒤에 붙는 것을 ${…} 로 본다
      values = expand(lit, text).map((v) => (text[after] === '+' ? v + '\u0000' : v))
    } else {
      // api.get(url): 같은 파일의 `const url = …` 에 적힌 경로 글자를 모두 본다
      const id = /^[A-Za-z_$][\w$]*/.exec(text.slice(at))?.[0]
      const decls = id ? [...text.slice(0, at).matchAll(new RegExp(`\\b(?:const|let)\\s+${id.replace(/\$/g, '\\$')}\\s*=`, 'g'))] : []
      const decl = decls[decls.length - 1]
      if (decl) {
        let k = decl.index + decl[0].length
        const stop = text.indexOf('\n', k)
        while (k < stop) {
          const l = readLiteral(text, k)
          if (l) {
            if (l.value.startsWith('/')) values.push(...expand(l, text))
            k = l.end
          } else k++
        }
      }
      if (!values.length) {
        fail(`${where}  api.${m[1]}(…) 의 경로를 읽을 수 없습니다 (경로를 글자로 적어 주세요)`)
        continue
      }
    }
    for (const value of values) {
      nCalls++
      const segs = segments(value)
      if (!segs) {
        fail(`${where}  ${method} ${show(value)}  경로가 변수로 시작해 확인할 수 없습니다`)
        continue
      }
      // 끝 칸이 '글자${…}' 면 쿼리가 붙은 것(글자 그대로)이거나 id 의 일부(아무 값)다. 둘 다 본다
      const last = segs[segs.length - 1]
      const tries = last?.lit !== undefined && last.any ? [[...segs.slice(0, -1), { lit: last.lit }], [...segs.slice(0, -1), { any: true }]] : [segs]
      const ok = tries.some((t) => matches(method, t))
      if (!ok) fail(`${where}  ${method} ${show(value)}  데모에 처리기가 없습니다 (web/src/demo/routes/)`)
      else if (verbose) console.log(`  ok  ${method} ${show(value)}  (${where})`)
    }
  }

  // rt.request<…>('이름')
  for (const m of text.matchAll(/\brt\s*\.\s*request\b\s*/g)) {
    let at = m.index + m[0].length
    if (text[at] === '<') at = skipSpace(text, skipBalancedType(text, at))
    if (text[at] !== '(') continue
    at = skipSpace(text, at + 1)
    const where = `${name}:${lineOf(text, m.index)}`
    const lit = readLiteral(text, at)
    if (!lit || lit.value.includes('\u0000')) {
      fail(`${where}  rt.request(…) 의 이름을 읽을 수 없습니다 (이름을 글자로 적어 주세요)`)
      continue
    }
    nRt++
    if (!rpcs.has(lit.value)) fail(`${where}  rt.request('${lit.value}')  데모에 rpc 등록이 없습니다 (web/src/demo/rt.ts 또는 routes/)`)
    else if (verbose) console.log(`  ok  rt ${lit.value}  (${where})`)
  }

  // api.* 를 거치지 않는 '/api/…'
  for (const m of text.matchAll(/['"`]/g)) {
    const lit = readLiteral(text, m.index)
    if (!lit) continue
    // import '../lib/api' 같은 모듈 경로는 주소가 아니다
    if (lit.value.startsWith('.') || !/\/api(\/|\u0000)/.test(lit.value)) continue
    nRaw++
    const allowed = RAW_ALLOWED.some(([f, needle]) => f === name && lit.value.includes(needle))
    if (!allowed) fail(`${name}:${lineOf(text, m.index)}  '${show(lit.value)}'  api.* 를 거치지 않는 서버 주소입니다. 데모에서 닿지 않는다면 scripts/demo-coverage.mjs 의 RAW_ALLOWED 에 이유와 함께 적어 주세요`)
  }
}

/** 제네릭 인자 <…> 를 건너뛴다 (안의 => 는 닫는 꺾쇠로 세지 않는다) */
function skipBalancedType(text, i) {
  let depth = 0
  let j = i
  while (j < text.length) {
    const c = text[j]
    if (c === "'" || c === '"' || c === '`') {
      const lit = readLiteral(text, j)
      if (lit) {
        j = lit.end
        continue
      }
    }
    if (c === '<') depth++
    else if (c === '>' && text[j - 1] !== '=') {
      depth--
      if (depth === 0) return j + 1
    }
    j++
  }
  return text.length
}

// ───────── 3. 결과 ─────────
if (!routes.length) fail('web/src/demo/routes 에서 route(…) 등록을 하나도 찾지 못했습니다')
if (!nCalls) fail('web/src 에서 api.* 호출을 하나도 찾지 못했습니다 (스크립트가 코드 모양을 못 읽고 있습니다)')

const uniq = [...new Set(problems)]
if (uniq.length) {
  console.error(`\n데모가 답하지 못하는 요청이 ${uniq.length}건 있습니다:\n`)
  for (const p of uniq) console.error(`  ${p}`)
  console.error('\nweb/src/demo/routes/ 에 route(…) 를, 실시간 요청이면 rpc(…) 를 추가한 뒤 다시 빌드하세요.\n')
  process.exit(1)
}
console.log(`demo-coverage: api 호출 ${nCalls}건 · rt.request ${nRt}건 확인, 데모 처리기 ${routes.length}개 · rpc ${rpcs.size}개 (직접 주소 ${nRaw}곳은 허용 목록)`)
