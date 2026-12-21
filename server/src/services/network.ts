import fs from 'node:fs'
import os from 'node:os'
import { config } from '../config'
import { run } from './ffmpeg'
import { settings } from './settings'
import { smbServiceOn } from './diskUtil'

/**
 * 외부 접속(공유기 포트포워딩) 안내에 쓰는 네트워크 정보.
 *  - 맥미니가 쓰는 연결(유선/와이파이), 사내 IP, MAC 주소
 *  - 공유기 주소와 제조사 추정 (기본 관리 주소로)
 *  - 이중 공유기 / 공인 IP 미제공 여부 (traceroute 두 번째 구간이 사설 주소인지)
 *  - 모뎀 직결(맥미니 자체가 공인 IP)일 때 방화벽·파일 공유 상태
 */

export type RouterBrand = 'iptime' | 'kt' | 'lgu' | 'sk' | 'asus' | 'tplink' | 'other'

const PRIVATE_RE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.)/
export const isPrivateIp = (ip: string) => PRIVATE_RE.test(ip)

/** 공유기 기본 관리 주소로 제조사를 추정한다 (화면에서 바꿀 수 있다) */
export function guessBrand(gateway: string | null): RouterBrand {
  switch (gateway) {
    case '172.30.1.254':
      return 'kt'
    case '192.168.219.1':
      return 'lgu'
    case '192.168.45.1':
      return 'sk'
    case '192.168.50.1':
      return 'asus'
    case '192.168.0.1':
      return 'iptime'
    default:
      return 'other'
  }
}

async function out(cmd: string, args: string[], timeoutMs = 5000) {
  const r = await run(cmd, args, { timeoutMs }).catch(() => null)
  return r && r.code === 0 ? r.stdout.toString('utf8') : ''
}

const CGNAT_RE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./

/** Tailscale 주소 (utun 인터페이스의 100.64.0.0/10). 회의에 함께 알려 Tailscale 로 들어온 직원이 직접 붙게 한다 */
export function tailscaleIp(): string | null {
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (!/^(utun|tailscale)/.test(name)) continue
    for (const a of list ?? []) if (a.family === 'IPv4' && CGNAT_RE.test(a.address)) return a.address
  }
  return null
}

const TAILSCALE_BINS = ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
const CLOUDFLARED_BINS = ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']

async function tailscaleInfo() {
  const ip = tailscaleIp()
  let dnsName: string | null = null
  for (const bin of TAILSCALE_BINS) {
    const j = await out(bin, ['status', '--json'], 4000)
    if (!j) continue
    try {
      dnsName = String(JSON.parse(j)?.Self?.DNSName ?? '').replace(/\.$/, '') || null
    } catch {
      // 무시
    }
    break
  }
  return { ip, dnsName }
}

async function cloudflaredInfo() {
  const installed = CLOUDFLARED_BINS.some((b) => {
    try {
      fs.accessSync(b, fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  })
  const running = (await run('/usr/bin/pgrep', ['-x', 'cloudflared']).catch(() => null))?.code === 0
  return { installed, running }
}

/** 공인 IP (Cloudflare 의 접속 정보 주소로 확인. 계정 불필요) */
export async function detectPublicIp(): Promise<string | null> {
  try {
    const r = await fetch('https://1.1.1.1/cdn-cgi/trace', { signal: AbortSignal.timeout(5000) })
    const ip = /^ip=(.+)$/m.exec(await r.text())?.[1]?.trim()
    return ip && /^[\d.]+$/.test(ip) ? ip : null
  } catch {
    return null
  }
}

let publicIpCache: { at: number; ip: string | null } | null = null
/** 회의에 알려 줄 공인 IP: 설정값, 'auto' 면 자동 감지(10분 캐시), 비어 있으면 없음 */
export async function meetingPublicIp(): Promise<string | null> {
  const v = (process.env.RTC_PUBLIC_IP || settings().network.publicIp || '').trim()
  if (!v) return null
  if (v !== 'auto') return v
  if (publicIpCache && Date.now() - publicIpCache.at < 10 * 60_000) return publicIpCache.ip
  const ip = await detectPublicIp()
  publicIpCache = { at: Date.now(), ip }
  return ip
}

export async function networkInfo() {
  const route = await out('/sbin/route', ['-n', 'get', 'default'])
  const ifName = /interface:\s*(\S+)/.exec(route)?.[1] ?? null
  const gateway = /gateway:\s*(\S+)/.exec(route)?.[1] ?? null
  const addrs = ifName ? (os.networkInterfaces()[ifName] ?? []) : []
  const v4 = addrs.find((a) => a.family === 'IPv4')
  const ip = v4?.address ?? config.lanIp
  const mac = v4?.mac && v4.mac !== '00:00:00:00:00:00' ? v4.mac : null
  // en0 → "Ethernet" / "Wi-Fi"
  const ports = await out('/usr/sbin/networksetup', ['-listallhardwareports'])
  let kind: 'ethernet' | 'wifi' | 'other' = 'other'
  for (const block of ports.split(/\n\s*\n/)) {
    if (!new RegExp(`Device:\\s*${ifName}\\b`).test(block)) continue
    const name = /Hardware Port:\s*(.+)/.exec(block)?.[1] ?? ''
    kind = /Wi-?Fi|AirPort/i.test(name) ? 'wifi' : /Ethernet|LAN|USB.*LAN|Thunderbolt Ethernet/i.test(name) ? 'ethernet' : 'other'
  }
  // 공유기 MAC (참고용)
  const arp = gateway ? await out('/usr/sbin/arp', ['-n', gateway]) : ''
  const gatewayMac = /at\s+([0-9a-f:]{11,17})/i.exec(arp)?.[1] ?? null
  // 인터넷까지 처음 몇 구간: 두 번째 구간도 사설 주소면 공유기가 두 대이거나 회선이 공인 IP 를 주지 않는다
  const tr = await out('/usr/sbin/traceroute', ['-n', '-m', '3', '-q', '1', '-w', '1', '1.1.1.1'], 8000)
  const hops = [...tr.matchAll(/^\s*\d+\s+(\d+\.\d+\.\d+\.\d+)/gm)].map((m) => m[1])
  const selfPublic = !isPrivateIp(ip)
  const doubleNat = !selfPublic && hops.length >= 2 && isPrivateIp(hops[1])
  // 모뎀 직결이면 맥의 방화벽과 파일 공유(SMB)가 인터넷에 바로 노출된다
  const fw = await out('/usr/libexec/ApplicationFirewall/socketfilterfw', ['--getglobalstate'])
  const firewall = /enabled|State = [12]/i.test(fw) ? true : /disabled|State = 0/i.test(fw) ? false : null
  const httpsOn = !!process.env.TLS_CERT || process.env.HTTPS === '1' || process.env.HTTPS === 'true'
  const pub = (process.env.RTC_PUBLIC_IP || settings().network.publicIp || '').trim()
  const [tailscale, cloudflared] = await Promise.all([tailscaleInfo(), cloudflaredInfo()])
  return {
    mode: settings().network.mode,
    tailscale,
    cloudflared,
    iface: { name: ifName, kind, ip, mac },
    gateway: { ip: gateway, mac: gatewayMac, brand: guessBrand(gateway) },
    hops,
    selfPublic,
    doubleNat,
    firewall,
    smbOn: await smbServiceOn().catch(() => null),
    https: httpsOn,
    ports: {
      web: httpsOn ? Number(process.env.HTTPS_PORT ?? 8443) : config.port,
      http: config.port,
      rtc: config.rtc.port,
      rtcLan: pub ? config.rtc.port + 1 : null,
      rtcTailscale: tailscale.ip ? config.rtc.port + 2 : null,
      s3: config.s3Port || null,
    },
    publicIpSetting: process.env.RTC_PUBLIC_IP ? `${process.env.RTC_PUBLIC_IP} (환경 변수)` : settings().network.publicIp,
    meetingPublicIp: await meetingPublicIp(),
  }
}
