import { useState } from 'react'
import { CalendarClock, Lock, X } from 'lucide-react'
import { Avatar } from '../../components/ui'
import { useStore } from '../../lib/store'
import { cx, dayjs } from '../../lib/format'
import { PRIORITY, Priority, STATUSES, TaskStatus, todayStr } from './types'

export function PriorityBadge({ priority, className }: { priority: Priority; className?: string }) {
  const p = PRIORITY[priority] ?? PRIORITY.medium
  return <span className={cx('inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold ring-1 ring-inset', p.cls, className)}>{p.label}</span>
}

export function StatusBadge({ status }: { status: TaskStatus }) {
  const s = STATUSES.find((x) => x.value === status) ?? STATUSES[0]
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700">
      <span className={cx('w-2 h-2 rounded-full', s.dot)} />
      {s.label}
    </span>
  )
}

export function DueDate({ date, done, className }: { date: string | null; done?: boolean; className?: string }) {
  if (!date) return null
  const t = todayStr()
  const overdue = !done && date < t
  const soon = !done && !overdue && dayjs(date).diff(dayjs(t), 'day') <= 2
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1 text-[11px] font-medium',
        overdue ? 'text-rose-600' : soon ? 'text-amber-600' : 'text-slate-500',
        className,
      )}
      title={overdue ? '마감 지남' : '마감일'}
    >
      <CalendarClock className="w-3 h-3" />
      {dayjs(date).format(dayjs(date).year() === dayjs().year() ? 'M/D' : 'YY/M/D')}
    </span>
  )
}

export function LabelChip({ label, onRemove }: { label: string; onRemove?: () => void }) {
  // 라벨 문자열로 고정 색상
  let h = 0
  for (const c of label) h = (h * 31 + c.charCodeAt(0)) >>> 0
  const palette = ['bg-indigo-50 text-indigo-700', 'bg-violet-50 text-violet-700', 'bg-emerald-50 text-emerald-700', 'bg-amber-50 text-amber-800', 'bg-pink-50 text-pink-700', 'bg-cyan-50 text-cyan-700']
  return (
    <span className={cx('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap shrink-0', palette[h % palette.length])}>
      {label}
      {onRemove && (
        <button onClick={onRemove} className="hover:text-rose-600" title="라벨 삭제">
          <X className="w-3 h-3" />
        </button>
      )}
    </span>
  )
}

export function MemberStack({ ids, max = 5, size = 24 }: { ids: string[]; max?: number; size?: number }) {
  const users = useStore((s) => s.users)
  const shown = ids.slice(0, max)
  return (
    <div className="flex items-center -space-x-1.5">
      {shown.map((id) => (
        <span key={id} className="ring-2 ring-white rounded-md" title={users[id]?.name}>
          <Avatar userId={id} size={size} />
        </span>
      ))}
      {ids.length > max && (
        <span className="ring-2 ring-white rounded-md bg-slate-200 text-slate-600 text-[11px] font-semibold flex items-center justify-center" style={{ width: size, height: size }}>
          +{ids.length - max}
        </span>
      )}
    </div>
  )
}

export function ProjectIcon({ color, name, size = 28, isPrivate }: { color: string; name: string; size?: number; isPrivate?: boolean }) {
  return (
    <span className="relative inline-flex shrink-0">
      <span className="rounded-lg flex items-center justify-center text-white font-bold" style={{ background: color, width: size, height: size, fontSize: size * 0.45 }}>
        {name.trim().slice(0, 1).toUpperCase()}
      </span>
      {isPrivate && (
        <span className="absolute -bottom-1 -right-1 bg-white rounded-full p-0.5 shadow">
          <Lock className="w-2.5 h-2.5 text-slate-600" />
        </span>
      )}
    </span>
  )
}

/** 담당자 선택 (프로젝트 멤버 우선) */
export function AssigneeSelect({
  value,
  onChange,
  memberIds,
  className,
  allowEmpty = true,
}: {
  value: string | null
  onChange: (v: string | null) => void
  memberIds: string[]
  className?: string
  allowEmpty?: boolean
}) {
  const users = useStore((s) => s.users)
  const all = Object.values(users).filter((u) => u.role !== 'bot' && u.active)
  const members = all.filter((u) => memberIds.includes(u.id)).sort((a, b) => a.name.localeCompare(b.name))
  const others = all.filter((u) => !memberIds.includes(u.id)).sort((a, b) => a.name.localeCompare(b.name))
  return (
    <select
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      className={cx(
        'rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500',
        className,
      )}
    >
      {allowEmpty && <option value="">담당자 없음</option>}
      {members.length > 0 && (
        <optgroup label="프로젝트 멤버">
          {members.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
        </optgroup>
      )}
      {others.length > 0 && (
        <optgroup label="그 외">
          {others.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  )
}

/** 라벨 입력 (Enter 로 추가) */
export function LabelEditor({ labels, onChange, suggestions = [] }: { labels: string[]; onChange: (l: string[]) => void; suggestions?: string[] }) {
  const [v, setV] = useState('')
  const listId = 'label-suggestions'
  const add = () => {
    const t = v.trim()
    if (t && !labels.includes(t)) onChange([...labels, t])
    setV('')
  }
  return (
    <div>
      {labels.length > 0 && (
        <div className="flex flex-wrap gap-1 mb-1.5">
          {labels.map((l) => (
            <LabelChip key={l} label={l} onRemove={() => onChange(labels.filter((x) => x !== l))} />
          ))}
        </div>
      )}
      <input
        value={v}
        list={listId}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            add()
          }
        }}
        onBlur={() => v.trim() && add()}
        placeholder="라벨 입력 후 Enter"
        className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
      />
      <datalist id={listId}>
        {suggestions
          .filter((s) => !labels.includes(s))
          .map((s) => (
            <option key={s} value={s} />
          ))}
      </datalist>
    </div>
  )
}

export function ProgressBar({ counts, className }: { counts: { todo: number; doing: number; review: number; done: number; total: number }; className?: string }) {
  const t = counts.total || 1
  return (
    <div className={cx('h-1.5 rounded-full bg-slate-100 overflow-hidden flex', className)}>
      <span className="bg-emerald-500" style={{ width: `${(counts.done / t) * 100}%` }} />
      <span className="bg-amber-400" style={{ width: `${(counts.review / t) * 100}%` }} />
      <span className="bg-sky-400" style={{ width: `${(counts.doing / t) * 100}%` }} />
    </div>
  )
}
