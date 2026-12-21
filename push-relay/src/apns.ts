/**
 * APNs 직접 발송 (HTTP/2, 토큰 인증).
 * JWT(ES256, .p8)는 50분 캐시한다. 애플은 20분~60분 사이에 새로 만들기를 권하고, 너무 자주 바꾸면 TooManyProviderTokenUpdates 를 준다.
 * 토큰·암호문은 로그에 남기지 않는다.
 */
import { importEs256, signJwt } from './jwt.ts'
import type { RelayEnv, RelayMessage, SendResult } from './types.ts'

const JWT_TTL = 50 * 60_000

let jwtCache: { cacheKey: string; jwt: string; at: number } | null = null
let keyCache: { pem: string; key: CryptoKey } | null = null

export function resetApnsCache() {
  jwtCache = null
  keyCache = null
}

async function providerToken(env: RelayEnv, nowMs: number): Promise<string> {
  const pem = env.APNS_KEY_P8!
  const cacheKey = `${env.APNS_KEY_ID}|${env.APNS_TEAM_ID}`
  if (jwtCache && jwtCache.cacheKey === cacheKey && nowMs - jwtCache.at < JWT_TTL) return jwtCache.jwt
  if (keyCache?.pem !== pem) keyCache = { pem, key: await importEs256(pem) }
  const jwt = await signJwt('ES256', keyCache.key, { kid: env.APNS_KEY_ID }, { iss: env.APNS_TEAM_ID, iat: Math.floor(nowMs / 1000) })
  jwtCache = { cacheKey, jwt, at: nowMs }
  return jwt
}

export function apnsUrl(env: RelayEnv, m: RelayMessage): string {
  const sandbox = m.env === 'sandbox'
  const base = env.TEST_UPSTREAM
    ? `${env.TEST_UPSTREAM.replace(/\/$/, '')}/apns/${sandbox ? 'sandbox' : 'production'}`
    : sandbox
      ? 'https://api.sandbox.push.apple.com'
      : 'https://api.push.apple.com'
  return `${base}/3/device/${encodeURIComponent(m.token)}`
}

export async function sendApns(env: RelayEnv, m: RelayMessage, nowMs = Date.now()): Promise<SendResult> {
  if (!env.APNS_KEY_P8 || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) return { status: 'error', error: 'apns_not_configured' }
  const aps: Record<string, unknown> = { alert: { title: 'NASlack', body: '새 알림이 있습니다' }, 'mutable-content': 1, sound: 'default' }
  if (typeof m.badge === 'number') aps.badge = m.badge
  const body = JSON.stringify({ aps, ct: m.ct })

  for (let attempt = 0; attempt < 2; attempt++) {
    const headers: Record<string, string> = {
      authorization: `bearer ${await providerToken(env, nowMs)}`,
      'apns-topic': env.APNS_TOPIC,
      'apns-push-type': 'alert',
      'apns-priority': m.priority === 'normal' ? '5' : '10',
      'content-type': 'application/json',
    }
    // apns-collapse-id 는 64바이트까지
    if (m.collapse) headers['apns-collapse-id'] = m.collapse.slice(0, 64)
    let res: Response
    try {
      res = await fetch(apnsUrl(env, m), { method: 'POST', headers, body })
    } catch (e) {
      return { status: 'error', error: `apns fetch: ${String((e as Error)?.message ?? e).slice(0, 120)}` }
    }
    if (res.status === 200) {
      await res.body?.cancel()
      return { status: 'ok' }
    }
    let reason = ''
    try {
      reason = String(((await res.json()) as { reason?: string }).reason ?? '')
    } catch {
      // 본문이 없거나 JSON 이 아님
    }
    if (res.status === 410) return { status: 'unregistered' }
    if (res.status === 400 && (reason === 'BadDeviceToken' || reason === 'Unregistered')) return { status: 'unregistered' }
    // 서명 토큰이 만료/무효 → 새로 만들어 한 번 더
    if (res.status === 403 && (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken') && attempt === 0) {
      jwtCache = null
      continue
    }
    return { status: 'error', error: `apns ${res.status}${reason ? ` ${reason}` : ''}` }
  }
  return { status: 'error', error: 'apns auth' }
}
