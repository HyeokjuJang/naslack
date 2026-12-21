/** JWT 서명 (WebCrypto). APNs 는 ES256 (.p8), FCM OAuth 는 RS256 (서비스 계정 private_key) */

const enc = new TextEncoder()

export function b64urlBytes(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let s = ''
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i])
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export const b64urlJson = (v: unknown) => b64urlBytes(enc.encode(JSON.stringify(v)))

/** PEM (-----BEGIN PRIVATE KEY-----) → PKCS8 DER. 줄바꿈이 \n 문자로 들어온 값도 받는다 */
export function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/\\n/g, '\n')
    .replace(/-----(BEGIN|END)[^-]*-----/g, '')
    .replace(/\s+/g, '')
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
}

export const importEs256 = (pem: string) => crypto.subtle.importKey('pkcs8', pemToDer(pem), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
export const importRs256 = (pem: string) => crypto.subtle.importKey('pkcs8', pemToDer(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])

/** WebCrypto 의 ECDSA 서명은 이미 JWS 가 요구하는 r‖s (64바이트) 형식이다 */
export async function signJwt(alg: 'ES256' | 'RS256', key: CryptoKey, header: Record<string, unknown>, claims: Record<string, unknown>): Promise<string> {
  const input = `${b64urlJson({ alg, typ: 'JWT', ...header })}.${b64urlJson(claims)}`
  const algo = alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' }
  const sig = await crypto.subtle.sign(algo, key, enc.encode(input))
  return `${input}.${b64urlBytes(sig)}`
}
