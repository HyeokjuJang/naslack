import { lazy, Suspense, useEffect, useState } from 'react'
import { AppHttpsSection } from './admin/AppHttpsSection'
import { Menu as MenuIcon , Globe, ArrowUpCircle, BellRing } from 'lucide-react'
import { Drawer } from '../components/Drawer'
import { useNavigate, useParams } from 'react-router-dom'
import { Activity, Brain, HardDrive, Settings, Users, ListChecks, Download, RefreshCw, CheckCircle2, XCircle, Copy, Trash2, UserPlus, Zap, Link2, ShieldCheck } from 'lucide-react'
import { api } from '../lib/api'
import { rt } from '../lib/ws'
import { useStore } from '../lib/store'
import { LAB_FEATURES } from '../lib/labs'
import { cx, fmtDateTime, fmtSize, fromNow } from '../lib/format'
import type { User } from '../lib/types'
import { Avatar, Badge, Button, Empty, Field, Input, Modal, PageHeader, Select, Spinner, Toggle, toast, useAsync, confirmDialog } from '../components/ui'

const StorageTab = lazy(() => import('./admin/StorageTab'))
const SlackImportTab = lazy(() => import('./admin/SlackImportTab'))
const ExternalLinksTab = lazy(() => import('./admin/ExternalLinksTab'))
const RemoteAccessTab = lazy(() => import('./admin/RemoteAccessTab'))
const SecurityTab = lazy(() => import('./admin/SecurityTab'))
const UpdateTab = lazy(() => import('./admin/UpdateTab'))
const AppPushTab = lazy(() => import('./admin/AppPushTab'))

const TABS = [
  { v: 'overview', label: '개요', icon: Activity },
  { v: 'users', label: '사용자', icon: Users },
  { v: 'ai', label: 'AI · 검색', icon: Brain },
  { v: 'storage', label: '저장소 · RAID', icon: HardDrive },
  { v: 'links', label: '외부 링크', icon: Link2 },
  { v: 'network', label: '외부 접속', icon: Globe },
  { v: 'security', label: '보안 · 규정', icon: ShieldCheck },
  { v: 'push', label: '앱 알림', icon: BellRing },
  { v: 'jobs', label: '작업 큐', icon: ListChecks },
  { v: 'import', label: '슬랙 가져오기', icon: Download },
  { v: 'update', label: '업데이트', icon: ArrowUpCircle },
  { v: 'settings', label: '설정', icon: Settings },
]

export default function AdminPage() {
  const { tab = 'overview' } = useParams()
  const nav = useNavigate()
  const me = useStore((s) => s.me!)
  const [menu, setMenu] = useState(false)
  if (me.role !== 'owner' && me.role !== 'admin') return <Empty title="관리자만 접근할 수 있습니다" />
  const tabButtons = TABS.map((t) => (
    <button
      key={t.v}
      onClick={() => (nav(`/admin/${t.v}`), setMenu(false))}
      className={cx('w-full flex items-center gap-2.5 px-3 py-2 md:py-1.5 rounded-md text-sm', tab === t.v ? 'bg-indigo-100 text-indigo-800 font-medium' : 'text-slate-700 hover:bg-slate-200/60')}
    >
      <t.icon className="w-4 h-4" />
      {t.label}
    </button>
  ))
  return (
    <div className="flex-1 flex min-h-0">
      {/* 관리 메뉴: 컴퓨터는 왼쪽에 고정, 폰은 ☰ 로 여는 서랍 */}
      <Drawer open={menu} onClose={() => setMenu(false)}>
        <div className="flex-1 bg-slate-50 p-3 space-y-0.5 overflow-y-auto">
          <div className="text-xs font-semibold text-slate-500 px-3 py-2">관리</div>
          {tabButtons}
        </div>
      </Drawer>
      <aside className="hidden md:block w-52 shrink-0 border-r border-slate-200 bg-slate-50 p-3 space-y-0.5">
        <div className="text-xs font-semibold text-slate-500 px-3 py-2">관리</div>
        {TABS.map((t) => (
          <button key={t.v} onClick={() => nav(`/admin/${t.v}`)} className={cx('w-full flex items-center gap-2.5 px-3 py-1.5 rounded-md text-sm', tab === t.v ? 'bg-indigo-100 text-indigo-800 font-medium' : 'text-slate-700 hover:bg-slate-200/60')}>
            <t.icon className="w-4 h-4" />
            {t.label}
          </button>
        ))}
      </aside>
      <div className="flex-1 min-w-0 flex flex-col">
        <PageHeader
          title={TABS.find((t) => t.v === tab)?.label ?? ''}
          icon={
            <button className="md:hidden p-1.5 -ml-1.5 rounded-md text-slate-600 active:bg-slate-100 flex" title="관리 메뉴" onClick={() => setMenu(true)}>
              <MenuIcon className="w-5 h-5" />
            </button>
          }
        />
        <div className="flex-1 overflow-y-auto">
          <Suspense fallback={<Spinner className="m-8" />}>
            {tab === 'overview' && <Overview />}
            {tab === 'users' && <UsersTab />}
            {tab === 'ai' && <AiTab />}
            {tab === 'storage' && <StorageTab />}
            {tab === 'jobs' && <JobsTab />}
            {tab === 'import' && <SlackImportTab />}
            {tab === 'links' && <ExternalLinksTab />}
            {tab === 'network' && <RemoteAccessTab />}
            {tab === 'security' && <SecurityTab />}
            {tab === 'update' && <UpdateTab />}
            {tab === 'push' && <AppPushTab />}
            {tab === 'settings' && <SettingsTab />}
          </Suspense>
        </div>
      </div>
    </div>
  )
}

function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="border border-slate-200 rounded-xl p-4">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-2xl font-bold mt-1">{value}</div>
      {sub && <div className="text-xs text-slate-400 mt-1">{sub}</div>}
    </div>
  )
}

function Overview() {
  const r = useAsync(() => api.get('/admin/stats'), [])
  const ai = useAsync(() => api.get('/admin/ai/status'), [])
  if (r.loading || !r.data) return <Spinner className="m-8" />
  const s = r.data
  const used = s.disk.total - s.disk.free
  return (
    <div className="p-6 space-y-6 max-w-5xl">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Stat label="활성 사용자" value={s.users} />
        <Stat label="채널" value={s.channels} sub={`메시지 ${s.messages.toLocaleString()}개`} />
        <Stat label="파일" value={s.files.toLocaleString()} sub={fmtSize(s.bytes)} />
        <Stat label="회의" value={s.meetings} />
      </div>
      <div className="border border-slate-200 rounded-xl p-4">
        <div className="flex justify-between text-sm mb-2">
          <span className="font-semibold">NAS 저장소</span>
          <span className="text-slate-500 font-mono text-xs">{s.storageRoot}</span>
        </div>
        <div className="h-3 bg-slate-100 rounded-full overflow-hidden">
          <div className={cx('h-full', used / s.disk.total > 0.9 ? 'bg-rose-500' : 'bg-indigo-500')} style={{ width: `${(used / s.disk.total) * 100}%` }} />
        </div>
        <div className="text-xs text-slate-500 mt-1.5">
          {fmtSize(used)} 사용 / {fmtSize(s.disk.total)} · {fmtSize(s.disk.free)} 남음
        </div>
      </div>
      <div className="grid md:grid-cols-2 gap-3">
        <div className="border border-slate-200 rounded-xl p-4 text-sm space-y-1.5">
          <div className="font-semibold mb-2">검색 색인</div>
          <div>색인 항목 {s.index.items.toLocaleString()} · 청크 {s.index.chunks.toLocaleString()}</div>
          <div>
            벡터 임베딩 {s.index.embedded.toLocaleString()} ({s.index.chunks ? Math.round((s.index.embedded / s.index.chunks) * 100) : 0}%) · {s.index.dims || '—'}차원
          </div>
          <div className="flex gap-1.5 flex-wrap">
            {s.index.byModality.map((m: any) => (
              <Badge key={m.modality} color={m.modality === 'image' ? 'violet' : m.modality === 'audio' ? 'amber' : 'sky'}>
                {m.modality} {m.n.toLocaleString()}
              </Badge>
            ))}
          </div>
          <div className="text-slate-500">대기 중 작업 {s.index.queued}</div>
        </div>
        <div className="border border-slate-200 rounded-xl p-4 text-sm space-y-1.5">
          <div className="font-semibold mb-2">서버</div>
          <div>
            접속 주소: <span className="font-mono">http://{s.server.lanIp}:{s.server.port}</span>
          </div>
          <div>
            화상회의 RTC: <span className="font-mono">{s.server.rtc.announcedIp}:{s.server.rtc.port}</span> (UDP/TCP)
          </div>
          <div>
            Node {s.server.node} · 가동 {Math.round(s.server.uptime / 3600)}시간
          </div>
          {ai.data && (
            <div className="flex items-center gap-1.5">
              임베딩 모델:
              {ai.data.capabilities?.text ? <Badge color="green">{ai.data.model} 연결됨</Badge> : <Badge color="rose">미연결</Badge>}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function UsersTab() {
  const users = useStore((s) => s.users)
  const me = useStore((s) => s.me!)
  const [add, setAdd] = useState(false)
  const [edit, setEdit] = useState<User | null>(null)
  const invites = useAsync(() => api.get<any[]>('/admin/invites'), [])
  const list = Object.values(users).filter((u) => u.role !== 'bot')
  const createInvite = async () => {
    const r = await api.post('/admin/invites', {})
    const url = `${location.origin}${r.path}`
    navigator.clipboard.writeText(url)
    toast.success('초대 링크를 복사했습니다')
    invites.reload()
  }
  return (
    <div className="p-6 space-y-6 max-w-5xl">
      <div className="flex gap-2">
        <Button icon={<UserPlus className="w-4 h-4" />} onClick={() => setAdd(true)}>
          직원 추가
        </Button>
        <Button variant="secondary" icon={<Copy className="w-4 h-4" />} onClick={createInvite}>
          초대 링크 만들기
        </Button>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-slate-500 border-b border-slate-200">
            <th className="py-2">이름</th>
            <th>아이디 / 이메일</th>
            <th>부서 · 직함</th>
            <th>권한</th>
            <th>최근 접속</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((u) => (
            <tr key={u.id} className={cx('border-b border-slate-100', !u.active && 'opacity-50')}>
              <td className="py-2">
                <span className="flex items-center gap-2">
                  <Avatar user={u} size={26} presence />
                  {u.name}
                </span>
              </td>
              <td className="text-slate-500">
                @{u.handle}
                <div className="text-xs">{u.email}</div>
              </td>
              <td className="text-slate-500">{[u.department, u.title].filter(Boolean).join(' · ')}</td>
              <td>
                <Badge color={u.role === 'owner' ? 'violet' : u.role === 'admin' ? 'indigo' : u.role === 'guest' ? 'amber' : 'slate'}>
                  {{ owner: '소유자', admin: '관리자', member: '멤버', guest: '게스트', bot: '봇', visitor: '외부 참가자' }[u.role]}
                </Badge>
                {!u.active && <Badge color="rose">비활성</Badge>}
              </td>
              <td className="text-xs text-slate-500">{u.online ? '접속 중' : u.lastSeenAt ? fromNow(u.lastSeenAt) : '—'}</td>
              <td className="text-right">
                {u.id !== me.id && u.role !== 'owner' && (
                  <Button size="sm" variant="ghost" onClick={() => setEdit(u)}>
                    편집
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!!invites.data?.length && (
        <div>
          <div className="text-sm font-semibold mb-2">사용 대기 중인 초대</div>
          {invites.data.map((i) => (
            <div key={i.token} className="flex items-center gap-2 text-sm py-1">
              <span className="font-mono text-xs text-slate-500">/invite/{i.token.slice(0, 10)}…</span>
              <span>{i.email ?? '누구나'}</span>
              <span className="text-xs text-slate-400">{fmtDateTime(i.expires_at)} 만료</span>
              <Button size="sm" variant="ghost" onClick={() => (navigator.clipboard.writeText(`${location.origin}/invite/${i.token}`), toast.info('복사했습니다'))}>
                복사
              </Button>
              <Button size="sm" variant="ghost" onClick={async () => (await api.del(`/admin/invites/${i.token}`), invites.reload())}>
                <Trash2 className="w-3.5 h-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
      <AddUserModal open={add} onClose={() => setAdd(false)} />
      <EditUserModal user={edit} onClose={() => setEdit(null)} />
    </div>
  )
}

function AddUserModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ name: '', handle: '', email: '', password: '', role: 'member', title: '' })
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="직원 추가"
      footer={
        <Button
          onClick={async () => {
            try {
              const u = await api.post('/admin/users', { ...f, email: f.email || undefined, title: f.title || undefined })
              useStore.setState((s) => ({ users: { ...s.users, [u.id]: u } }))
              onClose()
              setF({ name: '', handle: '', email: '', password: '', role: 'member', title: '' })
            } catch (e: any) {
              toast.error(e.data?.issues?.[0]?.message ?? e.message)
            }
          }}
        >
          추가
        </Button>
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="이름">
          <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="아이디">
          <Input value={f.handle} onChange={(e) => setF({ ...f, handle: e.target.value })} />
        </Field>
        <Field label="이메일">
          <Input value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        </Field>
        <Field label="직함">
          <Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        </Field>
        <Field label="초기 비밀번호 (8자+)">
          <Input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
        </Field>
        <Field label="권한">
          <Select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} className="w-full">
            <option value="member">멤버</option>
            <option value="admin">관리자</option>
            <option value="guest">게스트</option>
          </Select>
        </Field>
      </div>
    </Modal>
  )
}

function EditUserModal({ user, onClose }: { user: User | null; onClose: () => void }) {
  const users = useStore((s) => s.users)
  const [f, setF] = useState<any>({})
  useEffect(() => {
    if (user) setF({ role: user.role, active: user.active, department: user.department ?? '', title: user.title ?? '', managerId: user.managerId ?? '', password: '' })
  }, [user])
  if (!user) return null
  return (
    <Modal
      open
      onClose={onClose}
      title={`${user.name} 편집`}
      footer={
        <Button
          onClick={async () => {
            const body: any = { role: f.role, active: f.active, department: f.department || null, title: f.title || null, managerId: f.managerId || null }
            if (f.password) body.password = f.password
            try {
              const u = await api.patch(`/admin/users/${user.id}`, body)
              useStore.setState((s) => ({ users: { ...s.users, [u.id]: u } }))
              onClose()
            } catch (e: any) {
              toast.error(e.message)
            }
          }}
        >
          저장
        </Button>
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="권한">
          <Select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} className="w-full">
            <option value="member">멤버</option>
            <option value="admin">관리자</option>
            <option value="guest">게스트</option>
          </Select>
        </Field>
        <Field label="결재자(매니저)" hint="휴가 승인 권한">
          <Select value={f.managerId} onChange={(e) => setF({ ...f, managerId: e.target.value })} className="w-full">
            <option value="">없음 (관리자가 승인)</option>
            {Object.values(users)
              .filter((u) => u.id !== user.id && u.role !== 'bot' && u.active)
              .map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
          </Select>
        </Field>
        <Field label="부서">
          <Input value={f.department} onChange={(e) => setF({ ...f, department: e.target.value })} />
        </Field>
        <Field label="직함">
          <Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
        </Field>
        <Field label="비밀번호 재설정">
          <Input type="password" placeholder="변경 시에만 입력" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
        </Field>
        <div className="flex items-end pb-2">
          <Toggle checked={f.active} onChange={(v) => setF({ ...f, active: v })} label="계정 활성" />
        </div>
      </div>
    </Modal>
  )
}

function AiTab() {
  const st = useAsync(() => api.get('/admin/ai/status'), [])
  const [pull, setPull] = useState<any>(null)
  const [busy, setBusy] = useState('')
  useEffect(() => rt.on('admin.pull', setPull), [])
  if (!st.data) return <Spinner className="m-8" />
  const s = st.data
  const caps = s.capabilities ?? {}
  const Cap = ({ ok, label }: { ok: boolean; label: string }) => (
    <span className={cx('flex items-center gap-1 text-sm', ok ? 'text-emerald-700' : 'text-slate-400')}>
      {ok ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />} {label}
    </span>
  )
  const run = async (key: string, fn: () => Promise<any>) => {
    setBusy(key)
    try {
      const r = await fn()
      st.reload()
      return r
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy('')
    }
  }
  return (
    <div className="p-6 space-y-5 max-w-4xl">
      <div className="border border-slate-200 rounded-xl p-5">
        <div className="flex items-center gap-2 mb-3">
          <Zap className="w-5 h-5 text-amber-500" />
          <div className="font-semibold">임베딩 모델 (Ollama · {s.model})</div>
          <div className="flex-1" />
          <Button size="sm" variant="secondary" loading={busy === 'probe'} icon={<RefreshCw className="w-4 h-4" />} onClick={() => run('probe', () => api.post('/admin/ai/probe'))}>
            연결 확인
          </Button>
        </div>
        <div className="flex items-center gap-4 flex-wrap">
          <Cap ok={s.ollama.reachable} label="Ollama 서버" />
          <Cap ok={s.ollama.modelInstalled} label="모델 설치됨" />
          <Cap ok={caps.text} label="텍스트" />
          <Cap ok={caps.image} label="이미지" />
          <Cap ok={caps.audio} label="오디오" />
          {caps.dims && <Badge>{caps.dims}차원</Badge>}
        </div>
        {caps.error && <div className="text-xs text-slate-500 mt-2">메시지: {caps.error}</div>}
        {!s.ollama.reachable && (
          <div className="mt-3 text-sm bg-amber-50 border border-amber-200 rounded-md p-3">
            맥미니에 Ollama 를 설치하고 실행하세요: <code className="bg-white px-1 rounded">brew install ollama && brew services start ollama</code>
            <br />
            그동안 업로드된 내용은 키워드 검색만 되고, 모델이 연결되면 자동으로 벡터 임베딩됩니다.
          </div>
        )}
        {s.ollama.reachable && !s.ollama.modelInstalled && (
          <div className="mt-3 flex items-center gap-3">
            <Button size="sm" loading={!!pull && !pull.done} onClick={() => api.post('/admin/ai/pull').then(setPull)}>
              {s.model} 내려받기
            </Button>
            {pull && (
              <span className="text-sm text-slate-600">
                {pull.status} {pull.pct !== undefined && `${Math.round(pull.pct * 100)}%`} {pull.error}
              </span>
            )}
          </div>
        )}
        <div className="mt-4 pt-4 border-t border-slate-100 grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
          <Stat label="색인 항목" value={s.index.items.toLocaleString()} />
          <Stat label="청크" value={s.index.chunks.toLocaleString()} />
          <Stat label="임베딩 완료" value={s.index.embedded.toLocaleString()} />
          <Stat label="대기" value={s.index.queued} />
        </div>
        <div className="flex gap-2 mt-3">
          <Button size="sm" variant="secondary" loading={busy === 'missing'} onClick={() => run('missing', () => api.post('/admin/ai/reindex', { mode: 'missing' }).then((r) => toast.info(`${r.queued}건 재시도`)))}>
            빠진 임베딩 채우기
          </Button>
          <Button
            size="sm"
            variant="secondary"
            loading={busy === 'all'}
            onClick={() => void confirmDialog('전체를 다시 색인합니다. 영상이 많으면 오래 걸립니다.').then((ok) => void (ok && run('all', () => api.post('/admin/ai/reindex', { mode: 'all' }).then((r) => toast.info(`${r.queued}건 대기열에 추가`)))))}
          >
            전체 재색인
          </Button>
        </div>
      </div>
      <WhisperCard w={s.whisper} onDone={st.reload} />
    </div>
  )
}

function JobsTab() {
  const r = useAsync(() => api.get('/admin/jobs'), [])
  useEffect(() => {
    const t = setInterval(r.reload, 3000)
    return () => clearInterval(t)
  }, [r.reload])
  if (!r.data) return <Spinner className="m-8" />
  return (
    <div className="p-6 max-w-5xl">
      <div className="flex gap-2 mb-4 flex-wrap">
        {r.data.counts.map((c: any) => (
          <Badge key={c.type + c.status} color={c.status === 'error' ? 'rose' : c.status === 'running' ? 'green' : c.status === 'queued' ? 'amber' : 'slate'}>
            {c.type} · {c.status} {c.n}
          </Badge>
        ))}
        <div className="flex-1" />
        <Button size="sm" variant="secondary" onClick={() => api.post('/admin/storage/scan').then(() => toast.info('NAS 스캔을 시작했습니다'))}>
          NAS 다시 스캔
        </Button>
        <Button size="sm" variant="ghost" onClick={async () => (await api.del('/admin/jobs'), r.reload())}>
          완료/실패 기록 지우기
        </Button>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-slate-500 border-b">
            <th className="py-2">#</th>
            <th>종류</th>
            <th>대상</th>
            <th>상태</th>
            <th>진행</th>
            <th>생성</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {r.data.jobs.map((j: any) => (
            <tr key={j.id} className="border-b border-slate-100 align-top">
              <td className="py-1.5 text-slate-400">{j.id}</td>
              <td className="font-mono text-xs">{j.type}</td>
              <td className="font-mono text-xs text-slate-500 max-w-60 truncate">{j.payload}</td>
              <td>
                <Badge color={j.status === 'error' ? 'rose' : j.status === 'running' ? 'green' : j.status === 'queued' ? 'amber' : 'slate'}>{j.status}</Badge>
                {j.error && <div className="text-xs text-rose-600 max-w-72 truncate" title={j.error}>{j.error.split('\n')[0]}</div>}
              </td>
              <td className="text-xs">{j.progress != null ? `${Math.round(j.progress * 100)}%` : ''}</td>
              <td className="text-xs text-slate-500">{fromNow(j.created_at)}</td>
              <td>
                {j.status === 'error' && (
                  <Button size="sm" variant="ghost" onClick={async () => (await api.post(`/admin/jobs/${j.id}/retry`), r.reload())}>
                    재시도
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** 음성 인식(whisper.cpp) 상태 + 설치하고 켜기 */
function WhisperCard({ w, onDone }: { w: any; onDone: () => void }) {
  const [inst, setInst] = useState<any>(w.install)
  useEffect(
    () =>
      rt.on('admin.whisper', (x: any) => {
        setInst(x)
        if (x.done || x.error) onDone()
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )
  const modelName = (p?: string | null) => (p ? p.split('/').pop() : null)
  const usingApi = w.provider === 'openai'
  const ready = w.enabled
  const label = !w.binary || !w.found ? '설치하고 켜기' : '켜기'
  const Cap = ({ ok, label }: { ok: boolean; label: string }) => (
    <span className={cx('inline-flex items-center gap-1', ok ? 'text-emerald-700' : 'text-slate-400')}>
      {ok ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />} {label}
    </span>
  )
  return (
    <div className="border border-slate-200 rounded-xl p-5 text-sm space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <div className="font-semibold">음성 인식 (회의 전사 · 영상/음성 파일)</div>
        {ready ? <Badge color="green">{usingApi ? 'STT API 사용 중' : '켜짐'}</Badge> : <Badge color="slate">꺼짐</Badge>}
        <div className="flex-1" />
        {!ready && (
          <Button size="sm" loading={!!inst?.running} onClick={async () => setInst(await api.post('/admin/ai/whisper/install'))}>
            {label}
          </Button>
        )}
      </div>
      <div className="flex flex-wrap gap-4">
        <Cap ok={w.binary} label="whisper.cpp" />
        <Cap ok={!!w.found} label={w.found ? `모델 ${modelName(w.found)}` : '모델'} />
      </div>
      {inst?.running && (
        <div className="text-slate-600">
          {inst.step} {inst.pct !== undefined && inst.pct !== null && `${Math.round(inst.pct * 100)}%`}
        </div>
      )}
      {inst?.error && <div className="text-rose-600">설치 실패: {inst.error}</div>}
      {inst?.done && <div className="text-emerald-700">{inst.step}</div>}
      {!ready && !inst?.running && (
        <div className="text-slate-500">
          {label === '켜기'
            ? 'whisper.cpp 와 모델이 설치돼 있습니다. 켜기를 누르면 회의·녹음 받아쓰기에 씁니다.'
            : '맥미니에 whisper.cpp(Homebrew)와 받아쓰기 모델(약 550MB)을 설치하고 켭니다. 몇 분 걸릴 수 있습니다.'}{' '}
          외부 STT API 를 쓰려면 설정 탭에서 고르세요.
        </div>
      )}
    </div>
  )
}

function Section({ title, children, desc }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <section className="border border-slate-200 rounded-xl p-5">
      <div className="font-semibold">{title}</div>
      {desc && <div className="text-xs text-slate-500 mt-0.5">{desc}</div>}
      <div className="grid md:grid-cols-2 gap-3 mt-4">{children}</div>
    </section>
  )
}

/** 회의 기록 보관 기간 (0 = 무기한) */
function RetentionSection({ s, setRetention }: { s: any; setRetention: (k: 'videoDays' | 'audioDays' | 'allDays', v: number) => void }) {
  const r = s.meetings.retention
  const [running, setRunning] = useState(false)
  const days = (k: 'videoDays' | 'audioDays' | 'allDays', label: string, hint: string) => (
    <Field label={label} hint={hint}>
      <div className="flex items-center gap-2">
        <Input type="number" min={0} value={r[k]} onChange={(e) => setRetention(k, Math.max(0, Math.floor(Number(e.target.value) || 0)))} className="!w-28" />
        <span className="text-sm text-slate-500 whitespace-nowrap">{r[k] > 0 ? `일 지나면 삭제` : "일 · 무기한 보관"}</span>
      </div>
    </Field>
  )
  return (
    <Section title="회의 기록 보관 기간" desc="회의가 끝난 날부터 셉니다. 0 이면 지우지 않습니다. 회의 화면에서 '영구 보관'으로 표시한 회의는 제외됩니다. 6시간마다 정리합니다.">
      {days('videoDays', '화면 녹화(영상)', '용량이 가장 큽니다. 예: 90')}
      {days('audioDays', '음성 녹음', '예: 180')}
      {days('allDays', '회의 기록 전체', '회의록·전사본까지 회의 자체를 지웁니다')}
      <div className="flex items-end">
        <Button
          variant="secondary"
          loading={running}
          onClick={async () => {
            if (!(await confirmDialog('저장된 설정 기준으로 지금 정리할까요? 보관 기간이 지난 녹화/녹음/회의가 지워집니다. (설정을 바꿨다면 먼저 저장하세요)', { danger: true }))) return
            setRunning(true)
            try {
              const out = await api.post<{ meetings: number; videos: number; audios: number }>('/admin/meetings/retention/run')
              toast.success(`정리 완료: 회의 ${out.meetings}개, 녹화 ${out.videos}개, 녹음 ${out.audios}개 삭제`)
            } catch (e: any) {
              toast.error(e.message)
            } finally {
              setRunning(false)
            }
          }}
        >
          지금 정리
        </Button>
      </div>
    </Section>
  )
}

function SettingsTab() {
  const r = useAsync(() => api.get('/admin/settings'), [])
  const [s, setS] = useState<any>(null)
  const [saving, setSaving] = useState(false)
  useEffect(() => r.data && setS(r.data), [r.data])
  if (!s) return <Spinner className="m-8" />
  const set = (sec: string, key: string, v: any) => setS({ ...s, [sec]: { ...s[sec], [key]: v } })
  const setSearch = (patch: any) => setS({ ...s, ai: { ...s.ai, search: { ...s.ai.search, ...patch } } })
  const save = async () => {
    setSaving(true)
    try {
      const next = await api.put('/admin/settings', s)
      setS(next)
      useStore.setState({ labs: next.labs ?? {} })
      toast.success('저장했습니다')
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="p-6 space-y-5 max-w-4xl">
      <Section title="워크스페이스">
        <Field label="회사 이름">
          <Input value={s.workspace.name} onChange={(e) => set('workspace', 'name', e.target.value)} />
        </Field>
        <Field label="기준 시간대">
          <Input value={s.workspace.timezone} onChange={(e) => set('workspace', 'timezone', e.target.value)} />
        </Field>
      </Section>
      <Section title="실험실" desc="아직 다듬는 중이거나 개인적으로 쓰는 기능입니다. 기본은 꺼져 있고, 켜면 워크스페이스의 모든 사용자에게 보입니다.">
        {LAB_FEATURES.map((f) => (
          <div key={f.key} className="md:col-span-2 flex items-start gap-4">
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-slate-800">{f.label}</div>
              <div className="text-xs text-slate-500 mt-0.5">{f.description}</div>
            </div>
            <Toggle checked={!!s.labs?.[f.key]} onChange={(v) => set('labs', f.key, v)} />
          </div>
        ))}
      </Section>
      <Section title="임베딩 (EmbeddingGemma 2 / Ollama)" desc="모델·차원을 바꾸면 전체 재색인이 필요합니다. 512차원은 거의 손실 없이 저장공간을 줄입니다.">
        <Field label="Ollama 주소">
          <Input value={s.ai.ollamaUrl} onChange={(e) => set('ai', 'ollamaUrl', e.target.value)} />
        </Field>
        <Field label="모델">
          <Input value={s.ai.model} onChange={(e) => set('ai', 'model', e.target.value)} />
        </Field>
        <Field label="벡터 차원 (Matryoshka)">
          <Select value={s.ai.dims} onChange={(e) => set('ai', 'dims', Number(e.target.value))} className="w-full">
            {[768, 512, 256, 128].map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="영상 키프레임 간격(초)">
          <Input type="number" value={s.ai.videoFrameIntervalSec} onChange={(e) => set('ai', 'videoFrameIntervalSec', Number(e.target.value))} />
        </Field>
        <Field label="오디오 임베딩 구간(초)">
          <Input type="number" value={s.ai.audioSegmentSec} onChange={(e) => set('ai', 'audioSegmentSec', Number(e.target.value))} />
        </Field>
        <Field label="이미지 설명 모델 (선택)" hint="Ollama 비전 LLM (예: gemma3). 비우면 사용 안 함">
          <Input value={s.ai.captionModel} onChange={(e) => set('ai', 'captionModel', e.target.value)} placeholder="gemma3:4b" />
        </Field>
        <div className="flex gap-4 items-center">
          <Toggle checked={s.ai.image} onChange={(v) => set('ai', 'image', v)} label="이미지 임베딩" />
          <Toggle checked={s.ai.audio} onChange={(v) => set('ai', 'audio', v)} label="오디오 임베딩" />
          <Toggle checked={s.ai.ocr ?? true} onChange={(v) => set('ai', 'ocr', v)} label="사진·스캔 문서 글자 인식 (OCR)" />
        </div>
      </Section>
      <Section
        title="검색 관련도 보정 (고급)"
        desc="결과마다 '이 질의와 보통의 글·사진·음성보다 얼마나 더 비슷한가'를 재서, 아래 여유보다 크면 보여 줍니다. 값을 올리면 결과가 줄고 정확해지며, 내리면 더 많이 찾지만 엉뚱한 결과가 섞입니다. 기본값은 embeddinggemma-2 로 측정한 값이며, 모델을 바꾸면 다시 맞춰야 합니다."
      >
        <Field label="글 여유" hint="질의 단어가 모두 들어 있는 결과는 이 값과 상관없이 항상 보입니다">
          <Input type="number" step="0.005" value={s.ai.search.margin?.text ?? 0.09} onChange={(e) => setSearch({ margin: { ...s.ai.search.margin, text: Number(e.target.value) } })} />
        </Field>
        <Field label="사진·영상 장면 여유">
          <Input type="number" step="0.005" value={s.ai.search.margin?.image ?? 0.085} onChange={(e) => setSearch({ margin: { ...s.ai.search.margin, image: Number(e.target.value) } })} />
        </Field>
        <Field label="음성 여유" hint="음성은 받아쓰기(STT)를 켜면 글로도 찾을 수 있어 훨씬 정확해집니다">
          <Input type="number" step="0.005" value={s.ai.search.margin?.audio ?? 0.06} onChange={(e) => setSearch({ margin: { ...s.ai.search.margin, audio: Number(e.target.value) } })} />
        </Field>
        <Field label="1등과의 허용 차이" hint="1등보다 이만큼 넘게 낮으면 숨깁니다">
          <Input type="number" step="0.01" value={s.ai.search.window} onChange={(e) => setSearch({ window: Number(e.target.value) })} />
        </Field>
        <Field label="키워드 일치 가산점" hint="질의 단어가 본문에 들어 있으면 더하는 점수 (단어 중간에서만 맞으면 절반)">
          <Input type="number" step="0.01" value={s.ai.search.keywordWeight ?? 0.06} onChange={(e) => setSearch({ keywordWeight: Number(e.target.value) })} />
        </Field>
      </Section>
      <Section title="외부 LLM (회의록 요약 · AI 답변)" desc="없으면 전사본 저장과 임베딩만 수행합니다.">
        <Field label="제공자">
          <Select value={s.llm.provider} onChange={(e) => set('llm', 'provider', e.target.value)} className="w-full">
            <option value="none">사용 안 함</option>
            <option value="anthropic">Anthropic Claude</option>
            <option value="openai">OpenAI 호환 API</option>
            <option value="ollama">맥미니 로컬 (Ollama)</option>
          </Select>
        </Field>
        <Field label="모델">
          <Input value={s.llm.model} onChange={(e) => set('llm', 'model', e.target.value)} placeholder="claude-sonnet-5-5" />
        </Field>
        <Field label="API 키">
          <Input type="password" value={s.llm.apiKey} onChange={(e) => set('llm', 'apiKey', e.target.value)} />
        </Field>
        <Field label="Base URL (선택)">
          <Input value={s.llm.baseUrl} onChange={(e) => set('llm', 'baseUrl', e.target.value)} placeholder="기본값 사용" />
        </Field>
        <div>
          <Button size="sm" variant="secondary" onClick={() => api.post('/admin/llm/test').then((r) => (r.ok ? toast.success(`응답: ${r.text} (${r.ms}ms)`) : toast.error('LLM 미설정')), (e) => toast.error(e.message))}>
            연결 테스트 (저장 후)
          </Button>
        </div>
      </Section>
      <Section title="음성 인식 (STT)">
        <Field label="방식">
          <Select value={s.stt.provider} onChange={(e) => set('stt', 'provider', e.target.value)} className="w-full">
            <option value="none">사용 안 함</option>
            <option value="whisper-cpp">whisper.cpp (맥미니 로컬)</option>
            <option value="openai">OpenAI 호환 STT API</option>
          </Select>
        </Field>
        <Field label="언어">
          <Input value={s.stt.language} onChange={(e) => set('stt', 'language', e.target.value)} placeholder="ko / auto" />
        </Field>
        {s.stt.provider === 'whisper-cpp' && (
          <>
            <Field label="whisper-cli 경로" hint="brew install whisper-cpp">
              <Input value={s.stt.whisperBin} onChange={(e) => set('stt', 'whisperBin', e.target.value)} />
            </Field>
            <Field label="ggml 모델 파일 경로" hint="예: ~/models/ggml-large-v3-turbo.bin">
              <Input value={s.stt.whisperModel} onChange={(e) => set('stt', 'whisperModel', e.target.value)} />
            </Field>
          </>
        )}
        {s.stt.provider === 'openai' && (
          <>
            <Field label="API Base URL">
              <Input value={s.stt.apiBaseUrl} onChange={(e) => set('stt', 'apiBaseUrl', e.target.value)} />
            </Field>
            <Field label="모델">
              <Input value={s.stt.apiModel} onChange={(e) => set('stt', 'apiModel', e.target.value)} />
            </Field>
            <Field label="API 키">
              <Input type="password" value={s.stt.apiKey} onChange={(e) => set('stt', 'apiKey', e.target.value)} />
            </Field>
          </>
        )}
      </Section>
      <Section title="미디어 · 회의">
        <div className="flex flex-col gap-2">
          <Toggle checked={s.media.hwaccel} onChange={(v) => set('media', 'hwaccel', v)} label="하드웨어 인코딩 (VideoToolbox)" />
          <Toggle checked={s.media.autoTranscode} onChange={(v) => set('media', 'autoTranscode', v)} label="영상 업로드 시 HLS 자동 인코딩" />
          <Toggle checked={s.meetings.keepRawTracks} onChange={(v) => set('meetings', 'keepRawTracks', v)} label="회의 원본(참가자별) 트랙 보관" />
          <Toggle checked={s.meetings.allowGuestLinks} onChange={(v) => set('meetings', 'allowGuestLinks', v)} label="계정 없는 외부인 회의 참가 링크 허용" />
        </div>
        <Field label="최대 해상도">
          <Select value={s.media.maxHeight} onChange={(e) => set('media', 'maxHeight', Number(e.target.value))} className="w-full">
            {[2160, 1440, 1080, 720].map((h) => (
              <option key={h} value={h}>
                {h}p
              </option>
            ))}
          </Select>
        </Field>
        <Field label="회의 기본 기록 방식">
          <Select value={s.meetings.defaultRecordMode} onChange={(e) => set('meetings', 'defaultRecordMode', e.target.value)} className="w-full">
            <option value="none">기록 안 함</option>
            <option value="minutes">회의록만</option>
            <option value="audio">음성 녹음</option>
            <option value="video">화면 녹화</option>
          </Select>
        </Field>
        <Field label="업로드 최대 크기 (GB)">
          <Input type="number" value={s.storage.maxUploadGB} onChange={(e) => set('storage', 'maxUploadGB', Number(e.target.value))} />
        </Field>
      </Section>
      <RetentionSection s={s} setRetention={(k, v) => set('meetings', 'retention', { ...s.meetings.retention, [k]: v })} />
      <AppHttpsSection pushEnabled={s.push?.enabled ?? true} onPushEnabled={(v) => set('push', 'enabled', v)} />
      <Section title="S3 호환 API" desc="aws CLI · rclone · S3 SDK 로 드라이브에 파일을 올리고 받는 기능입니다. 사람마다 프로필 → API 키에서 키를 만들고, 관리 → 외부 링크 → API 키에서 전체를 보고 끊을 수 있습니다.">
        <div className="flex flex-col gap-2">
          <Toggle checked={s.api?.s3Enabled ?? true} onChange={(v) => set('api', 's3Enabled', v)} label="S3 호환 API 허용 (끄면 모든 키가 바로 막힙니다)" />
          <Toggle checked={s.api?.allowGuests ?? false} onChange={(v) => set('api', 'allowGuests', v)} label="게스트 계정도 API 키를 만들 수 있게 허용" />
        </div>
      </Section>
      <Section title="Google 캘린더 연동" desc="Google Cloud Console 에서 OAuth 클라이언트(웹)를 만들고 리디렉션 URI 로 <이 서버 주소>/api/calendar/google/callback 을 등록하세요.">
        <Field label="Client ID">
          <Input value={s.google.clientId} onChange={(e) => set('google', 'clientId', e.target.value)} />
        </Field>
        <Field label="Client Secret">
          <Input type="password" value={s.google.clientSecret} onChange={(e) => set('google', 'clientSecret', e.target.value)} />
        </Field>
      </Section>
      <div className="sticky bottom-0 bg-white/90 backdrop-blur py-3 border-t border-slate-200 flex justify-end">
        <Button loading={saving} onClick={save}>
          설정 저장
        </Button>
      </div>
    </div>
  )
}
