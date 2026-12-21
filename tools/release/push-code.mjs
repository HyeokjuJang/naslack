// 공식 앱 알림 활성화 코드를 손으로 만든다 (선물·시험용. 스토어 결제 없이 D1 naslack-billing 에 store=manual 로 넣는다)
//   node tools/release/push-code.mjs --plan team|business --until 2027-12-31
//   node tools/release/push-code.mjs --show NSP-XXXX-XXXX-XXXX-XXXX
//   node tools/release/push-code.mjs --revoke NSP-XXXX-XXXX-XXXX-XXXX
// --local 이면 `wrangler dev` 의 로컬 D1 (시험용)
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT } from './lib.mjs'

const { values: a } = parseArgs({ options: { plan: { type: 'string' }, until: { type: 'string' }, show: { type: 'string' }, revoke: { type: 'string' }, local: { type: 'boolean' } } })
const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const sql = (s) => {
  const r = spawnSync('npx', ['wrangler', 'd1', 'execute', 'naslack-billing', a.local ? '--local' : '--remote', '--command', s], { cwd: path.join(ROOT, 'push-relay'), encoding: 'utf8' })
  process.stdout.write(r.stdout ?? '')
  process.stderr.write(r.stderr ?? '')
  if (r.status !== 0) process.exit(r.status ?? 1)
}
const codeArg = (s) => {
  if (!/^NSP-[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/.test(s ?? '')) throw new Error('코드 형식: NSP-XXXX-XXXX-XXXX-XXXX')
  return s
}

if (a.show) sql(`SELECT s.*, (SELECT n FROM usage u WHERE u.code=s.code ORDER BY month DESC LIMIT 1) AS used FROM subs s WHERE code='${codeArg(a.show)}'`)
else if (a.revoke) sql(`UPDATE subs SET state='revoked', checked_at=${Date.now()} WHERE code='${codeArg(a.revoke)}'`)
else {
  if (a.plan !== 'team' && a.plan !== 'business') throw new Error('--plan team|business')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.until ?? '')) throw new Error('--until YYYY-MM-DD')
  const until = Date.parse(`${a.until}T23:59:59.999+09:00`)
  const b = crypto.randomBytes(16)
  const s = Array.from(b, (x) => ALPHA[x & 31]).join('')
  const code = `NSP-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}`
  const now = Date.now()
  sql(`INSERT INTO subs (code, store, ref, env, product, plan, expires_at, state, token, checked_at, created_at) VALUES ('${code}','manual','${code}',NULL,'manual.${a.plan}','${a.plan}',${until},'active',NULL,${now},${now})`)
  console.log(`\n${code}  (${a.plan}, ${new Date(until).toISOString()} 까지)`)
}
