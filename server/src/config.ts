import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

/**
 * 사내 IP: 실제 랜·와이파이(en*)를 먼저 고른다.
 * Tailscale(utun, 100.64.0.0/10)·가상 브리지 주소를 고르면 사무실 기기가 회의·링크에 접속하지 못한다.
 */
function lanIp(): string {
  const cgnat = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./
  const cands: { name: string; address: string }[] = []
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const ni of list ?? []) if (ni.family === 'IPv4' && !ni.internal) cands.push({ name, address: ni.address })
  }
  const score = (c: { name: string; address: string }) =>
    (/^en\d/.test(c.name) ? 0 : /^(utun|tun|tap|bridge|vmnet|vnic|awdl|llw|docker)/.test(c.name) ? 2 : 1) + (cgnat.test(c.address) ? 2 : 0)
  cands.sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name, 'en', { numeric: true }))
  return cands[0]?.address ?? '127.0.0.1'
}

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')
const dataDir = path.resolve(process.env.NASLACK_DATA ?? path.join(root, 'data'))
fs.mkdirSync(dataDir, { recursive: true })

/**
 * 부팅 시점 설정 (환경변수). 런타임에 바뀌는 설정은 settings 테이블(관리자 화면)에서 관리한다.
 */
export const config = {
  root,
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '0.0.0.0',
  dataDir,
  dbPath: path.join(dataDir, 'naslack.db'),
  /** 기본 저장소 루트. 관리자 화면에서 RAID 볼륨(/Volumes/...)으로 바꿀 수 있다 (재시작 필요). */
  defaultStorageRoot: process.env.NASLACK_STORAGE ?? path.join(dataDir, 'storage'),
  webDist: path.join(root, 'web', 'dist'),
  publicUrl: process.env.PUBLIC_URL ?? '',
  rtc: {
    listenIp: process.env.RTC_LISTEN_IP ?? '0.0.0.0',
    announcedIp: process.env.RTC_ANNOUNCED_IP ?? lanIp(),
    port: Number(process.env.RTC_PORT ?? 40000),
    recordPortMin: Number(process.env.RTC_RECORD_PORT_MIN ?? 41000),
    recordPortMax: Number(process.env.RTC_RECORD_PORT_MAX ?? 41999),
  },
  /** S3 호환 API 포트 (0 이면 끔). 웹과 같은 인증서(HTTPS)를 쓴다 */
  s3Port: Number(process.env.S3_PORT ?? 9000),
  /** 외부에서 S3 API 에 접속할 주소 (예: https://s3.company.com). 비우면 PUBLIC_URL 의 호스트 + S3 포트 */
  s3PublicUrl: process.env.S3_PUBLIC_URL ?? '',
  /** 앱 푸시 중계 서버 (push-relay/, Cloudflare Worker). 관리자 설정 push.relayUrl 로 바꿀 수 있다 */
  pushRelayUrl: 'https://naslack-push.entaline.workers.dev',
  isMac: process.platform === 'darwin',
  lanIp: lanIp(),
}
