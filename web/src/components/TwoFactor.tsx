import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import QRCode from 'qrcode'
import { ShieldCheck } from 'lucide-react'
import { api } from '../lib/api'
import { useStore } from '../lib/store'
import { fmtDateTime } from '../lib/format'
import { Button, Field, Input, Modal, Spinner, toast } from './ui'

interface Status {
  enabled: boolean
  enabledAt: number | null
  backupLeft: number
  required: boolean
}

/** 2단계 인증 켜기: QR → 코드 확인 → 백업 코드 */
function SetupFlow({ onDone }: { onDone: () => void }) {
  const [secret, setSecret] = useState<{ secret: string; otpauth: string } | null>(null)
  const [qr, setQr] = useState('')
  const [code, setCode] = useState('')
  const [codes, setCodes] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    api
      .post<{ secret: string; otpauth: string }>('/auth/2fa/setup')
      .then(async (r) => {
        setSecret(r)
        setQr(await QRCode.toDataURL(r.otpauth, { margin: 1, width: 192 }))
      })
      .catch((e) => toast.error(e.message))
  }, [])
  if (codes) return <BackupCodes codes={codes} onDone={onDone} />
  if (!secret) return <Spinner />
  return (
    <div className="space-y-3">
      <ol className="text-sm text-slate-600 list-decimal pl-5 space-y-1">
        <li>휴대폰 인증 앱(Google Authenticator, Microsoft Authenticator, 1Password 등)을 엽니다.</li>
        <li>아래 QR 코드를 찍거나 키를 직접 넣습니다.</li>
        <li>앱에 나온 6자리 코드를 넣습니다.</li>
      </ol>
      <div className="flex items-center gap-4">
        {qr && <img src={qr} alt="2단계 인증 QR 코드" className="w-40 h-40 border border-slate-200 rounded-lg" />}
        <div className="min-w-0">
          <div className="text-xs text-slate-500">직접 넣을 키</div>
          <code className="block text-xs break-all bg-slate-100 rounded px-2 py-1 mt-0.5 select-all">{secret.secret.replace(/(.{4})/g, '$1 ').trim()}</code>
        </div>
      </div>
      <Field label="인증 코드">
        <Input autoFocus inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" />
      </Field>
      <Button
        loading={busy}
        disabled={code.replace(/\s/g, '').length !== 6}
        onClick={async () => {
          setBusy(true)
          try {
            const r = await api.post<{ backupCodes: string[] }>('/auth/2fa/enable', { code })
            setCodes(r.backupCodes)
          } catch (e: any) {
            toast.error(e.message)
          } finally {
            setBusy(false)
          }
        }}
      >
        켜기
      </Button>
    </div>
  )
}

function BackupCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  return (
    <div className="space-y-3">
      <div className="text-sm text-slate-700">
        <b>백업 코드</b>입니다. 휴대폰을 잃어버렸을 때 한 번씩 쓸 수 있습니다. 지금 저장하세요. 다시 보여 주지 않습니다.
      </div>
      <div className="grid grid-cols-2 gap-1.5 font-mono text-sm bg-slate-50 border border-slate-200 rounded-lg p-3 select-all">
        {codes.map((c) => (
          <span key={c}>{c}</span>
        ))}
      </div>
      <div className="flex gap-2">
        <Button
          variant="secondary"
          onClick={() => {
            navigator.clipboard.writeText(codes.join('\n'))
            toast.info('복사했습니다')
          }}
        >
          복사
        </Button>
        <Button
          variant="secondary"
          onClick={() => {
            const a = document.createElement('a')
            a.href = URL.createObjectURL(new Blob([`NASlack 백업 코드 (${fmtDateTime(Date.now())})\n\n${codes.join('\n')}\n`], { type: 'text/plain' }))
            a.download = 'naslack-backup-codes.txt'
            a.click()
          }}
        >
          파일로 받기
        </Button>
        <span className="flex-1" />
        <Button onClick={onDone}>저장했습니다</Button>
      </div>
    </div>
  )
}

/** 프로필 안 "2단계 인증" 칸 */
export function TwoFactorSection() {
  const [st, setSt] = useState<Status | null>(null)
  const [mode, setMode] = useState<'setup' | 'disable' | 'codes' | null>(null)
  const [newCodes, setNewCodes] = useState<string[] | null>(null)
  const [f, setF] = useState({ password: '', code: '' })
  const load = () => api.get<Status>('/auth/2fa').then(setSt)
  useEffect(() => {
    void load()
  }, [])
  if (!st) return null
  return (
    <div className="flex items-center gap-3">
      <div className="flex-1 min-w-0">
        <div className="text-xs font-semibold text-slate-600 flex items-center gap-1">
          <ShieldCheck className={st.enabled ? 'w-3.5 h-3.5 text-emerald-600' : 'w-3.5 h-3.5 text-slate-400'} /> 2단계 인증 {st.enabled ? '켜짐' : '꺼짐'}
        </div>
        <div className="text-xs text-slate-500">
          {st.enabled ? `${fmtDateTime(st.enabledAt!)}부터 · 백업 코드 ${st.backupLeft}개 남음` : '로그인할 때 휴대폰 인증 앱의 코드를 한 번 더 확인합니다.'}
          {st.required && ' · 회사 정책상 필수'}
        </div>
      </div>
      {st.enabled ? (
        <>
          <Button size="sm" variant="secondary" onClick={() => setMode('codes')}>
            백업 코드
          </Button>
          {!st.required && (
            <Button size="sm" variant="secondary" onClick={() => setMode('disable')}>
              끄기
            </Button>
          )}
        </>
      ) : (
        <Button size="sm" onClick={() => setMode('setup')}>
          켜기
        </Button>
      )}
      <Modal open={mode === 'setup'} onClose={() => setMode(null)} title="2단계 인증 켜기">
        {mode === 'setup' && <SetupFlow onDone={() => (setMode(null), void load())} />}
      </Modal>
      <Modal
        open={mode === 'disable' || mode === 'codes'}
        onClose={() => (setMode(null), setNewCodes(null), setF({ password: '', code: '' }))}
        title={mode === 'disable' ? '2단계 인증 끄기' : '백업 코드 새로 만들기'}
      >
        {newCodes ? (
          <BackupCodes codes={newCodes} onDone={() => (setMode(null), setNewCodes(null), void load())} />
        ) : (
          <div className="space-y-3">
            {mode === 'codes' && <p className="text-sm text-slate-600">새로 만들면 예전 백업 코드는 쓸 수 없습니다.</p>}
            {mode === 'disable' && (
              <Field label="비밀번호">
                <Input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
              </Field>
            )}
            <Field label="인증 코드 (또는 백업 코드)">
              <Input inputMode="numeric" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
            </Field>
            <Button
              disabled={f.code.trim().length < 6}
              onClick={async () => {
                try {
                  if (mode === 'disable') {
                    await api.post('/auth/2fa/disable', f)
                    toast.success('2단계 인증을 껐습니다')
                    setMode(null)
                    void load()
                  } else {
                    const r = await api.post<{ backupCodes: string[] }>('/auth/2fa/backup-codes', { code: f.code })
                    setNewCodes(r.backupCodes)
                  }
                  setF({ password: '', code: '' })
                } catch (e: any) {
                  toast.error(e.message)
                }
              }}
            >
              {mode === 'disable' ? '끄기' : '새로 만들기'}
            </Button>
          </div>
        )}
      </Modal>
    </div>
  )
}

/** 회사가 2단계 인증을 요구하는데 아직 안 켠 사람은 켤 때까지 다른 화면을 쓸 수 없다 */
export function SecurityGate() {
  const needs = useStore((s) => s.needs2faSetup)
  if (!needs) return null
  return createPortal(
    <div className="fixed inset-0 z-[60] bg-slate-900/70 flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-white rounded-xl shadow-2xl p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center gap-2 mb-1">
          <ShieldCheck className="w-5 h-5 text-indigo-600" />
          <span className="font-bold text-lg">2단계 인증을 켜 주세요</span>
        </div>
        <p className="text-sm text-slate-500 mb-4">회사 보안 정책에 따라 2단계 인증을 켜야 계속 쓸 수 있습니다.</p>
        <SetupFlow onDone={() => useStore.setState({ needs2faSetup: false })} />
        <button onClick={() => useStore.getState().logout()} className="mt-4 text-xs text-slate-400 hover:text-slate-600">
          로그아웃
        </button>
      </div>
    </div>,
    document.body,
  )
}
