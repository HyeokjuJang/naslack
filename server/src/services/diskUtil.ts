import fs from 'node:fs'
import { run } from './ffmpeg'

/**
 * macOS 디스크 도구 저수준 래퍼 (읽기 전용).
 *  - diskutil / plutil / mount / df / sharing 출력 파싱
 *  - 이 파일의 함수는 절대 디스크를 변경하지 않는다. 변경 명령은 raidOps.ts 에서만 실행한다.
 */

export const DISKUTIL_BIN = '/usr/sbin/diskutil'

/** 이 파일에서 실행할 수 있는 diskutil 동사 (읽기 전용) */
const READ_ONLY_VERBS: string[][] = [['list'], ['info'], ['appleraid', 'list'], ['ar', 'list'], ['apfs', 'list']]

function assertReadOnly(args: string[]) {
  const lower = args.map((a) => a.toLowerCase())
  const ok = READ_ONLY_VERBS.some((verb) => verb.every((w, i) => lower[i] === w))
  if (!ok) throw new Error(`읽기 전용 diskutil 명령만 실행할 수 있습니다: diskutil ${args.join(' ')}`)
}

// ───────── plist ─────────

/** XML plist → JS 객체. plutil 로 변환하고, 실패하면(날짜/데이터 타입 등) 자체 파서로 처리한다. */
export async function plistToJson<T = any>(xml: Buffer | string): Promise<T> {
  const text = Buffer.isBuffer(xml) ? xml.toString('utf8') : xml
  if (!text.trim()) return {} as T
  try {
    const r = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: text, timeoutMs: 15_000 })
    if (r.code === 0) return JSON.parse(r.stdout.toString('utf8') || '{}') as T
  } catch {
    // plutil 없음 → 자체 파서
  }
  return parsePlistXml(text) as T
}

const unescapeXml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&')

/** 최소한의 XML plist 파서 (dict/array/key/string/integer/real/true/false/date/data) */
export function parsePlistXml(xml: string): any {
  const body = xml.replace(/<\?xml[\s\S]*?\?>/, '').replace(/<!DOCTYPE[\s\S]*?>/, '').replace(/<!--[\s\S]*?-->/g, '')
  type Tok = { tag: string; close: boolean; self: boolean; text?: string }
  const toks: Tok[] = []
  const re = /<(\/?)([A-Za-z0-9]+)[^>]*?(\/?)>|([^<]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(body))) {
    if (m[4] !== undefined) toks.push({ tag: '#text', close: false, self: false, text: m[4] })
    else toks.push({ tag: m[2], close: m[1] === '/', self: m[3] === '/' })
  }
  let i = 0
  const skipWs = () => {
    while (i < toks.length && toks[i].tag === '#text' && !toks[i].text!.trim()) i++
  }
  const readText = (tag: string) => {
    let s = ''
    while (i < toks.length && !(toks[i].close && toks[i].tag === tag)) s += toks[i++].text ?? ''
    i++
    return unescapeXml(s)
  }
  const value = (): any => {
    skipWs()
    const t = toks[i++]
    if (!t) return undefined
    switch (t.tag) {
      case 'dict': {
        const o: Record<string, any> = {}
        if (t.self) return o
        for (;;) {
          skipWs()
          const k = toks[i]
          if (!k || (k.close && k.tag === 'dict')) break
          i++
          if (k.tag !== 'key') continue
          const key = k.self ? '' : readText('key')
          o[key] = value()
        }
        i++
        return o
      }
      case 'array': {
        const a: any[] = []
        if (t.self) return a
        for (;;) {
          skipWs()
          const k = toks[i]
          if (!k || (k.close && k.tag === 'array')) break
          a.push(value())
        }
        i++
        return a
      }
      case 'string':
      case 'date':
        return t.self ? '' : readText(t.tag)
      case 'data':
        return t.self ? '' : readText('data').replace(/\s+/g, '')
      case 'integer':
      case 'real':
        return t.self ? 0 : Number(readText(t.tag).trim())
      case 'true':
      case 'false':
        if (!t.self) i++
        return t.tag === 'true'
      default:
        return undefined
    }
  }
  while (i < toks.length && toks[i].tag !== 'plist') i++
  if (i >= toks.length) return {}
  const root = toks[i++]
  if (root.self) return {}
  return value() ?? {}
}

// ───────── diskutil (읽기 전용) ─────────

export async function diskutilPlist<T = any>(args: string[], timeoutMs = 30_000): Promise<T> {
  assertReadOnly(args)
  const r = await run(DISKUTIL_BIN, args, { timeoutMs })
  if (r.code !== 0) throw new Error(`diskutil ${args.join(' ')} 실패 (code ${r.code}): ${(r.stderr || r.stdout.toString()).slice(-500)}`)
  return plistToJson<T>(r.stdout)
}

export async function diskutilText(args: string[], timeoutMs = 30_000): Promise<string> {
  assertReadOnly(args)
  const r = await run(DISKUTIL_BIN, args, { timeoutMs })
  if (r.code !== 0) throw new Error(`diskutil ${args.join(' ')} 실패 (code ${r.code}): ${r.stderr.slice(-500)}`)
  return r.stdout.toString('utf8')
}

/** 디스크 식별자 형식 (disk4, disk4s2) */
export const DISK_ID_RE = /^disk\d+(s\d+)*$/
export const wholeDiskOf = (id: string) => id.replace(/^\/dev\//, '').match(/^disk\d+/)?.[0] ?? id
export const stripDev = (s: string | null | undefined) => (s ? String(s).replace(/^\/dev\/r?/, '') : null)

// ───────── mount / df ─────────

export interface MountEntry {
  device: string
  mountPoint: string
  fsType: string
  options: string[]
}

export function parseMountOutput(s: string): MountEntry[] {
  const out: MountEntry[] = []
  for (const line of s.split('\n')) {
    const m = line.match(/^(.+?) on (.+) \(([^)]*)\)\s*$/)
    if (!m) continue
    const [fsType, ...options] = m[3].split(',').map((x) => x.trim())
    out.push({ device: m[1], mountPoint: m[2], fsType, options })
  }
  return out
}

export async function mountTable(): Promise<MountEntry[]> {
  const r = await run('/sbin/mount', [], { timeoutMs: 10_000 })
  return parseMountOutput(r.stdout.toString('utf8'))
}

/** 존재하는 가장 가까운 상위 경로 */
export function nearestExisting(p: string): string {
  let cur = p
  for (;;) {
    if (fs.existsSync(cur)) return cur
    const parent = cur.replace(/\/[^/]*\/?$/, '') || '/'
    if (parent === cur) return '/'
    cur = parent
  }
}

/** 경로가 속한 파일시스템 (df -P) */
export async function dfPath(p: string): Promise<{ device: string; mountPoint: string; total: number; free: number } | null> {
  const r = await run('/bin/df', ['-P', '-k', nearestExisting(p)], { timeoutMs: 10_000 }).catch(() => null)
  if (!r || r.code !== 0) return null
  const lines = r.stdout.toString('utf8').trim().split('\n')
  const m = lines[lines.length - 1].match(/^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+%)\s+(\/.*)$/)
  if (!m) return null
  return { device: m[1], mountPoint: m[6], total: Number(m[2]) * 1024, free: Number(m[4]) * 1024 }
}

export async function statfsSafe(p: string): Promise<{ total: number; free: number; used: number } | null> {
  try {
    const st = await fs.promises.statfs(p)
    const total = st.blocks * st.bsize
    const free = st.bavail * st.bsize
    return { total, free, used: Math.max(0, total - st.bfree * st.bsize) }
  } catch {
    return null
  }
}

// ───────── SMB 공유 (sharing -l) ─────────

export interface SharePoint {
  name: string
  path: string
  smb: { shared: boolean; name: string; guest: boolean; readOnly: boolean } | null
}

export function parseSharingList(text: string): SharePoint[] {
  const out: SharePoint[] = []
  for (const block of text.split(/\n(?=name:)/)) {
    const name = block.match(/^name:[ \t]*(.+)$/m)?.[1]?.trim()
    const p = block.match(/^path:[ \t]*(.+)$/m)?.[1]?.trim()
    if (!name || !p) continue
    const smbBody = block.match(/smb:\s*\{([\s\S]*?)\}/)?.[1]
    const field = (k: string) => smbBody?.match(new RegExp(`^\\s*${k}:[ \\t]*(.*)$`, 'm'))?.[1]?.trim()
    out.push({
      name,
      path: p,
      smb: smbBody
        ? { shared: field('shared') === '1', name: field('name') || name, guest: field('guest access') === '1', readOnly: field('read only') === '1' }
        : null,
    })
  }
  return out
}

export async function sharePoints(): Promise<{ shares: SharePoint[]; error?: string }> {
  const r = await run('/usr/sbin/sharing', ['-l'], { timeoutMs: 10_000 }).catch((e) => ({ code: -1, stdout: Buffer.from(''), stderr: String(e) }))
  if (r.code !== 0) return { shares: [], error: (r.stderr || '').slice(0, 300) || 'sharing 명령 실패' }
  return { shares: parseSharingList(r.stdout.toString('utf8')) }
}

/** 파일 공유(SMB) 서비스가 켜져 있는지: launchd 가 445 포트를 열고 있거나 smbd 서비스가 로드되어 있으면 켜짐 */
export async function smbServiceOn(): Promise<boolean | null> {
  const ns = await run('/usr/sbin/netstat', ['-anp', 'tcp'], { timeoutMs: 10_000 }).catch(() => null)
  if (ns && ns.code === 0 && /[.*:]445\s+\S+\s+LISTEN/.test(ns.stdout.toString())) return true
  const lc = await run('/bin/launchctl', ['print', 'system/com.apple.smbd'], { timeoutMs: 5_000 }).catch(() => null)
  if (lc && lc.code === 0) return true
  if (!ns && !lc) return null
  return false
}

/** 셸에 붙여넣을 수 있는 형태로 명령 표시 */
export function shellQuote(argv: string[]) {
  return argv.map((a) => (/^[A-Za-z0-9_./:+=-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ')
}
