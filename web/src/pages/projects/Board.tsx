import { useRef, useState } from 'react'
import { MessageSquare, Plus, X } from 'lucide-react'
import { Avatar } from '../../components/ui'
import { useStore } from '../../lib/store'
import { cx } from '../../lib/format'
import { DueDate, LabelChip, PriorityBadge } from './common'
import { STATUSES, Task, TaskStatus } from './types'

/**
 * 칸반 보드 (HTML5 drag & drop).
 * onMove(taskId, status, index): index 는 대상 컬럼(보이는 카드, 드래그 중인 카드 제외) 안에서의 위치
 */
export function Board({
  tasks,
  onMove,
  onOpen,
  onQuickAdd,
  readOnly,
}: {
  tasks: Task[]
  onMove: (taskId: string, status: TaskStatus, index: number) => void
  onOpen: (t: Task) => void
  onQuickAdd: (status: TaskStatus, title: string) => Promise<void>
  readOnly?: boolean
}) {
  const dragId = useRef<string | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [over, setOver] = useState<{ status: TaskStatus; index: number } | null>(null)
  const cols = useRef<Partial<Record<TaskStatus, HTMLDivElement | null>>>({})

  const reset = () => {
    dragId.current = null
    setDragging(null)
    setOver(null)
  }

  const dropIndex = (status: TaskStatus, clientY: number) => {
    const col = cols.current[status]
    if (!col) return 0
    const cards = [...col.querySelectorAll<HTMLElement>('[data-task-id]')].filter((el) => el.dataset.taskId !== dragId.current)
    for (let i = 0; i < cards.length; i++) {
      const r = cards[i].getBoundingClientRect()
      if (clientY < r.top + r.height / 2) return i
    }
    return cards.length
  }

  return (
    <div className="flex-1 min-h-0 overflow-x-auto overflow-y-hidden bg-slate-50">
      <div className="h-full p-4 flex gap-3 items-stretch min-w-max">
        {STATUSES.map((s) => {
          const list = tasks.filter((t) => t.status === s.value)
          const isOver = over?.status === s.value
          const items: React.ReactNode[] = []
          let k = 0
          for (const t of list) {
            if (t.id === dragging) {
              items.push(<Card key={t.id} t={t} ghost onOpen={onOpen} draggable onDragEnd={reset} />)
              continue
            }
            if (isOver && over!.index === k) items.push(<Placeholder key="__ph" />)
            items.push(
              <Card
                key={t.id}
                t={t}
                onOpen={onOpen}
                draggable={!readOnly}
                onDragStart={(e) => {
                  dragId.current = t.id
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('text/plain', t.id)
                  // 드래그 이미지가 만들어진 뒤에 반투명 처리
                  setTimeout(() => setDragging(t.id), 0)
                }}
                onDragEnd={reset}
              />,
            )
            k++
          }
          if (isOver && over!.index === k) items.push(<Placeholder key="__ph" />)

          return (
            <div
              key={s.value}
              className={cx('w-72 shrink-0 flex flex-col rounded-xl transition-colors', isOver ? 'bg-indigo-50 ring-2 ring-indigo-200' : 'bg-slate-100')}
              onDragOver={(e) => {
                if (!dragId.current) return
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                const index = dropIndex(s.value, e.clientY)
                if (!over || over.status !== s.value || over.index !== index) setOver({ status: s.value, index })
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver((o) => (o?.status === s.value ? null : o))
              }}
              onDrop={(e) => {
                e.preventDefault()
                const id = dragId.current ?? e.dataTransfer.getData('text/plain')
                const index = dropIndex(s.value, e.clientY)
                reset()
                if (id) onMove(id, s.value, index)
              }}
            >
              <div className="px-3 pt-3 pb-2 flex items-center gap-2">
                <span className={cx('w-2 h-2 rounded-full', s.dot)} />
                <span className={cx('text-sm font-semibold', s.header)}>{s.label}</span>
                <span className="text-xs text-slate-400 font-medium">{list.length}</span>
              </div>
              <div ref={(el) => void (cols.current[s.value] = el)} className="flex-1 min-h-[80px] overflow-y-auto px-2 pb-2 space-y-2">
                {items}
                {list.length === 0 && !isOver && <div className="text-center text-xs text-slate-400 py-6 border-2 border-dashed border-slate-200 rounded-lg">작업 없음</div>}
              </div>
              {!readOnly && <QuickAdd onAdd={(title) => onQuickAdd(s.value, title)} />}
            </div>
          )
        })}
      </div>
    </div>
  )
}

const Placeholder = () => <div className="h-14 rounded-lg border-2 border-dashed border-indigo-300 bg-indigo-50/60" />

function Card({
  t,
  onOpen,
  ghost,
  draggable,
  onDragStart,
  onDragEnd,
}: {
  t: Task
  onOpen: (t: Task) => void
  ghost?: boolean
  draggable?: boolean
  onDragStart?: (e: React.DragEvent) => void
  onDragEnd?: () => void
}) {
  const assignee = useStore((s) => (t.assigneeId ? s.users[t.assigneeId] : undefined))
  return (
    <div
      data-task-id={ghost ? undefined : t.id}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={() => onOpen(t)}
      className={cx(
        'group bg-white rounded-lg border border-slate-200 p-2.5 shadow-sm hover:border-slate-300 hover:shadow cursor-pointer select-none',
        ghost && 'opacity-40 border-dashed',
        t.status === 'done' && 'bg-white/70',
      )}
    >
      <div className="flex items-center gap-1.5">
        <span className="text-[11px] text-slate-400 font-mono">{t.key}</span>
        <PriorityBadge priority={t.priority} className="ml-auto" />
      </div>
      <div className={cx('text-sm font-medium mt-1 break-words', t.status === 'done' ? 'text-slate-500 line-through decoration-slate-300' : 'text-slate-800')}>{t.title}</div>
      {t.labels.length > 0 && (
        <div className="flex flex-wrap gap-1 mt-1.5">
          {t.labels.map((l) => (
            <LabelChip key={l} label={l} />
          ))}
        </div>
      )}
      {(t.dueDate || t.commentCount > 0 || t.assigneeId) && (
        <div className="flex items-center gap-2 mt-2">
          <DueDate date={t.dueDate} done={t.status === 'done'} />
          {t.commentCount > 0 && (
            <span className="inline-flex items-center gap-0.5 text-[11px] text-slate-400">
              <MessageSquare className="w-3 h-3" />
              {t.commentCount}
            </span>
          )}
          {t.assigneeId && (
            <span className="ml-auto" title={assignee?.name}>
              <Avatar userId={t.assigneeId} size={20} />
            </span>
          )}
        </div>
      )}
    </div>
  )
}

function QuickAdd({ onAdd }: { onAdd: (title: string) => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [v, setV] = useState('')
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  if (!open)
    return (
      <button onClick={() => setOpen(true)} className="mx-2 mb-2 px-2 py-1.5 rounded-md text-sm text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 flex items-center gap-1.5">
        <Plus className="w-4 h-4" /> 작업 추가
      </button>
    )
  const submit = async () => {
    const t = v.trim()
    if (!t || busy) return
    setBusy(true)
    setV('')
    try {
      await onAdd(t)
    } catch {
      setV(t)
    } finally {
      setBusy(false)
      ref.current?.focus()
    }
  }
  return (
    <div className="mx-2 mb-2">
      <textarea
        ref={ref}
        autoFocus
        rows={2}
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            submit()
          }
          if (e.key === 'Escape') {
            setOpen(false)
            setV('')
          }
        }}
        onBlur={() => !v.trim() && !busy && setOpen(false)}
        placeholder={busy ? '추가하는 중…' : '작업 제목 입력 후 Enter'}
        className="w-full rounded-lg border border-indigo-300 bg-white px-2.5 py-2 text-sm shadow-sm resize-none focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
      />
      <div className="flex items-center gap-1 mt-1">
        <button onMouseDown={(e) => e.preventDefault()} onClick={submit} className="px-2.5 py-1 rounded-md bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700">
          추가
        </button>
        <button
          onClick={() => {
            setOpen(false)
            setV('')
          }}
          className="p-1 text-slate-400 hover:text-slate-700"
          title="닫기"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  )
}
