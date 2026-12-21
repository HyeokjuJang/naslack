import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { config } from '../config'
import { getSetting, q, setSetting } from '../db'
import { now } from '../lib/util'
import { notifyUser } from './chat'
import { runBackup } from './backup'
import { liveRooms } from './sfu'
import { settings } from './settings'

/**
 * 자동 업데이트
 *
 * 업데이트 서버(Cloudflare Worker, update-server/)에서 서명된 빌드 묶음을 받아 설치한다.
 * git 저장소가 없어도 되고, 소스는 내려가지 않는다.
 *
 * 설치 순서: 내려받기 → sha256·서명 확인 → DB 백업 → 풀기 → 지금 파일을 rollback/ 으로 옮겨 두기
 *          → 새 파일 넣기 → (의존성이 바뀌었으면) pnpm install → pending.json 남기고 종료
 * launchd(KeepAlive)가 새 코드로 다시 띄운다. scripts/naslack-run.sh 는 새 코드가 계속 죽으면 rollback/ 을 되돌린다.
 * 정상으로 뜨면 finishPendingUpdate() 가 pending.json 을 지운다.
 */

/** 공개키 (raw 32바이트, base64). 비밀키는 릴리스를 만드는 맥의 ~/.naslack/keys 에만 있다 */
const RELEASE_PUBLIC_KEY = '6HLWIwdtu1afGpAPXg2okyuQ9IPI75/X7Cz2Y0lZ+iI='
const LICENSE_PUBLIC_KEY = '+qmJlIhaGIlLPoRGXtaxlA1h5nT8ZWhNKOH2ekaegU4='
export const DEFAULT_UPDATE_URL = 'https://naslack-updates.entaline.workers.dev'

/** 묶음에 들어 있고 업데이트 때 통째로 바꾸는 경로 (tools/release/release.mjs 의 SHIP 과 같아야 한다) */
const MANAGED = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'server/package.json', 'server/dist', 'web/package.json', 'web/dist', 'scripts']

const edKey = (raw: string) =>
  crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(raw, 'base64')]), format: 'der', type: 'spki' })

export interface License {
  id: string
  licensee: string
  kind: 'personal' | 'commercial' | 'owner'
  issuedAt: number
  updatesUntil: number | null
  seats?: number | null
}

export interface Release {
  version: string
  publishedAt: number
  file: string
  size: number
  sha256: string
  signature: string
  notes: string
}

export interface CheckResult {
  at: number
  ok: boolean
  error?: string
  current: string
  latest?: Release | null
  newest?: string | null
  available: boolean
}

export interface ApplyResult {
  at: number
  ok: boolean
  from: string
  to: string
  error?: string
  rolledBack?: boolean
}

const updatesDir = () => path.join(config.dataDir, 'updates')
const pendingFile = () => path.join(updatesDir(), 'pending.json')
const rollbackDir = () => path.join(updatesDir(), 'rollback')

export function currentVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(config.root, 'package.json'), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export const cmpVersion = (a: string, b: string) => {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
  return 0
}

// ───────── 라이선스 ─────────

/** 서명이 맞으면 내용을, 아니면 null */
export const parseLicense = (text: string) => parseLicenseWith(text, LICENSE_PUBLIC_KEY)

/** publicKey: raw 32바이트 공개키 (base64) */
export function parseLicenseWith(text: string, publicKey: string): License | null {
  const m = /^NASLACK1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(text.trim())
  if (!m) return null
  try {
    if (!crypto.verify(null, Buffer.from(`NASLACK1.${m[1]}`), edKey(publicKey), Buffer.from(m[2], 'base64url'))) return null
    return JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

export const licenseText = () => getSetting<string>('update.license', '')
export const license = () => parseLicense(licenseText())

export function setLicense(text: string) {
  const t = text.trim()
  if (t && !parseLicense(t)) throw new Error('라이선스가 올바르지 않습니다. 받은 문자열 전체를 붙여 넣었는지 확인하세요')
  setSetting('update.license', t)
  return license()
}

// ───────── 확인 ─────────

const baseUrl = () => (settings().update.url || DEFAULT_UPDATE_URL).replace(/\/$/, '')

async function api(pathname: string, timeoutMs = 20_000) {
  const lic = licenseText()
  if (!lic) throw new Error('라이선스를 먼저 넣어 주세요')
  const res = await fetch(baseUrl() + pathname, { headers: { authorization: `Bearer ${lic}` }, signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) {
    let msg = `업데이트 서버 응답 ${res.status}`
    try {
      msg = ((await res.json()) as any).error ?? msg
    } catch {}
    throw new Error(msg)
  }
  return res
}

/** 마지막 확인 결과. 그 뒤에 업데이트했을 수 있으므로 '새 버전 있음' 은 지금 버전과 다시 비교한다 */
export function lastCheck(): CheckResult | null {
  const c = getSetting<CheckResult | null>('update.lastCheck', null)
  if (!c) return null
  const current = currentVersion()
  return { ...c, current, available: !!c.latest && cmpVersion(c.latest.version, current) > 0 }
}
export const lastApply = () => getSetting<ApplyResult | null>('update.last', null)

export async function checkForUpdate(): Promise<CheckResult> {
  const current = currentVersion()
  let r: CheckResult
  try {
    const j = (await (await api(`/v1/latest?current=${encodeURIComponent(current)}`)).json()) as { latest: Release | null; newest: string | null }
    const available = !!j.latest && cmpVersion(j.latest.version, current) > 0
    r = { at: now(), ok: true, current, latest: j.latest, newest: j.newest, available }
    if (available && getSetting('update.notified', '') !== j.latest!.version) {
      setSetting('update.notified', j.latest!.version)
      for (const id of adminIds()) {
        notifyUser(id, { kind: 'update', title: `NASlack ${j.latest!.version} 업데이트가 있습니다`, body: `지금 버전 ${current}`, link: '/admin/update' })
      }
    }
  } catch (e: any) {
    r = { at: now(), ok: false, error: e?.message ?? String(e), current, available: false }
  }
  setSetting('update.lastCheck', r)
  return r
}

const adminIds = () => q.all<{ id: string }>("SELECT id FROM users WHERE role IN ('owner','admin') AND active=1").map((x) => x.id)

// ───────── 설치 ─────────

let running: Promise<ApplyResult> | null = null
let log: { at: number; text: string }[] = []
export const applyState = () => ({ running: !!running, log })

/** launchd 로 떠 있어야 종료 뒤 다시 켜진다 */
export const underLaunchd = () => process.env.XPC_SERVICE_NAME === 'com.naslack.server' || process.env.NASLACK_SUPERVISED === '1'

/** 지금 업데이트하면 안 되는 이유 (없으면 null) */
export function blockers(): string | null {
  if (!underLaunchd()) return '서버가 launchd 로 실행 중이 아니라 업데이트 뒤 다시 켤 수 없습니다 (scripts/install-launchd.sh 로 설치하세요)'
  const live = liveRooms().filter((r) => r.peers > 0)
  if (live.length) return `진행 중인 회의가 ${live.length}개 있습니다`
  if (q.get("SELECT 1 FROM jobs WHERE type IN ('storage.raidop','storage.migrate') AND status IN ('queued','running') LIMIT 1")) return 'RAID 작업이나 저장 위치 이동이 진행 중입니다'
  return null
}

export function applyUpdate(): Promise<ApplyResult> {
  if (running) return running
  log = []
  running = doApply().finally(() => {
    running = null
  })
  return running
}

const say = (text: string) => {
  log.push({ at: now(), text })
  console.log(`[update] ${text}`)
}

function exec(cmd: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`, CI: '1' } })
    let tail = ''
    const keep = (b: Buffer) => {
      tail = (tail + b.toString()).slice(-4000)
    }
    p.stdout.on('data', keep)
    p.stderr.on('data', keep)
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} 실패 (${code})\n${tail.trim().split('\n').slice(-8).join('\n')}`))))
  })
}

const sameFile = (a: string, b: string) => fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b))

async function doApply(): Promise<ApplyResult> {
  const from = currentVersion()
  let to = from
  let swapped = false
  try {
    const why = blockers()
    if (why) throw new Error(why)
    const check = await checkForUpdate()
    if (!check.ok) throw new Error(check.error)
    if (!check.available || !check.latest) throw new Error('새 버전이 없습니다')
    const rel = check.latest
    to = rel.version

    // 1) 내려받기·확인
    await fsp.mkdir(updatesDir(), { recursive: true })
    const tgz = path.join(updatesDir(), rel.file)
    say(`${rel.version} 내려받는 중 (${(rel.size / 1024 / 1024).toFixed(1)}MB)`)
    const buf = Buffer.from(await (await api(`/v1/download/${rel.file}`, 10 * 60_000)).arrayBuffer())
    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    if (sha !== rel.sha256) throw new Error('내려받은 파일이 손상되었습니다 (sha256 불일치)')
    if (!crypto.verify(null, Buffer.from(`naslack-release:${rel.version}:${sha}`), edKey(RELEASE_PUBLIC_KEY), Buffer.from(rel.signature, 'base64')))
      throw new Error('릴리스 서명이 올바르지 않습니다. 설치하지 않습니다')
    await fsp.writeFile(tgz, buf)
    say('서명 확인 완료')

    // 2) 백업
    say('데이터베이스 백업 중')
    const b = await runBackup('update')
    if (!b.ok) throw new Error(`백업 실패: ${b.error}`)
    say(`백업 완료 (${b.name})`)

    // 3) 풀기
    const stage = path.join(updatesDir(), `stage-${rel.version}`)
    await fsp.rm(stage, { recursive: true, force: true })
    await fsp.mkdir(stage, { recursive: true })
    await exec('tar', ['-xzf', tgz, '-C', stage], stage)
    const staged = JSON.parse(await fsp.readFile(path.join(stage, 'package.json'), 'utf8'))
    if (staged.version !== rel.version || !fs.existsSync(path.join(stage, 'server/dist/index.js'))) throw new Error('묶음 내용이 올바르지 않습니다')

    // 4) 지금 파일 보관 → 새 파일 넣기
    say('파일 교체 중')
    const rb = rollbackDir()
    await fsp.rm(rb, { recursive: true, force: true })
    await fsp.mkdir(rb, { recursive: true })
    for (const p of MANAGED) {
      const cur = path.join(config.root, p)
      if (fs.existsSync(cur)) await fsp.cp(cur, path.join(rb, p), { recursive: true })
    }
    await fsp.writeFile(path.join(rb, 'VERSION'), from)
    swapped = true
    for (const p of MANAGED) {
      const dst = path.join(config.root, p)
      await fsp.rm(dst, { recursive: true, force: true })
      await fsp.cp(path.join(stage, p), dst, { recursive: true })
    }

    // 5) 의존성
    if (!sameFile(path.join(rb, 'pnpm-lock.yaml'), path.join(config.root, 'pnpm-lock.yaml'))) {
      say('의존성 설치 중 (pnpm install)')
      await exec('pnpm', ['install', '--frozen-lockfile'], config.root)
    }

    // 6) 재시작
    await fsp.writeFile(pendingFile(), JSON.stringify({ from, to, at: now() }))
    await fsp.rm(path.join(updatesDir(), 'attempts'), { force: true })
    await fsp.rm(stage, { recursive: true, force: true })
    await fsp.rm(tgz, { force: true })
    const res: ApplyResult = { at: now(), ok: true, from, to }
    setSetting('update.last', { ...res, ok: false, error: '재시작 중' })
    say('재시작합니다')
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 500)
    return res
  } catch (e: any) {
    let error = e?.message ?? String(e)
    let rolledBack = false
    if (swapped) {
      try {
        say('실패 → 이전 버전으로 되돌리는 중')
        await restoreRollback()
        rolledBack = true
      } catch (e2: any) {
        error += ` / 되돌리기도 실패: ${e2?.message}`
      }
    }
    say(`실패: ${error}`)
    const res: ApplyResult = { at: now(), ok: false, from, to, error, rolledBack }
    setSetting('update.last', res)
    return res
  }
}

async function restoreRollback() {
  const rb = rollbackDir()
  const lockChanged = !sameFile(path.join(rb, 'pnpm-lock.yaml'), path.join(config.root, 'pnpm-lock.yaml'))
  for (const p of MANAGED) {
    const src = path.join(rb, p)
    if (!fs.existsSync(src)) continue
    const dst = path.join(config.root, p)
    await fsp.rm(dst, { recursive: true, force: true })
    await fsp.cp(src, dst, { recursive: true })
  }
  if (lockChanged) await exec('pnpm', ['install', '--frozen-lockfile'], config.root)
}

/** 부팅이 끝나면 부른다: 업데이트 뒤 처음 뜬 거라면 결과를 기록한다 */
export function finishPendingUpdate() {
  const pf = pendingFile()
  const failed = path.join(updatesDir(), 'pending.failed.json')
  try {
    if (fs.existsSync(pf)) {
      const p = JSON.parse(fs.readFileSync(pf, 'utf8')) as { from: string; to: string; at: number }
      const cur = currentVersion()
      const ok = cur === p.to
      setSetting('update.last', { at: now(), ok, from: p.from, to: p.to, ...(ok ? {} : { error: `${p.to} 로 켜지지 않았습니다 (지금 ${cur})` }) } satisfies ApplyResult)
      fs.rmSync(pf, { force: true })
      fs.rmSync(path.join(updatesDir(), 'attempts'), { force: true })
      for (const id of adminIds()) notifyUser(id, { kind: 'update', title: ok ? `NASlack ${p.to} 로 업데이트했습니다` : 'NASlack 업데이트 실패', body: ok ? undefined : `지금 버전 ${cur}`, link: '/admin/update' })
    } else if (fs.existsSync(failed)) {
      // naslack-run.sh 가 새 버전이 계속 죽어서 되돌린 경우
      const p = JSON.parse(fs.readFileSync(failed, 'utf8')) as { from: string; to: string }
      setSetting('update.last', { at: now(), ok: false, from: p.from, to: p.to, rolledBack: true, error: `${p.to} 가 시작되지 않아 ${p.from} 로 되돌렸습니다` } satisfies ApplyResult)
      fs.rmSync(failed, { force: true })
      for (const id of adminIds()) notifyUser(id, { kind: 'update', title: `NASlack ${p.to} 업데이트를 되돌렸습니다`, body: '새 버전이 시작되지 않았습니다', link: '/admin/update' })
    }
  } catch (e: any) {
    console.warn('[update] 업데이트 마무리 실패:', e?.message)
  }
}

/** 6시간마다 확인, 자동 설치를 켜 두었으면 정한 시각에 설치 */
export function startUpdateSchedule() {
  const tick = async () => {
    const s = settings().update
    if (!s.autoCheck || !licenseText()) return
    const last = lastCheck()
    if (!last || now() - last.at > 6 * 3600_000) await checkForUpdate()
    const c = lastCheck()
    if (s.autoInstall && c?.available && new Date().getHours() === s.hour && !running && !blockers()) {
      const prev = lastApply()
      // 같은 버전이 실패했으면 자동으로 다시 시도하지 않는다 (관리자가 직접 누르게)
      if (prev && !prev.ok && prev.to === c.latest?.version && prev.error !== '재시작 중') return
      await applyUpdate()
    }
  }
  setTimeout(() => void tick().catch(() => {}), 2 * 60_000)
  setInterval(() => void tick().catch(() => {}), 10 * 60_000)
}
