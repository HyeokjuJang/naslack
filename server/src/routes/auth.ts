import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { q, insert, update } from '../db'
import {
  audit,
  createSession,
  destroySession,
  isAdmin,
  requireAdmin,
  requireUser,
  SESSION_COOKIE,
  setSessionCookie,
  SYSTEM_USER_ID,
} from '../lib/auth'
import { badRequest, forbidden, hashPassword, HttpError, newId, notFound, now, pickColor, randomToken, verifyPassword } from '../lib/util'
import { isOnline, broadcast } from '../lib/realtime'
import { settings, updateSettings } from '../services/settings'
import { defaultChannels, ensureSystemUser, joinDefaultChannels } from '../services/chat'
import { ensureDirs, spaceRoot } from '../services/storage'
import { config } from '../config'
import { createLoginChallenge } from '../services/totp'
import { ssoReady } from '../services/sso'

export function userDTO(u: any) {
  return {
    id: u.id,
    handle: u.handle,
    name: u.name,
    email: u.email,
    role: u.role,
    title: u.title,
    department: u.department,
    phone: u.phone,
    avatarColor: u.avatar_color,
    avatarFileId: u.avatar_file_id,
    statusEmoji: u.status_emoji,
    statusText: u.status_text,
    statusExpiresAt: u.status_expires_at ?? null,
    timezone: u.timezone,
    active: !!u.active,
    managerId: u.manager_id,
    online: isOnline(u.id),
    lastSeenAt: u.last_seen_at,
    createdAt: u.created_at,
  }
}

const handleRe = /^[a-z0-9][a-z0-9._-]{1,30}$/

/** Wipes a user's sign-in methods and personal data and turns the account off. Messages stay as company records. */
export function deleteAccount(id: string) {
  const tables = [
    'sessions', 'login_challenges', 'push_subscriptions', 'push_devices', 'oauth_tokens', 'agent_connections',
    'saved_items', 'sidebar_sections', 'reminders', 'notifications', 'channel_members', 'user_group_members',
  ]
  for (const t of tables) {
    try { q.run(`DELETE FROM ${t} WHERE user_id=?`, [id]) } catch { /* table not created on this server */ }
  }
  try { q.run('DELETE FROM scheduled_messages WHERE user_id=? AND sent_at IS NULL', [id]) } catch { /* no table */ }
  q.run(
    `UPDATE users SET active=0, name=?, handle=?, email=NULL, password_hash=NULL, phone=NULL, title=NULL, department=NULL,
       avatar_file_id=NULL, status_emoji=NULL, status_text=NULL, status_expires_at=NULL, ics_token=NULL, slack_id=NULL,
       manager_id=NULL, notify_prefs=NULL, totp_secret=NULL, totp_enabled_at=NULL, totp_backup=NULL, sso_sub=NULL
     WHERE id=?`,
    ['삭제된 사용자', `deleted-${id.slice(0, 12).toLowerCase()}`, id],
  )
  q.run('UPDATE users SET manager_id=NULL WHERE manager_id=?', [id])
}

export function createUser(o: { email?: string | null; handle: string; name: string; password?: string; role?: string; title?: string; slackId?: string; active?: boolean }) {
  const handle = o.handle.toLowerCase()
  if (!handleRe.test(handle)) throw badRequest('아이디는 영문 소문자/숫자/._- 2~31자여야 합니다')
  if (q.get('SELECT 1 FROM users WHERE handle=?', [handle])) throw badRequest('이미 사용 중인 아이디입니다')
  if (o.email && q.get('SELECT 1 FROM users WHERE email=?', [o.email.toLowerCase()])) throw badRequest('이미 등록된 이메일입니다')
  const id = newId('u_')
  insert('users', {
    id,
    email: o.email?.toLowerCase() ?? null,
    handle,
    name: o.name,
    password_hash: o.password ? hashPassword(o.password) : null,
    role: o.role ?? 'member',
    title: o.title ?? null,
    avatar_color: pickColor(id),
    active: o.active === false ? 0 : 1,
    slack_id: o.slackId ?? null,
    ics_token: randomToken(18),
    created_at: now(),
  })
  ensureDirs(spaceRoot('user', id), id)
  // 개인 캘린더
  insert('calendars', { id: newId('cal_'), owner_id: id, name: '내 캘린더', color: pickColor(id + 'cal'), kind: 'personal', visibility: 'public', created_at: now() })
  if (o.role !== 'bot') joinDefaultChannels(id)
  broadcast('user.updated', userDTO(q.get('SELECT * FROM users WHERE id=?', [id])))
  return id
}

/** 로그인 전 화면에 필요한 상태. /api/auth/status 와 /api/app-info 가 같이 쓴다 */
export function authStatus() {
  const count = q.get<{ n: number }>("SELECT count(*) n FROM users WHERE role<>'bot'")!.n
  const sso = ssoReady()
  return {
    needsSetup: count === 0,
    workspaceName: settings().workspace.name,
    allowSignup: settings().workspace.allowSignup,
    sso: sso ? { label: settings().sso.buttonLabel || '회사 계정으로 로그인' } : null,
    // SSO 를 쓰고 비밀번호 로그인을 껐어도 소유자는 비상용으로 비밀번호 로그인이 된다
    passwordLogin: !sso || settings().security.passwordLogin,
  }
}

export default async function authRoutes(app: FastifyInstance) {
  app.get('/auth/status', async () => authStatus())

  app.post('/auth/setup', async (req, reply) => {
    const count = q.get<{ n: number }>("SELECT count(*) n FROM users WHERE role<>'bot'")!.n
    if (count > 0) throw forbidden('이미 설정되었습니다')
    const b = z
      .object({ workspaceName: z.string().min(1), name: z.string().min(1), handle: z.string(), email: z.string().email(), password: z.string().min(8) })
      .parse(req.body)
    ensureSystemUser()
    updateSettings({ workspace: { name: b.workspaceName } })
    const id = createUser({ email: b.email, handle: b.handle, name: b.name, password: b.password, role: 'owner' })
    defaultChannels(id)
    joinDefaultChannels(id)
    // 회사 공용 캘린더 / 휴가 캘린더 / 기본 휴가 종류
    insert('calendars', { id: 'cal_team', owner_id: null, name: '회사 일정', color: '#4f46e5', kind: 'team', visibility: 'public', created_at: now() })
    insert('calendars', { id: 'cal_leave', owner_id: null, name: '휴가/부재', color: '#10b981', kind: 'leave', visibility: 'public', created_at: now() })
    const types = [
      ['lt_annual', '연차', 1, 1, '#10b981'],
      ['lt_sick', '병가', 0, 1, '#f59e0b'],
      ['lt_family', '경조사', 0, 1, '#8b5cf6'],
      ['lt_official', '공가', 0, 1, '#0ea5e9'],
      ['lt_unpaid', '무급휴가', 0, 0, '#64748b'],
    ] as const
    types.forEach(([id, name, deducts, paid, color], i) => insert('leave_types', { id, name, deducts, paid, color, sort: i }))
    const s = createSession(id, req.headers['user-agent'])
    setSessionCookie(reply, s.token, s.maxAge)
    audit(id, 'setup')
    return { ok: true }
  })

  app.post('/auth/login', async (req, reply) => {
    const b = z.object({ login: z.string(), password: z.string() }).parse(req.body)
    const login = b.login.trim().toLowerCase()
    const u = q.get<any>('SELECT * FROM users WHERE (handle=? OR email=?) AND role<>?', [login, login, 'bot'])
    if (!u || !verifyPassword(b.password, u.password_hash)) throw new HttpError(401, '아이디 또는 비밀번호가 올바르지 않습니다')
    if (!u.active) throw new HttpError(403, '비활성화된 계정입니다')
    if (ssoReady() && !settings().security.passwordLogin && u.role !== 'owner') throw new HttpError(403, '회사 계정(통합 로그인)으로 로그인하세요')
    // 2단계 인증을 켠 사람은 코드를 한 번 더 받는다
    if (u.totp_enabled_at) return { twoFactor: true, challenge: createLoginChallenge(u.id) }
    const s = createSession(u.id, req.headers['user-agent'])
    setSessionCookie(reply, s.token, s.maxAge)
    audit(u.id, 'login')
    return { user: userDTO(u) }
  })

  app.post('/auth/logout', async (req, reply) => {
    const t = req.cookies[SESSION_COOKIE]
    if (t) destroySession(t)
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    return { ok: true }
  })

  // 초대 링크 정보 / 수락
  app.get('/auth/invite/:token', async (req) => {
    const { token } = req.params as { token: string }
    const inv = q.get<any>('SELECT * FROM invites WHERE token=?', [token])
    if (!inv || inv.used_at || inv.expires_at < now()) throw notFound('유효하지 않은 초대 링크입니다')
    // 슬랙 가져오기로 만들어진 (비밀번호 없는) 계정과 연결
    const claim = inv.email ? q.get<any>('SELECT id, name, handle FROM users WHERE email=? AND password_hash IS NULL', [inv.email]) : null
    return { email: inv.email, role: inv.role, workspaceName: settings().workspace.name, claim }
  })

  app.post('/auth/invite/:token', async (req, reply) => {
    const { token } = req.params as { token: string }
    const inv = q.get<any>('SELECT * FROM invites WHERE token=?', [token])
    if (!inv || inv.used_at || inv.expires_at < now()) throw notFound('유효하지 않은 초대 링크입니다')
    const b = z.object({ name: z.string().min(1), handle: z.string(), email: z.string().email().optional(), password: z.string().min(8) }).parse(req.body)
    const email = inv.email ?? b.email ?? null
    let id: string
    const claim = email ? q.get<any>('SELECT id FROM users WHERE email=? AND password_hash IS NULL', [email]) : null
    if (claim) {
      id = claim.id
      update('users', { id }, { name: b.name, password_hash: hashPassword(b.password), active: 1 })
    } else {
      id = createUser({ email, handle: b.handle, name: b.name, password: b.password, role: inv.role })
    }
    q.run('UPDATE invites SET used_at=?, used_by=? WHERE token=?', [now(), id, token])
    const s = createSession(id, req.headers['user-agent'])
    setSessionCookie(reply, s.token, s.maxAge)
    return { ok: true }
  })

  app.get('/auth/me', { preHandler: requireUser }, async (req) => {
    const u = q.get<any>('SELECT * FROM users WHERE id=?', [req.user.id])
    // 회사가 2단계 인증을 요구하는데 아직 안 켠 사람 (통합 로그인 사용자는 IdP 가 처리하므로 제외)
    const needs2faSetup = settings().security.require2fa && !u.totp_enabled_at && !u.sso_sub
    return { user: userDTO(u), workspace: settings().workspace, labs: settings().labs, publicUrl: config.publicUrl, needs2faSetup }
  })

  // ───────── 사용자 ─────────
  app.get('/users', { preHandler: requireUser }, async () => {
    return q.all("SELECT * FROM users WHERE role NOT IN ('bot','visitor') OR id=? ORDER BY name", [SYSTEM_USER_ID]).map(userDTO)
  })

  app.patch('/users/me', { preHandler: requireUser }, async (req) => {
    const b = z
      .object({
        name: z.string().min(1).optional(),
        title: z.string().nullable().optional(),
        department: z.string().nullable().optional(),
        phone: z.string().nullable().optional(),
        statusEmoji: z.string().nullable().optional(),
        statusText: z.string().nullable().optional(),
        statusExpiresAt: z.number().nullable().optional(),
        timezone: z.string().optional(),
        avatarFileId: z.string().nullable().optional(),
      })
      .parse(req.body)
    update(
      'users',
      { id: req.user.id },
      {
        name: b.name,
        title: b.title,
        department: b.department,
        phone: b.phone,
        status_emoji: b.statusEmoji,
        status_text: b.statusText,
        status_expires_at: b.statusExpiresAt,
        timezone: b.timezone,
        avatar_file_id: b.avatarFileId,
      },
    )
    const u = userDTO(q.get('SELECT * FROM users WHERE id=?', [req.user.id]))
    broadcast('user.updated', u)
    return u
  })

  app.post('/users/me/password', { preHandler: requireUser }, async (req) => {
    const b = z.object({ current: z.string(), next: z.string().min(8) }).parse(req.body)
    const u = q.get<any>('SELECT password_hash FROM users WHERE id=?', [req.user.id])
    if (!verifyPassword(b.current, u.password_hash)) throw badRequest('현재 비밀번호가 올바르지 않습니다')
    update('users', { id: req.user.id }, { password_hash: hashPassword(b.next) })
    return { ok: true }
  })

  // 내 계정 삭제 (앱스토어 · 플레이 요구사항). 로그인 수단과 개인정보를 지우고 계정을 끈다.
  // 채널에 보낸 메시지 · 파일은 회사 기록으로 남고 "삭제된 사용자"로 표시된다.
  app.post('/users/me/delete', { preHandler: requireUser }, async (req, reply) => {
    const b = z.object({ password: z.string().optional() }).parse(req.body ?? {})
    const me = q.get<any>('SELECT * FROM users WHERE id=?', [req.user.id])
    if (!me) throw notFound()
    if (me.role === 'owner') throw forbidden('소유자 계정은 삭제할 수 없습니다. 다른 관리자에게 소유자를 넘긴 뒤 삭제해 주세요.')
    if (me.password_hash && !verifyPassword(b.password ?? '', me.password_hash)) throw badRequest('비밀번호가 올바르지 않습니다')
    deleteAccount(me.id)
    audit(me.id, 'user.self_delete', me.id)
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    broadcast('user.updated', userDTO(q.get('SELECT * FROM users WHERE id=?', [me.id])))
    return { ok: true }
  })

  // ───────── 관리자: 사용자/초대 ─────────
  app.post('/admin/users', { preHandler: requireAdmin }, async (req) => {
    const b = z
      .object({ name: z.string().min(1), handle: z.string(), email: z.string().email().optional(), password: z.string().min(8), role: z.enum(['admin', 'member', 'guest']).default('member'), title: z.string().optional() })
      .parse(req.body)
    const id = createUser(b)
    audit(req.user.id, 'user.create', id)
    return userDTO(q.get('SELECT * FROM users WHERE id=?', [id]))
  })

  app.patch('/admin/users/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = req.params as { id: string }
    const b = z
      .object({
        role: z.enum(['admin', 'member', 'guest']).optional(),
        active: z.boolean().optional(),
        password: z.string().min(8).optional(),
        name: z.string().optional(),
        title: z.string().nullable().optional(),
        department: z.string().nullable().optional(),
        managerId: z.string().nullable().optional(),
      })
      .parse(req.body)
    const target = q.get<any>('SELECT * FROM users WHERE id=?', [id])
    if (!target) throw notFound()
    if (target.role === 'owner' && req.user.role !== 'owner') throw forbidden('소유자 계정은 변경할 수 없습니다')
    update('users', { id }, {
      role: target.role === 'owner' ? undefined : b.role,
      active: b.active,
      password_hash: b.password ? hashPassword(b.password) : undefined,
      name: b.name,
      title: b.title,
      department: b.department,
      manager_id: b.managerId,
    })
    if (b.active === false) q.run('DELETE FROM sessions WHERE user_id=?', [id])
    audit(req.user.id, 'user.update', id, { ...b, password: b.password ? '***' : undefined })
    const u = userDTO(q.get('SELECT * FROM users WHERE id=?', [id]))
    broadcast('user.updated', u)
    return u
  })

  app.get('/admin/invites', { preHandler: requireAdmin }, async () =>
    q.all('SELECT * FROM invites WHERE used_at IS NULL AND expires_at>? ORDER BY created_at DESC', [now()]),
  )
  app.post('/admin/invites', { preHandler: requireAdmin }, async (req) => {
    const b = z.object({ email: z.string().email().optional(), role: z.enum(['admin', 'member', 'guest']).default('member'), days: z.number().default(7) }).parse(req.body ?? {})
    const token = randomToken(18)
    insert('invites', { token, email: b.email?.toLowerCase() ?? null, role: b.role, created_by: req.user.id, created_at: now(), expires_at: now() + b.days * 86400_000 })
    return { token, path: `/invite/${token}` }
  })
  app.delete('/admin/invites/:token', { preHandler: requireAdmin }, async (req) => {
    q.run('DELETE FROM invites WHERE token=?', [(req.params as any).token])
    return { ok: true }
  })

  app.get('/admin/audit', { preHandler: requireAdmin }, async () => q.all('SELECT * FROM audit_log ORDER BY id DESC LIMIT 300'))

  void isAdmin
}
