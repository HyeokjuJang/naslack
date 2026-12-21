import { useEffect, useState } from 'react'
import { ArrowUpCircle, KeyRound, RefreshCw } from 'lucide-react'
import { api } from '../../lib/api'
import { fmtDateTime } from '../../lib/format'
import { Badge, Button, Field, Input, Spinner, Toggle, toast, useAsync, confirmDialog } from '../../components/ui'
import { Callout, errMsg } from './storage/common'

interface License {
  id: string
  licensee: string
  kind: 'personal' | 'commercial' | 'owner'
  issuedAt: number
  updatesUntil: number | null
  seats?: number | null
}
interface Release {
  version: string
  publishedAt: number
  size: number
  notes: string
}
interface Status {
  current: string
  license: License | null
  hasLicense: boolean
  settings: { autoCheck: boolean; autoInstall: boolean; hour: number; url: string }
  defaultUrl: string
  lastCheck: { at: number; ok: boolean; error?: string; latest?: Release | null; newest?: string | null; available: boolean } | null
  last: { at: number; ok: boolean; from: string; to: string; error?: string; rolledBack?: boolean } | null
  supervised: boolean
  blocker: string | null
  running: boolean
  log: { at: number; text: string }[]
}

const KIND: Record<License['kind'], string> = { owner: '소유자', personal: '개인용 (비상업)', commercial: '상업용' }

/** 관리자 > 업데이트 */
export default function UpdateTab() {
  const st = useAsync(() => api.get<Status>('/admin/update'), [])
  const [lic, setLic] = useState('')
  const [form, setForm] = useState<Status['settings'] | null>(null)
  const [busy, setBusy] = useState<'' | 'check' | 'license' | 'save' | 'apply'>('')
  // 설치를 누른 뒤 서버가 새 버전으로 다시 켜질 때까지 기다리는 중 (그 버전)
  const [waitFor, setWaitFor] = useState<string | null>(null)
  const d = st.data

  // 설치 중·재시작 중에는 상태를 계속 읽는다 (재시작하는 동안 요청이 실패하는 건 정상)
  useEffect(() => {
    if (!d?.running && !waitFor) return
    const t = setInterval(async () => {
      try {
        const s = await api.get<Status>('/admin/update')
        if (waitFor && s.current === waitFor) {
          setWaitFor(null)
          toast.success(`${waitFor} 로 업데이트했습니다. 화면을 새로 고칩니다`)
          setTimeout(() => location.reload(), 1500)
        } else if (waitFor && !s.running && s.last && !s.last.ok && s.last.error !== '재시작 중') {
          setWaitFor(null)
        }
        st.reload()
      } catch {
        /* 재시작 중 */
      }
    }, 1500)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.running, waitFor])

  if (st.error && !d) return <div className="p-6"><Callout level="error">{errMsg(st.error)}</Callout></div>
  if (!d) return <Spinner className="m-8" />
  const f = form ?? d.settings
  const c = d.lastCheck
  const avail = c?.ok && c.available && c.latest

  const act = async (k: typeof busy, fn: () => Promise<unknown>) => {
    setBusy(k)
    try {
      await fn()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy('')
      st.reload()
    }
  }

  const apply = async () => {
    if (!avail) return
    const version = c!.latest!.version
    if (!(await confirmDialog(`${version} 로 업데이트합니다.\n데이터베이스를 백업한 뒤 서버가 잠시(1분 안팎) 재시작됩니다. 계속할까요?`))) return
    await act('apply', async () => {
      await api.post('/admin/update/apply')
      setWaitFor(version)
    })
  }

  return (
    <div className="p-4 md:p-6 space-y-4 max-w-3xl">
      {/* 버전 */}
      <section className="border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          <ArrowUpCircle className="w-5 h-5 text-slate-500" />
          <h3 className="font-semibold">NASlack {d.current}</h3>
          {avail && <Badge color="sky">{c!.latest!.version} 있음</Badge>}
          {c?.ok && !c.available && <Badge color="green">최신 버전</Badge>}
          <div className="flex-1" />
          <Button size="sm" variant="secondary" icon={<RefreshCw className="w-4 h-4" />} loading={busy === 'check'} disabled={!d.hasLicense} onClick={() => act('check', () => api.post('/admin/update/check'))}>
            업데이트 확인
          </Button>
        </div>
        {c && <div className="text-xs text-slate-500">마지막 확인: {fmtDateTime(c.at)}</div>}
        {c && !c.ok && <Callout level="error">{c.error}</Callout>}
        {c?.ok && c.newest && c.latest && c.newest !== c.latest.version && (
          <Callout level="info">더 새 버전 {c.newest} 이 있지만, 라이선스의 업데이트 기간이 끝나 받을 수 없습니다. 라이선스를 연장하면 받을 수 있습니다.</Callout>
        )}

        {avail && (
          <div className="border border-sky-200 bg-sky-50/50 rounded-lg p-3 space-y-2">
            <div className="text-sm font-medium">
              {c!.latest!.version} · {fmtDateTime(c!.latest!.publishedAt)} 배포
            </div>
            <pre className="text-xs text-slate-700 whitespace-pre-wrap max-h-60 overflow-y-auto font-sans">{c!.latest!.notes}</pre>
            {d.blocker && <Callout level="warning">지금은 설치할 수 없습니다: {d.blocker}</Callout>}
            <div className="flex justify-end">
              <Button size="sm" loading={busy === 'apply' || d.running || !!waitFor} disabled={!!d.blocker} onClick={apply}>
                지금 업데이트
              </Button>
            </div>
          </div>
        )}

        {(d.running || waitFor || d.log.length > 0) && (
          <div className="bg-slate-900 text-slate-100 rounded-lg p-3 text-xs font-mono space-y-0.5">
            {d.log.map((l, i) => (
              <div key={i}>
                <span className="text-slate-500">{new Date(l.at).toLocaleTimeString()}</span> {l.text}
              </div>
            ))}
            {waitFor && !d.running && <div className="text-sky-300">서버가 다시 켜지기를 기다리는 중…</div>}
          </div>
        )}

        {d.last && !waitFor && !d.running && (
          <div className="text-sm">
            {d.last.ok ? (
              <span className="text-emerald-700">
                {fmtDateTime(d.last.at)} · {d.last.from} → {d.last.to} 업데이트 완료
              </span>
            ) : d.last.error !== '재시작 중' ? (
              <Callout level="error">
                {fmtDateTime(d.last.at)} · {d.last.from} → {d.last.to} 업데이트 실패{d.last.rolledBack ? ' (이전 버전으로 되돌림)' : ''}: {d.last.error}
              </Callout>
            ) : null}
          </div>
        )}
        {!d.supervised && (
          <Callout level="warning">
            서버가 launchd 로 실행 중이 아니어서 업데이트 뒤 자동으로 다시 켤 수 없습니다. 맥미니에서 <code>scripts/install-launchd.sh</code> 로 설치하세요.
          </Callout>
        )}
      </section>

      {/* 라이선스 */}
      <section className="border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2">
          <KeyRound className="w-5 h-5 text-slate-500" />
          <h3 className="font-semibold">라이선스</h3>
        </div>
        {d.license ? (
          <div className="text-sm grid grid-cols-[6rem_1fr] gap-y-1">
            <span className="text-slate-500">사용자</span>
            <span>{d.license.licensee}</span>
            <span className="text-slate-500">종류</span>
            <span>{KIND[d.license.kind] ?? d.license.kind}</span>
            <span className="text-slate-500">업데이트</span>
            <span>{d.license.updatesUntil ? `${fmtDateTime(d.license.updatesUntil)} 까지 나온 버전` : '기한 없음'}</span>
            <span className="text-slate-500">번호</span>
            <code className="text-xs">{d.license.id}</code>
          </div>
        ) : (
          <p className="text-sm text-slate-600">
            GitHub 에서 받아 설치했다면 맥미니에서 <code>scripts/update.sh</code> 를 실행하세요. 무료이고 라이선스가 필요 없습니다. 이 화면의 자동 업데이트를 쓸 때만 라이선스 문자열(NASLACK1.…)을 넣습니다.
          </p>
        )}
        <div className="flex gap-2">
          <Input value={lic} onChange={(e) => setLic(e.target.value)} placeholder="NASLACK1.…" className="flex-1 font-mono text-xs" />
          <Button
            size="sm"
            disabled={!lic.trim()}
            loading={busy === 'license'}
            onClick={() =>
              act('license', async () => {
                await api.put('/admin/update/license', { license: lic })
                setLic('')
                toast.success('라이선스를 등록했습니다')
              })
            }
          >
            {d.license ? '바꾸기' : '등록'}
          </Button>
        </div>
      </section>

      {/* 설정 */}
      <section className="border border-slate-200 rounded-xl p-5 grid sm:grid-cols-2 gap-3">
        <div className="sm:col-span-2 font-semibold">자동 업데이트</div>
        <div className="sm:col-span-2 space-y-2">
          <Toggle checked={f.autoCheck} onChange={(v) => setForm({ ...f, autoCheck: v })} label="6시간마다 새 버전 확인 (관리자에게 알림)" />
          <Toggle checked={f.autoInstall} onChange={(v) => setForm({ ...f, autoInstall: v })} label="정한 시각에 자동으로 설치" />
        </div>
        <Field label="설치 시각 (시)" hint="0~23. 회의가 진행 중이면 다음 날로 미룹니다">
          <Input type="number" min={0} max={23} value={f.hour} disabled={!f.autoInstall} onChange={(e) => setForm({ ...f, hour: Number(e.target.value) })} />
        </Field>
        <Field label="업데이트 서버 (선택)" hint="비우면 기본 서버">
          <Input value={f.url} onChange={(e) => setForm({ ...f, url: e.target.value })} placeholder={d.defaultUrl} />
        </Field>
        <div className="sm:col-span-2 flex justify-end">
          <Button
            size="sm"
            disabled={!form}
            loading={busy === 'save'}
            onClick={() =>
              act('save', async () => {
                await api.put('/admin/update/settings', { ...f, hour: Math.min(23, Math.max(0, Math.round(f.hour))) })
                setForm(null)
                toast.success('저장했습니다')
              })
            }
          >
            설정 저장
          </Button>
        </div>
      </section>
    </div>
  )
}
