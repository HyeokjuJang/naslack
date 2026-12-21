/**
 * NASlack 라이선스 검증 — Cloudflare Worker 공용 (update-server/, push-relay/ 가 같이 쓴다)
 *
 * 라이선스는 NASLACK1.<본문 base64url>.<서명 base64url> 형식이고, 발급하는 맥의 비밀키(Ed25519)로 서명한 것만 받는다.
 * Worker 런타임(WebCrypto)만 쓴다. Node 22 의 WebCrypto 에서도 돌아서 테스트에서 그대로 부를 수 있다.
 * 다른 파일을 import 하지 않는다 (wrangler 가 각 Worker 에 묶어 넣는다).
 */

export interface License {
  id: string
  licensee: string
  kind: 'personal' | 'commercial' | 'owner'
  issuedAt: number
  updatesUntil: number | null // null = 무기한
  seats?: number | null
}

export const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
export const b64url = (s: string) => b64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))

let keyCache: { raw: string; key: CryptoKey } | undefined
async function licenseKey(publicKey: string) {
  if (keyCache?.raw !== publicKey) {
    keyCache = { raw: publicKey, key: await crypto.subtle.importKey('raw', b64(publicKey), { name: 'Ed25519' }, false, ['verify']) }
  }
  return keyCache.key
}

/**
 * Authorization: Bearer <라이선스> 를 확인한다. 서명이 맞고 취소되지 않았으면 내용을, 아니면 null.
 * @param publicKey raw 32바이트 공개키 (base64) — wrangler vars 의 LICENSE_PUBLIC_KEY
 * @param revokedList 취소한 라이선스 id (쉼표로 구분) — wrangler vars 의 REVOKED
 */
export async function verifyLicense(req: Request, publicKey: string, revokedList: string | undefined): Promise<License | null> {
  const m = /^Bearer\s+(NASLACK1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+))$/.exec(req.headers.get('authorization')?.trim() ?? '')
  if (!m) return null
  let lic: License
  try {
    // 서명 길이가 틀리거나 base64 가 깨진 값은 verify/atob 가 예외를 던진다 → 올바르지 않은 라이선스로 본다
    const ok = await crypto.subtle.verify('Ed25519', await licenseKey(publicKey), b64url(m[3]), new TextEncoder().encode(`NASLACK1.${m[2]}`))
    if (!ok) return null
    lic = JSON.parse(new TextDecoder().decode(b64url(m[2])))
  } catch {
    return null
  }
  const revoked = (revokedList ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (!lic || typeof lic.id !== 'string' || !lic.id || revoked.includes(lic.id)) return null
  return lic
}
