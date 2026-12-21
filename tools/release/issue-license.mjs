// 라이선스 발급
//   node tools/release/issue-license.mjs --to "회사 이름" --kind commercial --years 1
//   node tools/release/issue-license.mjs --to "홍길동" --kind personal --forever
// kind: owner(본인) · personal(개인 무료) · commercial(상업 유료)
// --years N : N년 동안 나온 업데이트까지 받는다 (그 뒤에도 쓰는 건 계속 가능). --forever 면 기한 없음
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { KEY_DIR, signLicense } from './lib.mjs'

const { values: a } = parseArgs({
  options: { to: { type: 'string' }, kind: { type: 'string', default: 'commercial' }, years: { type: 'string' }, forever: { type: 'boolean' }, seats: { type: 'string' } },
})
if (!a.to) throw new Error('--to "받는 사람/회사" 가 필요합니다')
if (!['owner', 'personal', 'commercial'].includes(a.kind)) throw new Error('--kind 는 owner|personal|commercial')
const issuedAt = Date.now()
const years = a.forever || a.kind === 'owner' ? null : Number(a.years ?? 1)
const payload = {
  id: `lic_${crypto.randomBytes(6).toString('hex')}`,
  licensee: a.to,
  kind: a.kind,
  issuedAt,
  updatesUntil: years == null ? null : issuedAt + Math.round(years * 365.25 * 86400_000),
  seats: a.seats ? Number(a.seats) : null,
}
const lic = signLicense(payload)
// 발급 기록 (취소할 때 id 가 필요하다)
fs.appendFileSync(path.join(KEY_DIR, 'issued.jsonl'), JSON.stringify({ ...payload, license: lic }) + '\n', { mode: 0o600 })
console.log(JSON.stringify(payload, null, 2))
console.log('\n' + lic)
