import crypto from 'node:crypto'
import { q } from '../db'
import { now, randomToken } from '../lib/util'
import { settings } from './settings'

/**
 * OIDC 통합 로그인 (Authorization Code + PKCE).
 * Google Workspace, Microsoft Entra ID, Keycloak, Okta, Authentik 등 OpenID Connect 를 지원하는 곳이면 된다.
 * ID 토큰 서명은 공급자의 JWKS 공개키로 직접 검증한다 (RS256/ES256/PS256).
 */
interface Discovery {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
  userinfo_endpoint?: string
}

let discoveryCache: { issuer: string; doc: Discovery; at: number } | null = null
let jwksCache: { uri: string; keys: any[]; at: number } | null = null

export async function discovery(issuerInput = settings().sso.issuer): Promise<Discovery> {
  const issuer = issuerInput.replace(/\/+$/, '')
  if (!issuer) throw new Error('SSO 발급자(issuer) 주소가 비어 있습니다')
  if (discoveryCache && discoveryCache.issuer === issuer && now() - discoveryCache.at < 3600_000) return discoveryCache.doc
  const res = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`OIDC 설정을 읽지 못했습니다 (${res.status}). issuer 주소를 확인하세요`)
  const doc = (await res.json()) as Discovery
  if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) throw new Error('OIDC 설정에 필요한 항목이 없습니다')
  discoveryCache = { issuer, doc, at: now() }
  return doc
}

async function jwks(uri: string, force = false): Promise<any[]> {
  if (!force && jwksCache && jwksCache.uri === uri && now() - jwksCache.at < 3600_000) return jwksCache.keys
  const res = await fetch(uri, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`JWKS 를 읽지 못했습니다 (${res.status})`)
  const keys = ((await res.json()) as { keys: any[] }).keys ?? []
  jwksCache = { uri, keys, at: now() }
  return keys
}

const b64url = (b: Buffer) => b.toString('base64url')

export async function startLogin(redirectUri: string, returnTo: string) {
  const s = settings().sso
  const d = await discovery()
  const state = randomToken(24)
  const nonce = randomToken(24)
  const verifier = randomToken(48)
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest())
  q.run('DELETE FROM sso_states WHERE created_at<?', [now() - 15 * 60_000])
  q.run('INSERT INTO sso_states(state,nonce,verifier,return_to,created_at) VALUES(?,?,?,?,?)', [state, nonce, verifier, returnTo, now()])
  const u = new URL(d.authorization_endpoint)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('client_id', s.clientId)
  u.searchParams.set('redirect_uri', redirectUri)
  u.searchParams.set('scope', 'openid email profile')
  u.searchParams.set('state', state)
  u.searchParams.set('nonce', nonce)
  u.searchParams.set('code_challenge', challenge)
  u.searchParams.set('code_challenge_method', 'S256')
  return u.toString()
}

function verifyJwt(token: string, keys: any[]) {
  const [h, p, sig] = token.split('.')
  if (!h || !p || !sig) throw new Error('잘못된 ID 토큰')
  const header = JSON.parse(Buffer.from(h, 'base64url').toString())
  const jwk = keys.find((k) => k.kid === header.kid) ?? (keys.length === 1 ? keys[0] : undefined)
  if (!jwk) return { ok: false as const, retry: true }
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' })
  const data = Buffer.from(`${h}.${p}`)
  const signature = Buffer.from(sig, 'base64url')
  const alg: string = header.alg
  let ok = false
  if (alg === 'RS256' || alg === 'RS384' || alg === 'RS512') ok = crypto.verify(`sha${alg.slice(2)}`, data, key, signature)
  else if (alg === 'PS256' || alg === 'PS384' || alg === 'PS512')
    ok = crypto.verify(`sha${alg.slice(2)}`, data, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }, signature)
  else if (alg === 'ES256' || alg === 'ES384' || alg === 'ES512') ok = crypto.verify(`sha${alg.slice(2)}`, data, { key, dsaEncoding: 'ieee-p1363' }, signature)
  else throw new Error(`지원하지 않는 서명 방식: ${alg}`)
  return { ok, retry: false as const, claims: JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, any> }
}

export interface SsoIdentity {
  sub: string
  email: string | null
  emailVerified: boolean
  name: string | null
  returnTo: string
}

export async function finishLogin(code: string, state: string, redirectUri: string): Promise<SsoIdentity> {
  const st = q.get<{ nonce: string; verifier: string; return_to: string | null; created_at: number }>('SELECT * FROM sso_states WHERE state=?', [state])
  q.run('DELETE FROM sso_states WHERE state=?', [state])
  if (!st || now() - st.created_at > 15 * 60_000) throw new Error('로그인 요청이 만료되었습니다. 다시 시도하세요')
  const s = settings().sso
  const d = await discovery()
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: s.clientId, code_verifier: st.verifier })
  if (s.clientSecret) body.set('client_secret', s.clientSecret)
  const res = await fetch(d.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(15_000),
  })
  const tok = (await res.json().catch(() => ({}))) as { id_token?: string; access_token?: string; error?: string; error_description?: string }
  if (!res.ok || !tok.id_token) throw new Error(`토큰 교환 실패: ${tok.error_description ?? tok.error ?? res.status}`)
  let v = verifyJwt(tok.id_token, await jwks(d.jwks_uri))
  if (v.retry) v = verifyJwt(tok.id_token, await jwks(d.jwks_uri, true)) // 키가 바뀌었을 수 있다
  if (!v.ok || !v.claims) throw new Error('ID 토큰 서명이 올바르지 않습니다')
  const c = v.claims
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud]
  if (c.iss.replace(/\/+$/, '') !== d.issuer.replace(/\/+$/, '')) throw new Error('ID 토큰 발급자가 다릅니다')
  if (!aud.includes(s.clientId)) throw new Error('ID 토큰 대상(aud)이 다릅니다')
  if (typeof c.exp !== 'number' || c.exp * 1000 < now() - 60_000) throw new Error('ID 토큰이 만료되었습니다')
  if (c.nonce !== st.nonce) throw new Error('ID 토큰 nonce 가 맞지 않습니다')
  let email: string | null = c.email ?? null
  let emailVerified = c.email_verified === true || c.email_verified === 'true'
  let name: string | null = c.name ?? null
  // ID 토큰에 이메일이 없으면 userinfo 로 보충 (Entra 등)
  if ((!email || !name) && d.userinfo_endpoint && tok.access_token) {
    const ui = await fetch(d.userinfo_endpoint, { headers: { authorization: `Bearer ${tok.access_token}` }, signal: AbortSignal.timeout(10_000) })
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}) as any)
    if (ui.sub === c.sub) {
      email ??= ui.email ?? null
      if (ui.email_verified !== undefined) emailVerified ||= ui.email_verified === true || ui.email_verified === 'true'
      name ??= ui.name ?? null
    }
  }
  // Entra 는 email_verified 를 주지 않는다: 회사 도메인 제한이 걸려 있으면 그것으로 신뢰한다
  if (email && !emailVerified && domainAllowed(email) && s.allowedDomains.trim()) emailVerified = true
  return { sub: `${d.issuer}|${c.sub}`, email: email?.toLowerCase() ?? null, emailVerified, name, returnTo: st.return_to ?? '/' }
}

export function domainAllowed(email: string) {
  const list = settings()
    .sso.allowedDomains.split(',')
    .map((x) => x.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean)
  if (!list.length) return true
  const domain = email.split('@')[1]?.toLowerCase() ?? ''
  return list.includes(domain)
}

export const ssoReady = () => {
  const s = settings().sso
  return s.enabled && !!s.issuer && !!s.clientId
}
