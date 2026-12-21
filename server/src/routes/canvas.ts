import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { insert, q, update } from '../db'
import { requireUser, SYSTEM_USER_ID } from '../lib/auth'
import { newId, notFound, now } from '../lib/util'
import { sendToChannel } from '../lib/realtime'
import { notifyUser, postMessage } from '../services/chat'
import { assertChannelRead, assertChannelWrite } from './channels'

interface CanvasRow {
  channel_id: string
  content: string
  version: number
  updated_by: string | null
  updated_at: number
}

export interface ListItemRow {
  id: string
  channel_id: string
  title: string
  note: string | null
  status: 'todo' | 'doing' | 'done'
  assignee_id: string | null
  due_date: string | null
  position: number
  created_by: string | null
  created_at: number
  updated_at: number
  done_at: number | null
}

export const listItemDTO = (r: ListItemRow) => ({
  id: r.id,
  channelId: r.channel_id,
  title: r.title,
  note: r.note,
  status: r.status,
  assigneeId: r.assignee_id,
  dueDate: r.due_date,
  position: r.position,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  doneAt: r.done_at,
})

/** 리스트 항목 추가 (워크플로에서도 쓴다) */
export function addListItem(channelId: string, o: { title: string; note?: string | null; assigneeId?: string | null; dueDate?: string | null; createdBy: string | null }) {
  const pos = q.get<{ p: number }>('SELECT coalesce(max(position), 0) + 1 p FROM list_items WHERE channel_id=?', [channelId])!.p
  const id = newId('li_')
  const title = o.title.slice(0, 300)
  q.tx(() => {
    insert('list_items', {
      id,
      channel_id: channelId,
      title,
      note: o.note ?? null,
      assignee_id: o.assigneeId ?? null,
      due_date: o.dueDate ?? null,
      position: pos,
      created_by: o.createdBy,
      created_at: now(),
      updated_at: now(),
    })
    postMessage({ channelId, userId: o.createdBy ?? SYSTEM_USER_ID, text: `리스트에 “${title}” 항목을 추가했습니다.`, kind: 'system' })
  })
  sendToChannel(channelId, 'list.updated', { channelId })
  return id
}

const ch = (channelId: string) => q.get<{ name: string | null; kind: string }>('SELECT name, kind FROM channels WHERE id=?', [channelId])
const where = (channelId: string) => {
  const c = ch(channelId)
  return c && (c.kind === 'public' || c.kind === 'private') ? `#${c.name}` : 'DM'
}

/** 채널 캔버스 (문서 하나) + 채널 리스트 (할 일 목록) */
export default async function canvasRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  // ───────── 캔버스 ─────────
  app.get('/channels/:id/canvas', async (req) => {
    const { id } = req.params as { id: string }
    assertChannelRead(req.user, id)
    const c = q.get<CanvasRow>('SELECT * FROM canvases WHERE channel_id=?', [id])
    return { content: c?.content ?? '', version: c?.version ?? 0, updatedBy: c?.updated_by ?? null, updatedAt: c?.updated_at ?? null }
  })

  /** 낙관적 동시 편집: baseVersion 이 지금 버전과 다르면 409 와 함께 최신 내용을 돌려준다 */
  app.put('/channels/:id/canvas', async (req, reply) => {
    const { id } = req.params as { id: string }
    assertChannelWrite(req.user, id)
    const b = z.object({ content: z.string().max(500_000), baseVersion: z.number().int().min(0) }).parse(req.body)
    const cur = q.get<CanvasRow>('SELECT * FROM canvases WHERE channel_id=?', [id])
    const version = cur?.version ?? 0
    if (b.baseVersion !== version) {
      reply.code(409)
      return {
        error: '다른 사람이 먼저 고쳤습니다',
        code: 'conflict',
        current: { content: cur?.content ?? '', version, updatedBy: cur?.updated_by ?? null, updatedAt: cur?.updated_at ?? null },
      }
    }
    const next = version + 1
    if (cur) update('canvases', { channel_id: id }, { content: b.content, version: next, updated_by: req.user.id, updated_at: now() })
    else insert('canvases', { channel_id: id, content: b.content, version: next, updated_by: req.user.id, updated_at: now() })
    sendToChannel(id, 'canvas.updated', { channelId: id, version: next, updatedBy: req.user.id })
    return { version: next, updatedAt: now() }
  })

  // ───────── 리스트 ─────────
  app.get('/channels/:id/list', async (req) => {
    const { id } = req.params as { id: string }
    assertChannelRead(req.user, id)
    return q.all<ListItemRow>("SELECT * FROM list_items WHERE channel_id=? ORDER BY status='done', position", [id]).map(listItemDTO)
  })

  const itemSchema = z.object({
    title: z.string().trim().min(1).max(300),
    note: z.string().max(5000).nullable().optional(),
    assigneeId: z.string().nullable().optional(),
    dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  })

  const notifyAssignee = (item: ListItemRow, by: { id: string; name: string }) => {
    if (!item.assignee_id || item.assignee_id === by.id) return
    notifyUser(item.assignee_id, {
      kind: 'list',
      title: `${by.name} · ${where(item.channel_id)} 리스트`,
      body: `"${item.title}" 담당자로 지정했습니다${item.due_date ? ` (기한 ${item.due_date})` : ''}`,
      link: `/c/${item.channel_id}?panel=list`,
    })
  }

  app.post('/channels/:id/list', async (req) => {
    const { id } = req.params as { id: string }
    assertChannelWrite(req.user, id)
    const b = itemSchema.parse(req.body)
    const itemId = addListItem(id, { ...b, createdBy: req.user.id })
    const row = q.get<ListItemRow>('SELECT * FROM list_items WHERE id=?', [itemId])!
    notifyAssignee(row, req.user)
    return listItemDTO(row)
  })

  app.patch('/list/:itemId', async (req) => {
    const row = q.get<ListItemRow>('SELECT * FROM list_items WHERE id=?', [(req.params as { itemId: string }).itemId])
    if (!row) throw notFound()
    assertChannelWrite(req.user, row.channel_id)
    const b = itemSchema
      .partial()
      .extend({ status: z.enum(['todo', 'doing', 'done']).optional(), position: z.number().optional() })
      .parse(req.body)
    update('list_items', { id: row.id }, {
      title: b.title,
      note: b.note,
      assignee_id: b.assigneeId,
      due_date: b.dueDate,
      status: b.status,
      position: b.position,
      done_at: b.status === undefined ? undefined : b.status === 'done' ? (row.done_at ?? now()) : null,
      updated_at: now(),
    })
    const next = q.get<ListItemRow>('SELECT * FROM list_items WHERE id=?', [row.id])!
    if (b.assigneeId && b.assigneeId !== row.assignee_id) notifyAssignee(next, req.user)
    sendToChannel(row.channel_id, 'list.updated', { channelId: row.channel_id })
    return listItemDTO(next)
  })

  app.delete('/list/:itemId', async (req) => {
    const row = q.get<ListItemRow>('SELECT * FROM list_items WHERE id=?', [(req.params as { itemId: string }).itemId])
    if (!row) throw notFound()
    assertChannelWrite(req.user, row.channel_id)
    q.run('DELETE FROM list_items WHERE id=?', [row.id])
    sendToChannel(row.channel_id, 'list.updated', { channelId: row.channel_id })
    return { ok: true }
  })
}
