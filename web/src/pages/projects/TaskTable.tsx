import { useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, ChevronsUpDown, MessageSquare } from 'lucide-react'
import { Avatar, Empty } from '../../components/ui'
import { useStore } from '../../lib/store'
import { cx, dayjs, fromNow } from '../../lib/format'
import { DueDate, LabelChip, PriorityBadge } from './common'
import { PRIORITY, STATUSES, Task, TaskStatus } from './types'

type SortKey = 'number' | 'title' | 'status' | 'priority' | 'assignee' | 'startDate' | 'dueDate' | 'updatedAt'
const STATUS_RANK: Record<TaskStatus, number> = { todo: 0, doing: 1, review: 2, done: 3 }

export function TaskTable({ tasks, onOpen, onStatus, readOnly }: { tasks: Task[]; onOpen: (t: Task) => void; onStatus: (t: Task, s: TaskStatus) => void; readOnly?: boolean }) {
  const users = useStore((s) => s.users)
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'status', dir: 1 })

  const sorted = useMemo(() => {
    const val = (t: Task): string | number => {
      switch (sort.key) {
        case 'number':
          return t.number
        case 'title':
          return t.title.toLowerCase()
        case 'status':
          return STATUS_RANK[t.status] * 1e9 + t.position
        case 'priority':
          return PRIORITY[t.priority]?.rank ?? 9
        case 'assignee':
          return t.assigneeId ? (users[t.assigneeId]?.name ?? '') : '￿'
        case 'startDate':
          return t.startDate ?? '9999'
        case 'dueDate':
          return t.dueDate ?? '9999'
        case 'updatedAt':
          return -(t.updatedAt ?? t.createdAt)
      }
    }
    return [...tasks].sort((a, b) => {
      const x = val(a)
      const y = val(b)
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))
      return c * sort.dir || a.number - b.number
    })
  }, [tasks, sort, users])

  const Th = ({ k, children, className }: { k: SortKey; children: React.ReactNode; className?: string }) => (
    <th className={cx('px-3 py-2 text-left font-semibold text-xs text-slate-500 whitespace-nowrap', className)}>
      <button onClick={() => setSort((s) => ({ key: k, dir: s.key === k ? (s.dir === 1 ? -1 : 1) : 1 }))} className="inline-flex items-center gap-1 hover:text-slate-800">
        {children}
        {sort.key === k ? sort.dir === 1 ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" /> : <ChevronsUpDown className="w-3 h-3 opacity-40" />}
      </button>
    </th>
  )

  if (!tasks.length)
    return (
      <div className="flex-1 bg-slate-50">
        <Empty title="조건에 맞는 작업이 없습니다" />
      </div>
    )

  return (
    <div className="flex-1 min-h-0 overflow-auto bg-slate-50 p-4">
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 border-b border-slate-200 sticky top-0">
            <tr>
              <Th k="number" className="w-24">
                키
              </Th>
              <Th k="title">제목</Th>
              <Th k="status" className="w-32">
                상태
              </Th>
              <Th k="priority" className="w-24">
                우선순위
              </Th>
              <Th k="assignee" className="w-36">
                담당자
              </Th>
              <Th k="startDate" className="w-24">
                시작일
              </Th>
              <Th k="dueDate" className="w-24">
                마감일
              </Th>
              <Th k="updatedAt" className="w-28">
                업데이트
              </Th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {sorted.map((t) => (
              <tr key={t.id} onClick={() => onOpen(t)} className="hover:bg-slate-50 cursor-pointer">
                <td className="px-3 py-2 font-mono text-xs text-slate-500 whitespace-nowrap">{t.key}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={cx('font-medium truncate', t.status === 'done' ? 'text-slate-400 line-through' : 'text-slate-800')}>{t.title}</span>
                    {t.commentCount > 0 && (
                      <span className="inline-flex items-center gap-0.5 text-[11px] text-slate-400 shrink-0">
                        <MessageSquare className="w-3 h-3" />
                        {t.commentCount}
                      </span>
                    )}
                    {t.labels.slice(0, 3).map((l) => (
                      <LabelChip key={l} label={l} />
                    ))}
                  </div>
                </td>
                <td className="px-3 py-1.5" onClick={(e) => e.stopPropagation()}>
                  <select
                    value={t.status}
                    disabled={readOnly}
                    onChange={(e) => onStatus(t, e.target.value as TaskStatus)}
                    className="text-xs rounded-md border border-transparent hover:border-slate-300 bg-transparent px-1.5 py-1 focus:outline-none focus:border-indigo-400"
                  >
                    {STATUSES.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="px-3 py-2">
                  <PriorityBadge priority={t.priority} />
                </td>
                <td className="px-3 py-2">
                  {t.assigneeId ? (
                    <span className="inline-flex items-center gap-1.5">
                      <Avatar userId={t.assigneeId} size={20} />
                      <span className="text-xs text-slate-700 truncate">{users[t.assigneeId]?.name}</span>
                    </span>
                  ) : (
                    <span className="text-xs text-slate-300">-</span>
                  )}
                </td>
                <td className="px-3 py-2 text-xs text-slate-500 whitespace-nowrap">{t.startDate ? dayjs(t.startDate).format('M/D') : '-'}</td>
                <td className="px-3 py-2 whitespace-nowrap">{t.dueDate ? <DueDate date={t.dueDate} done={t.status === 'done'} /> : <span className="text-xs text-slate-300">-</span>}</td>
                <td className="px-3 py-2 text-xs text-slate-400 whitespace-nowrap">{fromNow(t.updatedAt ?? t.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
