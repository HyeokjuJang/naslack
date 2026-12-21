/**
 * 앱의 첫 화면. 앱에 내장되어 있어 네트워크 없이 바로 뜬다.
 * 화면은 location.hash 로 고른다: (없음) 시작 · #no-server · #servers · #offline[=이유] · #open=<링크>
 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { ArrowLeft, ChevronRight, CircleCheck, ExternalLink, Link2, Play, ShieldAlert, Trash2, TriangleAlert, WifiOff } from 'lucide-react'
import { Button, Input, Spinner } from '../components/ui'
import { cx } from '../lib/format'
import { native } from '../lib/native'
import {
  ADDRESS_PLACEHOLDER,
  DEMO_ADDRESSES,
  HTTPS_FIXES,
  HTTPS_GUIDE_URL,
  INSECURE_HTTP_WARNING,
  NO_SERVER_POINTS,
  PROBE_ERRORS,
  PUBLIC_DEMO,
  startGuideUrl,
} from './config'
import { candidates, connect, displayHost, enterDemo, probeServer, serverRemove } from './state'
import type { ProbeErrorCode, ProbeOk, SavedServer, ShellState } from './state'

/* ───────── 화면 고르기 ───────── */

type View =
  | { name: 'start' }
  | { name: 'no-server' }
  | { name: 'servers' }
  | { name: 'offline'; reason: ProbeErrorCode | null }
  | { name: 'open'; raw: string }

const CODES: readonly string[] = Object.keys(PROBE_ERRORS)

function parseView(hash: string): View {
  const h = hash.replace(/^#/, '')
  if (h === 'no-server') return { name: 'no-server' }
  if (h === 'servers') return { name: 'servers' }
  if (h === 'offline' || h.startsWith('offline=')) {
    const r = h.slice('offline='.length)
    return { name: 'offline', reason: CODES.includes(r) ? (r as ProbeErrorCode) : null }
  }
  if (h.startsWith('open=')) return { name: 'open', raw: h.slice('open='.length) }
  return { name: 'start' }
}

const onHash = (fn: () => void) => {
  window.addEventListener('hashchange', fn)
  return () => window.removeEventListener('hashchange', fn)
}
const useHash = () => useSyncExternalStore(onHash, () => location.hash)

/** 화면 이동. 해시를 바꾸므로 뒤로 가기(안드로이드 뒤로 버튼 포함)가 그대로 동작한다. */
const go = (hash: '' | '#no-server' | '#servers') => {
  if (hash) location.hash = hash
  else if (location.hash) {
    history.pushState(null, '', location.pathname + location.search)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  }
}

/** 데모를 켜고 내장 UI 를 다시 불러온다. 해시만 다른 주소로는 새로 불러오지 않으므로 주소를 바꾼 뒤 reload 한다. */
async function startDemo(loggedIn: boolean) {
  await enterDemo(loggedIn)
  history.replaceState(null, '', loggedIn ? '/' : '/login')
  location.reload()
}

/** 심사용 주소(`demo`)인지. 어디에도 접속하기 전에 글자로만 비교한다. */
const isDemoAddress = (input: string) =>
  DEMO_ADDRESSES.includes(
    input
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/[/?#].*$/, ''),
  )

function usePlatformTag(): string | null {
  const [tag, setTag] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void native.appInfo().then((info) => {
      if (!alive) return
      const map: Record<string, string> = { ios: 'ios', android: 'android', macos: 'mac', windows: 'win' }
      if (info) return setTag(map[info.platform] ?? null)
      const ua = navigator.userAgent
      setTag(/Android/i.test(ua) ? 'android' : /iPhone|iPad|iPod/i.test(ua) ? 'ios' : /Mac/i.test(ua) ? 'mac' : /Windows/i.test(ua) ? 'win' : null)
    })
    return () => {
      alive = false
    }
  }, [])
  return tag
}

/* ───────── 연결 흐름 ───────── */

type Phase =
  | { k: 'idle' }
  | { k: 'probing'; label: string }
  | { k: 'warn'; result: ProbeOk }
  | { k: 'connecting'; result: ProbeOk }
  | { k: 'error'; code: ProbeErrorCode; origin?: string }

interface StartOptions {
  path?: string
  remember?: boolean
  /** 전에 이미 연결했던 서버: 암호화 경고를 다시 묻지 않는다 */
  trusted?: boolean
  /** 실패해도 화면을 바꾸지 않고 조용히 다시 시도할 때 */
  silent?: boolean
}

function useConnect() {
  const [phase, setPhase] = useState<Phase>({ k: 'idle' })
  const seq = useRef(0)
  const pending = useRef<StartOptions>({})

  const finish = useCallback(async (result: ProbeOk, o: StartOptions) => {
    setPhase({ k: 'connecting', result })
    try {
      await connect(result.origin, { workspaceName: result.workspaceName, path: o.path, remember: o.remember })
    } catch (e) {
      console.warn('[shell] connect', e)
      setPhase({ k: 'error', code: 'refused', origin: result.origin })
    }
  }, [])

  const start = useCallback(
    async (input: string, o: StartOptions = {}) => {
      const id = ++seq.current
      pending.current = o
      if (!o.silent) setPhase({ k: 'probing', label: displayHost(candidates(input)[0] ?? input.trim()) })
      const r = await probeServer(input)
      if (id !== seq.current) return
      if (!r.ok) return setPhase({ k: 'error', code: r.error, origin: r.origin })
      if (r.warnings.includes('insecure_http') && !o.trusted) return setPhase({ k: 'warn', result: r })
      await finish(r, o)
    },
    [finish],
  )

  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const proceed = useCallback(() => {
    const p = phaseRef.current
    if (p.k === 'warn') void finish(p.result, pending.current)
  }, [finish])

  const reset = useCallback(() => {
    seq.current++
    setPhase({ k: 'idle' })
  }, [])

  // 화면을 떠난 뒤에 끝난 확인은 버린다 (다른 화면으로 옮겼는데 뒤늦게 연결되어 버리지 않게)
  useEffect(
    () => () => {
      seq.current++
    },
    [],
  )

  // 서버 화면에서 뒤로 돌아왔을 때 "연결합니다"에 멈춰 있지 않게 한다
  useEffect(() => {
    const back = (e: PageTransitionEvent) => {
      if (e.persisted) reset()
    }
    window.addEventListener('pageshow', back)
    return () => window.removeEventListener('pageshow', back)
  }, [reset])

  return { phase, start, proceed, reset, busy: phase.k === 'probing' || phase.k === 'connecting' }
}

/* ───────── 공통 조각 ───────── */

const BIG = 'w-full h-12 rounded-xl! text-[15px]! focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500'
const LINK = 'rounded-md font-medium text-indigo-600 hover:text-indigo-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500'

function Frame({ children }: { children: ReactNode }) {
  return (
    <div
      className="min-h-full flex flex-col sm:items-center sm:justify-center bg-gradient-to-br from-[#1f1a3d] via-indigo-950 to-indigo-900 sm:py-8"
      style={{ paddingTop: 'env(safe-area-inset-top)', paddingLeft: 'env(safe-area-inset-left)', paddingRight: 'env(safe-area-inset-right)' }}
    >
      <header className="flex items-center gap-2.5 px-6 pt-7 pb-6 sm:p-0 sm:mb-6 text-white select-none">
        <img src="/favicon.svg" width={36} height={36} className="w-9 h-9 rounded-lg" alt="" />
        <span className="text-xl font-bold tracking-tight">NASlack</span>
      </header>
      <main
        className="flex-1 sm:flex-none w-full sm:w-[420px] sm:min-h-[460px] flex flex-col bg-white rounded-t-3xl sm:rounded-2xl sm:shadow-2xl px-6 pt-7 sm:p-8"
        style={{ paddingBottom: 'max(1.75rem, env(safe-area-inset-bottom))' }}
      >
        {children}
      </main>
    </div>
  )
}

function Title({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="mb-6">
      <h1 className="text-[22px] leading-snug font-bold text-slate-900 break-keep">{children}</h1>
      {sub && <p className="mt-1.5 text-sm text-slate-500 break-keep">{sub}</p>}
    </div>
  )
}

function Back({ to = '', children = '돌아가기' }: { to?: '' | '#servers'; children?: ReactNode }) {
  return (
    <button type="button" onClick={() => go(to)} className={cx(LINK, 'self-start -ml-1 mb-4 inline-flex items-center gap-1 h-9 px-1 text-sm text-slate-500! hover:text-slate-800!')}>
      <ArrowLeft className="w-4 h-4" />
      {children}
    </button>
  )
}

function Card({ tone, icon, title, children }: { tone: 'rose' | 'amber'; icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div role="alert" className={cx('rounded-xl border p-4 text-sm', tone === 'rose' ? 'border-rose-200 bg-rose-50 text-rose-900' : 'border-amber-200 bg-amber-50 text-amber-900')}>
      <div className="flex gap-2.5">
        <span className={cx('shrink-0 mt-0.5', tone === 'rose' ? 'text-rose-500' : 'text-amber-500')}>{icon}</span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold break-keep">{title}</p>
          {children}
        </div>
      </div>
    </div>
  )
}

function ErrorCard({ code, origin }: { code: ProbeErrorCode; origin?: string }) {
  const c = PROBE_ERRORS[code]
  const Icon = code === 'tls_untrusted' || code === 'cleartext_blocked' ? ShieldAlert : code === 'timeout' || code === 'refused' ? WifiOff : TriangleAlert
  return (
    <Card tone="rose" icon={<Icon className="w-5 h-5" />} title={c.title}>
      {c.body && <p className="mt-1 text-rose-800/90 break-keep">{c.body}</p>}
      {origin && <p className="mt-1 text-xs text-rose-700/70 break-all">{displayHost(origin)}</p>}
      {c.httpsGuide && (
        <>
          {code === 'tls_untrusted' && (
            <ul className="mt-2.5 space-y-1 text-rose-800/90">
              {HTTPS_FIXES.map((t) => (
                <li key={t} className="flex gap-2">
                  <span className="mt-2 w-1 h-1 rounded-full bg-rose-400 shrink-0" />
                  <span className="break-keep">{t}</span>
                </li>
              ))}
            </ul>
          )}
          <button type="button" onClick={() => void native.openExternal(HTTPS_GUIDE_URL)} className={cx(LINK, 'mt-3 inline-flex items-center gap-1 min-h-9 text-rose-700! hover:text-rose-900! underline underline-offset-2')}>
            해결 방법 보기
            <ExternalLink className="w-3.5 h-3.5" />
          </button>
        </>
      )}
    </Card>
  )
}

/** 암호화되지 않은 사내 주소 경고. 그래도 연결할 수 있다. */
function WarnCard({ result, onProceed, onCancel }: { result: ProbeOk; onProceed: () => void; onCancel: () => void }) {
  return (
    <Card tone="amber" icon={<TriangleAlert className="w-5 h-5" />} title={INSECURE_HTTP_WARNING.title}>
      <p className="mt-1 text-amber-800/90 break-keep">{INSECURE_HTTP_WARNING.body}</p>
      <p className="mt-1 text-xs text-amber-700/80 break-all">
        {result.workspaceName ? `${result.workspaceName} · ` : ''}
        {displayHost(result.origin)}
      </p>
      <div className="mt-3 flex gap-2">
        {/* 초점은 취소에 둔다: 주소 칸에서 Enter 를 한 번 더 눌러도 경고를 건너뛰지 않는다 */}
        <Button type="button" variant="secondary" className="h-11 flex-1 rounded-lg!" onClick={onCancel} autoFocus>
          취소
        </Button>
        <Button type="button" className="h-11 flex-1 rounded-lg! bg-amber-600! hover:bg-amber-700!" onClick={onProceed}>
          그래도 연결
        </Button>
      </div>
    </Card>
  )
}

/** 확인이 끝나 서버 화면으로 넘어가는 중 */
function Connecting({ result }: { result: ProbeOk }) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center text-center py-10" role="status" aria-live="polite">
      <CircleCheck className="w-12 h-12 text-emerald-500" />
      <p className="mt-4 text-lg font-bold text-slate-900 break-keep">{result.workspaceName ? `${result.workspaceName}에 연결합니다` : '서버에 연결합니다'}</p>
      <p className="mt-1 text-sm text-slate-500 break-all">{displayHost(result.origin)}</p>
      <Spinner className="mt-6" />
    </div>
  )
}

function Status({ phase, onProceed, onCancel }: { phase: Phase; onProceed: () => void; onCancel: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  // 휴대폰에서 카드가 화면 아래로 밀려 있으면 보이는 곳까지 올린다
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [phase])
  if (phase.k !== 'error' && phase.k !== 'warn') return null
  return (
    <div ref={ref} className="scroll-mb-6">
      {phase.k === 'error' ? <ErrorCard code={phase.code} origin={phase.origin} /> : <WarnCard result={phase.result} onProceed={onProceed} onCancel={onCancel} />}
    </div>
  )
}

/** 주소에서 호스트만 (이름 없는 서버의 제목) */
const hostOf = (origin: string) => {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}
const serverName = (s: SavedServer) => s.workspaceName.trim() || hostOf(s.origin)
const initial = (s: SavedServer) => serverName(s).charAt(0).toUpperCase() || 'N'

function ServerRows({ servers, busyOrigin, disabled, onPick, onRemove }: { servers: SavedServer[]; busyOrigin: string | null; disabled: boolean; onPick: (s: SavedServer) => void; onRemove?: (s: SavedServer) => void }) {
  const [confirming, setConfirming] = useState<string | null>(null)
  return (
    <ul className="rounded-xl border border-slate-200 divide-y divide-slate-200 overflow-hidden">
      {servers.map((s) => (
        <li key={s.origin} className="flex items-stretch bg-white">
          <button
            type="button"
            disabled={disabled}
            onClick={() => onPick(s)}
            className="flex-1 min-w-0 flex items-center gap-3 px-3.5 min-h-[60px] text-left hover:bg-slate-50 active:bg-slate-100 disabled:opacity-60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-500"
          >
            <span className="shrink-0 w-10 h-10 rounded-lg bg-indigo-600 text-white font-bold flex items-center justify-center">{initial(s)}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold text-slate-900">{serverName(s)}</span>
              <span className="block truncate text-xs text-slate-500">{displayHost(s.origin)}</span>
            </span>
            {busyOrigin === s.origin ? <Spinner className="shrink-0" /> : !onRemove && <ChevronRight className="shrink-0 w-5 h-5 text-slate-400" />}
          </button>
          {onRemove &&
            (confirming === s.origin ? (
              <span className="flex items-center gap-1 pr-2">
                <Button type="button" size="sm" variant="danger" className="h-9" onClick={() => onRemove(s)} autoFocus>
                  삭제
                </Button>
                <Button type="button" size="sm" variant="ghost" className="h-9" onClick={() => setConfirming(null)}>
                  취소
                </Button>
              </span>
            ) : (
              <button
                type="button"
                title="목록에서 삭제"
                aria-label={`${serverName(s)} 목록에서 삭제`}
                onClick={() => setConfirming(s.origin)}
                className="shrink-0 w-12 flex items-center justify-center text-slate-400 hover:text-rose-600 hover:bg-rose-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-500"
              >
                <Trash2 className="w-[18px] h-[18px]" />
              </button>
            ))}
        </li>
      ))}
    </ul>
  )
}

function FooterLinks({ demo = true }: { demo?: boolean }) {
  return (
    <div className="mt-auto pt-8 flex flex-col items-center gap-1">
      <button type="button" onClick={() => go('#no-server')} className={cx(LINK, 'h-10 px-3 text-sm')}>
        아직 서버가 없어요
      </button>
      {demo && PUBLIC_DEMO && (
        <button type="button" onClick={() => void startDemo(true)} className={cx(LINK, 'h-10 px-3 text-sm inline-flex items-center gap-1.5 text-slate-600! hover:text-slate-900!')}>
          <Play className="w-3.5 h-3.5" />
          데모 둘러보기
        </button>
      )}
    </div>
  )
}

/* ───────── 시작 · 서버 목록 ───────── */

function ServerPicker({ state, setState, manage }: { state: ShellState; setState: (s: ShellState) => void; manage: boolean }) {
  const c = useConnect()
  const [address, setAddress] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const fieldId = useId()
  const hintId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const servers = state.servers

  // 키보드가 있는 기기에서만 바로 입력할 수 있게 한다 (휴대폰에서 키보드가 화면을 가리지 않도록)
  useEffect(() => {
    if (!servers.length && window.matchMedia('(hover: hover) and (pointer: fine)').matches) inputRef.current?.focus()
  }, [servers.length])

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const text = address.trim()
    if (!text || c.busy) return
    if (isDemoAddress(text)) return void startDemo(false)
    setPicked(null)
    void c.start(text)
  }
  const pick = (s: SavedServer) => {
    if (c.busy) return
    setPicked(s.origin)
    void c.start(s.origin, { trusted: true })
  }
  const remove = async (s: SavedServer) => setState(await serverRemove(s.origin))
  const cancel = () => {
    c.reset()
    setPicked(null)
    inputRef.current?.focus()
  }

  if (c.phase.k === 'connecting') return <Connecting result={c.phase.result} />

  const probing = c.phase.k === 'probing'
  const typing = probing && !picked
  return (
    <>
      {manage && <Back>처음으로</Back>}
      <Title sub={manage ? '연결할 서버를 고르거나 새 주소를 입력하세요.' : undefined}>{manage ? '서버 바꾸기' : '회사 NASlack 서버에 연결합니다'}</Title>

      {servers.length > 0 && (
        <section className="mb-6" aria-label="저장된 서버">
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-xs font-semibold text-slate-500">저장된 서버</h2>
            {!manage && (
              <button type="button" onClick={() => go('#servers')} className={cx(LINK, 'text-xs px-1 py-1')}>
                관리
              </button>
            )}
          </div>
          <ServerRows servers={servers} busyOrigin={probing ? picked : null} disabled={c.busy} onPick={pick} onRemove={manage ? (s) => void remove(s) : undefined} />
        </section>
      )}

      <form onSubmit={submit} noValidate>
        <label htmlFor={fieldId} className="block text-sm font-semibold text-slate-700 mb-1.5">
          {servers.length > 0 ? '다른 서버 주소' : '서버 주소'}
        </label>
        <Input
          ref={inputRef}
          id={fieldId}
          name="server"
          value={address}
          onChange={(e) => {
            setAddress(e.target.value)
            if (c.phase.k === 'error' || c.phase.k === 'warn') c.reset()
          }}
          placeholder={ADDRESS_PLACEHOLDER}
          type="text"
          inputMode="url"
          enterKeyHint="go"
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          aria-describedby={hintId}
          className="h-12 rounded-xl! text-base! px-3.5!"
        />
        {/* 높이를 고정해 연결 중 문구로 바뀔 때 아래가 밀리지 않게 한다 */}
        <p id={hintId} className="mt-2 h-5 text-[13px] leading-5 text-slate-500 truncate" aria-live="polite">
          {c.phase.k === 'probing' && typing ? `${c.phase.label}에 연결하는 중입니다…` : '주소는 회사 관리자에게 물어보세요.'}
        </p>
        <Button type="submit" className={cx(BIG, 'mt-4')} loading={typing} disabled={!address.trim() || c.busy}>
          연결
        </Button>
      </form>

      {(c.phase.k === 'error' || c.phase.k === 'warn') && (
        <div className="mt-4">
          <Status phase={c.phase} onProceed={c.proceed} onCancel={cancel} />
        </div>
      )}

      <FooterLinks />
    </>
  )
}

/* ───────── 아직 서버가 없어요 ───────── */

function NoServer() {
  const platform = usePlatformTag()
  return (
    <>
      <Back />
      <Title>아직 서버가 없어요</Title>
      <ol className="space-y-4">
        {NO_SERVER_POINTS.map((t, i) => (
          <li key={t} className="flex gap-3">
            <span className="shrink-0 w-7 h-7 rounded-full bg-indigo-50 text-indigo-700 text-sm font-bold flex items-center justify-center">{i + 1}</span>
            <p className="pt-0.5 text-[15px] leading-relaxed text-slate-700 break-keep">{t}</p>
          </li>
        ))}
      </ol>
      <div className="mt-auto pt-8 space-y-2.5">
        <Button type="button" className={BIG} icon={<ExternalLink className="w-4 h-4" />} onClick={() => void native.openExternal(startGuideUrl(platform))}>
          설치 방법 보기
        </Button>
        {PUBLIC_DEMO && (
          <Button type="button" variant="secondary" className={BIG} icon={<Play className="w-4 h-4" />} onClick={() => void startDemo(true)}>
            데모 둘러보기
          </Button>
        )}
      </div>
    </>
  )
}

/* ───────── 연결할 수 없음 ───────── */

const RETRY_MS = 5000

function Offline({ state, reason }: { state: ShellState; reason: ProbeErrorCode | null }) {
  const c = useConnect()
  const server = state.servers.find((s) => s.origin === state.current) ?? null
  const origin = server?.origin ?? state.current
  const [manual, setManual] = useState(false)
  const phaseRef = useRef(c.phase)
  phaseRef.current = c.phase
  /** 진행 중인 확인의 번호. 자동 재시도는 앞의 확인이 끝난 뒤에만 다시 시작한다 (끝나기 전에 덮어쓰면 결과를 영영 못 받는다). */
  const running = useRef(0)
  const runs = useRef(0)
  const start = c.start

  const retry = useCallback(
    (byHand: boolean) => {
      if (!origin || phaseRef.current.k === 'connecting') return
      if (running.current && !byHand) return
      const id = ++runs.current
      running.current = id
      setManual(byHand)
      void start(origin, { trusted: true, silent: !byHand }).finally(() => {
        if (running.current === id) running.current = 0
      })
    },
    [origin, start],
  )

  // 보이는 동안 5초마다, 그리고 앱으로 돌아왔을 때 다시 시도한다
  useEffect(() => {
    if (!origin) return
    const tick = () => {
      if (document.visibilityState === 'visible') retry(false)
    }
    tick()
    const timer = setInterval(tick, RETRY_MS)
    document.addEventListener('visibilitychange', tick)
    window.addEventListener('online', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
      window.removeEventListener('online', tick)
      // 진행 중이던 확인은 useConnect 가 버린다. 다시 그려지면 바로 새로 시작할 수 있게 한다
      running.current = 0
    }
  }, [origin, retry])

  if (c.phase.k === 'connecting') return <Connecting result={c.phase.result} />

  const code = c.phase.k === 'error' ? c.phase.code : (reason ?? 'refused')
  const name = server?.workspaceName || (origin ? displayHost(origin) : '')
  return (
    <>
      <div className="flex flex-col items-center text-center pt-2">
        <span className="w-14 h-14 rounded-2xl bg-slate-100 text-slate-500 flex items-center justify-center">
          <WifiOff className="w-7 h-7" />
        </span>
        <h1 className="mt-4 text-[22px] leading-snug font-bold text-slate-900 break-keep">서버에 연결할 수 없습니다</h1>
        {origin && (
          <p className="mt-1.5 text-sm text-slate-500 break-all">
            {name}
            {server?.workspaceName ? ` · ${displayHost(origin)}` : ''}
          </p>
        )}
      </div>

      <div className="mt-6">{origin ? <ErrorCard code={code} /> : <p className="text-sm text-slate-500 text-center">연결할 서버가 정해져 있지 않습니다.</p>}</div>

      <div className="mt-5 space-y-2.5">
        {origin && (
          <Button type="button" className={BIG} loading={manual && c.phase.k === 'probing'} onClick={() => retry(true)}>
            다시 시도
          </Button>
        )}
        <Button type="button" variant="secondary" className={BIG} onClick={() => go('#servers')}>
          다른 서버 연결
        </Button>
      </div>
      {/* 높이 고정: 문구가 바뀌어도 아래가 밀리지 않는다 */}
      <p className="mt-3 h-5 text-center text-xs leading-5 text-slate-400" aria-live="polite">
        {origin ? '연결될 때까지 5초마다 다시 시도합니다.' : ''}
      </p>

      <FooterLinks demo={false} />
    </>
  )
}

/* ───────── 링크로 열기 (naslack://open) ───────── */

interface OpenTarget {
  origin: string
  path: string
}

/** `#open=` 뒤의 값: `server=<origin>&path=<경로>` 또는 naslack://open?… 전체 (인코딩된 채로 올 수 있다) */
function parseOpen(raw: string): OpenTarget | null {
  let text = raw
  try {
    text = decodeURIComponent(raw)
  } catch {
    // 그대로 읽는다
  }
  const q = new URLSearchParams(text.includes('?') ? text.slice(text.indexOf('?') + 1) : text)
  const path = q.get('path') || '/'
  let u: URL
  try {
    u = new URL(q.get('server') ?? '')
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.username || u.password) return null
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /[a-z][a-z0-9+.-]*:/i.test(path)) return null
  return { origin: u.origin, path }
}

function OpenLink({ raw }: { raw: string }) {
  const c = useConnect()
  const target = parseOpen(raw)

  if (!target) {
    return (
      <>
        <Title sub="링크가 잘렸거나 NASlack 링크가 아닙니다. 보낸 분에게 다시 받아 보세요.">링크를 열 수 없습니다</Title>
        <div className="mt-auto">
          <Button type="button" className={BIG} onClick={() => go('')}>
            처음으로
          </Button>
        </div>
      </>
    )
  }
  if (c.phase.k === 'connecting') return <Connecting result={c.phase.result} />

  const guest = target.path.startsWith('/join')
  const kind = target.path.startsWith('/invite') ? '초대 링크' : guest ? '게스트 참여 링크' : '링크'
  const probing = c.phase.k === 'probing'
  return (
    <>
      <div className="flex flex-col items-center text-center pt-2">
        <span className="w-14 h-14 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
          <Link2 className="w-7 h-7" />
        </span>
        <h1 className="mt-4 text-[22px] leading-snug font-bold text-slate-900 break-all">{displayHost(target.origin)}</h1>
        <p className="text-[22px] leading-snug font-bold text-slate-900">서버를 여시겠습니까?</p>
        <p className="mt-2 text-sm text-slate-500 break-keep">{kind}로 들어왔습니다. 아는 사람이 보낸 주소인지 확인하세요.</p>
      </div>

      {(c.phase.k === 'error' || c.phase.k === 'warn') && (
        <div className="mt-6">
          <Status phase={c.phase} onProceed={c.proceed} onCancel={c.reset} />
        </div>
      )}

      <div className="mt-auto pt-8 space-y-2.5">
        <Button type="button" className={BIG} loading={probing} disabled={c.phase.k === 'warn'} onClick={() => void c.start(target.origin, { path: target.path, remember: !guest })} autoFocus>
          열기
        </Button>
        <Button type="button" variant="secondary" className={BIG} disabled={probing} onClick={() => go('')}>
          취소
        </Button>
      </div>
    </>
  )
}

/* ───────── 진입점 ───────── */

export default function Onboarding({ initial: first }: { initial: ShellState }) {
  const [state, setState] = useState(first)
  const view = parseView(useHash())

  // 데모에서 나온 직후처럼 /login 같은 경로로 떴다면 주소를 정리한다
  useEffect(() => {
    if (location.pathname !== '/') history.replaceState(null, '', '/' + location.search + location.hash)
  }, [])

  return (
    <Frame>
      {view.name === 'no-server' ? (
        <NoServer />
      ) : view.name === 'offline' ? (
        <Offline state={state} reason={view.reason} />
      ) : view.name === 'open' ? (
        <OpenLink key={view.raw} raw={view.raw} />
      ) : (
        <ServerPicker key={view.name} state={state} setState={setState} manage={view.name === 'servers'} />
      )}
    </Frame>
  )
}
