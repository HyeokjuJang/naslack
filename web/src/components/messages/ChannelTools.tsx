import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { Calendar, Check, Circle, CircleDot, Eye, Lock, Pencil, Plus, Trash2, X } from 'lucide-react'
import { api } from '../../lib/api'
import { useStore } from '../../lib/store'
import { rt } from '../../lib/ws'
import { cx, dayjs, fromNow } from '../../lib/format'
import type { Channel } from '../../lib/types'
import { Avatar, Button, Field, IconButton, Input, Select, Spinner, Tabs, Textarea, toast, confirmDialog } from '../ui'

export const canPostIn = (ch: Channel, thread = false) => {
  const me = useStore.getState().me
  if (!ch.posting || ch.posting === 'everyone') return true
  if (ch.isChannelAdmin || me?.role === 'owner' || me?.role === 'admin') return true
  return ch.posting === 'admins_threads' && thread
}

// ───────── 채널 설정: 공개 범위·게시 권한·보관 기간 ─────────
export function ChannelPolicy({ ch, onChanged }: { ch: Channel; onChanged: (c: Channel) => void }) {
  const me = useStore((s) => s.me!)
  const wsAdmin = me.role === 'owner' || me.role === 'admin'
  const canManage = ch.isChannelAdmin || wsAdmin
  const [retention, setRetention] = useState(ch.retentionDays === null || ch.retentionDays === undefined ? '' : String(ch.retentionDays))
  if (ch.kind === 'dm' || ch.kind === 'group') return null
  const patch = async (body: Record<string, unknown>, msg: string) => {
    try {
      onChanged(await api.patch<Channel>(`/channels/${ch.id}`, body))
      await useStore.getState().refreshChannels()
      toast.success(msg)
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  return (
    <div className="border-t border-slate-100 pt-3 space-y-3">
      <div className="text-xs font-semibold text-slate-600">관리 {!canManage && <span className="font-normal text-slate-400">(채널 관리자만 바꿀 수 있습니다)</span>}</div>
      <Field label="공개 범위">
        <Select
          disabled={!canManage}
          value={ch.kind}
          onChange={async (e) => {
            const v = e.target.value as 'public' | 'private'
            if (v === ch.kind) return
            if (v === 'private' && !(await confirmDialog('비공개로 바꾸면 지금 멤버만 볼 수 있습니다. 바꿀까요?'))) return
            if (v === 'public' && !(await confirmDialog('공개로 바꾸면 회사 사람 누구나 지난 메시지까지 볼 수 있습니다. 바꿀까요?'))) return
            void patch({ kind: v }, v === 'private' ? '비공개로 바꿨습니다' : '공개로 바꿨습니다')
          }}
        >
          <option value="public">공개 — 누구나 찾고 참여</option>
          <option value="private" disabled={false}>
            비공개 — 초대받은 사람만
          </option>
        </Select>
      </Field>
      {ch.kind === 'private' && !wsAdmin && <div className="text-[11px] text-slate-400 -mt-2">비공개 → 공개는 워크스페이스 관리자만 바꿀 수 있습니다</div>}
      <Field label="글쓰기 권한">
        <Select disabled={!canManage} value={ch.posting ?? 'everyone'} onChange={(e) => void patch({ posting: e.target.value }, '글쓰기 권한을 바꿨습니다')}>
          <option value="everyone">누구나</option>
          <option value="admins_threads">관리자만 (스레드 답글은 누구나) — 공지 채널</option>
          <option value="admins">관리자만 (답글도 관리자만)</option>
        </Select>
      </Field>
      {wsAdmin && (
        <Field label="메시지 보관 기간 (일)" hint="비우면 전사 설정을 따릅니다. 0 = 무기한">
          <div className="flex gap-2">
            <Input type="number" min={0} value={retention} onChange={(e) => setRetention(e.target.value)} placeholder="전사 설정" />
            <Button
              variant="secondary"
              onClick={async () => {
                const v = retention.trim() === '' ? null : Math.max(0, Math.floor(Number(retention)))
                if (v && !(await confirmDialog(`${v}일이 지난 메시지는 지워집니다. 되돌릴 수 없습니다. 저장할까요?`, { danger: true }))) return
                void patch({ retentionDays: v }, '보관 기간을 바꿨습니다')
              }}
            >
              저장
            </Button>
          </div>
        </Field>
      )}
    </div>
  )
}

// ───────── 오른쪽 패널 틀 ─────────
function SidePanel({ title, onClose, children, actions }: { title: React.ReactNode; onClose: () => void; children: React.ReactNode; actions?: React.ReactNode }) {
  return createPortal(
    <div className="fixed inset-0 z-40 md:inset-auto md:top-0 md:right-0 md:bottom-0 md:w-[560px] bg-white md:border-l border-slate-200 md:shadow-2xl flex flex-col pt-[env(safe-area-inset-top)]">
      <div className="h-14 shrink-0 border-b border-slate-200 px-4 flex items-center gap-2">
        <div className="font-semibold text-[15px] flex-1 min-w-0 truncate">{title}</div>
        {actions}
        <IconButton title="닫기" onClick={onClose}>
          <X className="w-4 h-4" />
        </IconButton>
      </div>
      {children}
    </div>,
    document.body,
  )
}

// ───────── 캔버스 ─────────
interface CanvasDoc {
  content: string
  version: number
  updatedBy: string | null
  updatedAt: number | null
}

export function CanvasPanel({ ch, onClose }: { ch: Channel; onClose: () => void }) {
  const users = useStore((s) => s.users)
  const meId = useStore((s) => s.me!.id)
  const [doc, setDoc] = useState<CanvasDoc | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [stale, setStale] = useState(false)
  const base = useRef(0)
  const load = () =>
    api.get<CanvasDoc>(`/channels/${ch.id}/canvas`).then((d) => {
      setDoc(d)
      base.current = d.version
      setStale(false)
    })
  useEffect(() => {
    void load()
    return rt.on('canvas.updated', (e: { channelId: string; version: number; updatedBy: string }) => {
      if (e.channelId !== ch.id || e.updatedBy === meId) return
      // 고치는 중이면 덮어쓰지 않고 알린다
      setEditing((ed) => {
        if (ed) setStale(true)
        else void load()
        return ed
      })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ch.id])
  const html = useMemo(() => (doc ? DOMPurify.sanitize(marked.parse(doc.content || '', { async: false }) as string) : ''), [doc])
  const save = async () => {
    setSaving(true)
    try {
      const r = await api.put<{ version: number; updatedAt: number }>(`/channels/${ch.id}/canvas`, { content: draft, baseVersion: base.current })
      base.current = r.version
      setDoc({ content: draft, version: r.version, updatedBy: meId, updatedAt: r.updatedAt })
      setEditing(false)
      setStale(false)
    } catch (e: any) {
      if (e.status === 409 && e.data?.current) {
        const cur = e.data.current as CanvasDoc
        const name = users[cur.updatedBy ?? '']?.name ?? '다른 사람'
        if (await confirmDialog(`${name} 님이 먼저 고쳤습니다.\n\n확인: 내 내용으로 덮어쓰기\n취소: 내 글은 복사해 두고 최신 내용 불러오기`)) {
          base.current = cur.version
          setSaving(false)
          return void save()
        }
        navigator.clipboard.writeText(draft).catch(() => {})
        toast.info('내가 쓴 내용을 클립보드에 복사했습니다')
        setDoc(cur)
        base.current = cur.version
        setDraft(cur.content)
        setStale(false)
      } else toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <SidePanel
      title={`캔버스 · ${ch.kind === 'public' || ch.kind === 'private' ? '#' + ch.name : '대화'}`}
      onClose={async () => (!editing || draft === doc?.content || (await confirmDialog('저장하지 않은 내용이 있습니다. 닫을까요?'))) && onClose()}
      actions={
        doc &&
        (editing ? (
          <>
            <Button size="sm" variant="secondary" onClick={() => setEditing(false)}>
              취소
            </Button>
            <Button size="sm" loading={saving} onClick={save}>
              저장
            </Button>
          </>
        ) : (
          <Button size="sm" variant="secondary" icon={<Pencil className="w-4 h-4" />} onClick={() => (setDraft(doc.content), setEditing(true))}>
            편집
          </Button>
        ))
      }
    >
      {!doc ? (
        <Spinner className="m-8" />
      ) : editing ? (
        <div className="flex-1 flex flex-col min-h-0">
          {stale && (
            <div className="bg-amber-50 text-amber-800 text-xs px-4 py-2 border-b border-amber-100">다른 사람이 방금 이 캔버스를 고쳤습니다. 저장할 때 어떻게 할지 묻습니다.</div>
          )}
          <textarea
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 's') {
                e.preventDefault()
                void save()
              }
            }}
            className="flex-1 resize-none p-4 font-mono text-sm outline-none"
            placeholder={'# 채널 안내\n\n- 이 채널의 목적\n- 자주 쓰는 링크\n- 담당자\n\n마크다운으로 씁니다. ⌘S 로 저장.'}
          />
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-5">
          {doc.content ? (
            <div className="prose-minutes canvas-doc text-[15px] text-slate-800 leading-relaxed" dangerouslySetInnerHTML={{ __html: html }} />
          ) : (
            <div className="text-center text-sm text-slate-400 py-16">
              아직 비어 있습니다. 채널 안내, 회의록, 자주 쓰는 링크를 정리해 두세요.
              <div className="mt-3">
                <Button size="sm" onClick={() => (setDraft(''), setEditing(true))}>
                  쓰기 시작
                </Button>
              </div>
            </div>
          )}
          {doc.updatedAt && (
            <div className="text-xs text-slate-400 mt-6 border-t border-slate-100 pt-2">
              {users[doc.updatedBy ?? '']?.name ?? ''} · {fromNow(doc.updatedAt)} 고침 · 버전 {doc.version}
            </div>
          )}
        </div>
      )}
    </SidePanel>
  )
}

// ───────── 리스트 ─────────
interface ListItem {
  id: string
  channelId: string
  title: string
  note: string | null
  status: 'todo' | 'doing' | 'done'
  assigneeId: string | null
  dueDate: string | null
  position: number
  createdBy: string | null
  createdAt: number
  updatedAt: number
  doneAt: number | null
}

const STATUS = { todo: { label: '할 일', icon: Circle, cls: 'text-slate-400' }, doing: { label: '진행 중', icon: CircleDot, cls: 'text-amber-500' }, done: { label: '완료', icon: Check, cls: 'text-emerald-600' } }

export function ListPanel({ ch, onClose }: { ch: Channel; onClose: () => void }) {
  const users = useStore((s) => s.users)
  const meId = useStore((s) => s.me!.id)
  const [items, setItems] = useState<ListItem[] | null>(null)
  const [filter, setFilter] = useState<'open' | 'mine' | 'all'>('open')
  const [title, setTitle] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const load = () => api.get<ListItem[]>(`/channels/${ch.id}/list`).then(setItems)
  useEffect(() => {
    void load()
    return rt.on('list.updated', (e: { channelId: string }) => e.channelId === ch.id && void load())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ch.id])
  const act = (p: Promise<unknown>) => p.then(load).catch((e) => toast.error(e.message))
  const shown = (items ?? []).filter((i) => (filter === 'all' ? true : filter === 'mine' ? i.assigneeId === meId && i.status !== 'done' : i.status !== 'done'))
  const memberIds = ch.memberIds
  return (
    <SidePanel title={`리스트 · ${ch.kind === 'public' || ch.kind === 'private' ? '#' + ch.name : '대화'}`} onClose={onClose}>
      <div className="px-4 pt-3">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (!title.trim()) return
            void act(api.post(`/channels/${ch.id}/list`, { title }))
            setTitle('')
          }}
        >
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="새 항목 (Enter)" />
          <Button icon={<Plus className="w-4 h-4" />} disabled={!title.trim()}>
            추가
          </Button>
        </form>
        <Tabs
          className="mt-2"
          value={filter}
          onChange={setFilter}
          items={[
            { value: 'open', label: `진행 중 ${items?.filter((i) => i.status !== 'done').length ?? ''}` },
            { value: 'mine', label: '내 담당' },
            { value: 'all', label: '전체' },
          ]}
        />
      </div>
      <div className="flex-1 overflow-y-auto">
        {!items ? (
          <Spinner className="m-8" />
        ) : shown.length === 0 ? (
          <div className="text-center text-sm text-slate-400 py-12">항목이 없습니다</div>
        ) : (
          shown.map((i) => {
            const S = STATUS[i.status]
            const overdue = i.dueDate && i.status !== 'done' && i.dueDate < dayjs().format('YYYY-MM-DD')
            return (
              <div key={i.id} className="group border-b border-slate-100">
                <div className="flex items-center gap-2 px-4 py-2">
                  <button
                    title={`상태: ${S.label} (눌러서 바꾸기)`}
                    onClick={() => act(api.patch(`/list/${i.id}`, { status: i.status === 'todo' ? 'doing' : i.status === 'doing' ? 'done' : 'todo' }))}
                    className={cx('shrink-0', S.cls)}
                  >
                    <S.icon className="w-4 h-4" />
                  </button>
                  <button aria-expanded={open === i.id} title="항목 수정" onClick={() => setOpen(open === i.id ? null : i.id)} className={cx('flex-1 min-w-0 text-left text-sm truncate', i.status === 'done' && 'line-through text-slate-400')}>
                    {i.title}
                    <Pencil aria-hidden="true" className="inline-block ml-1.5 w-3 h-3 text-slate-400" />
                  </button>
                  {i.dueDate && (
                    <span className={cx('text-xs flex items-center gap-0.5', overdue ? 'text-rose-600 font-semibold' : 'text-slate-500')}>
                      <Calendar className="w-3 h-3" />
                      {dayjs(i.dueDate).format('M/D')}
                    </span>
                  )}
                  {i.assigneeId && <Avatar userId={i.assigneeId} size={20} />}
                </div>
                {open === i.id && (
                  <div className="px-4 pb-3 pl-10 space-y-2">
                    <TitleEditor item={i} onSaved={load} />
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="담당">
                        <Select value={i.assigneeId ?? ''} onChange={(e) => act(api.patch(`/list/${i.id}`, { assigneeId: e.target.value || null }))}>
                          <option value="">없음</option>
                          {memberIds.map((u) => (
                            <option key={u} value={u}>
                              {users[u]?.name ?? u}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field label="기한">
                        <Input type="date" value={i.dueDate ?? ''} onChange={(e) => act(api.patch(`/list/${i.id}`, { dueDate: e.target.value || null }))} />
                      </Field>
                    </div>
                    <NoteEditor item={i} onSave={(note) => act(api.patch(`/list/${i.id}`, { note: note || null }))} />
                    <div className="flex items-center text-[11px] text-slate-400">
                      {users[i.createdBy ?? '']?.name} · {fromNow(i.createdAt)} 추가
                      <span className="flex-1" />
                      <button onClick={() => void confirmDialog('항목을 지울까요?', { danger: true }).then((ok) => void (ok && act(api.del(`/list/${i.id}`))))} className="flex items-center gap-1 hover:text-rose-600">
                        <Trash2 className="w-3 h-3" /> 지우기
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </SidePanel>
  )
}

function TitleEditor({ item, onSaved }: { item: ListItem; onSaved: () => Promise<void> }) {
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const title = (draft ?? item.title).trim()
  return (
    <form onSubmit={async (e) => {
      e.preventDefault()
      if (saving || !title || title === item.title) return
      setSaving(true)
      try {
        await api.patch(`/list/${item.id}`, { title })
        await onSaved()
        setDraft(null)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '제목을 저장하지 못했습니다')
      } finally {
        setSaving(false)
      }
    }}>
      <Field label="제목">
        <div className="flex gap-2">
          <Input aria-label="항목 제목" value={draft ?? item.title} onChange={(e) => setDraft(e.target.value)} maxLength={300} disabled={saving} />
          <Button type="submit" variant="secondary" disabled={saving || !title || title === item.title}>저장</Button>
        </div>
      </Field>
    </form>
  )
}

function NoteEditor({ item, onSave }: { item: ListItem; onSave: (note: string) => void }) {
  const [v, setV] = useState(item.note ?? '')
  useEffect(() => setV(item.note ?? ''), [item.note])
  return (
    <Field label="메모">
      <Textarea rows={2} value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== (item.note ?? '') && onSave(v)} placeholder="자세한 내용 (칸을 벗어나면 저장)" />
    </Field>
  )
}

export const PostingNotice = ({ ch }: { ch: Channel }) => (
  <div className="flex items-center gap-2 border border-slate-200 bg-slate-50 rounded-lg px-4 py-3 text-sm text-slate-500">
    {ch.kind === 'private' ? <Lock className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
    {ch.posting === 'admins_threads' ? '채널 관리자만 글을 올릴 수 있습니다. 글에 스레드로 답할 수 있습니다.' : '채널 관리자만 글을 올릴 수 있습니다.'}
  </div>
)
