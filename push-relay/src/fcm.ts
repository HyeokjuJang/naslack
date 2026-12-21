/**
 * FCM HTTP v1 발송 (Android). 데이터 전용 메시지만 보낸다 — 앱이 직접 풀어서 표시한다.
 * OAuth 접근 토큰은 oauth.ts (50분 캐시).
 * 토큰·암호문은 로그에 남기지 않는다.
 */
import { forgetAccessToken, googleAccessToken, resetOAuthCache, serviceAccount } from './oauth.ts'
import type { RelayEnv, RelayMessage, SendResult } from './types.ts'

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'

export function resetFcmCache() {
  resetOAuthCache()
}

const upstream = (env: RelayEnv) => env.TEST_UPSTREAM?.replace(/\/$/, '')

const accessToken = (env: RelayEnv, nowMs: number) => googleAccessToken(env.FCM_SERVICE_ACCOUNT!, SCOPE, nowMs, upstream(env))

interface FcmError {
  error?: { code?: number; status?: string; message?: string; details?: { '@type'?: string; errorCode?: string; fieldViolations?: { field?: string }[] }[] }
}

/** 404 / UNREGISTERED / 토큰 때문에 생긴 INVALID_ARGUMENT → 지워야 할 기기 */
export function fcmUnregistered(status: number, e: FcmError): boolean {
  if (status === 404) return true
  const err = e.error
  if (!err) return false
  const details = err.details ?? []
  if (details.some((d) => d.errorCode === 'UNREGISTERED')) return true
  if (err.status === 'NOT_FOUND') return true
  if (err.status === 'INVALID_ARGUMENT' || details.some((d) => d.errorCode === 'INVALID_ARGUMENT')) {
    const tokenField = details.some((d) => d.fieldViolations?.some((f) => f.field === 'message.token'))
    return tokenField || /registration token/i.test(err.message ?? '')
  }
  return false
}

export async function sendFcm(env: RelayEnv, m: RelayMessage, nowMs = Date.now()): Promise<SendResult> {
  if (!env.FCM_SERVICE_ACCOUNT) return { status: 'error', error: 'fcm_not_configured' }
  let projectId: string
  try {
    projectId = (await serviceAccount(env.FCM_SERVICE_ACCOUNT)).sa.project_id
  } catch (e) {
    return { status: 'error', error: `fcm config: ${String((e as Error)?.message ?? e).slice(0, 120)}` }
  }
  const android: Record<string, unknown> = { priority: m.priority === 'normal' ? 'NORMAL' : 'HIGH', ttl: '86400s' }
  if (m.collapse) android.collapse_key = m.collapse
  const body = JSON.stringify({ message: { token: m.token, data: { ct: m.ct, v: '1' }, android } })
  const url = `${upstream(env) ? `${upstream(env)}/fcm` : 'https://fcm.googleapis.com'}/v1/projects/${encodeURIComponent(projectId)}/messages:send`

  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response
    try {
      const token = await accessToken(env, nowMs)
      res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body })
    } catch (e) {
      return { status: 'error', error: `fcm: ${String((e as Error)?.message ?? e).slice(0, 120)}` }
    }
    if (res.ok) {
      await res.body?.cancel()
      return { status: 'ok' }
    }
    let e: FcmError = {}
    try {
      e = (await res.json()) as FcmError
    } catch {
      // 본문이 JSON 이 아님
    }
    if (fcmUnregistered(res.status, e)) return { status: 'unregistered' }
    // 접근 토큰이 무효 → 새로 받아 한 번 더
    if (res.status === 401 && attempt === 0) {
      forgetAccessToken(env.FCM_SERVICE_ACCOUNT, SCOPE)
      continue
    }
    return { status: 'error', error: `fcm ${res.status}${e.error?.status ? ` ${e.error.status}` : ''}` }
  }
  return { status: 'error', error: 'fcm auth' }
}
