import { useEffect, useRef, useState } from 'react'
import { api, uploadFile } from '../lib/api'
import { useStore } from '../lib/store'
import { KeyRound } from 'lucide-react'
import { Avatar, Button, Field, Input, Modal, Select, toast } from './ui'
import { fmtDateTime } from '../lib/format'
import { ApiKeysModal } from './ApiKeys'
import { AgentConnections } from './AgentConnections'
import { TwoFactorSection } from './TwoFactor'

const STATUS_PRESETS = [
  ['📅', '회의 중'],
  ['🚌', '이동 중'],
  ['🤒', '병가'],
  ['🌴', '휴가 중'],
  ['🏠', '재택 근무'],
  ['🎯', '집중 근무'],
]

/** 상태 자동 해제 시점 */
const CLEAR_OPTIONS = [
  ['never', '지우지 않음'],
  ['30m', '30분 뒤'],
  ['1h', '1시간 뒤'],
  ['4h', '4시간 뒤'],
  ['today', '오늘 자정'],
  ['week', '이번 주 일요일 자정'],
] as const
type ClearAfter = (typeof CLEAR_OPTIONS)[number][0] | 'existing'

function expiresAt(v: ClearAfter, existing: number | null | undefined): number | null {
  const d = new Date()
  switch (v) {
    case 'existing':
      return existing ?? null
    case '30m':
      return Date.now() + 30 * 60_000
    case '1h':
      return Date.now() + 3600_000
    case '4h':
      return Date.now() + 4 * 3600_000
    case 'today':
      d.setHours(24, 0, 0, 0)
      return d.getTime()
    case 'week':
      d.setDate(d.getDate() + ((7 - d.getDay()) % 7) + 1)
      d.setHours(0, 0, 0, 0)
      return d.getTime()
    default:
      return null
  }
}

export function ProfileModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const me = useStore((s) => s.me)!
  const [form, setForm] = useState({ name: '', title: '', department: '', phone: '', statusEmoji: '', statusText: '' })
  const [pw, setPw] = useState({ current: '', next: '' })
  const [keys, setKeys] = useState(false)
  const [clearAfter, setClearAfter] = useState<ClearAfter>('never')
  const fileRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (open)
      setForm({
        name: me.name,
        title: me.title ?? '',
        department: me.department ?? '',
        phone: me.phone ?? '',
        statusEmoji: me.statusEmoji ?? '',
        statusText: me.statusText ?? '',
      })
    if (open) setClearAfter(me.statusExpiresAt ? 'existing' : 'never')
  }, [open, me])

  const save = async () => {
    const hasStatus = !!(form.statusEmoji.trim() || form.statusText.trim())
    const u = await api.patch('/users/me', { ...form, statusExpiresAt: hasStatus ? expiresAt(clearAfter, me.statusExpiresAt) : null })
    useStore.getState().setMe(u)
    toast.success('저장했습니다')
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="내 프로필"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={save}>저장</Button>
        </>
      }
    >
      <div className="flex items-center gap-4 mb-4">
        <Avatar user={me} size={64} />
        <div>
          <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>
            사진 변경
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0]
              if (!f) return
              await uploadFile(f, { kind: 'avatar' })
              const r = await api.get('/auth/me')
              useStore.getState().setMe(r.user)
            }}
          />
          <div className="text-xs text-slate-400 mt-1">@{me.handle} · {me.email}</div>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="이름">
          <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="직함">
          <Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
        </Field>
        <Field label="부서">
          <Input value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} />
        </Field>
        <Field label="연락처">
          <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
        </Field>
      </div>
      <div className="mt-4">
        <Field label="상태">
          <div className="flex gap-2">
            <Input className="w-16 text-center" value={form.statusEmoji} onChange={(e) => setForm({ ...form, statusEmoji: e.target.value })} placeholder="😀" />
            <Input value={form.statusText} onChange={(e) => setForm({ ...form, statusText: e.target.value })} placeholder="상태 메시지" />
          </div>
        </Field>
        <div className="flex flex-wrap gap-1.5 mt-2">
          {STATUS_PRESETS.map(([e, t]) => (
            <button
              key={t}
              onClick={() => {
                setForm({ ...form, statusEmoji: e, statusText: t })
                if (clearAfter === 'never' || clearAfter === 'existing') setClearAfter(t === '회의 중' ? '1h' : t === '휴가 중' || t === '병가' ? 'never' : 'today')
              }}
              className="text-xs bg-slate-100 hover:bg-slate-200 rounded px-2 py-1">
              {e} {t}
            </button>
          ))}
          <button onClick={() => setForm({ ...form, statusEmoji: '', statusText: '' })} className="text-xs text-slate-500 px-2 py-1">
            지우기
          </button>
        </div>
        {(form.statusEmoji || form.statusText) && (
          <div className="flex items-center gap-2 mt-2 text-sm text-slate-600">
            <span className="shrink-0">자동으로 지우기</span>
            <Select value={clearAfter} onChange={(e) => setClearAfter(e.target.value as ClearAfter)} className="w-auto">
              {me.statusExpiresAt && <option value="existing">그대로 ({fmtDateTime(me.statusExpiresAt)})</option>}
              {CLEAR_OPTIONS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>
      <div className="mt-5 pt-4 border-t border-slate-100">
        <div className="text-xs font-semibold text-slate-600 mb-2">비밀번호 변경</div>
        <div className="flex gap-2">
          <Input type="password" placeholder="현재 비밀번호" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
          <Input type="password" placeholder="새 비밀번호 (8자+)" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
          <Button
            variant="secondary"
            onClick={async () => {
              try {
                await api.post('/users/me/password', pw)
                toast.success('비밀번호를 변경했습니다')
                setPw({ current: '', next: '' })
              } catch (e: any) {
                toast.error(e.message)
              }
            }}
          >
            변경
          </Button>
        </div>
      </div>
      <div className="mt-5 pt-4 border-t border-slate-100">
        <TwoFactorSection />
      </div>
      <div className="mt-5 pt-4 border-t border-slate-100 flex items-center gap-3">
        <div className="flex-1 min-w-0">
          <div className="text-xs font-semibold text-slate-600">API 키 (S3 호환)</div>
          <div className="text-xs text-slate-500">aws CLI · rclone · S3 SDK 로 드라이브에 파일을 올리고 받을 때 씁니다.</div>
        </div>
        <Button variant="secondary" icon={<KeyRound className="w-4 h-4" />} onClick={() => setKeys(true)}>
          API 키 관리
        </Button>
      </div>
      {open && ['member', 'admin', 'owner'].includes(me.role) && <AgentConnections />}
      <ApiKeysModal open={keys} onClose={() => setKeys(false)} />
    </Modal>
  )
}
