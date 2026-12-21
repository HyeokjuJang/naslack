// 앱 푸시 이용권 관리 (중계 Worker naslack-push 의 KV ENTITLEMENTS)
//   node tools/release/push-entitle.mjs --license <lic_… 또는 NASLACK1… 전체> --until 2027-12-31 [--seats 30]
//   node tools/release/push-entitle.mjs --license <…> --show
//   node tools/release/push-entitle.mjs --license <…> --remove
// 키: push:<licenseId> → { "until": ms, "seats": n|null }. until 은 그날 한국 시간 23:59:59 까지.
// 만료 뒤 7일 동안은 중계 서버가 유예로 계속 보낸다. 중계 서버는 이용권을 5분 캐시하므로 바꾼 뒤 최대 5분 걸린다.
// 기본은 Cloudflare 의 실제 KV(--remote). --local 이면 `wrangler dev` 의 로컬 KV (시험용).
// --namespace-id <id> 를 주면 push-relay/wrangler.jsonc 대신 그 KV 에 쓴다.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT } from './lib.mjs'

const RELAY_DIR = path.join(ROOT, 'push-relay')

const { values: a } = parseArgs({
  options: {
    license: { type: 'string' },
    until: { type: 'string' },
    seats: { type: 'string' },
    show: { type: 'boolean' },
    remove: { type: 'boolean' },
    local: { type: 'boolean' },
    'namespace-id': { type: 'string' },
    'persist-to': { type: 'string' },
  },
})

function licenseId(s) {
  const t = (s ?? '').trim()
  if (/^lic_[A-Za-z0-9_-]+$/.test(t)) return t
  const m = /^NASLACK1\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(t)
  if (m) {
    const p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'))
    if (p?.id) {
      console.log(`라이선스: ${p.id} · ${p.licensee} · ${p.kind}`)
      if (p.kind !== 'commercial') console.log(`※ kind 가 ${p.kind} 입니다. 이용권은 commercial 에만 의미가 있습니다 (owner 는 필요 없음, personal 은 거절)`)
      return p.id
    }
  }
  throw new Error('--license 에 lic_… id 나 NASLACK1… 라이선스 전체를 주세요')
}

const id = licenseId(a.license)
const key = `push:${id}`
const target = [
  ...(a['namespace-id'] ? ['--namespace-id', a['namespace-id']] : ['--binding', 'ENTITLEMENTS']),
  a.local ? '--local' : '--remote',
  ...(a['persist-to'] ? ['--persist-to', a['persist-to']] : []),
]

function wrangler(args) {
  console.log(`$ wrangler ${args.join(' ')}`)
  const r = spawnSync('npx', ['wrangler', ...args], { cwd: RELAY_DIR, encoding: 'utf8' })
  if (r.stdout) process.stdout.write(r.stdout)
  if (r.stderr) process.stderr.write(r.stderr)
  if (r.status !== 0) process.exit(r.status ?? 1)
  return r.stdout
}

if (a.show) {
  wrangler(['kv', 'key', 'get', key, ...target, '--text'])
} else if (a.remove) {
  wrangler(['kv', 'key', 'delete', key, ...target])
  console.log(`${key} 를 지웠습니다 (중계 서버 캐시 때문에 최대 5분 뒤 반영)`)
} else {
  if (!a.until || !/^\d{4}-\d{2}-\d{2}$/.test(a.until)) throw new Error('--until YYYY-MM-DD 가 필요합니다 (또는 --show / --remove)')
  const until = Date.parse(`${a.until}T23:59:59.999+09:00`)
  if (!Number.isFinite(until)) throw new Error(`날짜가 올바르지 않습니다: ${a.until}`)
  const seats = a.seats ? Number(a.seats) : null
  if (seats !== null && (!Number.isInteger(seats) || seats <= 0)) throw new Error('--seats 는 양의 정수')
  const value = JSON.stringify({ until, seats })
  wrangler(['kv', 'key', 'put', key, value, ...target])
  console.log(`${key} = ${value}  (${new Date(until).toISOString()} 까지, 그 뒤 7일 유예)`)
}
