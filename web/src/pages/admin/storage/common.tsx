import type { ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, Copy, Info, XCircle } from 'lucide-react'
import { cx, fmtSize } from '../../../lib/format'
import { Badge, toast } from '../../../components/ui'

/* 저장소 탭 공통 UI 조각 */

export const BUS_LABEL: Record<string, string> = {
  USB: 'USB',
  Thunderbolt: 'Thunderbolt',
  'PCI-Express': 'PCIe (NVMe)',
  PCI: 'PCIe',
  SATA: 'SATA',
  'Apple Fabric': '내장 (Apple Fabric)',
  'Disk Image': '디스크 이미지',
  FireWire: 'FireWire',
}
export const busLabel = (b: string) => BUS_LABEL[b] ?? b

export const RAID_TYPE_LABEL: Record<string, string> = {
  Mirror: '미러링 (RAID 1)',
  Stripe: '스트라이프 (RAID 0)',
  Concat: '연결 (JBOD)',
}
export const raidTypeLabel = (t: string) => RAID_TYPE_LABEL[t] ?? t

const STATUS: Record<string, { label: string; color: 'green' | 'amber' | 'rose' | 'slate' | 'sky' | 'violet' }> = {
  online: { label: '정상', color: 'green' },
  degraded: { label: '성능 저하', color: 'amber' },
  offline: { label: '오프라인', color: 'rose' },
  failed: { label: '고장', color: 'rose' },
  rebuilding: { label: '재구축 중', color: 'sky' },
  spare: { label: '스페어', color: 'violet' },
  'missing/damaged': { label: '없음/손상', color: 'rose' },
  avail: { label: '대기 (스페어)', color: 'violet' },
  unavail: { label: '사용 불가', color: 'rose' },
  faulted: { label: '고장', color: 'rose' },
  removed: { label: '제거됨', color: 'rose' },
}

export function StatusBadge({ status, progress }: { status: string; progress?: number | null }) {
  const s = STATUS[status.toLowerCase()] ?? { label: status || '알 수 없음', color: 'slate' as const }
  return (
    <Badge color={s.color}>
      {s.label}
      {progress !== null && progress !== undefined && ` ${progress}%`}
    </Badge>
  )
}

export function SmartBadge({ smart, ok }: { smart: string; ok: boolean | null }) {
  if (ok === true) return <Badge color="green">SMART 정상</Badge>
  if (ok === false) return <Badge color="rose">SMART 경고 ({smart})</Badge>
  return <Badge color="slate">SMART 미지원</Badge>
}

export function UsageBar({ used, total, className }: { used: number | null; total: number | null; className?: string }) {
  if (!total || used === null) return null
  const pct = Math.min(100, Math.max(0, (used / total) * 100))
  return (
    <div className={cx('w-full', className)}>
      <div className="h-2 rounded-full bg-slate-200 overflow-hidden">
        <div className={cx('h-full rounded-full', pct > 90 ? 'bg-rose-500' : pct > 75 ? 'bg-amber-500' : 'bg-indigo-500')} style={{ width: `${pct}%` }} />
      </div>
      <div className="flex justify-between text-[11px] text-slate-500 mt-1">
        <span>
          {fmtSize(used)} 사용 ({pct.toFixed(0)}%)
        </span>
        <span>
          {fmtSize(Math.max(0, total - used))} 남음 / {fmtSize(total)}
        </span>
      </div>
    </div>
  )
}

export function Card({ title, icon, actions, children, className }: { title?: ReactNode; icon?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx('border border-slate-200 rounded-xl bg-white', className)}>
      {(title || actions) && (
        <div className="flex items-center gap-2 px-4 py-3 border-b border-slate-100">
          {icon && <span className="text-slate-500">{icon}</span>}
          <div className="font-semibold text-slate-800 text-sm flex-1 min-w-0">{title}</div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className="p-4">{children}</div>
    </section>
  )
}

export function Callout({ level = 'info', children, className }: { level?: 'error' | 'warning' | 'info' | 'success'; children: ReactNode; className?: string }) {
  const s = {
    error: ['bg-rose-50 border-rose-200 text-rose-800', XCircle],
    warning: ['bg-amber-50 border-amber-200 text-amber-900', AlertTriangle],
    info: ['bg-sky-50 border-sky-200 text-sky-900', Info],
    success: ['bg-emerald-50 border-emerald-200 text-emerald-800', CheckCircle2],
  } as const
  const [cls, Icon] = s[level]
  return (
    <div className={cx('flex gap-2 border rounded-lg px-3 py-2 text-sm', cls, className)}>
      <Icon className="w-4 h-4 shrink-0 mt-0.5" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

export function CommandBox({ command }: { command: string }) {
  return (
    <div className="relative group">
      <pre className="bg-slate-900 text-emerald-200 text-xs rounded-lg px-3 py-2.5 pr-10 overflow-x-auto whitespace-pre-wrap break-all font-mono">{command}</pre>
      <button
        className="absolute top-1.5 right-1.5 p-1 rounded text-slate-400 hover:text-white hover:bg-slate-700"
        title="복사"
        onClick={() => navigator.clipboard?.writeText(command).then(() => toast.success('복사했습니다'), () => toast.error('복사하지 못했습니다'))}
      >
        <Copy className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

export const pctOf = (used: number | null | undefined, total: number | null | undefined) => (used != null && total ? Math.round((used / total) * 100) : null)

export function KV({ k, children }: { k: ReactNode; children: ReactNode }) {
  return (
    <div className="flex gap-3 text-sm py-1">
      <div className="w-28 shrink-0 text-slate-500">{k}</div>
      <div className="min-w-0 flex-1 text-slate-800 break-all">{children}</div>
    </div>
  )
}
