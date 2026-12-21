import { run } from './ffmpeg'

/**
 * 디스크가 어떤 "연결"(외장 케이스 / 케이블)에 매달려 있는지 추정한다.
 *  - 같은 연결의 디스크는 케이블이 빠지거나 케이스 전원이 나가면 한꺼번에 사라진다.
 *  - RAID 추천에서 미러 짝을 서로 다른 연결로 나누는 데 쓴다.
 *
 * `ioreg -t` 로 각 디스크(IOMedia, Whole)의 상위 장치 경로를 읽어
 *  - USB: 맥 포트에 바로 꽂힌 USB 장치(허브 포함) 단위
 *  - 썬더볼트: 맥 다음의 첫 썬더볼트 스위치(= 케이스) 단위
 *  - 디스크 이미지: 이미지마다 따로 (테스트용)
 * 로 묶는다. 정확하지 않을 수 있어 화면에서 관리자가 고칠 수 있다.
 */

export type ConnectionKind = 'usb' | 'thunderbolt' | 'internal' | 'image' | 'other'

export interface DiskConnection {
  key: string
  label: string
  kind: ConnectionKind
}

interface Node {
  indent: number
  name: string
  cls: string
  id: string
}

const NODE_RE = /^([ |]*)\+-o (.+?)  <class ([^,>]+)(?:, id (0x[0-9a-f]+))?/i
const PROP_RE = /^[ |]*"([^"]+)" = (.*)$/

/** ioreg -t 출력 → 디스크 id → 상위 장치 경로 (Root 부터 IOMedia 까지) */
export function parseIoregChains(text: string): Map<string, Node[]> {
  const out = new Map<string, Node[]>()
  let stack: Node[] = []
  let current: Node | null = null
  let props: Record<string, string> = {}
  const flush = () => {
    if (current && current.cls === 'IOMedia' && props['Whole'] === 'Yes') {
      const m = props['BSD Name']?.match(/^"(disk\d+)"$/)
      if (m && !out.has(m[1])) out.set(m[1], [...stack])
    }
    props = {}
  }
  for (const line of text.split('\n')) {
    const n = line.match(NODE_RE)
    if (n) {
      flush()
      const node: Node = { indent: n[1].length, name: n[2].trim(), cls: n[3].trim(), id: n[4] ?? n[2] }
      while (stack.length && stack[stack.length - 1].indent >= node.indent) stack.pop()
      stack.push(node)
      current = node
      continue
    }
    const p = line.match(PROP_RE)
    if (p && current) props[p[1]] = p[2].trim()
  }
  flush()
  return out
}

const cleanName = (s: string) => s.replace(/@[0-9a-f,]+$/i, '').trim()

/** 상위 장치 경로 → 연결 */
export function connectionOf(diskId: string, chain: Node[]): DiskConnection {
  if (chain.some((n) => /IOHDIX|AppleDiskImage/i.test(n.cls))) return { key: `img:${diskId}`, label: `디스크 이미지 (${diskId})`, kind: 'image' }
  const usb = chain.find((n) => n.cls === 'IOUSBHostDevice' || /^AppleUSB\w*Device$/.test(n.cls) || n.cls === 'IOUSBDevice')
  if (usb) return { key: `usb:${usb.id}`, label: cleanName(usb.name) || 'USB 장치', kind: 'usb' }
  const tb = chain.filter((n) => /ThunderboltSwitch/i.test(n.cls))
  if (tb.length >= 2) return { key: `tb:${tb[1].id}`, label: '썬더볼트 장치', kind: 'thunderbolt' }
  if (chain.some((n) => /AppleANS|IOEmbeddedNVMe|AppleAHCI.*Internal/i.test(n.cls))) return { key: 'internal', label: '맥 내장', kind: 'internal' }
  if (tb.length === 1) return { key: `tb:${tb[0].id}`, label: '썬더볼트 장치', kind: 'thunderbolt' }
  const ctrl = [...chain].reverse().find((n) => /Controller|AHCI|NVMe/i.test(n.cls))
  return { key: `other:${ctrl?.id ?? diskId}`, label: ctrl ? cleanName(ctrl.name) : '알 수 없는 연결', kind: 'other' }
}

/** 이름이 같은 연결(같은 모델 케이스 2대 등)에 번호를 붙인다 */
function numberLabels(map: Map<string, DiskConnection>) {
  const byLabel = new Map<string, string[]>()
  for (const c of map.values()) {
    const keys = byLabel.get(c.label) ?? []
    if (!keys.includes(c.key)) keys.push(c.key)
    byLabel.set(c.label, keys)
  }
  for (const [label, keys] of byLabel) {
    if (keys.length < 2 || label.startsWith('디스크 이미지')) continue
    keys.sort()
    for (const c of map.values()) if (c.label === label) c.label = `${label} #${keys.indexOf(c.key) + 1}`
  }
}

let cache: { at: number; map: Map<string, DiskConnection> } | null = null

/** 연결된 모든 디스크의 연결 정보 (10초 캐시) */
export async function diskConnections(fresh = false): Promise<Map<string, DiskConnection>> {
  if (!fresh && cache && Date.now() - cache.at < 10_000) return cache.map
  const map = new Map<string, DiskConnection>()
  const r = await run('/usr/sbin/ioreg', ['-p', 'IOService', '-w0', '-r', '-t', '-c', 'IOMedia', '-d', '1', '-l'], { timeoutMs: 20_000 }).catch(() => null)
  if (r && r.code === 0) {
    for (const [id, chain] of parseIoregChains(r.stdout.toString())) map.set(id, connectionOf(id, chain))
    numberLabels(map)
  }
  cache = { at: Date.now(), map }
  return map
}
