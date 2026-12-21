import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import type { Location } from 'react-router-dom'
import { useStore } from './lib/store'
import { embedScope, inEmbedScope, isEmbedded, overrides } from './lib/runtime'
import { native } from './lib/native'
import { ApiError } from './lib/api'
import { useLab, type LabKey } from './lib/labs'
import { Layout } from './components/Layout'
import { DialogHost, Spinner } from './components/ui'
import { InvitePage, LoginPage, SetupPage } from './pages/Auth'

const MessagesPage = lazy(() => import('./pages/MessagesPage'))
const SearchPage = lazy(() => import('./pages/SearchPage'))
const DrivePage = lazy(() => import('./pages/DrivePage'))
const MeetingsPage = lazy(() => import('./pages/MeetingsPage'))
const MeetingRoom = lazy(() => import('./pages/MeetingRoom'))
const GuestJoinPage = lazy(() => import('./pages/GuestJoin'))
const ArtifactsPage = lazy(() => import('./pages/ArtifactsPage'))
const GoalsPage = lazy(() => import('./pages/GoalsPage'))
const CalendarPage = lazy(() => import('./pages/CalendarPage'))
const ProjectsPage = lazy(() => import('./pages/ProjectsPage'))
const AttendancePage = lazy(() => import('./pages/AttendancePage'))
const AdminPage = lazy(() => import('./pages/AdminPage'))

const Loading = () => (
  <div className="h-full flex items-center justify-center">
    <Spinner />
  </div>
)

function Authed({ children }: { children: React.ReactNode }) {
  const ready = useStore((s) => s.ready)
  const [failed, setFailed] = useState<false | 'auth' | 'other'>(false)
  const [attempt, setAttempt] = useState(0)
  const nav = useNavigate()
  const loc = useLocation()
  useEffect(() => {
    if (!ready)
      useStore
        .getState()
        .init()
        // 끼워 넣은 화면: 네트워크가 잠깐 끊긴 것을 로그인이 풀린 것으로 다루면 앱이 로그아웃해 버린다 → 401 만 로그인으로 보낸다
        .catch((e) => setFailed(!isEmbedded() || (e instanceof ApiError && e.status === 401) ? 'auth' : 'other'))
    const h = () => nav(`/login`)
    window.addEventListener('naslack:unauthorized', h)
    return () => window.removeEventListener('naslack:unauthorized', h)
  }, [ready, nav, attempt])
  if (failed === 'other')
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3 p-6 text-center text-sm text-slate-500">
        <div>서버에 연결하지 못했습니다</div>
        <button
          className="px-4 py-2 rounded-lg bg-indigo-600 text-white"
          onClick={() => {
            setFailed(false)
            setAttempt((n) => n + 1)
          }}
        >
          다시 시도
        </button>
      </div>
    )
  if (failed) return <Navigate to="/login" state={{ from: loc.pathname }} replace />
  if (!ready) return <Loading />
  return <>{children}</>
}

export default function App() {
  // 데모(앱에 내장된 예시 화면)만 회의 방을 바꿔 끼운다. 서버 빌드에서는 항상 비어 있다.
  const Room = overrides.MeetingRoom ?? MeetingRoom
  const shown = useEmbedGuard()
  if (shown === 'away') return <EmbedAway />
  return (
    <>
      {/* 확인 · 입력 창. 로그인 화면 · 회의 방 · 데모까지 모든 화면에서 쓰이므로 Layout 이 아니라 여기에 둔다 */}
      <DialogHost />
      <Suspense fallback={<Loading />}>
        <Routes location={shown}>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/setup" element={<SetupPage />} />
          <Route path="/invite/:token" element={<InvitePage />} />
          <Route path="/join/:token" element={<GuestJoinPage />} />
          <Route
            path="/meet/:id"
            element={
              <Authed>
                <Room />
              </Authed>
            }
          />
          <Route
            element={
              <Authed>
                <Layout />
              </Authed>
            }
          >
            <Route index element={<Navigate to="/c" replace />} />
            <Route path="/c" element={<MessagesPage />} />
            <Route path="/c/:channelId" element={<MessagesPage />} />
            <Route path="/search" element={<SearchPage />} />
            <Route path="/drive" element={<DrivePage />} />
            <Route path="/meetings" element={<MeetingsPage />} />
            <Route path="/meetings/:id" element={<MeetingsPage />} />
            <Route path="/calendar" element={<CalendarPage />} />
            <Route path="/artifacts/:id?" element={<ArtifactsPage />} />
            <Route path="/goals" element={<LabGate lab="goals"><GoalsPage /></LabGate>} />
            <Route path="/projects" element={<ProjectsPage />} />
            <Route path="/projects/:id" element={<ProjectsPage />} />
            <Route path="/attendance" element={<AttendancePage />} />
            <Route path="/admin" element={<AdminPage />} />
            <Route path="/admin/:tab" element={<AdminPage />} />
            <Route path="*" element={<Navigate to="/c" replace />} />
          </Route>
        </Routes>
      </Suspense>
    </>
  )
}

/** 실험실에서 꺼 둔 기능의 주소로 들어오면 첫 화면으로 보낸다 */
function LabGate({ lab, children }: { lab: LabKey; children: React.ReactNode }) {
  return useLab(lab) ? <>{children}</> : <Navigate to="/c" replace />
}

/** 로그인 · 초대 · 게스트 참여 화면: 끼워 넣은 화면에서도 앱에 넘기지 않고 그대로 보여 준다 */
const AUTH_PATH = /^\/(login|setup|invite\/|join\/)/

/**
 * 휴대폰 앱이 끼워 넣은 화면(isEmbedded + embedScope)이 맡은 경로를 벗어나면 (대화 링크, 검색, 다른 메뉴 등)
 * 그 경로를 앱에 넘긴다({type:'navigate'}). 누른 링크(PUSH)면 이 화면은 한 칸 뒤로 돌아가고, 그동안에도 원래 화면을 그려 깜빡이지 않는다.
 * 화면이 스스로 다른 곳으로 보낸 경우(REPLACE: 꺼 둔 기능 · 없는 주소의 <Navigate>, 처음부터 범위 밖)는 되돌리면 같은 이동이
 * 되풀이되므로 돌아가지 않고 안내만 보여 준다.
 * 끼워 넣은 화면이 아니면 지금 위치를 그대로 돌려준다 (브라우저 · 데스크톱 앱은 아무것도 바뀌지 않는다).
 */
function useEmbedGuard(): Location | 'away' {
  const loc = useLocation()
  const navType = useNavigationType()
  const nav = useNavigate()
  const scope = isEmbedded() ? embedScope() : null
  const good = useRef<Location | null>(null)
  const handled = useRef<string | null>(null)

  const auth = AUTH_PATH.test(loc.pathname)
  const out = !!scope && !auth && !inEmbedScope(loc.pathname, scope)
  const bounce = out && navType === 'PUSH' && !!good.current
  if (!out) good.current = loc

  useEffect(() => {
    if (!scope || handled.current === loc.key) return
    handled.current = loc.key
    if (auth) {
      if (loc.pathname === '/login') native.unauthorized()
      return
    }
    if (!out) return
    void native.navigate(loc.pathname + loc.search + loc.hash)
    if (bounce) nav(-1)
  }, [scope, loc, auth, out, bounce, nav])

  if (bounce) return good.current!
  // 되돌리지 않는 경우: 보낸 화면을 다시 그리면 같은 <Navigate> 가 또 돌 수 있어 곧바로 안내를 보여 준다
  if (out) return 'away'
  return loc
}

/** 끼워 넣은 화면이 맡은 경로로 돌아갈 수 없을 때 (앱이 다른 화면을 연다) */
function EmbedAway() {
  return <div className="h-full flex items-center justify-center p-6 text-center text-sm text-slate-400">이 화면은 앱에서 엽니다</div>
}
