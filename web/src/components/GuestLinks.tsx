import { useState } from 'react'
import { Copy, Link2, Trash2, TriangleAlert } from 'lucide-react'
import { api } from '../lib/api'
import { fmtDate, fromNow } from '../lib/format'
import type { MeetingLink } from '../lib/types'
import { Badge, Button, Select, Spinner, Toggle, toast, useAsync, confirmDialog } from './ui'

interface Visitor {
  userId: string
  name: string
  status: 'waiting' | 'admitted' | 'denied' | 'kicked'
  joinedAt: number
  linkToken: string
  ip: string | null
}

const STATUS: Record<Visitor['status'], { label: string; color: 'amber' | 'green' | 'rose' | 'slate' }> = {
  waiting: { label: '승인 대기', color: 'amber' },
  admitted: { label: '입장 허용', color: 'green' },
  denied: { label: '거절', color: 'rose' },
  kicked: { label: '내보냄', color: 'slate' },
}

/** 사설 IP/localhost 주소면 회사 밖에서는 열리지 않는다 */
export function isLanOnly(url: string) {
  try {
    const h = new URL(url).hostname
    return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/.test(h) || h.endsWith('.local')
  } catch {
    return false
  }
}

/** 클립보드 복사. 권한 대기 등으로 끝나지 않는 경우가 있어 1.5초 안에 안 되면 직접 복사하라고 안내한다 */
export async function copyText(text: string, msg = '복사했습니다') {
  try {
    await Promise.race([navigator.clipboard.writeText(text), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500))])
    toast.success(msg)
  } catch {
    toast.info('클립보드에 복사하지 못했습니다. 목록의 주소를 선택해 직접 복사하세요')
  }
}

/** 회의의 외부인(계정 없음) 참가 링크 만들기·끊기 + 들어온 외부인 목록. 호스트/관리자용 */
export function GuestLinksPanel({ meetingId }: { meetingId: string }) {
  const r = useAsync(() => api.get<{ enabled: boolean; links: MeetingLink[]; visitors: Visitor[] }>(`/meetings/${meetingId}/links`), [meetingId])
  const [days, setDays] = useState(7)
  const [approval, setApproval] = useState(true)
  const [busy, setBusy] = useState(false)
  const [showOld, setShowOld] = useState(false)

  if (!r.data) return r.error ? <div className="text-sm text-rose-600">{r.error.message}</div> : <Spinner />
  const { enabled, links, visitors } = r.data
  const active = links.filter((l) => l.active)
  const old = links.filter((l) => !l.active)

  const create = async () => {
    setBusy(true)
    try {
      const l = await api.post<MeetingLink>(`/meetings/${meetingId}/links`, { days, requireApproval: approval })
      r.reload()
      void copyText(l.url, '외부 참가 링크를 만들고 복사했습니다')
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }
  const revoke = async (l: MeetingLink) => {
    if (!(await confirmDialog('이 링크를 끊을까요? 이 링크로 들어와 있는 외부 참가자도 회의에서 나가게 됩니다.', { danger: true }))) return
    await api.del(`/meetings/${meetingId}/links/${l.token}`).catch((e) => toast.error(e.message))
    r.reload()
  }

  return (
    <div className="space-y-4 text-slate-800">
      {!enabled ? (
        <div className="text-sm text-slate-500">관리자가 외부 참가 링크를 꺼 두었습니다 (관리 → 설정 → 미디어 · 회의).</div>
      ) : (
        <div className="space-y-2">
          <div className="text-xs text-slate-500">계정이 없는 사람도 이 링크로 이름만 넣고 들어올 수 있습니다. 외부인은 이 회의 화면 말고는 아무것도 볼 수 없습니다.</div>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {[1, 7, 30, 90].map((d) => (
                <option key={d} value={d}>
                  {d}일 동안 유효
                </option>
              ))}
            </Select>
            <Toggle checked={approval} onChange={setApproval} label="입장 전 승인 받기" />
            <div className="flex-1" />
            <Button size="sm" icon={<Link2 className="w-4 h-4" />} loading={busy} onClick={create}>
              링크 만들기
            </Button>
          </div>
          {!approval && <div className="text-xs text-amber-700">승인 없이 들어오게 하면 링크를 받은 누구나 바로 입장합니다. 사내 참가자가 회의에 있을 때만 들어올 수 있습니다.</div>}
        </div>
      )}

      {active.length > 0 && (
        <div className="space-y-2">
          {active.map((l) => (
            <div key={l.token} className="border border-slate-200 rounded-lg p-2.5">
              <div className="flex items-center gap-2">
                <code className="text-xs flex-1 min-w-0 truncate text-slate-600 select-all">{l.url}</code>
                <button className="p-1 rounded hover:bg-slate-100" title="복사" onClick={() => copyText(l.url)}>
                  <Copy className="w-4 h-4 text-slate-500" />
                </button>
                <button className="p-1 rounded hover:bg-rose-50" title="링크 끊기" onClick={() => revoke(l)}>
                  <Trash2 className="w-4 h-4 text-rose-500" />
                </button>
              </div>
              <div className="text-xs text-slate-500 mt-1 flex flex-wrap gap-x-3">
                <span>{l.requireApproval ? '승인 후 입장' : '바로 입장'}</span>
                <span>{l.expiresAt ? `${fmtDate(l.expiresAt)}까지` : '만료 없음'}</span>
                <span>{l.uses}명 사용</span>
                {l.lastUsedAt && <span>최근 {fromNow(l.lastUsedAt)}</span>}
              </div>
              {isLanOnly(l.url) && (
                <div className="text-xs text-amber-700 mt-1.5 flex gap-1">
                  <TriangleAlert className="w-3.5 h-3.5 shrink-0 mt-px" /> 사내망 주소라 회사 밖에서는 열리지 않습니다. 외부인에게 보내려면 서버를 공인 주소(PUBLIC_URL)로 실행하세요.
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {old.length > 0 && (
        <button className="text-xs text-slate-500 hover:text-slate-700" onClick={() => setShowOld((v) => !v)}>
          만료·취소된 링크 {old.length}개 {showOld ? '숨기기' : '보기'}
        </button>
      )}
      {showOld &&
        old.map((l) => (
          <div key={l.token} className="text-xs text-slate-400 flex gap-2">
            <span>{l.revokedAt ? '취소됨' : '만료됨'}</span>
            <span>{fmtDate(l.createdAt)} 생성</span>
            <span>{l.uses}명 사용</span>
          </div>
        ))}

      {visitors.length > 0 && (
        <div>
          <div className="text-xs font-semibold text-slate-500 mb-1.5">링크로 들어온 외부인</div>
          <div className="space-y-1">
            {visitors.map((v) => (
              <div key={v.userId} className="flex items-center gap-2 text-sm">
                <span className="flex-1 truncate">{v.name}</span>
                <span className="text-xs text-slate-400">{fromNow(v.joinedAt)}</span>
                <Badge color={STATUS[v.status].color}>{STATUS[v.status].label}</Badge>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
