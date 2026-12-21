import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { insert, q, update } from '../db'
import { isAdmin, requireUser } from '../lib/auth'
import { badRequest, forbidden, newId, notFound, now } from '../lib/util'
import { broadcast, sendToUser } from '../lib/realtime'
import { getMessage, messageDTO, postMessage } from '../services/chat'
import { getFile, canRead } from '../services/storage'
import { hideUnfurls } from '../services/unfurl'
import { assertCanPost, assertChannelRead, assertChannelWrite } from './channels'
import { userDTO } from './auth'

/** 메신저 보강 기능: 안 읽음 표시, 전달, 링크 미리보기 숨김, 사이드바 섹션, 상태 자동 해제 */
export default async function messagingRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  // ───────── 안 읽음으로 표시 ─────────
  app.post('/channels/:id/unread', async (req) => {
    const { id } = req.params as { id: string }
    assertChannelRead(req.user, id)
    const b = z.object({ messageId: z.string() }).parse(req.body)
    const m = getMessage(b.messageId)
    if (!m || m.channel_id !== id) throw badRequest('이 채널의 메시지가 아닙니다')
    // 스레드 답글이면 부모 기준 (채널 안 읽음은 최상위 메시지만 센다)
    const ts = m.parent_id && !m.also_channel ? (getMessage(m.parent_id)?.created_at ?? m.created_at) : m.created_at
    q.run('UPDATE channel_members SET last_read_at=? WHERE channel_id=? AND user_id=?', [ts - 1, id, req.user.id])
    sendToUser(req.user.id, 'channel.unread', { channelId: id, messageId: m.id })
    return { ok: true }
  })

  // ───────── 메시지 전달 ─────────
  app.post('/messages/:id/forward', async (req) => {
    const src = getMessage((req.params as { id: string }).id)
    if (!src || src.deleted) throw notFound()
    const srcCh = assertChannelRead(req.user, src.channel_id)
    const b = z.object({ channelId: z.string(), text: z.string().max(40000).default('') }).parse(req.body)
    assertCanPost(req.user, assertChannelWrite(req.user, b.channelId))
    const srcMeta = JSON.parse(src.meta ?? '{}') as Record<string, any>
    const files = ((srcMeta.files ?? []) as string[])
      .map((fid) => getFile(fid))
      .filter((f) => f && !f.trashed_at && canRead(req.user, f))
      .map((f) => ({ id: f!.id, name: f!.name, kind: f!.kind }))
    // 전달한 메시지가 이미 전달된 것이면 원본을 가리킨다
    const forward = srcMeta.forward ?? {
      messageId: src.id,
      channelId: src.channel_id,
      channelName: srcCh.kind === 'public' || srcCh.kind === 'private' ? srcCh.name : null,
      channelKind: srcCh.kind,
      userId: src.user_id,
      text: src.text,
      createdAt: src.created_at,
      files,
    }
    const m = postMessage({ channelId: b.channelId, userId: req.user.id, text: b.text, meta: { forward } })
    return messageDTO(m)
  })

  // ───────── 링크 미리보기 지우기 (작성자/관리자) ─────────
  app.delete('/messages/:id/unfurls', async (req) => {
    const m = getMessage((req.params as { id: string }).id)
    if (!m) throw notFound()
    if (m.user_id !== req.user.id && !isAdmin(req.user)) throw forbidden()
    hideUnfurls(m.id)
    return { ok: true }
  })

  // ───────── 사이드바 섹션 ─────────
  const listSections = (userId: string) =>
    q.all<{ id: string; name: string; position: number }>('SELECT id, name, position FROM sidebar_sections WHERE user_id=? ORDER BY position, created_at', [userId])

  app.get('/sidebar/sections', async (req) => listSections(req.user.id))

  app.post('/sidebar/sections', async (req) => {
    const b = z.object({ name: z.string().trim().min(1).max(40) }).parse(req.body)
    const pos = q.get<{ p: number }>('SELECT coalesce(max(position), -1) + 1 p FROM sidebar_sections WHERE user_id=?', [req.user.id])!.p
    const id = newId('sec_')
    insert('sidebar_sections', { id, user_id: req.user.id, name: b.name, position: pos, created_at: now() })
    sendToUser(req.user.id, 'sidebar.sections', listSections(req.user.id))
    return { id, name: b.name, position: pos }
  })

  app.patch('/sidebar/sections/:id', async (req) => {
    const { id } = req.params as { id: string }
    if (!q.get('SELECT 1 FROM sidebar_sections WHERE id=? AND user_id=?', [id, req.user.id])) throw notFound()
    const b = z.object({ name: z.string().trim().min(1).max(40).optional(), move: z.enum(['up', 'down']).optional() }).parse(req.body)
    if (b.name) update('sidebar_sections', { id }, { name: b.name })
    if (b.move) {
      const list = listSections(req.user.id)
      const i = list.findIndex((s) => s.id === id)
      const j = b.move === 'up' ? i - 1 : i + 1
      if (j >= 0 && j < list.length) {
        ;[list[i], list[j]] = [list[j], list[i]]
        q.tx(() => list.forEach((s, k) => q.run('UPDATE sidebar_sections SET position=? WHERE id=?', [k, s.id])))
      }
    }
    sendToUser(req.user.id, 'sidebar.sections', listSections(req.user.id))
    return { ok: true }
  })

  app.delete('/sidebar/sections/:id', async (req) => {
    const { id } = req.params as { id: string }
    q.tx(() => {
      q.run('DELETE FROM sidebar_sections WHERE id=? AND user_id=?', [id, req.user.id])
      q.run('UPDATE channel_members SET section_id=NULL WHERE user_id=? AND section_id=?', [req.user.id, id])
    })
    sendToUser(req.user.id, 'sidebar.sections', listSections(req.user.id))
    sendToUser(req.user.id, 'channel.joined', {}) // 채널 목록 새로고침
    return { ok: true }
  })
}

/** 만료된 상태 메시지를 지운다 (1분마다) */
export function startStatusExpiry() {
  const tick = () => {
    const rows = q.all<{ id: string }>('SELECT id FROM users WHERE status_expires_at IS NOT NULL AND status_expires_at<=?', [now()])
    for (const r of rows) {
      q.run('UPDATE users SET status_emoji=NULL, status_text=NULL, status_expires_at=NULL WHERE id=?', [r.id])
      broadcast('user.updated', userDTO(q.get('SELECT * FROM users WHERE id=?', [r.id])))
    }
  }
  tick()
  return setInterval(tick, 60_000)
}

