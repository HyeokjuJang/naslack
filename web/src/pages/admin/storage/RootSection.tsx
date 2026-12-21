import { useState } from 'react'
import { ArrowRight, FolderInput, HardDrive, Layers } from 'lucide-react'
import { api, ApiError } from '../../../lib/api'
import { fmtSize, fromNow } from '../../../lib/format'
import { Badge, Button, Field, Input, Toggle, toast } from '../../../components/ui'
import type { MigrationStatus, Overview, RootPlan, RootSuggestion } from './types'
import { Callout, Card, CommandBox, errMsg, raidTypeLabel } from './common'

export function RootSection({ overview, suggestions, onChanged }: { overview: Overview; suggestions: RootSuggestion[]; onChanged: () => void }) {
  const [path, setPath] = useState('')
  const [migrate, setMigrate] = useState(true)
  const [allowBoot, setAllowBoot] = useState(false)
  const [allowEmpty, setAllowEmpty] = useState(false)
  const [plan, setPlan] = useState<RootPlan | null>(null)
  const [error, setError] = useState<{ code?: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<RootPlan | null>(null)
  const migrating = overview.migration && (overview.migration.status === 'queued' || overview.migration.status === 'running')

  const body = (dryRun: boolean) => ({ path: path.trim(), migrate, dryRun, allowBootVolume: allowBoot, allowEmptyTarget: allowEmpty })
  const reset = () => {
    setPlan(null)
    setError(null)
    setResult(null)
  }

  const preview = async () => {
    setBusy(true)
    setError(null)
    setPlan(null)
    try {
      setPlan(await api.put<RootPlan>('/admin/storage/root', body(true)))
    } catch (e) {
      setError({ code: e instanceof ApiError ? e.data?.code : undefined, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }
  const apply = async () => {
    setBusy(true)
    try {
      const r = await api.put<RootPlan>('/admin/storage/root', body(false))
      setResult(r)
      setPlan(null)
      toast.success(r.switched ? '저장 위치를 바꿨습니다. 서버를 재시작하세요.' : '파일 이전을 시작했습니다. 복사가 끝나면 자동으로 전환됩니다.')
      onChanged()
    } catch (e) {
      setError({ code: e instanceof ApiError ? e.data?.code : undefined, text: errMsg(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      {overview.root.restartRequired && (
        <Callout level="warning">
          저장 위치 설정이 <span className="font-mono">{overview.root.path}</span> 로 바뀌었습니다. 서버(NASlack)를 재시작해야 모든 기능이 새 위치를 사용합니다.
        </Callout>
      )}
      {overview.migration && <MigrationProgress m={overview.migration} />}

      <Card title="현재 저장 위치" icon={<HardDrive className="w-4 h-4" />}>
        <div className="font-mono text-sm break-all">{overview.root.path}</div>
        <div className="text-xs text-slate-500 mt-1">
          {overview.root.volume.volumeName ?? '-'} · {overview.root.volume.mountPoint ?? '-'}
          {overview.root.volume.free !== null && ` · 여유 ${fmtSize(overview.root.volume.free)}`}
          {overview.root.volume.onBootVolume && ' · 시동 디스크'}
        </div>
      </Card>

      <Card title="저장 위치 변경" icon={<FolderInput className="w-4 h-4" />}>
        <div className="space-y-4">
          {suggestions.length > 0 ? (
            <div>
              <div className="text-xs font-semibold text-slate-600 mb-1.5">연결된 외장 볼륨 / RAID</div>
              <div className="grid sm:grid-cols-2 gap-2">
                {suggestions.map((s) => (
                  <button
                    key={s.path}
                    onClick={() => {
                      setPath(s.path)
                      reset()
                    }}
                    className="text-left border border-slate-200 rounded-lg px-3 py-2 hover:border-indigo-400 hover:bg-indigo-50/50"
                  >
                    <div className="flex items-center gap-1.5 text-sm font-medium">
                      {s.kind === 'raid' ? <Layers className="w-4 h-4 text-indigo-500" /> : <HardDrive className="w-4 h-4 text-sky-500" />}
                      {s.name}
                      {s.kind === 'raid' && <Badge color="indigo">RAID</Badge>}
                    </div>
                    <div className="text-xs text-slate-500 font-mono truncate">{s.path}</div>
                    <div className="text-xs text-slate-400">
                      {s.detail}
                      {s.free !== null && ` · 여유 ${fmtSize(s.free)}`}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="text-sm text-slate-500">연결된 외장 볼륨이 없습니다. 외장 디스크를 연결하거나 RAID 를 만든 뒤 다시 확인하세요.</div>
          )}
          <Field label="새 저장 위치 (절대 경로)" hint="예: /Volumes/NAS/naslack — 폴더가 없으면 만듭니다">
            <Input
              value={path}
              onChange={(e) => {
                setPath(e.target.value)
                reset()
              }}
              placeholder="/Volumes/<디스크 이름>/naslack"
              className="font-mono"
            />
          </Field>
          <div className="space-y-2">
            <Toggle
              checked={migrate}
              onChange={(v) => {
                setMigrate(v)
                reset()
              }}
              label="기존 파일을 새 위치로 이전 (복사)"
            />
            <div className="text-xs text-slate-500 pl-11">
              켜면 현재 파일을 모두 복사한 뒤 설정을 바꿉니다. 원본은 지우지 않습니다. 복사하는 동안에도 서비스는 계속 사용할 수 있습니다.
            </div>
            {(error?.code === 'boot_volume' || allowBoot) && (
              <Toggle
                checked={allowBoot}
                onChange={(v) => {
                  setAllowBoot(v)
                  setPlan(null)
                }}
                label="시동 디스크(내장 SSD) 허용"
              />
            )}
            {(error?.code === 'empty_target' || plan?.emptyTarget || allowEmpty) && !migrate && (
              <Toggle checked={allowEmpty} onChange={setAllowEmpty} label="새 위치가 비어 있어도 진행 (기존 파일 목록이 정리됨)" />
            )}
          </div>
          {error && <Callout level="error">{error.text}</Callout>}
          {plan && (
            <div className="border border-slate-200 rounded-lg p-3 space-y-2 bg-slate-50">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-mono break-all">{plan.from}</span>
                <ArrowRight className="w-4 h-4 text-slate-400" />
                <span className="font-mono break-all font-medium">{plan.to}</span>
              </div>
              {plan.volume && (
                <div className="flex flex-wrap gap-1.5">
                  {plan.volume.raid.map((r) => (
                    <Badge key={r.uuid} color="indigo">
                      RAID {r.name} · {raidTypeLabel(r.type)} · {r.status}
                    </Badge>
                  ))}
                  {plan.volume.external && <Badge color="sky">외장 디스크</Badge>}
                  {plan.volume.onBootVolume && <Badge color="amber">시동 디스크</Badge>}
                  {plan.volume.fsType && <Badge>{plan.volume.fsType.toUpperCase()}</Badge>}
                  {plan.volume.free !== null && <Badge>여유 {fmtSize(plan.volume.free)}</Badge>}
                  {!plan.exists && <Badge color="violet">새 폴더 생성</Badge>}
                </div>
              )}
              {migrate && plan.estimateBytes !== undefined && <div className="text-xs text-slate-600">복사할 파일 크기: 약 {fmtSize(plan.estimateBytes)}</div>}
              {plan.copyCommand && <CommandBox command={plan.copyCommand} />}
              {plan.warnings.map((w, i) => (
                <Callout key={i} level="warning">
                  {w}
                </Callout>
              ))}
              <Callout level="info">변경 후 서버를 재시작해야 모든 기능(미리보기, 회의 녹화 등)이 새 위치를 확실히 사용합니다.</Callout>
            </div>
          )}
          {result && (
            <Callout level="success">
              {result.switched ? (
                <>
                  저장 위치를 <span className="font-mono">{result.to}</span> 로 바꿨습니다. <b>서버를 재시작하세요.</b>
                </>
              ) : (
                <>파일 이전 작업(#{result.jobId})을 시작했습니다. 복사가 끝나면 자동으로 새 위치로 전환되고, 그 뒤 서버를 재시작하면 됩니다.</>
              )}
            </Callout>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" loading={busy && !plan} disabled={!path.trim() || !!migrating} onClick={preview}>
              확인 (미리보기)
            </Button>
            <Button disabled={!plan || !!migrating || (plan.emptyTarget && !migrate && !allowEmpty)} loading={busy && !!plan} onClick={apply}>
              {migrate ? '이전 시작' : '저장 위치 변경'}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  )
}

export function MigrationProgress({ m }: { m: MigrationStatus }) {
  const level = m.status === 'error' ? 'error' : m.status === 'done' ? 'success' : 'info'
  return (
    <Callout level={level}>
      <div className="font-medium">
        저장 위치 이전 {m.status === 'done' ? '완료' : m.status === 'error' ? '실패' : `진행 중 — ${m.phase}`}
      </div>
      <div className="text-xs font-mono break-all mt-0.5">
        {m.from} → {m.to}
      </div>
      {(m.status === 'running' || m.status === 'queued') && (
        <div className="mt-2">
          <div className="h-2 rounded-full bg-white/70 overflow-hidden">
            <div className="h-full bg-sky-500 transition-all" style={{ width: `${m.pct}%` }} />
          </div>
          <div className="text-xs mt-1">
            {m.pct}% · {m.copied.toLocaleString()} / {m.files.toLocaleString()} 항목 · {fmtSize(m.bytes)}
          </div>
        </div>
      )}
      {m.error && <div className="text-xs mt-1">{m.error}</div>}
      {m.status === 'done' && (
        <div className="text-xs mt-1">
          {m.switched ? '새 위치로 전환되었습니다. 서버를 재시작하세요. 원본 폴더는 확인 후 직접 정리하세요.' : '복사는 끝났지만 그 사이 설정이 바뀌어 전환하지 않았습니다.'}
          {m.finishedAt && ` (${fromNow(m.finishedAt)})`}
        </div>
      )}
    </Callout>
  )
}
