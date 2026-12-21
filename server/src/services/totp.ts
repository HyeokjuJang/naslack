import crypto from 'node:crypto'
import { q } from '../db'
import { now, randomToken, sha256 } from '../lib/util'

/** RFC 6238 TOTP (30초, 6자리, SHA-1) — Google Authenticator·1Password·Authy 와 호환 */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Encode(buf: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const b of buf) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '')
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c)
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export const newTotpSecret = () => base32Encode(crypto.randomBytes(20))

export function totp(secret: string, step = Math.floor(Date.now() / 30_000)): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const o = h[h.length - 1] & 15
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]
  return String(n % 1_000_000).padStart(6, '0')
}

/** 시계 오차를 감안해 앞뒤 30초까지 받는다 */
export function verifyTotp(secret: string, code: string, now = Date.now()): boolean {
  const c = code.replace(/\s/g, '')
  if (!/^\d{6}$/.test(c)) return false
  const step = Math.floor(now / 30_000)
  return [-1, 0, 1].some((d) => crypto.timingSafeEqual(Buffer.from(totp(secret, step + d)), Buffer.from(c)))
}

export function otpauthUrl(secret: string, account: string, issuer: string) {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`
}

/** 백업 코드 10개 (xxxx-xxxx). 해시만 저장한다 */
export function newBackupCodes(): string[] {
  return Array.from({ length: 10 }, () => {
    const s = base32Encode(crypto.randomBytes(5)).toLowerCase().slice(0, 8)
    return `${s.slice(0, 4)}-${s.slice(4)}`
  })
}
export const hashBackup = (code: string) => crypto.createHash('sha256').update(code.toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex')

/** 비밀번호를 맞힌 뒤 2단계 코드를 기다리는 토큰 (5분) */
export function createLoginChallenge(userId: string) {
  const token = randomToken(24)
  q.run('DELETE FROM login_challenges WHERE expires_at<?', [now()])
  q.run('INSERT INTO login_challenges(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)', [sha256(token), userId, now(), now() + 5 * 60_000])
  return token
}
