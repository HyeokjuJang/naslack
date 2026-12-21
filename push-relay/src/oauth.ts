/**
 * Google 서비스 계정 → OAuth 접근 토큰 (JWT RS256 → oauth2.googleapis.com/token). 50분 캐시 (토큰 수명 60분).
 * FCM(firebase.messaging) 과 Google Play 구독 확인(androidpublisher) 이 같이 쓴다. 범위(scope)·계정별로 따로 캐시한다.
 */
import { importRs256, signJwt } from './jwt.ts'

const TOKEN_TTL = 50 * 60_000
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'

export interface ServiceAccount {
  project_id: string
  client_email: string
  private_key: string
  token_uri?: string
}

const saCache = new Map<string, { sa: ServiceAccount; key: CryptoKey }>()
const tokenCache = new Map<string, { token: string; at: number }>()
// 같은 순간에 여러 요청이 토큰을 기다리면 한 번만 받아 온다
const inflight = new Map<string, Promise<string>>()

export function resetOAuthCache() {
  saCache.clear()
  tokenCache.clear()
  inflight.clear()
}

export async function serviceAccount(raw: string) {
  let c = saCache.get(raw)
  if (!c) {
    const sa = JSON.parse(raw) as ServiceAccount
    if (!sa.project_id || !sa.client_email || !sa.private_key) throw new Error('서비스 계정 JSON 에 project_id/client_email/private_key 가 없습니다')
    c = { sa, key: await importRs256(sa.private_key) }
    saCache.clear()
    saCache.set(raw, c)
  }
  return c
}

/** @param upstream 테스트 전용: 토큰 요청을 {upstream}/oauth/token 으로 보낸다 (aud 는 그대로) */
export async function googleAccessToken(raw: string, scope: string, nowMs: number, upstream?: string): Promise<string> {
  const { sa, key } = await serviceAccount(raw)
  const ck = `${sa.client_email}|${scope}`
  const c = tokenCache.get(ck)
  if (c && nowMs - c.at < TOKEN_TTL) return c.token
  const running = inflight.get(ck)
  if (running) return running
  const p = (async () => {
    const aud = sa.token_uri || GOOGLE_TOKEN_URL
    const iat = Math.floor(nowMs / 1000)
    const assertion = await signJwt('RS256', key, {}, { iss: sa.client_email, scope, aud, iat, exp: iat + 3600 })
    const res = await fetch(upstream ? `${upstream}/oauth/token` : aud, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    })
    if (!res.ok) throw new Error(`oauth ${res.status}`)
    const j = (await res.json()) as { access_token?: string }
    if (!j.access_token) throw new Error('oauth: access_token 없음')
    tokenCache.set(ck, { token: j.access_token, at: nowMs })
    return j.access_token
  })().finally(() => inflight.delete(ck))
  inflight.set(ck, p)
  return p
}

/** 접근 토큰이 무효(401)일 때 다시 받게 한다 */
export function forgetAccessToken(raw: string, scope: string) {
  const c = saCache.get(raw)
  if (c) tokenCache.delete(`${c.sa.client_email}|${scope}`)
}
