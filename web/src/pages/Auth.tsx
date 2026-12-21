import { useEffect, useState } from 'react'
import { ModePicker } from './admin/RemoteAccessTab'
import { useNavigate, useParams } from 'react-router-dom'
import { api } from '../lib/api'
import { KeyRound } from 'lucide-react'
import { Button, Field, Input, alertDialog } from '../components/ui'
import { isMobile } from '../lib/pwa'
import { isDemo, isNativeApp } from '../lib/runtime'
import { native } from '../lib/native'

/**
 * 폰 · 태블릿 브라우저로 초대/회의 링크를 열었을 때: 같은 화면을 NASlack 앱에서 연다.
 * 앱 안이거나 컴퓨터에서는 보이지 않는다.
 */
export function OpenInApp({ dark }: { dark?: boolean }) {
  if (isNativeApp() || isDemo() || !isMobile()) return null
  const href = `naslack://open?server=${encodeURIComponent(location.origin)}&path=${encodeURIComponent(location.pathname)}`
  return (
    <a href={href} className={dark ? 'text-sm text-white/70 underline underline-offset-2 hover:text-white' : 'text-sm text-indigo-600 hover:underline'}>
      앱에서 열기
    </a>
  )
}

function Shell({ title, sub, children, footer }: { title: string; sub?: string; children: React.ReactNode; footer?: React.ReactNode }) {
  return (
    <div className="min-h-full flex items-center justify-center bg-gradient-to-br from-indigo-950 via-indigo-900 to-violet-900 p-4">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl p-8">
        <div className="flex items-center gap-2 mb-6">
          <img src="/favicon.svg" className="w-8 h-8" alt="" />
          <span className="font-bold text-lg">NASlack</span>
        </div>
        <h1 className="text-xl font-bold text-slate-900">{title}</h1>
        {sub && <p className="text-sm text-slate-500 mt-1">{sub}</p>}
        <div className="mt-6">{children}</div>
        {footer && <div className="mt-5 text-center empty:hidden">{footer}</div>}
      </div>
    </div>
  )
}

export function LoginPage() {
  const nav = useNavigate()
  const [login, setLogin] = useState('')
  const [password, setPassword] = useState('')
  const [err, setErr] = useState(() => new URLSearchParams(location.search).get('sso_error') ?? '')
  const [loading, setLoading] = useState(false)
  const [ws, setWs] = useState('')
  const [sso, setSso] = useState<{ label: string } | null>(null)
  const [passwordLogin, setPasswordLogin] = useState(true)
  const [showPassword, setShowPassword] = useState(false)
  /** 비밀번호를 맞힌 뒤 2단계 코드 입력 */
  const [challenge, setChallenge] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const returnTo = new URLSearchParams(location.search).get('return') ?? '/'
  useEffect(() => {
    api.get('/auth/status').then((s) => {
      if (s.needsSetup) nav('/setup')
      setWs(s.workspaceName)
      setSso(s.sso)
      setPasswordLogin(s.passwordLogin)
    })
  }, [nav])

  if (challenge)
    return (
      <Shell title="2단계 인증" sub="인증 앱(Google Authenticator, 1Password 등)에 표시된 6자리 코드를 넣으세요">
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault()
            setLoading(true)
            setErr('')
            try {
              const r = await api.post<{ backupLeft: number }>('/auth/login/2fa', { challenge, code })
              if (r.backupLeft <= 2) await alertDialog(`백업 코드가 ${r.backupLeft}개 남았습니다. 프로필에서 새로 만드세요.`)
              location.href = returnTo
            } catch (e: any) {
              setErr(e.message)
              if (e.status === 429 || /다시 로그인/.test(e.message)) setChallenge(null)
            } finally {
              setLoading(false)
            }
          }}
        >
          <Field label="인증 코드" hint="휴대폰을 잃어버렸다면 백업 코드(xxxx-xxxx)를 넣으세요">
            <Input autoFocus inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" />
          </Field>
          {err && <div className="text-sm text-rose-600">{err}</div>}
          <Button className="w-full" loading={loading} disabled={code.trim().length < 6}>
            확인
          </Button>
          <button type="button" onClick={() => (setChallenge(null), setCode(''), setErr(''))} className="w-full text-sm text-slate-500 hover:text-slate-700">
            처음으로
          </button>
        </form>
      </Shell>
    )

  // 앱: 다른 회사 서버로 바꾸기. 데모(심사용 로그인): 서버 주소 입력 화면으로 돌아가기
  const footer = isNativeApp() ? (
    <button type="button" onClick={() => void native.switchServer()} className="text-sm text-slate-500 hover:text-slate-700">
      서버 바꾸기
    </button>
  ) : isDemo() ? (
    <button
      type="button"
      onClick={() =>
        void api
          .post('/auth/logout')
          .catch(() => {})
          .then(() => (location.href = '/login'))
      }
      className="text-sm text-slate-500 hover:text-slate-700"
    >
      서버 주소 다시 입력
    </button>
  ) : null

  return (
    <Shell title={`${ws || '워크스페이스'}에 로그인`} sub="회사 NAS에서 실행되는 메신저입니다" footer={footer}>
      {sso && (
        <a
          href={`/api/auth/sso/start?return=${encodeURIComponent(returnTo)}`}
          className="flex items-center justify-center gap-2 w-full h-10 rounded-lg bg-slate-900 text-white text-sm font-medium hover:bg-slate-800"
        >
          <KeyRound className="w-4 h-4" />
          {sso.label}
        </a>
      )}
      {sso && passwordLogin && (
        <div className="flex items-center gap-3 my-4 text-xs text-slate-400">
          <div className="flex-1 border-t border-slate-200" />
          또는
          <div className="flex-1 border-t border-slate-200" />
        </div>
      )}
      {sso && !passwordLogin && !showPassword && (
        <>
          {err && <div className="text-sm text-rose-600 mt-3">{err}</div>}
          <button onClick={() => setShowPassword(true)} className="mt-4 w-full text-xs text-slate-400 hover:text-slate-600">
            관리자 비상 로그인
          </button>
        </>
      )}
      {(!sso || passwordLogin || showPassword) && (
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault()
            setLoading(true)
            setErr('')
            try {
              const r = await api.post<{ twoFactor?: boolean; challenge?: string }>('/auth/login', { login, password })
              if (r.twoFactor && r.challenge) {
                setChallenge(r.challenge)
                return
              }
              location.href = returnTo
            } catch (e: any) {
              setErr(e.message)
            } finally {
              setLoading(false)
            }
          }}
        >
          <Field label="아이디 또는 이메일">
            <Input autoFocus={!sso} value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="username" />
          </Field>
          <Field label="비밀번호">
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </Field>
          {err && <div className="text-sm text-rose-600">{err}</div>}
          <Button className="w-full" loading={loading}>
            로그인
          </Button>
        </form>
      )}
    </Shell>
  )
}

export function SetupPage() {
  const [f, setF] = useState({ workspaceName: '', name: '', handle: '', email: '', password: '' })
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(false)
  // 2단계: 회사 밖에서 어떻게 쓸지 (나중에 관리 → 외부 접속에서 바꿀 수 있다)
  const [askMode, setAskMode] = useState(false)
  if (askMode)
    return (
      <Shell title="회사 밖에서도 쓰시나요?" sub="고른 방식에 맞춰 관리 → 외부 접속 화면이 공유기·터널 설정을 이 맥미니의 실제 값으로 안내합니다. 나중에 바꿀 수 있습니다.">
        <div className="space-y-3 text-left">
          <ModePicker
            mode=""
            onChange={async (m) => {
              try {
                await api.put('/admin/network/mode', { mode: m })
              } catch {
                // 저장 실패해도 진행 (외부 접속 화면에서 다시 고를 수 있다)
              }
              location.href = m === 'local' ? '/' : '/admin/network'
            }}
          />
          <button className="w-full text-sm text-slate-500 hover:text-slate-700 py-1" onClick={() => (location.href = '/')}>
            나중에 정하기
          </button>
        </div>
      </Shell>
    )
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value })
  return (
    <Shell title="처음 설정" sub="회사 워크스페이스와 관리자 계정을 만듭니다">
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault()
          setLoading(true)
          setErr('')
          try {
            await api.post('/auth/setup', f)
            setAskMode(true)
          } catch (e: any) {
            setErr(e.data?.issues?.[0]?.message ?? e.message)
          } finally {
            setLoading(false)
          }
        }}
      >
        <Field label="회사(워크스페이스) 이름">
          <Input value={f.workspaceName} onChange={set('workspaceName')} placeholder="예: 우리회사" />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="이름">
            <Input value={f.name} onChange={set('name')} />
          </Field>
          <Field label="아이디 (영문)">
            <Input value={f.handle} onChange={set('handle')} placeholder="admin" />
          </Field>
        </div>
        <Field label="이메일">
          <Input type="email" value={f.email} onChange={set('email')} />
        </Field>
        <Field label="비밀번호 (8자 이상)">
          <Input type="password" value={f.password} onChange={set('password')} />
        </Field>
        {err && <div className="text-sm text-rose-600">{err}</div>}
        <Button className="w-full" loading={loading}>
          시작하기
        </Button>
      </form>
    </Shell>
  )
}

export function InvitePage() {
  const { token } = useParams()
  const [info, setInfo] = useState<any>(null)
  const [err, setErr] = useState('')
  const [f, setF] = useState({ name: '', handle: '', email: '', password: '' })
  useEffect(() => {
    api
      .get(`/auth/invite/${token}`)
      .then((i) => {
        setInfo(i)
        setF((x) => ({ ...x, email: i.email ?? '', name: i.claim?.name ?? '', handle: i.claim?.handle ?? '' }))
      })
      .catch((e) => setErr(e.message))
  }, [token])
  if (err && !info) return <Shell title="초대 링크 오류" sub={err}>{null}</Shell>
  if (!info) return null
  return (
    <Shell title={`${info.workspaceName}에 참여`} sub={info.claim ? '슬랙에서 가져온 계정을 활성화합니다' : '계정을 만들어 주세요'} footer={<OpenInApp />}>
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault()
          try {
            await api.post(`/auth/invite/${token}`, { ...f, email: f.email || undefined })
            location.href = '/'
          } catch (e: any) {
            setErr(e.data?.issues?.[0]?.message ?? e.message)
          }
        }}
      >
        <Field label="이름">
          <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        {!info.claim && (
          <Field label="아이디 (영문)">
            <Input value={f.handle} onChange={(e) => setF({ ...f, handle: e.target.value })} />
          </Field>
        )}
        {!info.email && (
          <Field label="이메일">
            <Input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          </Field>
        )}
        <Field label="비밀번호 (8자 이상)">
          <Input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
        </Field>
        {err && <div className="text-sm text-rose-600">{err}</div>}
        <Button className="w-full">참여하기</Button>
      </form>
    </Shell>
  )
}
