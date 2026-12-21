import { useEffect, useState } from 'react'
import { Download, KeyRound, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { api } from '../../lib/api'
import { useStore } from '../../lib/store'
import { cx, fmtDateTime, fmtSize } from '../../lib/format'
import { Avatar, Badge, Button, Field, Input, Spinner, Toggle, toast, confirmDialog } from '../../components/ui'

interface Sec {
  security: { require2fa: boolean; passwordLogin: boolean }
  sso: { enabled: boolean; issuer: string; clientId: string; clientSecret: string; buttonLabel: string; autoCreate: boolean; allowedDomains: string }
  retention: { channelDays: number; dmDays: number }
}

function Card({ title, icon, children, desc }: { title: string; icon: React.ReactNode; desc?: string; children: React.ReactNode }) {
  return (
    <section className="border border-slate-200 rounded-xl p-5 bg-white">
      <div className="flex items-center gap-2 font-semibold text-slate-900">
        {icon}
        {title}
      </div>
      {desc && <p className="text-sm text-slate-500 mt-1">{desc}</p>}
      <div className="mt-4">{children}</div>
    </section>
  )
}

/** 관리 → 보안 · 규정: 2단계 인증 정책, 통합 로그인(SSO), 메시지 보관 기간, 데이터 내보내기 */
export default function SecurityTab() {
  const [s, setS] = useState<Sec | null>(null)
  const [saving, setSaving] = useState(false)
  const load = () => api.get<Sec>('/admin/settings').then((x) => setS({ security: x.security, sso: x.sso, retention: x.retention }))
  useEffect(() => {
    void load()
  }, [])
  if (!s) return <Spinner className="m-8" />
  const save = async (patch: Partial<Sec>, msg = '저장했습니다') => {
    setSaving(true)
    try {
      const x = await api.put<Sec>('/admin/settings', patch)
      setS({ security: x.security, sso: x.sso, retention: x.retention })
      toast.success(msg)
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="p-4 md:p-6 space-y-5 max-w-3xl">
      <TwoFactorPolicy s={s} save={save} />
      <SsoCard s={s} setS={setS} save={save} saving={saving} />
      <RetentionCard s={s} setS={setS} save={save} saving={saving} />
      <ExportCard />
    </div>
  )
}

function TwoFactorPolicy({ s, save }: { s: Sec; save: (p: Partial<Sec>, m?: string) => Promise<void> }) {
  const users = useStore((st) => st.users)
  const [rows, setRows] = useState<{ id: string; totpEnabled: boolean; sso: boolean }[] | null>(null)
  const load = () => api.get<typeof rows>('/admin/security/2fa').then(setRows)
  useEffect(() => {
    void load()
  }, [])
  const on = rows?.filter((r) => r.totpEnabled).length ?? 0
  return (
    <Card icon={<ShieldCheck className="w-4 h-4 text-indigo-600" />} title="2단계 인증" desc="로그인할 때 비밀번호와 함께 휴대폰 인증 앱의 6자리 코드를 확인합니다.">
      <Toggle
        checked={s.security.require2fa}
        onChange={(v) => save({ security: { ...s.security, require2fa: v } }, v ? '이제 모든 사람이 2단계 인증을 켜야 합니다' : '2단계 인증을 선택 사항으로 바꿨습니다')}
        label="모든 사람에게 2단계 인증 요구 (안 켠 사람은 다음 접속 때 켜야 계속 쓸 수 있음)"
      />
      {rows && (
        <div className="mt-4">
          <div className="text-xs text-slate-500 mb-1.5">
            {rows.length}명 중 {on}명 켬{rows.some((r) => r.sso) && ' · 통합 로그인 사용자는 회사 계정 쪽 인증을 따릅니다'}
          </div>
          <div className="max-h-64 overflow-y-auto border border-slate-100 rounded-lg divide-y divide-slate-100">
            {rows
              .slice()
              .sort((a, b) => Number(b.totpEnabled) - Number(a.totpEnabled))
              .map((r) => (
                <div key={r.id} className="flex items-center gap-2 px-3 py-1.5 text-sm">
                  <Avatar userId={r.id} size={20} />
                  <span className="flex-1 truncate">{users[r.id]?.name ?? r.id}</span>
                  {r.sso && <Badge color="sky">통합 로그인</Badge>}
                  {r.totpEnabled ? <Badge color="green">켬</Badge> : <Badge>꺼짐</Badge>}
                  {r.totpEnabled && (
                    <button
                      className="text-xs text-rose-600 hover:underline"
                      onClick={async () => {
                        if (!(await confirmDialog(`${users[r.id]?.name} 님의 2단계 인증을 초기화할까요? 로그인도 모두 끊깁니다. (휴대폰을 잃어버린 경우)`, { danger: true }))) return
                        api
                          .post(`/admin/users/${r.id}/2fa/reset`)
                          .then(() => (toast.success('초기화했습니다'), load()))
                          .catch((e) => toast.error(e.message))
                      }}
                    >
                      초기화
                    </button>
                  )}
                </div>
              ))}
          </div>
        </div>
      )}
    </Card>
  )
}

function SsoCard({ s, setS, save, saving }: { s: Sec; setS: (s: Sec) => void; save: (p: Partial<Sec>, m?: string) => Promise<void>; saving: boolean }) {
  const [redirect, setRedirect] = useState('')
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => {
    api.get<{ redirectUri: string }>('/admin/sso/redirect-uri').then((r) => setRedirect(r.redirectUri))
  }, [])
  const sso = s.sso
  const set = (p: Partial<Sec['sso']>) => setS({ ...s, sso: { ...sso, ...p } })
  return (
    <Card
      icon={<KeyRound className="w-4 h-4 text-indigo-600" />}
      title="통합 로그인 (SSO)"
      desc="Google Workspace, Microsoft Entra ID, Keycloak, Okta 같은 회사 계정으로 로그인합니다 (OpenID Connect)."
    >
      <div className="space-y-3">
        <div className="text-xs bg-slate-50 border border-slate-200 rounded-lg p-3">
          <div className="text-slate-500">공급자(IdP)에 앱을 등록할 때 넣을 리디렉션 URI</div>
          <code className="block mt-0.5 select-all break-all">{redirect}</code>
          <div className="text-slate-400 mt-1">맥미니를 바깥 주소로 쓰면 PUBLIC_URL 로 실행해야 이 주소가 맞게 나옵니다.</div>
        </div>
        <Field label="발급자 (issuer)" hint="예: https://accounts.google.com · https://login.microsoftonline.com/<테넌트ID>/v2.0 · https://<keycloak>/realms/<realm>">
          <div className="flex gap-2">
            <Input value={sso.issuer} onChange={(e) => set({ issuer: e.target.value.trim() })} placeholder="https://accounts.google.com" />
            <Button
              variant="secondary"
              disabled={!sso.issuer}
              onClick={() =>
                api
                  .post<{ authorization: string }>('/admin/sso/test', { issuer: sso.issuer })
                  .then((r) => setTest({ ok: true, text: `연결됨 · ${r.authorization}` }))
                  .catch((e) => setTest({ ok: false, text: e.message }))
              }
            >
              연결 확인
            </Button>
          </div>
        </Field>
        {test && <div className={cx('text-xs', test.ok ? 'text-emerald-600' : 'text-rose-600')}>{test.text}</div>}
        <div className="grid sm:grid-cols-2 gap-3">
          <Field label="클라이언트 ID">
            <Input value={sso.clientId} onChange={(e) => set({ clientId: e.target.value.trim() })} />
          </Field>
          <Field label="클라이언트 비밀" hint="공개 클라이언트(PKCE 만)면 비워 둡니다">
            <Input type="password" value={sso.clientSecret} onChange={(e) => set({ clientSecret: e.target.value })} />
          </Field>
          <Field label="버튼 이름">
            <Input value={sso.buttonLabel} onChange={(e) => set({ buttonLabel: e.target.value })} />
          </Field>
          <Field label="허용 이메일 도메인" hint="쉼표로 구분. 비우면 모두">
            <Input value={sso.allowedDomains} onChange={(e) => set({ allowedDomains: e.target.value })} placeholder="example.com, example.co.kr" />
          </Field>
        </div>
        <div className="space-y-2">
          <Toggle checked={sso.autoCreate} onChange={(v) => set({ autoCreate: v })} label="처음 로그인한 사람의 계정을 자동으로 만들기 (끄면 같은 이메일로 초대된 사람만 들어옴)" />
          <Toggle
            checked={!s.security.passwordLogin}
            onChange={(v) => setS({ ...s, security: { ...s.security, passwordLogin: !v } })}
            label="비밀번호 로그인 끄기 (소유자는 비상용으로 계속 가능)"
          />
          <Toggle checked={sso.enabled} onChange={(v) => set({ enabled: v })} label="통합 로그인 켜기" />
        </div>
        <Button loading={saving} onClick={() => save({ sso: s.sso, security: s.security })}>
          저장
        </Button>
      </div>
    </Card>
  )
}

function RetentionCard({ s, setS, save, saving }: { s: Sec; setS: (s: Sec) => void; save: (p: Partial<Sec>, m?: string) => Promise<void>; saving: boolean }) {
  const [preview, setPreview] = useState<{ channels: number; dms: number } | null>(null)
  const r = s.retention
  useEffect(() => {
    const t = setTimeout(() => {
      api
        .post<{ channels: number; dms: number }>('/admin/retention/preview', r)
        .then(setPreview)
        .catch(() => setPreview(null))
    }, 300)
    return () => clearTimeout(t)
  }, [r.channelDays, r.dmDays]) // eslint-disable-line react-hooks/exhaustive-deps
  const num = (v: string) => Math.max(0, Math.min(36500, Math.floor(Number(v) || 0)))
  return (
    <Card
      icon={<Trash2 className="w-4 h-4 text-indigo-600" />}
      title="메시지 보관 기간"
      desc="기간이 지난 메시지는 6시간마다 지웁니다 (0 = 무기한). 채널마다 채널 설정에서 따로 정할 수 있습니다. 첨부 파일은 드라이브에 남습니다."
    >
      <div className="grid sm:grid-cols-2 gap-3">
        <Field label="채널 메시지 (일)">
          <Input type="number" min={0} value={r.channelDays} onChange={(e) => setS({ ...s, retention: { ...r, channelDays: num(e.target.value) } })} />
        </Field>
        <Field label="DM (일)">
          <Input type="number" min={0} value={r.dmDays} onChange={(e) => setS({ ...s, retention: { ...r, dmDays: num(e.target.value) } })} />
        </Field>
      </div>
      {preview && (preview.channels > 0 || preview.dms > 0) && (
        <div className="mt-2 text-sm text-rose-600">
          이대로 저장하면 지금 채널 메시지 {preview.channels.toLocaleString()}개, DM {preview.dms.toLocaleString()}개가 지워집니다. 되돌릴 수 없습니다.
        </div>
      )}
      <div className="flex gap-2 mt-3">
        <Button
          loading={saving}
          onClick={async () => {
            if (preview && (preview.channels || preview.dms) && !(await confirmDialog(`메시지 ${(preview.channels + preview.dms).toLocaleString()}개가 지워집니다. 저장할까요?`, { danger: true }))) return
            void save({ retention: r })
          }}
        >
          저장
        </Button>
        <Button
          variant="secondary"
          icon={<RefreshCw className="w-4 h-4" />}
          onClick={() =>
            api
              .post<{ deleted: number }>('/admin/retention/run')
              .then((x) => toast.success(`메시지 ${x.deleted}개를 지웠습니다`))
              .catch((e) => toast.error(e.message))
          }
        >
          저장된 설정으로 지금 정리
        </Button>
      </div>
    </Card>
  )
}

interface ExportJob {
  id: string
  scope: 'public' | 'all'
  status: 'running' | 'done' | 'error'
  createdAt: number
  createdBy: string
  finishedAt?: number
  size?: number
  error?: string
  messages?: number
}

function ExportCard() {
  const [list, setList] = useState<ExportJob[]>([])
  const [scope, setScope] = useState<'public' | 'all'>('public')
  const users = useStore((st) => st.users)
  const load = () => api.get<ExportJob[]>('/admin/exports').then(setList)
  useEffect(() => {
    void load()
  }, [])
  useEffect(() => {
    if (!list.some((j) => j.status === 'running')) return
    const t = setInterval(load, 2000)
    return () => clearInterval(t)
  }, [list])
  return (
    <Card icon={<Download className="w-4 h-4 text-indigo-600" />} title="데이터 내보내기" desc="메시지를 슬랙 내보내기와 같은 형식(ZIP 안에 채널별·날짜별 JSON)으로 받습니다. 내보내기와 내려받기는 감사 로그에 남습니다.">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 text-sm">
          <input type="radio" checked={scope === 'public'} onChange={() => setScope('public')} /> 공개 채널만
        </label>
        <label className="flex items-center gap-1.5 text-sm">
          <input type="radio" checked={scope === 'all'} onChange={() => setScope('all')} /> 비공개 채널·DM 포함 (법적 요청 등)
        </label>
        <Button
          size="sm"
          disabled={list.some((j) => j.status === 'running')}
          onClick={async () => {
            if (scope === 'all' && !(await confirmDialog('비공개 채널과 DM 까지 내보냅니다. 감사 로그에 남습니다. 계속할까요?'))) return
            api
              .post('/admin/exports', { scope })
              .then(load)
              .catch((e) => toast.error(e.message))
          }}
        >
          내보내기 시작
        </Button>
      </div>
      {list.length > 0 && (
        <div className="mt-3 divide-y divide-slate-100 border border-slate-100 rounded-lg">
          {list.map((j) => (
            <div key={j.id} className="flex items-center gap-3 px-3 py-2 text-sm">
              <div className="flex-1 min-w-0">
                <div>
                  {fmtDateTime(j.createdAt)} · {j.scope === 'all' ? '전체' : '공개 채널'} · {users[j.createdBy]?.name ?? ''}
                </div>
                <div className={cx('text-xs', j.status === 'error' ? 'text-rose-600' : 'text-slate-500')}>
                  {j.status === 'running' ? '만드는 중…' : j.status === 'error' ? `실패: ${j.error}` : `메시지 ${j.messages?.toLocaleString()}개 · ${fmtSize(j.size ?? 0)}`}
                </div>
              </div>
              {j.status === 'running' && <Spinner className="w-4 h-4" />}
              {j.status === 'done' && (
                <a href={`/api/admin/exports/${j.id}/download`} className="text-indigo-600 hover:underline text-sm">
                  받기
                </a>
              )}
              {j.status !== 'running' && (
                <button onClick={() => api.del(`/admin/exports/${j.id}`).then(load)} className="text-slate-400 hover:text-rose-600" title="지우기">
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
