import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { config } from '../config'
import { q, parseJSON, update } from '../db'
import { audit, createSession, requireAdmin, requireUser, setSessionCookie } from '../lib/auth'
import { badRequest, forbidden, HttpError, now, sha256, verifyPassword } from '../lib/util'
import { decryptSecret, encryptSecret } from '../services/apiKeys'
import { hashBackup, newBackupCodes, newTotpSecret, otpauthUrl, verifyTotp } from '../services/totp'
import { discovery, domainAllowed, finishLogin, ssoReady, startLogin } from '../services/sso'
import { settings } from '../services/settings'
import { createUser, userDTO } from './auth'


/** 2단계 코드 확인: TOTP 또는 백업 코드 (백업 코드는 한 번 쓰면 지운다) */
function checkSecondFactor(u: { id: string; totp_secret: string | null; totp_backup: string | null }, code: string) {
  const c = code.trim()
  if (u.totp_secret && /^\d{6}$/.test(c.replace(/\s/g, '')) && verifyTotp(decryptSecret(u.totp_secret), c)) return 'totp'
  const backups = parseJSON<string[]>(u.totp_backup, [])
  const h = hashBackup(c)
  if (backups.includes(h)) {
    q.run('UPDATE users SET totp_backup=? WHERE id=?', [JSON.stringify(backups.filter((x) => x !== h)), u.id])
    return 'backup'
  }
  return null
}

const redirectUri = (req: FastifyRequest) => `${(config.publicUrl || `${req.protocol}://${req.headers.host}`).replace(/\/+$/, '')}/api/auth/sso/callback`

function makeHandle(email: string | null, name: string | null) {
  const base =
    (email?.split('@')[0] ?? name ?? 'user')
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 24) || 'user'
  let h = base.length >= 2 ? base : `${base}user`
  for (let i = 2; q.get('SELECT 1 FROM users WHERE handle=?', [h]); i++) h = `${base}${i}`
  return h
}

export default async function securityRoutes(app: FastifyInstance) {
  // ───────── 2단계 인증: 로그인 두 번째 단계 ─────────
  app.post('/auth/login/2fa', async (req, reply) => {
    const b = z.object({ challenge: z.string(), code: z.string().min(6).max(20) }).parse(req.body)
    const ch = q.get<{ user_id: string; expires_at: number; attempts: number }>('SELECT * FROM login_challenges WHERE token_hash=?', [sha256(b.challenge)])
    if (!ch || ch.expires_at < now()) throw new HttpError(401, '로그인 시간이 지났습니다. 처음부터 다시 로그인하세요')
    if (ch.attempts >= 5) {
      q.run('DELETE FROM login_challenges WHERE token_hash=?', [sha256(b.challenge)])
      throw new HttpError(429, '시도 횟수를 넘었습니다. 처음부터 다시 로그인하세요')
    }
    const u = q.get<any>('SELECT * FROM users WHERE id=?', [ch.user_id])
    const used = u && u.active ? checkSecondFactor(u, b.code) : null
    if (!used) {
      q.run('UPDATE login_challenges SET attempts=attempts+1 WHERE token_hash=?', [sha256(b.challenge)])
      throw new HttpError(401, '코드가 올바르지 않습니다')
    }
    q.run('DELETE FROM login_challenges WHERE token_hash=?', [sha256(b.challenge)])
    const s = createSession(u.id, req.headers['user-agent'])
    setSessionCookie(reply, s.token, s.maxAge)
    audit(u.id, 'login', undefined, { method: used === 'backup' ? 'password+backup' : 'password+totp' })
    return { user: userDTO(u), backupLeft: parseJSON<string[]>(q.get<any>('SELECT totp_backup FROM users WHERE id=?', [u.id])?.totp_backup, []).length }
  })

  // ───────── 2단계 인증: 내 설정 ─────────
  app.get('/auth/2fa', { preHandler: requireUser }, async (req) => {
    const u = q.get<any>('SELECT totp_enabled_at, totp_backup FROM users WHERE id=?', [req.user.id])
    return { enabled: !!u?.totp_enabled_at, enabledAt: u?.totp_enabled_at ?? null, backupLeft: parseJSON<string[]>(u?.totp_backup, []).length, required: settings().security.require2fa }
  })

  app.post('/auth/2fa/setup', { preHandler: requireUser }, async (req) => {
    const u = q.get<any>('SELECT totp_enabled_at, email, handle FROM users WHERE id=?', [req.user.id])
    if (u.totp_enabled_at) throw badRequest('이미 켜져 있습니다. 끈 뒤 다시 설정하세요')
    const secret = newTotpSecret()
    q.run('UPDATE users SET totp_secret=? WHERE id=?', [encryptSecret(secret), req.user.id])
    return { secret, otpauth: otpauthUrl(secret, u.email ?? u.handle, settings().workspace.name || 'NASlack') }
  })

  app.post('/auth/2fa/enable', { preHandler: requireUser }, async (req) => {
    const b = z.object({ code: z.string() }).parse(req.body)
    const u = q.get<any>('SELECT totp_secret, totp_enabled_at FROM users WHERE id=?', [req.user.id])
    if (!u?.totp_secret) throw badRequest('먼저 설정을 시작하세요')
    if (u.totp_enabled_at) throw badRequest('이미 켜져 있습니다')
    if (!verifyTotp(decryptSecret(u.totp_secret), b.code)) throw badRequest('코드가 맞지 않습니다. 휴대폰 시계가 맞는지 확인하세요')
    const codes = newBackupCodes()
    q.run('UPDATE users SET totp_enabled_at=?, totp_backup=? WHERE id=?', [now(), JSON.stringify(codes.map(hashBackup)), req.user.id])
    audit(req.user.id, '2fa.enable')
    return { backupCodes: codes }
  })

  app.post('/auth/2fa/backup-codes', { preHandler: requireUser }, async (req) => {
    const b = z.object({ code: z.string() }).parse(req.body)
    const u = q.get<any>('SELECT id, totp_secret, totp_backup, totp_enabled_at FROM users WHERE id=?', [req.user.id])
    if (!u?.totp_enabled_at) throw badRequest('2단계 인증이 꺼져 있습니다')
    if (!checkSecondFactor(u, b.code)) throw badRequest('코드가 올바르지 않습니다')
    const codes = newBackupCodes()
    q.run('UPDATE users SET totp_backup=? WHERE id=?', [JSON.stringify(codes.map(hashBackup)), req.user.id])
    audit(req.user.id, '2fa.backup-codes')
    return { backupCodes: codes }
  })

  app.post('/auth/2fa/disable', { preHandler: requireUser }, async (req) => {
    const b = z.object({ password: z.string().optional(), code: z.string() }).parse(req.body)
    const u = q.get<any>('SELECT id, password_hash, totp_secret, totp_backup, totp_enabled_at FROM users WHERE id=?', [req.user.id])
    if (!u?.totp_enabled_at) return { ok: true }
    if (settings().security.require2fa) throw forbidden('회사 정책상 2단계 인증을 끌 수 없습니다')
    if (u.password_hash && !verifyPassword(b.password ?? '', u.password_hash)) throw badRequest('비밀번호가 올바르지 않습니다')
    if (!checkSecondFactor(u, b.code)) throw badRequest('코드가 올바르지 않습니다')
    q.run('UPDATE users SET totp_secret=NULL, totp_enabled_at=NULL, totp_backup=NULL WHERE id=?', [req.user.id])
    audit(req.user.id, '2fa.disable')
    return { ok: true }
  })

  // 관리자: 휴대폰을 잃어버린 사람의 2단계 인증 초기화
  app.post('/admin/users/:id/2fa/reset', { preHandler: requireAdmin }, async (req) => {
    const { id } = req.params as { id: string }
    q.run('UPDATE users SET totp_secret=NULL, totp_enabled_at=NULL, totp_backup=NULL WHERE id=?', [id])
    // 그 사람의 기존 로그인도 끊는다
    q.run('DELETE FROM sessions WHERE user_id=?', [id])
    audit(req.user.id, '2fa.reset', id)
    return { ok: true }
  })

  app.get('/admin/security/2fa', { preHandler: requireAdmin }, async () =>
    q
      .all<{ id: string; totp_enabled_at: number | null; sso_sub: string | null }>("SELECT id, totp_enabled_at, sso_sub FROM users WHERE role NOT IN ('bot','visitor')")
      .map((u) => ({ id: u.id, totpEnabled: !!u.totp_enabled_at, sso: !!u.sso_sub })),
  )

  // ───────── SSO (OIDC) ─────────
  const ssoFail = (reply: FastifyReply, msg: string) => reply.redirect(`/login?sso_error=${encodeURIComponent(msg)}`)

  app.get('/auth/sso/start', async (req, reply) => {
    if (!ssoReady()) return ssoFail(reply, '통합 로그인이 설정되지 않았습니다')
    const ret = String((req.query as any)?.return ?? '/')
    try {
      return reply.redirect(await startLogin(redirectUri(req), ret.startsWith('/') && !ret.startsWith('//') ? ret : '/'))
    } catch (e: any) {
      return ssoFail(reply, e.message)
    }
  })

  app.get('/auth/sso/callback', async (req, reply) => {
    const qs = req.query as { code?: string; state?: string; error?: string; error_description?: string }
    if (qs.error) return ssoFail(reply, qs.error_description ?? qs.error)
    if (!qs.code || !qs.state) return ssoFail(reply, '잘못된 응답입니다')
    try {
      const id = await finishLogin(qs.code, qs.state, redirectUri(req))
      if (id.email && !domainAllowed(id.email)) return ssoFail(reply, `${id.email.split('@')[1]} 도메인은 허용되지 않았습니다`)
      let u = q.get<any>('SELECT * FROM users WHERE sso_sub=?', [id.sub])
      if (!u && id.email && id.emailVerified) {
        u = q.get<any>("SELECT * FROM users WHERE email=? AND role NOT IN ('bot','visitor')", [id.email])
        if (u) {
          q.run('UPDATE users SET sso_sub=? WHERE id=?', [id.sub, u.id])
          audit(u.id, 'sso.link')
        }
      }
      if (!u) {
        if (!settings().sso.autoCreate) return ssoFail(reply, '등록되지 않은 계정입니다. 관리자에게 초대를 요청하세요')
        if (!id.email || !id.emailVerified) return ssoFail(reply, '확인된 이메일이 없어 계정을 만들 수 없습니다')
        const uid = createUser({ email: id.email, handle: makeHandle(id.email, id.name), name: id.name ?? id.email.split('@')[0] })
        update('users', { id: uid }, { sso_sub: id.sub })
        u = q.get<any>('SELECT * FROM users WHERE id=?', [uid])
        audit(uid, 'sso.signup')
      }
      if (!u.active) return ssoFail(reply, '비활성화된 계정입니다')
      const s = createSession(u.id, req.headers['user-agent'])
      setSessionCookie(reply, s.token, s.maxAge)
      audit(u.id, 'login', undefined, { method: 'sso' })
      return reply.redirect(id.returnTo)
    } catch (e: any) {
      req.log.warn({ err: e }, 'sso callback')
      return ssoFail(reply, e.message)
    }
  })

  app.post('/admin/sso/test', { preHandler: requireAdmin }, async (req) => {
    const b = z.object({ issuer: z.string().url() }).parse(req.body)
    const d = await discovery(b.issuer).catch((e) => {
      throw badRequest(e.message)
    })
    return { ok: true, issuer: d.issuer, authorization: d.authorization_endpoint, redirectUri: redirectUri(req) }
  })
  app.get('/admin/sso/redirect-uri', { preHandler: requireAdmin }, async (req) => ({ redirectUri: redirectUri(req) }))
}
