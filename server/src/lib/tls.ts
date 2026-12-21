import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { config } from '../config'

/**
 * HTTPS 설정. 브라우저는 보안 컨텍스트(https 또는 localhost)에서만 카메라/마이크를 허용하므로
 * 사내 LAN(http://192.168.x.x) 에서 화상회의를 쓰려면 HTTPS 가 필요하다.
 *
 *  - TLS_CERT / TLS_KEY : 인증서 파일 경로 (mkcert, Let's Encrypt, Tailscale cert 등)
 *  - HTTPS=1            : 인증서가 없으면 data/tls 에 자체 서명 인증서를 자동 생성
 */
export function tlsOptions(): { key: Buffer; cert: Buffer } | null {
  const certPath = process.env.TLS_CERT
  const keyPath = process.env.TLS_KEY
  if (certPath && keyPath) return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }
  if (process.env.HTTPS !== '1' && process.env.HTTPS !== 'true') return null
  const dir = path.join(config.dataDir, 'tls')
  const cert = path.join(dir, 'cert.pem')
  const key = path.join(dir, 'key.pem')
  if (!fs.existsSync(cert) || !fs.existsSync(key)) {
    fs.mkdirSync(dir, { recursive: true })
    const host = os.hostname().replace(/\.local$/, '')
    const san = [`DNS:localhost`, `DNS:${host}`, `DNS:${host}.local`, `IP:127.0.0.1`, `IP:${config.lanIp}`].join(',')
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '825', '-nodes',
      '-keyout', key, '-out', cert, '-subj', `/CN=${host}.local/O=NASlack`, '-addext', `subjectAltName=${san}`,
    ], { stdio: 'ignore' })
    console.log(`  자체 서명 인증서를 만들었습니다: ${cert}`)
  }
  return { cert: fs.readFileSync(cert), key: fs.readFileSync(key) }
}

/** HTTPS 사용 시 HTTP 포트로 들어온 요청을 HTTPS 로 리디렉션 */
export function startHttpRedirect(httpPort: number, httpsPort: number) {
  http
    .createServer((req, res) => {
      const host = (req.headers.host ?? 'localhost').replace(/:\d+$/, '')
      res.writeHead(301, { location: `https://${host}:${httpsPort}${req.url ?? '/'}` })
      res.end()
    })
    .listen(httpPort, config.host)
    .on('error', (e) => console.warn('HTTP 리디렉션 포트 사용 불가:', e.message))
}

/**
 * TLS_CERT/TLS_KEY 파일이 바뀌면 (Let's Encrypt·Tailscale 인증서 갱신) 서버를 재시작하지 않고 새 인증서를 쓴다.
 * 1시간마다 파일 변경 시각을 확인한다.
 */
export function watchTls(servers: unknown[]) {
  const certPath = process.env.TLS_CERT
  const keyPath = process.env.TLS_KEY
  if (!certPath || !keyPath) return
  const stamp = () => {
    try {
      return `${fs.statSync(certPath).mtimeMs}:${fs.statSync(keyPath).mtimeMs}`
    } catch {
      return ''
    }
  }
  let last = stamp()
  setInterval(() => {
    const cur = stamp()
    if (!cur || cur === last) return
    try {
      const ctx = { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }
      for (const s of servers) (s as { setSecureContext?: (c: typeof ctx) => void } | null)?.setSecureContext?.(ctx)
      last = cur
      console.log(`  인증서가 바뀌어 다시 읽었습니다: ${certPath}`)
    } catch (e: any) {
      console.error(`  새 인증서를 읽지 못했습니다 (이전 인증서 계속 사용): ${e?.message ?? e}`)
    }
  }, 3600_000).unref()
}
