import { forwardRef, ReactNode, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { X, Loader2 } from 'lucide-react'
import { cx } from '../lib/format'
import { avatarUrl } from '../lib/api'
import { isEmbedded } from '../lib/runtime'
import { useStore } from '../lib/store'
import type { User } from '../lib/types'

/* 공통 UI 컴포넌트. 페이지들은 이 컴포넌트들을 재사용한다. */

type BtnVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'success'
const btnStyles: Record<BtnVariant, string> = {
  primary: 'bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-indigo-300',
  secondary: 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-50 disabled:text-slate-400',
  ghost: 'text-slate-600 hover:bg-slate-100 disabled:text-slate-300',
  danger: 'bg-rose-600 text-white hover:bg-rose-700 disabled:bg-rose-300',
  success: 'bg-emerald-600 text-white hover:bg-emerald-700 disabled:bg-emerald-300',
}

export const Button = forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: 'sm' | 'md'; loading?: boolean; icon?: ReactNode }
>(function Button({ variant = 'primary', size = 'md', loading, icon, className, children, disabled, ...rest }, ref) {
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors whitespace-nowrap disabled:cursor-not-allowed',
        size === 'sm' ? 'text-xs px-2.5 py-1.5' : 'text-sm px-3.5 py-2',
        btnStyles[variant],
        className,
      )}
      {...rest}
    >
      {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : icon}
      {children}
    </button>
  )
})

export const IconButton = ({ className, title, children, active, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) => (
  <button
    title={title}
    aria-label={title}
    className={cx('p-1.5 rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 transition-colors', active && 'bg-slate-100 text-slate-900', className)}
    {...rest}
  >
    {children}
  </button>
)

export const Input = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return (
    <input
      ref={ref}
      className={cx(
        'w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500',
        className,
      )}
      {...rest}
    />
  )
})

export const Textarea = forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...rest }, ref) {
  return (
    <textarea
      ref={ref}
      className={cx(
        'w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500',
        className,
      )}
      {...rest}
    />
  )
})

export const Select = ({ className, children, ...rest }: React.SelectHTMLAttributes<HTMLSelectElement>) => (
  <select
    className={cx(
      'rounded-md border border-slate-300 bg-white px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500',
      className,
    )}
    {...rest}
  >
    {children}
  </select>
)

export const Field = ({ label, hint, children, className }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) => (
  <label className={cx('block', className)}>
    <span className="block text-xs font-semibold text-slate-600 mb-1">{label}</span>
    {children}
    {hint && <span className="block text-xs text-slate-400 mt-1">{hint}</span>}
  </label>
)

export const Toggle = ({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean }) => (
  <label className={cx('inline-flex items-center gap-2 select-none', disabled ? 'opacity-50' : 'cursor-pointer')}>
    <span
      onClick={() => !disabled && onChange(!checked)}
      className={cx('relative w-9 h-5 rounded-full transition-colors', checked ? 'bg-indigo-600' : 'bg-slate-300')}
    >
      <span className={cx('absolute top-0.5 w-4 h-4 bg-white rounded-full shadow transition-all', checked ? 'left-[18px]' : 'left-0.5')} />
    </span>
    {label && <span className="text-sm text-slate-700">{label}</span>}
  </label>
)

export const Badge = ({ children, color = 'slate', className }: { children: ReactNode; color?: 'slate' | 'indigo' | 'green' | 'amber' | 'rose' | 'sky' | 'violet'; className?: string }) => {
  const c = {
    slate: 'bg-slate-100 text-slate-700',
    indigo: 'bg-indigo-100 text-indigo-700',
    green: 'bg-emerald-100 text-emerald-700',
    amber: 'bg-amber-100 text-amber-800',
    rose: 'bg-rose-100 text-rose-700',
    sky: 'bg-sky-100 text-sky-700',
    violet: 'bg-violet-100 text-violet-700',
  }[color]
  return <span className={cx('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium', c, className)}>{children}</span>
}

export const Spinner = ({ className }: { className?: string }) => <Loader2 className={cx('w-5 h-5 animate-spin text-slate-400', className)} />

export const Empty = ({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) => (
  <div className="flex flex-col items-center justify-center text-center py-16 px-6 text-slate-500">
    {icon && <div className="mb-3 text-slate-300">{icon}</div>}
    <div className="font-medium text-slate-700">{title}</div>
    {children && <div className="text-sm mt-1">{children}</div>}
  </div>
)

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  width = 'max-w-lg',
}: {
  open: boolean
  onClose: () => void
  title?: ReactNode
  children: ReactNode
  footer?: ReactNode
  width?: string
}) {
  useEffect(() => {
    if (!open) return
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [open, onClose])
  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onMouseDown={onClose}>
      <div className={cx('w-full bg-white rounded-xl shadow-2xl max-h-[90vh] flex flex-col', width)} onMouseDown={(e) => e.stopPropagation()}>
        {title && (
          <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200">
            <div className="font-semibold text-slate-900">{title}</div>
            <IconButton onClick={onClose} title="닫기">
              <X className="w-4 h-4" />
            </IconButton>
          </div>
        )}
        <div className="px-5 py-4 overflow-y-auto">{children}</div>
        {footer && <div className="px-5 py-3 border-t border-slate-200 flex justify-end gap-2 bg-slate-50 rounded-b-xl">{footer}</div>}
      </div>
    </div>,
    document.body,
  )
}

export function Avatar({ user, userId, size = 32, presence }: { user?: User; userId?: string; size?: number; presence?: boolean }) {
  const u = useStore((s) => user ?? (userId ? s.users[userId] : undefined))
  const online = useStore((s) => (u ? s.online.has(u.id) : false))
  const [imgOk, setImgOk] = useState(true)
  const initial = (u?.name ?? '?').trim().slice(0, 1).toUpperCase()
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {u?.avatarFileId && imgOk ? (
        <img src={avatarUrl(u.id, u.avatarFileId)} onError={() => setImgOk(false)} className="w-full h-full rounded-md object-cover" alt="" />
      ) : (
        <span
          className="w-full h-full rounded-md flex items-center justify-center text-white font-semibold"
          style={{ background: u?.avatarColor ?? '#94a3b8', fontSize: size * 0.45 }}
        >
          {initial}
        </span>
      )}
      {presence && (
        <span
          className={cx('absolute -bottom-0.5 -right-0.5 rounded-full border-2 border-white', online ? 'bg-emerald-500' : 'bg-slate-300')}
          style={{ width: Math.max(8, size * 0.3), height: Math.max(8, size * 0.3) }}
        />
      )}
    </span>
  )
}

export function Tabs<T extends string>({ value, onChange, items, className }: { value: T; onChange: (v: T) => void; items: { value: T; label: ReactNode }[]; className?: string }) {
  return (
    <div className={cx('flex gap-1 border-b border-slate-200', className)}>
      {items.map((it) => (
        <button
          key={it.value}
          onClick={() => onChange(it.value)}
          className={cx(
            'px-3 py-2 text-sm font-medium border-b-2 -mb-px transition-colors',
            value === it.value ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-500 hover:text-slate-800',
          )}
        >
          {it.label}
        </button>
      ))}
    </div>
  )
}

/** 드롭다운 메뉴 */
export function Menu({
  trigger,
  children,
  align = 'right',
  up,
}: {
  trigger: (open: () => void) => ReactNode
  children: (close: () => void) => ReactNode
  align?: 'left' | 'right'
  /** 화면 아래쪽(입력창 등)에서는 위로 연다 */
  up?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<React.CSSProperties>({})
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const r = ref.current!.getBoundingClientRect()
    setPos({
      ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }),
      ...(align === 'right' ? { right: window.innerWidth - r.right } : { left: r.left }),
    })
    const h = (e: MouseEvent) => {
      const t = e.target as Node
      if (!ref.current?.contains(t) && !menuRef.current?.contains(t)) setOpen(false)
    }
    const close = (e: Event) => !menuRef.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', h)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', h)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [open, up, align])
  return (
    <div className="relative" ref={ref} data-menu-open={open || undefined}>
      {trigger(() => setOpen((v) => !v))}
      {open &&
        createPortal(
          <div ref={menuRef} style={pos} className="fixed z-50 min-w-44 max-h-[70vh] overflow-y-auto bg-white rounded-lg shadow-lg border border-slate-200 py-1">
            {children(() => setOpen(false))}
          </div>,
          document.body,
        )}
    </div>
  )
}
export const MenuItem = ({ onClick, children, danger, icon }: { onClick: () => void; children: ReactNode; danger?: boolean; icon?: ReactNode }) => (
  <button onClick={onClick} className={cx('w-full flex items-center gap-2 text-left px-3 py-1.5 text-sm hover:bg-slate-100', danger ? 'text-rose-600' : 'text-slate-700')}>
    {icon}
    {children}
  </button>
)

/** 사용자 선택 (다중) */
export function UserPicker({ value, onChange, exclude = [], placeholder = '이름으로 검색' }: { value: string[]; onChange: (ids: string[]) => void; exclude?: string[]; placeholder?: string }) {
  const users = useStore((s) => s.users)
  const [q, setQ] = useState('')
  const list = Object.values(users).filter(
    (u) => u.role !== 'bot' && u.active && !exclude.includes(u.id) && !value.includes(u.id) && (u.name + u.handle + (u.email ?? '')).toLowerCase().includes(q.toLowerCase()),
  )
  return (
    <div>
      <div className="flex flex-wrap gap-1 mb-2">
        {value.map((id) => (
          <span key={id} className="inline-flex items-center gap-1 bg-indigo-50 text-indigo-700 rounded px-2 py-0.5 text-sm">
            {users[id]?.name}
            <button onClick={() => onChange(value.filter((x) => x !== id))}>
              <X className="w-3 h-3" />
            </button>
          </span>
        ))}
      </div>
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={placeholder} />
      <div className="max-h-48 overflow-y-auto mt-1 border border-slate-100 rounded-md">
        {list.slice(0, 30).map((u) => (
          <button key={u.id} onClick={() => onChange([...value, u.id])} className="w-full flex items-center gap-2 px-2 py-1.5 hover:bg-slate-50 text-left">
            <Avatar user={u} size={22} />
            <span className="text-sm">{u.name}</span>
            <span className="text-xs text-slate-400">@{u.handle}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

/** 간단한 토스트 */
type Toast = { id: number; text: string; kind: 'info' | 'error' | 'success' }
let pushToast: (t: Omit<Toast, 'id'>) => void = () => {}
export const toast = {
  info: (text: string) => pushToast({ text, kind: 'info' }),
  error: (text: string) => pushToast({ text, kind: 'error' }),
  success: (text: string) => pushToast({ text, kind: 'success' }),
}
export function Toaster() {
  const [items, setItems] = useState<Toast[]>([])
  useEffect(() => {
    pushToast = (t) => {
      const id = Date.now() + Math.random()
      setItems((x) => [...x, { ...t, id }])
      setTimeout(() => setItems((x) => x.filter((i) => i.id !== id)), 4000)
    }
  }, [])
  return createPortal(
    <div className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2">
      {items.map((t) => (
        <div
          key={t.id}
          className={cx(
            'px-4 py-2.5 rounded-lg shadow-lg text-sm text-white max-w-sm',
            t.kind === 'error' ? 'bg-rose-600' : t.kind === 'success' ? 'bg-emerald-600' : 'bg-slate-800',
          )}
        >
          {t.text}
        </div>
      ))}
    </div>,
    document.body,
  )
}

/**
 * 확인 · 입력 · 알림 창. window.confirm/prompt/alert 대신 쓴다:
 * 앱의 WebView(iOS · macOS)에서는 그 창들이 뜨지 않고 바로 취소로 돌아오기 때문에 화면 안에서 묻는다.
 * <DialogHost /> 가 App 에 한 번 올라가 있고, 여러 번 부르면 차례대로 보여 준다.
 */
export type DialogOptions = {
  title?: string
  /** 확인 버튼 글자 (기본 "확인") */
  okLabel?: string
  /** 취소 버튼 글자 (기본 "취소") */
  cancelLabel?: string
  /** 지우기처럼 되돌릴 수 없는 동작: 확인 버튼을 빨갛게 */
  danger?: boolean
}
export type PromptOptions = DialogOptions & { initial?: string; placeholder?: string; type?: string }
type DialogReq = {
  id: number
  kind: 'confirm' | 'prompt' | 'alert'
  message: string
  opts: PromptOptions
  resolve: (v: boolean | string | null) => void
}
let dialogQueue: DialogReq[] = []
let dialogSeq = 0
const dialogSubs = new Set<() => void>()
const subscribeDialog = (fn: () => void) => {
  dialogSubs.add(fn)
  return () => void dialogSubs.delete(fn)
}
const currentDialog = () => dialogQueue[0]
function openDialog(kind: DialogReq['kind'], message: string, opts: PromptOptions) {
  return new Promise<boolean | string | null>((resolve) => {
    dialogQueue = [...dialogQueue, { id: ++dialogSeq, kind, message, opts, resolve }]
    dialogSubs.forEach((fn) => fn())
  })
}
function settleDialog(req: DialogReq, value: boolean | string | null) {
  if (!dialogQueue.includes(req)) return
  dialogQueue = dialogQueue.filter((r) => r !== req)
  dialogSubs.forEach((fn) => fn())
  req.resolve(value)
}
/** 확인을 누르면 true, 취소 · Esc · 바깥을 누르면 false */
export const confirmDialog = (message: string, opts: DialogOptions = {}) => openDialog('confirm', message, opts) as Promise<boolean>
/** 확인을 누르면 입력한 글자, 취소하면 null */
export const promptDialog = (message: string, opts: PromptOptions = {}) => openDialog('prompt', message, opts) as Promise<string | null>
/** 알림만 하고 닫는다 */
export const alertDialog = (message: string, opts: Omit<DialogOptions, 'cancelLabel'> = {}) => openDialog('alert', message, opts).then(() => undefined)

export function DialogHost() {
  const req = useSyncExternalStore(subscribeDialog, currentDialog)
  return req ? <DialogView key={req.id} req={req} /> : null
}

const dialogBtnFocus = 'focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-indigo-500/60'
function DialogView({ req }: { req: DialogReq }) {
  const { kind, message, opts } = req
  const [value, setValue] = useState(opts.initial ?? '')
  const valueRef = useRef(value)
  valueRef.current = value
  const box = useRef<HTMLDivElement>(null)
  const okRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const titleId = useId()
  const textId = useId()

  useEffect(() => {
    const finish = (ok: boolean) => settleDialog(req, kind === 'prompt' ? (ok ? valueRef.current : null) : kind === 'alert' ? true : ok)
    const before = document.activeElement as HTMLElement | null
    if (kind === 'prompt') {
      inputRef.current?.focus()
      inputRef.current?.select()
    } else okRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      // 창이 떠 있는 동안에는 아래 화면(다른 모달의 Esc, 단축키)이 키를 받지 않게 한다
      e.stopPropagation()
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        finish(false)
      } else if (e.key === 'Enter') {
        // 취소 버튼에 초점이 있으면 그 버튼이 눌리게 둔다
        const el = document.activeElement
        if (el instanceof HTMLButtonElement && el !== okRef.current && box.current?.contains(el)) return
        e.preventDefault()
        // 이 창을 띄운 Enter 를 계속 누르고 있어서 바로 확인되는 일이 없게
        if (!e.repeat) finish(true)
      } else if (e.key === 'Tab') {
        const els = Array.from(box.current?.querySelectorAll<HTMLElement>('input, button') ?? [])
        if (!els.length) return
        const i = els.indexOf(document.activeElement as HTMLElement)
        e.preventDefault()
        els[(i < 0 ? 0 : i + (e.shiftKey ? -1 : 1) + els.length) % els.length].focus()
      }
    }
    // 초점이 창 밖으로 나가면(다른 곳에서 focus() 를 불렀을 때) 다시 가져온다
    const onFocus = (e: FocusEvent) => {
      if (box.current && e.target instanceof Node && !box.current.contains(e.target)) (kind === 'prompt' ? inputRef.current : okRef.current)?.focus()
    }
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('focusin', onFocus)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.removeEventListener('focusin', onFocus)
      if (before?.isConnected) before.focus?.()
    }
  }, [req, kind])

  const done = (ok: boolean) => settleDialog(req, kind === 'prompt' ? (ok ? value : null) : kind === 'alert' ? true : ok)
  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/50 p-4" onMouseDown={() => done(false)}>
      <div
        ref={box}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={opts.title ? titleId : textId}
        aria-describedby={opts.title ? textId : undefined}
        className="w-full max-w-sm bg-white rounded-xl shadow-2xl max-h-[90vh] flex flex-col"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="px-5 pt-5 pb-4 overflow-y-auto">
          {opts.title && (
            <div id={titleId} className="font-semibold text-slate-900 mb-1.5">
              {opts.title}
            </div>
          )}
          <div id={textId} className="text-sm text-slate-800 whitespace-pre-wrap break-words">
            {message}
          </div>
          {kind === 'prompt' && (
            <Input
              ref={inputRef}
              className="mt-3"
              type={opts.type ?? 'text'}
              value={value}
              placeholder={opts.placeholder}
              aria-labelledby={textId}
              onChange={(e) => setValue(e.target.value)}
            />
          )}
        </div>
        <div className="px-5 py-3 border-t border-slate-200 flex justify-end gap-2 bg-slate-50 rounded-b-xl">
          {kind !== 'alert' && (
            <Button variant="secondary" className={dialogBtnFocus} onClick={() => done(false)}>
              {opts.cancelLabel ?? '취소'}
            </Button>
          )}
          <Button ref={okRef} variant={opts.danger ? 'danger' : 'primary'} className={cx(dialogBtnFocus, opts.danger && 'focus:ring-rose-500/60')} onClick={() => done(true)}>
            {opts.okLabel ?? '확인'}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** 페이지 공통 헤더 */
/** 화면 제목 줄. 폰에서는 children(검색창 등)이 제목 아래 줄로 내려간다 */
export const PageHeader = ({ title, icon, actions, children }: { title: ReactNode; icon?: ReactNode; actions?: ReactNode; children?: ReactNode }) => (
  <div className="min-h-14 shrink-0 border-b border-slate-200 px-3 md:px-5 py-2 md:py-0 flex flex-wrap md:flex-nowrap items-center gap-2 md:gap-3 bg-white">
    {icon && <span className="text-slate-500">{icon}</span>}
    {/* 앱 화면 안에서는 네이티브 헤더가 제목을 보여준다 */}
    {isEmbedded() ? <h1 className="sr-only">{title}</h1> : <h1 className="font-semibold text-slate-900 text-[15px] whitespace-nowrap">{title}</h1>}
    {children ? <div className="order-last md:order-none w-full md:w-auto md:flex-1 min-w-0">{children}</div> : <div className="flex-1" />}
    {children && <div className="flex-1 md:hidden" />}
    {actions && <div className="flex items-center gap-2">{actions}</div>}
  </div>
)

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ data?: T; error?: Error; loading: boolean }>({ loading: true })
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let alive = true
    setState((s) => ({ ...s, loading: true }))
    fn()
      .then((data) => alive && setState({ data, loading: false }))
      .catch((error) => alive && setState({ error, loading: false }))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick])
  return { ...state, reload: () => setTick((t) => t + 1), setData: (data: T) => setState({ data, loading: false }) }
}
