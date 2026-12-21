import { useEffect, useState } from 'react'
import { Bell, BellOff, Download, Moon, Share, Smartphone, SquarePlus, Trash2, X } from 'lucide-react'
import { api } from '../lib/api'
import { cx, fromNow } from '../lib/format'
import { useStore } from '../lib/store'
import { Badge, Button, Input, Modal, Spinner, Toggle, toast } from './ui'
import {
  canInstall,
  currentSubscription,
  disablePush,
  enablePush,
  isIOS,
  isMobile,
  isStandalone,
  onPwaChange,
  promptInstall,
  pushActiveHere,
  pushSupported,
  sw,
} from '../lib/pwa'
import { isDemo, isNativeApp, isRNBridge } from '../lib/runtime'

export interface NotifyPrefs {
  categories: { messages: boolean; meetings: boolean; work: boolean; system: boolean }
  preview: boolean
  skipWhenActive: boolean
  quiet: { enabled: boolean; start: string; end: string; weekends: boolean }
  snoozeUntil: number | null
}
interface Device {
  id: string
  label: string | null
  service: string
  createdAt: number
  lastSuccessAt: number | null
  lastError: string | null
  failing: boolean
}
/** 네이티브 앱 (iOS/Android) 기기: 중계 서버를 거쳐 APNs/FCM 으로 받는다 */
interface AppDevice {
  id: string
  label: string | null
  platform: 'ios' | 'android'
  provider: 'apns' | 'fcm'
  env: 'production' | 'sandbox'
  appVersion: string | null
  service: string
  createdAt: number
  lastSuccessAt: number | null
  lastError: string | null
  failing: boolean
}
interface AppPushStatus {
  available: boolean
  reason?: 'no_license' | 'not_commercial' | 'no_entitlement' | 'quota' | 'relay_error'
  until?: number
}
interface PushConfig {
  enabled: boolean
  publicKey: string
  prefs: NotifyPrefs
  devices: Device[]
  appDevices?: AppDevice[]
  appPush?: AppPushStatus
}

/** 관리자용 한 줄. 자세한 것은 관리 → 앱 알림 */
function appPushText(s: AppPushStatus): { text: string; ok: boolean } {
  if (s.available) return { ok: true, text: s.until ? `사용 중 (${new Date(s.until).toLocaleDateString('ko-KR')}까지)` : '사용 중' }
  if (s.reason === 'relay_error') return { ok: false, text: '중계 서버에 연결하지 못했습니다. 잠시 뒤 다시 확인합니다' }
  if (s.reason === 'quota') return { ok: false, text: '이번 달 한도를 다 썼습니다 (관리 → 앱 알림)' }
  if (s.reason === 'no_entitlement') return { ok: false, text: '구독이 끝났습니다 (관리 → 앱 알림)' }
  return { ok: false, text: '활성화 코드가 없습니다 (관리 → 앱 알림)' }
}

/** PWA 상태가 바뀌면 다시 그린다 */
function usePwa() {
  const [, setN] = useState(0)
  useEffect(() => onPwaChange(() => setN((n) => n + 1)), [])
}

const fmtTime = (ms: number) => new Date(ms).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' })

function snoozeOptions() {
  const nowMs = Date.now()
  const tomorrow9 = new Date()
  tomorrow9.setDate(tomorrow9.getDate() + 1)
  tomorrow9.setHours(9, 0, 0, 0)
  return [
    { label: '30분', until: nowMs + 30 * 60_000 },
    { label: '1시간', until: nowMs + 3600_000 },
    { label: '2시간', until: nowMs + 2 * 3600_000 },
    { label: '내일 오전 9시까지', until: tomorrow9.getTime() },
  ]
}

/** 알림 설정 (사용자 메뉴 → 알림 설정) */
export function NotifyModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="알림 설정" width="max-w-xl">
      {open && <NotifyPanel />}
    </Modal>
  )
}

function NotifyPanel() {
  usePwa()
  const me = useStore((s) => s.me!)
  const [cfg, setCfg] = useState<PushConfig | null>(null)
  const [err, setErr] = useState('')
  const [hereSub, setHereSub] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const load = async () => {
    try {
      setCfg(await api.get<PushConfig>('/push/config'))
      setHereSub((await currentSubscription())?.endpoint ?? null)
    } catch (e: any) {
      setErr(e.message)
    }
  }
  useEffect(() => {
    void load()
  }, [])
  if (err) return <div className="text-sm text-rose-600">{err}</div>
  if (!cfg) return <Spinner className="m-6" />

  const save = async (p: NotifyPrefs) => {
    setCfg({ ...cfg, prefs: p })
    try {
      const saved = await api.put<NotifyPrefs>('/push/prefs', p)
      setCfg((c) => (c ? { ...c, prefs: saved } : c))
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  const p = cfg.prefs
  const appDevices = cfg.appDevices ?? []
  const isAdmin = me.role === 'owner' || me.role === 'admin'

  const turnOn = async () => {
    setBusy(true)
    const r = await enablePush(cfg.publicKey)
    setBusy(false)
    if (!r.ok) return toast.error(r.reason)
    toast.success('이 기기에서 알림을 받습니다')
    await load()
  }
  const turnOff = async () => {
    await disablePush()
    toast.success('이 기기의 알림을 껐습니다')
    await load()
  }
  const test = async () => {
    const r = await api.post<{ results: { ok: boolean; error?: string; device: Device }[] }>('/push/test')
    const ok = r.results.filter((x) => x.ok).length
    if (!r.results.length) toast.info('알림을 받는 기기가 없습니다')
    else if (ok === r.results.length) toast.success(`기기 ${ok}대로 시험 알림을 보냈습니다`)
    else toast.error(`${r.results.length - ok}대에 보내지 못했습니다: ${r.results.find((x) => !x.ok)?.error ?? ''}`)
    await load()
  }

  return (
    <div className="space-y-5 text-slate-800">
      {!cfg.enabled && <div className="text-sm text-amber-700">관리자가 푸시 알림을 꺼 두었습니다. 화면이 열려 있을 때의 알림만 옵니다.</div>}

      {/* 이 기기 */}
      <section className="space-y-2">
        <div className="text-xs font-semibold text-slate-500">이 기기</div>
        <ThisDevice subscribed={!!hereSub && pushActiveHere} busy={busy} onOn={turnOn} onOff={turnOff} onTest={test} isAdmin={isAdmin} enabled={cfg.enabled} />
      </section>

      {/* 일시 중지 */}
      <section className="space-y-2">
        <div className="text-xs font-semibold text-slate-500">알림 일시 중지</div>
        {p.snoozeUntil ? (
          <div className="flex items-center gap-2 text-sm bg-indigo-50 rounded-lg px-3 py-2">
            <Moon className="w-4 h-4 text-indigo-600" />
            <span className="flex-1">{fmtTime(p.snoozeUntil)}까지 알림을 보내지 않습니다</span>
            <Button size="sm" variant="secondary" onClick={() => save({ ...p, snoozeUntil: null })}>
              다시 받기
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {snoozeOptions().map((o) => (
              <Button key={o.label} size="sm" variant="secondary" icon={<BellOff className="w-4 h-4" />} onClick={() => save({ ...p, snoozeUntil: o.until })}>
                {o.label}
              </Button>
            ))}
          </div>
        )}
      </section>

      {/* 종류 */}
      <section className="space-y-2">
        <div className="text-xs font-semibold text-slate-500">받을 알림</div>
        <div className="grid sm:grid-cols-2 gap-2">
          <Toggle checked={p.categories.messages} onChange={(v) => save({ ...p, categories: { ...p.categories, messages: v } })} label="DM · 멘션 · 스레드 답글" />
          <Toggle checked={p.categories.meetings} onChange={(v) => save({ ...p, categories: { ...p.categories, meetings: v } })} label="회의 초대 · 입장 요청 · 회의록" />
          <Toggle checked={p.categories.work} onChange={(v) => save({ ...p, categories: { ...p.categories, work: v } })} label="일정 · 작업 · 근태" />
          {isAdmin && <Toggle checked={p.categories.system} onChange={(v) => save({ ...p, categories: { ...p.categories, system: v } })} label="저장소 경고 (관리자)" />}
        </div>
        <div className="text-xs text-slate-400">채널마다 알림을 끄려면 채널 이름 메뉴의 "알림 끄기"를 쓰세요.</div>
      </section>

      {/* 방식 */}
      <section className="space-y-2">
        <div className="text-xs font-semibold text-slate-500">보내는 방식</div>
        <div className="flex flex-col gap-2">
          <Toggle checked={p.skipWhenActive} onChange={(v) => save({ ...p, skipWhenActive: v })} label="컴퓨터에서 쓰고 있을 때는 폰으로 보내지 않기" />
          <Toggle checked={p.preview} onChange={(v) => save({ ...p, preview: v })} label="잠금 화면에 메시지 내용 보이기" />
        </div>
      </section>

      {/* 방해 금지 */}
      <section className="space-y-2">
        <div className="text-xs font-semibold text-slate-500">방해 금지 시간</div>
        <div className="flex flex-wrap items-center gap-2">
          <Toggle checked={p.quiet.enabled} onChange={(v) => save({ ...p, quiet: { ...p.quiet, enabled: v } })} label="매일" />
          <Input type="time" className="!w-32" value={p.quiet.start} disabled={!p.quiet.enabled} onChange={(e) => e.target.value && save({ ...p, quiet: { ...p.quiet, start: e.target.value } })} />
          <span className="text-sm text-slate-500">부터</span>
          <Input type="time" className="!w-32" value={p.quiet.end} disabled={!p.quiet.enabled} onChange={(e) => e.target.value && save({ ...p, quiet: { ...p.quiet, end: e.target.value } })} />
          <span className="text-sm text-slate-500">까지</span>
        </div>
        <Toggle checked={p.quiet.weekends} onChange={(v) => save({ ...p, quiet: { ...p.quiet, weekends: v } })} label="주말(토·일)에는 하루 종일" />
        <div className="text-xs text-slate-400">방해 금지 중에도 알림함(종 모양)에는 쌓입니다. 시간은 내 시간대({me.timezone}) 기준입니다.</div>
      </section>

      {/* 기기 목록 (웹 푸시 + 앱) */}
      <section className="space-y-2">
        <div className="text-xs font-semibold text-slate-500">알림을 받는 기기 {cfg.devices.length + appDevices.length}대</div>
        {isAdmin && cfg.appPush && (
          <div className="text-xs text-slate-500">
            앱 푸시: <span className={appPushText(cfg.appPush).ok ? 'text-emerald-700' : 'text-slate-500'}>{appPushText(cfg.appPush).text}</span>
          </div>
        )}
        {cfg.devices.length + appDevices.length === 0 && <div className="text-sm text-slate-400">아직 없습니다</div>}
        {appDevices.map((d) => (
          <div key={d.id} className="flex items-center gap-2 text-sm border border-slate-200 rounded-lg px-3 py-2">
            <Smartphone className="w-4 h-4 text-indigo-400 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="truncate">
                {d.label ?? (d.platform === 'ios' ? 'iPhone' : 'Android')} <span className="text-xs text-slate-400">({d.service})</span>
              </div>
              <div className={cx('text-xs', d.failing ? 'text-rose-600' : 'text-slate-400')}>
                {d.failing ? `보내기 실패: ${d.lastError}` : d.lastSuccessAt ? `마지막 알림 ${fromNow(d.lastSuccessAt)}` : `${fromNow(d.createdAt)} 등록`}
              </div>
            </div>
            <button
              className="p-1 rounded hover:bg-rose-50"
              title="이 기기 빼기"
              onClick={async () => {
                await api.del(`/push/app-devices/${d.id}`)
                await load()
              }}
            >
              <Trash2 className="w-4 h-4 text-rose-500" />
            </button>
          </div>
        ))}
        {cfg.devices.map((d) => (
          <div key={d.id} className="flex items-center gap-2 text-sm border border-slate-200 rounded-lg px-3 py-2">
            <Smartphone className="w-4 h-4 text-slate-400 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="truncate">
                {d.label ?? '기기'} <span className="text-xs text-slate-400">({d.service})</span>
              </div>
              <div className={cx('text-xs', d.failing ? 'text-rose-600' : 'text-slate-400')}>
                {d.failing ? `보내기 실패: ${d.lastError}` : d.lastSuccessAt ? `마지막 알림 ${fromNow(d.lastSuccessAt)}` : `${fromNow(d.createdAt)} 등록`}
              </div>
            </div>
            <button
              className="p-1 rounded hover:bg-rose-50"
              title="이 기기 빼기"
              onClick={async () => {
                await api.del(`/push/devices/${d.id}`)
                await load()
              }}
            >
              <Trash2 className="w-4 h-4 text-rose-500" />
            </button>
          </div>
        ))}
      </section>
    </div>
  )
}

function ThisDevice({ subscribed, busy, onOn, onOff, onTest, isAdmin, enabled }: { subscribed: boolean; busy: boolean; onOn: () => void; onOff: () => void; onTest: () => void; isAdmin: boolean; enabled: boolean }) {
  // 휴대폰 앱: 앱 푸시는 앱이 직접 등록한다 (더보기 → 알림)
  if (isRNBridge())
    return <div className="text-sm text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">이 휴대폰의 알림은 앱의 더보기 → 알림에서 켜고 끕니다. 받을 알림 종류와 방해 금지 시간은 아래 설정이 그대로 적용됩니다.</div>
  // 데스크톱 앱(WebView)에는 웹 푸시가 없다: 열려 있는 동안만 기기 알림을 띄운다
  if (isNativeApp())
    return <div className="text-sm text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">이 기기에서는 앱이 열려 있을 때 알림을 받습니다. 닫혀 있을 때의 알림은 준비 중입니다.</div>
  if (isDemo()) return <div className="text-sm text-slate-500">데모에서는 쓸 수 없습니다.</div>
  if (sw.done && sw.error)
    return (
      <div className="text-sm bg-amber-50 border border-amber-200 text-amber-800 rounded-lg p-3">
        {sw.error}
        {sw.detail && <div className="text-[11px] text-amber-700/70 mt-1 break-all">{sw.detail}</div>}
        <div className="text-xs mt-1">
          {isAdmin ? '관리 → 설정 → 앱 · HTTPS 에서 인증서를 설정하세요.' : '관리자에게 HTTPS 인증서 설정을 요청하세요.'}
        </div>
      </div>
    )
  if (isIOS() && !isStandalone()) return <IosInstallSteps />
  if (!pushSupported()) return <div className="text-sm text-slate-500">이 브라우저는 푸시 알림을 지원하지 않습니다. 화면이 열려 있을 때의 알림만 옵니다.</div>
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {subscribed ? (
          <>
            <Badge color="green">알림 받는 중</Badge>
            <div className="flex-1" />
            <Button size="sm" variant="secondary" onClick={onTest}>
              시험 알림 보내기
            </Button>
            <Button size="sm" variant="ghost" onClick={onOff}>
              이 기기 알림 끄기
            </Button>
          </>
        ) : (
          <>
            <span className="text-sm text-slate-600 flex-1">이 기기는 앱을 닫아도 알림을 받지 않습니다.</span>
            <Button size="sm" icon={<Bell className="w-4 h-4" />} loading={busy} disabled={!enabled} onClick={onOn}>
              이 기기에서 알림 받기
            </Button>
          </>
        )}
      </div>
      {canInstall() && (
        <div className="flex items-center gap-2 text-sm bg-slate-50 rounded-lg px-3 py-2">
          <span className="flex-1">앱으로 설치하면 주소창 없이 열리고 아이콘에 안 읽은 수가 표시됩니다.</span>
          <Button size="sm" variant="secondary" icon={<Download className="w-4 h-4" />} onClick={() => void promptInstall()}>
            앱 설치
          </Button>
        </div>
      )}
    </div>
  )
}

/** 아이폰: 홈 화면에 추가해야 알림을 받을 수 있다 */
function IosInstallSteps() {
  return (
    <div className="text-sm bg-slate-50 rounded-lg p-3 space-y-1.5">
      <div className="font-medium">아이폰은 홈 화면에 추가한 앱에서만 알림을 받을 수 있습니다</div>
      <ol className="list-decimal pl-5 space-y-1 text-slate-600">
        <li>
          Safari 아래쪽의 <Share className="w-4 h-4 inline -mt-0.5" /> 공유 버튼을 누릅니다
        </li>
        <li>
          <SquarePlus className="w-4 h-4 inline -mt-0.5" /> <b>홈 화면에 추가</b>를 누릅니다
        </li>
        <li>홈 화면의 아이콘으로 열고, 여기서 "이 기기에서 알림 받기"를 누릅니다</li>
      </ol>
      <div className="text-xs text-slate-400">iOS 16.4 이상이 필요합니다.</div>
    </div>
  )
}

const DISMISS_KEY = 'naslack.installBannerDismissed'

/** 폰 브라우저로 열었을 때: 홈 화면에 추가 / 알림 켜기 안내 (한 번 닫으면 다시 안 뜬다) */
export function InstallBanner({ onOpenSettings }: { onOpenSettings: () => void }) {
  usePwa()
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) === '1'
    } catch {
      return false
    }
  })
  if (hidden || isNativeApp() || isDemo() || !isMobile() || (sw.done && sw.error)) return null
  const standalone = isStandalone()
  if (standalone && (pushActiveHere || !pushSupported() || (typeof Notification !== 'undefined' && Notification.permission === 'denied'))) return null
  const dismiss = () => {
    setHidden(true)
    try {
      localStorage.setItem(DISMISS_KEY, '1')
    } catch {
      // 무시
    }
  }
  return (
    <div className="shrink-0 bg-indigo-600 text-white text-sm px-3 py-2 flex items-center gap-2">
      <Smartphone className="w-4 h-4 shrink-0" />
      <span className="flex-1">{standalone ? '알림을 켜면 앱을 닫아도 메시지를 받을 수 있습니다.' : isIOS() ? '홈 화면에 추가하면 앱처럼 쓰고 알림도 받을 수 있습니다.' : '앱으로 설치하면 알림을 받을 수 있습니다.'}</span>
      {!standalone && canInstall() ? (
        <button className="font-semibold underline" onClick={() => void promptInstall()}>
          설치
        </button>
      ) : (
        <button className="font-semibold underline" onClick={onOpenSettings}>
          {standalone ? '알림 켜기' : '방법 보기'}
        </button>
      )}
      <button onClick={dismiss} className="p-0.5" title="닫기">
        <X className="w-4 h-4" />
      </button>
    </div>
  )
}
