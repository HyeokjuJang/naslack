import { useState } from 'react'
import { BellRing, KeyRound } from 'lucide-react'
import { api } from '../../lib/api'
import { Badge, Button, Field, Input, Spinner, toast, useAsync, confirmDialog } from '../../components/ui'
import { Callout, errMsg } from './storage/common'

interface Status {
  available: boolean
  reason?: 'no_license' | 'not_commercial' | 'no_entitlement' | 'quota' | 'relay_error'
  until?: number
  plan?: 'team' | 'business'
  limit?: number
  used?: number
  resetAt?: number
}
interface View {
  code: string | null
  relayUrl: string
  custom: boolean
  status: Status
}

const PLAN: Record<NonNullable<Status['plan']>, string> = { team: 'Team', business: 'Business' }
const day = (ms: number) => new Date(ms).toLocaleDateString('ko-KR')

function statusLine(s: Status, hasCode: boolean): { level: 'success' | 'warning' | 'error' | 'info'; text: string } {
  if (s.available) return { level: 'success', text: `사용 중${s.until ? ` · ${day(s.until)}까지 (자동 갱신되면 계속 이어집니다)` : ''}` }
  if (s.reason === 'quota') return { level: 'warning', text: `이번 달 알림 한도를 다 썼습니다. ${s.resetAt ? `${day(s.resetAt)}에 다시 보냅니다. ` : ''}그동안 웹 알림과 앱 안 실시간 알림은 그대로 옵니다.` }
  if (s.reason === 'relay_error') return { level: 'error', text: '알림 중계 서버에 연결하지 못했습니다. 잠시 뒤 다시 확인합니다.' }
  if (s.reason === 'no_entitlement') return { level: 'error', text: `구독이 끝났거나 확인되지 않습니다${s.until ? ` (${day(s.until)} 만료)` : ''}. 앱에서 구독을 다시 시작하면 같은 코드로 이어집니다.` }
  if (!hasCode) return { level: 'info', text: '활성화 코드가 없습니다. 공식 앱으로는 알림을 보내지 않고, 웹 알림만 보냅니다.' }
  return { level: 'error', text: '코드를 확인하지 못했습니다. 앱에서 받은 코드를 다시 넣어 주세요.' }
}

/** 관리자 > 앱 알림: 공식 앱(App Store · Google Play) 푸시 활성화 코드 */
export default function AppPushTab() {
  const st = useAsync(() => api.get<View>('/admin/push/code'), [])
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const d = st.data

  if (st.error && !d) return <div className="p-6"><Callout level="error">{errMsg(st.error)}</Callout></div>
  if (!d) return <Spinner className="m-8" />

  const save = async (value: string) => {
    setBusy(true)
    try {
      const v = await api.put<View>('/admin/push/code', { code: value })
      setCode('')
      st.reload()
      if (value) toast[v.status.available ? 'success' : 'info'](v.status.available ? '공식 앱 알림을 켰습니다' : '코드를 저장했습니다. 상태를 확인하세요')
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!(await confirmDialog('활성화 코드를 지울까요? 공식 앱으로 알림이 가지 않습니다 (구독은 스토어에서 따로 해지해야 합니다).'))) return
    await save('')
  }

  const s = d.status
  const line = statusLine(s, !!d.code)
  const pct = s.limit && s.used !== undefined ? Math.min(100, Math.round((s.used / s.limit) * 100)) : null

  return (
    <div className="p-4 md:p-6 space-y-4 max-w-3xl">
      <section className="border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          <BellRing className="w-5 h-5 text-slate-500" />
          <h3 className="font-semibold">공식 앱 알림</h3>
          {s.plan && <Badge color="sky">{PLAN[s.plan]}</Badge>}
          {s.available && <Badge color="green">사용 중</Badge>}
        </div>
        <p className="text-sm text-slate-600">
          NASlack 휴대폰 앱(App Store · Google Play)으로 잠금 화면 알림을 보내려면 구독 활성화 코드가 필요합니다. 그 밖의 기능과 웹 알림(홈 화면에 추가한 웹앱)은 코드 없이 모두 무료입니다.
        </p>
        <Callout level={line.level}>{line.text}</Callout>

        {pct !== null && (
          <div className="space-y-1">
            <div className="flex justify-between text-xs text-slate-500">
              <span>이번 달 보낸 알림</span>
              <span>
                {s.used!.toLocaleString()} / {s.limit!.toLocaleString()}건{s.resetAt ? ` · ${day(s.resetAt)} 초기화` : ''}
              </span>
            </div>
            <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
              <div className={pct >= 90 ? 'h-full bg-rose-500' : pct >= 75 ? 'h-full bg-amber-500' : 'h-full bg-indigo-500'} style={{ width: `${pct}%` }} />
            </div>
            <div className="text-xs text-slate-400">기기 하나에 알림 하나가 1건입니다. 한도를 다 쓰면 다음 달 1일까지 앱 알림만 멈추고, 웹 알림과 앱을 열었을 때의 실시간 알림은 그대로 옵니다.</div>
          </div>
        )}
      </section>

      <section className="border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2">
          <KeyRound className="w-5 h-5 text-slate-500" />
          <h3 className="font-semibold">활성화 코드</h3>
        </div>
        {d.code && (
          <div className="flex items-center gap-2 text-sm">
            <code className="font-mono bg-slate-100 rounded px-2 py-1">{d.code}</code>
            <div className="flex-1" />
            <Button size="sm" variant="secondary" loading={busy} onClick={remove}>
              지우기
            </Button>
          </div>
        )}
        <form
          className="flex gap-2 items-end"
          onSubmit={(e) => {
            e.preventDefault()
            if (code.trim()) save(code)
          }}
        >
          <Field label={d.code ? '다른 코드로 바꾸기' : '코드 넣기'} className="flex-1">
            <Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="NSP-XXXX-XXXX-XXXX-XXXX" autoComplete="off" spellCheck={false} className="font-mono" />
          </Field>
          <Button type="submit" loading={busy} disabled={!code.trim()}>
            저장
          </Button>
        </form>
        <ol className="text-sm text-slate-600 list-decimal pl-5 space-y-1">
          <li>휴대폰에서 NASlack 앱을 열고 <b>더보기 → 공식 앱 알림</b>에서 요금제를 골라 구독합니다.</li>
          <li>앱에 나온 코드(NSP-로 시작)를 복사해 여기에 붙여 넣습니다. 관리자로 로그인한 앱에서는 <b>이 서버에 바로 적용</b>을 눌러도 됩니다.</li>
          <li>코드를 잃어버렸으면 앱의 <b>구매 복원</b>을 누르면 같은 코드가 다시 나옵니다.</li>
        </ol>
        <div className="text-xs text-slate-400">
          알림 중계 서버: <span className="font-mono">{d.relayUrl}</span>
          {d.custom ? ' (직접 지정)' : ''}. 알림 내용은 기기 키로 암호화되어 중계 서버는 읽을 수 없습니다. 직접 만든 앱과 중계 서버를 쓰면 코드가 필요 없습니다 (README 참고).
        </div>
      </section>
    </div>
  )
}
