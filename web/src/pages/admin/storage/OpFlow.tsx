import { useEffect, useState } from 'react'
import { ShieldAlert } from 'lucide-react'
import { fmtSize } from '../../../lib/format'
import { Button, Field, Input, Spinner, toast } from '../../../components/ui'
import type { PreparedOp } from './types'
import { busLabel, Callout, CommandBox, errMsg } from './common'

/**
 * 디스크 변경 작업 공통 흐름
 *  1단계: dry run 으로 실제 실행될 명령과 경고를 보여준다
 *  2단계: 세트 이름 / 디스크 식별자를 직접 입력해야 실행된다
 */
export function OpFlow({
  run,
  onDone,
  onBack,
  onCancel,
}: {
  run: (dryRun: boolean, confirm?: string) => Promise<PreparedOp>
  onDone: (r: PreparedOp) => void
  onBack?: () => void
  onCancel: () => void
}) {
  const [prep, setPrep] = useState<PreparedOp | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [step, setStep] = useState<1 | 2>(1)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    run(true)
      .then((p) => alive && setPrep(p))
      .catch((e) => alive && setError(errMsg(e)))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const execute = async () => {
    if (!prep) return
    setBusy(true)
    try {
      const r = await run(false, typed.trim())
      if (r.manual) toast.success('스크립트를 저장했습니다. 터미널에서 실행하세요')
      else toast.success(`${r.label} 작업을 시작했습니다 (#${r.jobId})`)
      onDone(r)
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  if (error)
    return (
      <div className="space-y-4">
        <Callout level="error">{error}</Callout>
        <div className="flex justify-end gap-2">
          {onBack && (
            <Button variant="secondary" onClick={onBack}>
              이전
            </Button>
          )}
          <Button variant="secondary" onClick={onCancel}>
            닫기
          </Button>
        </div>
      </div>
    )
  if (!prep) return <Spinner className="m-6" />

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
        <span className={step === 1 ? 'text-indigo-700' : ''}>1. 명령 확인</span>
        <span>›</span>
        <span className={step === 2 ? 'text-rose-700' : ''}>2. 이름 입력 후 실행</span>
      </div>
      {step === 1 ? (
        <>
          <div>
            <div className="text-xs font-semibold text-slate-600 mb-1">
              {prep.script ? `실행될 스크립트 (${prep.script.needsSudo ? '관리자 권한으로 터미널에서 실행' : '서버가 실행'} — 아직 실행되지 않음)` : '실행될 명령 (미리보기 — 아직 실행되지 않음)'}
            </div>
            <CommandBox command={prep.command} />
          </div>
          {prep.estimate && (
            <div className="text-sm text-slate-700">
              예상 사용 가능 용량: <b>{fmtSize(prep.estimate.capacity)}</b>
            </div>
          )}
          {prep.targets.length > 0 && (
            <div>
              <div className="text-xs font-semibold text-slate-600 mb-1">대상 디스크</div>
              <ul className="text-sm space-y-1">
                {prep.targets.map((t) => (
                  <li key={t.id} className="flex flex-wrap gap-x-2">
                    <span className="font-mono">{t.id}</span>
                    <span>{t.model}</span>
                    <span className="text-slate-500">
                      {fmtSize(t.size)} · {busLabel(t.bus)}
                    </span>
                    {t.volumes.length > 0 && <span className="text-rose-600">볼륨: {t.volumes.join(', ')}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="space-y-1.5">
            {prep.warnings.map((w, i) => (
              <Callout key={i} level={i === 0 ? 'error' : 'warning'}>
                {w}
              </Callout>
            ))}
          </div>
          {prep.diskWritesDisabled && <Callout level="info">이 서버는 디스크 변경 명령이 비활성화되어 있어 실행할 수 없습니다 (미리보기만 가능).</Callout>}
          <div className="flex justify-end gap-2">
            {onBack && (
              <Button variant="secondary" onClick={onBack}>
                이전
              </Button>
            )}
            <Button variant="secondary" onClick={onCancel}>
              취소
            </Button>
            <Button variant="danger" disabled={prep.diskWritesDisabled} onClick={() => setStep(2)}>
              다음
            </Button>
          </div>
        </>
      ) : (
        <>
          <Callout level="error">
            <div className="font-semibold flex items-center gap-1">
              <ShieldAlert className="w-4 h-4" />
              되돌릴 수 없는 작업입니다
            </div>
            <div className="mt-1">{prep.warnings[0]}</div>
          </Callout>
          <Field label={prep.confirmHint}>
            <Input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={prep.confirmWith} onKeyDown={(e) => e.key === 'Enter' && typed.trim() === prep.confirmWith && execute()} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setStep(1)}>
              이전
            </Button>
            <Button variant="danger" loading={busy} disabled={typed.trim() !== prep.confirmWith} onClick={execute}>
              {prep.script?.needsSudo ? '스크립트 저장' : `${prep.label} 실행`}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
