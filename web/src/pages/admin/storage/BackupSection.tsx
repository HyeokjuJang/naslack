import { useState } from 'react'
import { DatabaseBackup } from 'lucide-react'
import { api } from '../../../lib/api'
import { fmtDateTime, fmtSize } from '../../../lib/format'
import { Button, Field, Input, Toggle, toast, useAsync, Spinner } from '../../../components/ui'
import { Callout, errMsg } from './common'

interface BackupResult {
  at: number
  ok: boolean
  name?: string
  bytes?: number
  ms?: number
  error?: string
  reason?: string
}
interface BackupStatus {
  settings: { enabled: boolean; hour: number; keep: number; dir: string }
  dir: string
  dataDir: string
  sameDisk: boolean
  running: boolean
  last: BackupResult | null
  lastOk: BackupResult | null
  list: { name: string; path: string; bytes: number; at: number }[]
}

/** 관리자 > 저장소 > DB 백업 */
export function BackupSection() {
  const st = useAsync(() => api.get<BackupStatus>('/admin/backups'), [])
  const [form, setForm] = useState<BackupStatus['settings'] | null>(null)
  const [running, setRunning] = useState(false)
  const [saving, setSaving] = useState(false)

  if (st.error) return <Callout level="error">{errMsg(st.error)}</Callout>
  if (!st.data) return <Spinner className="m-8" />
  const d = st.data
  const f = form ?? d.settings

  const run = async () => {
    setRunning(true)
    try {
      const r = await api.post<BackupResult>('/admin/backups')
      toast.success(`백업 완료 (${fmtSize(r.bytes ?? 0)})`)
      st.reload()
    } catch (e: any) {
      toast.error(e.message)
      st.reload()
    } finally {
      setRunning(false)
    }
  }
  const save = async () => {
    setSaving(true)
    try {
      await api.put('/admin/settings', { backup: { ...f, hour: Math.min(23, Math.max(0, Math.round(f.hour))), keep: Math.max(1, Math.round(f.keep)) } })
      toast.success('저장했습니다')
      setForm(null)
      st.reload()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-2">
          <DatabaseBackup className="w-5 h-5 text-slate-500" />
          <h3 className="font-semibold">데이터베이스 백업</h3>
          <div className="flex-1" />
          <Button size="sm" loading={running || d.running} onClick={run}>
            지금 백업
          </Button>
        </div>
        <p className="text-sm text-slate-600">
          메시지·사용자·설정·검색 색인이 든 데이터베이스는 데이터 폴더(<code className="text-xs">{d.dataDir}</code>)에 있고, 저장 위치를 RAID 로 바꿔도 따라가지
          않습니다. 매일 정해진 시각에 백업 폴더로 복사해 둡니다. 파일(사진·영상 등)은 저장 위치에 그대로 있으므로 여기에 포함되지 않습니다.
        </p>
        {d.sameDisk && (
          <Callout level="warning">
            백업 폴더가 데이터베이스와 같은 디스크에 있습니다. 실수로 지우거나 파일이 깨진 경우는 되살릴 수 있지만, 디스크가 고장 나면 함께 잃습니다. 저장 위치를 RAID·외장
            디스크로 옮기거나 아래 '백업 폴더'에 다른 디스크를 지정하세요.
          </Callout>
        )}
        {d.last && !d.last.ok && <Callout level="error">마지막 백업 실패 ({fmtDateTime(d.last.at)}): {d.last.error}</Callout>}
        <div className="text-sm text-slate-600">
          마지막 성공: {d.lastOk ? `${fmtDateTime(d.lastOk.at)} · ${fmtSize(d.lastOk.bytes ?? 0)}` : '아직 없음'}
          <br />
          백업 폴더: <code className="text-xs break-all">{d.dir}</code>
        </div>
      </div>

      <div className="border border-slate-200 rounded-xl p-4 grid sm:grid-cols-2 gap-3">
        <div className="sm:col-span-2">
          <Toggle checked={f.enabled} onChange={(v) => setForm({ ...f, enabled: v })} label="매일 자동 백업" />
        </div>
        <Field label="백업 시각 (시)" hint="0~23. 그 시각에 꺼져 있었으면 켜진 뒤 바로 합니다">
          <Input type="number" min={0} max={23} value={f.hour} onChange={(e) => setForm({ ...f, hour: Number(e.target.value) })} />
        </Field>
        <Field label="보관 개수" hint="이보다 오래된 백업은 지웁니다">
          <Input type="number" min={1} value={f.keep} onChange={(e) => setForm({ ...f, keep: Number(e.target.value) })} />
        </Field>
        <Field label="백업 폴더 (선택)" hint="비우면 저장 위치/.naslack/backups. 다른 디스크에 두려면 예: /Volumes/Backup/naslack">
          <Input value={f.dir} onChange={(e) => setForm({ ...f, dir: e.target.value })} placeholder="저장 위치/.naslack/backups" />
        </Field>
        <div className="sm:col-span-2 flex justify-end">
          <Button size="sm" disabled={!form} loading={saving} onClick={save}>
            설정 저장
          </Button>
        </div>
      </div>

      <div className="border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-4 py-2 bg-slate-50 text-sm font-medium text-slate-600">백업 목록 ({d.list.length})</div>
        {d.list.length === 0 ? (
          <div className="px-4 py-6 text-sm text-slate-500">아직 백업이 없습니다.</div>
        ) : (
          <ul className="divide-y divide-slate-100">
            {d.list.map((b) => (
              <li key={b.name} className="px-4 py-2 text-sm flex items-center gap-3">
                <span className="font-mono">{b.name}</span>
                <span className="text-slate-500">{fmtSize(b.bytes)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Callout level="info">
        복원: 서버를 멈추고 데이터 폴더의 <code>naslack.db</code>, <code>naslack.db-wal</code>, <code>naslack.db-shm</code> 을 옮겨 둔 뒤, 백업 폴더 안의{' '}
        <code>naslack.db</code> 와 <code>secret.key</code>·<code>emoji</code>·<code>tls</code> 를 데이터 폴더로 복사하고 서버를 다시 시작합니다.
      </Callout>
    </div>
  )
}
