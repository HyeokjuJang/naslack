import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Circle, Video } from 'lucide-react'
import { api } from '../lib/api'
import { rt } from '../lib/ws'
import { Button, Input, Spinner } from '../components/ui'
import { MeetingRoomView } from './MeetingRoom'
import { OpenInApp } from './Auth'
import type { Meeting } from '../lib/types'

interface JoinInfo {
  workspace: string
  meeting: { id: string; title: string; recordMode: Meeting['recordMode']; status: Meeting['status']; hostName: string | null }
  requireApproval: boolean
  me: { id: string; name: string; role: 'visitor' } | null
}

const MODE: Record<string, string> = { minutes: '회의록(음성 전사)', audio: '음성 녹음', video: '화면 녹화' }
const NAME_KEY = 'naslack.guestName'

/** 계정 없는 외부인의 회의 참가 (/join/<token>) */
export default function GuestJoinPage() {
  const { token } = useParams()
  const [info, setInfo] = useState<JoinInfo | null>(null)
  const [err, setErr] = useState('')
  const [me, setMe] = useState<JoinInfo['me']>(null)
  const [name, setName] = useState(() => {
    try {
      return localStorage.getItem(NAME_KEY) ?? ''
    } catch {
      return ''
    }
  })
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api
      .get<JoinInfo>(`/join/${token}`)
      .then((i) => {
        setInfo(i)
        if (i.me) setMe(i.me)
        document.title = `🎥 ${i.meeting.title}`
      })
      .catch((e) => setErr(e.message))
  }, [token])

  // 이름을 넣고 외부 참가자 세션을 받은 뒤에만 실시간 연결 (이 회의의 시그널링만 가능)
  useEffect(() => {
    if (!me) return
    rt.connect({ visitor: true })
    return () => rt.close()
  }, [me])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setBusy(true)
    try {
      const r = await api.post<{ me: NonNullable<JoinInfo['me']> }>(`/join/${token}`, { name: name.trim() })
      try {
        localStorage.setItem(NAME_KEY, name.trim())
      } catch {}
      setMe(r.me)
    } catch (e: any) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  if (err)
    return (
      <Shell>
        <div className="text-lg font-semibold">회의 링크를 열 수 없습니다</div>
        <div className="text-white/60 mt-1">{err}</div>
        <div className="text-white/40 text-sm mt-4">초대한 사람에게 새 링크를 요청하세요.</div>
      </Shell>
    )
  if (!info)
    return (
      <Shell>
        <Spinner />
      </Shell>
    )
  if (me)
    return (
      <div className="h-full">
        <MeetingRoomView
          meetingId={info.meeting.id}
          me={{ id: me.id, name: me.name, role: 'visitor', avatarColor: '#64748b' }}
          visitor
          initialMeeting={{ id: info.meeting.id, title: info.meeting.title, recordMode: info.meeting.recordMode }}
        />
      </div>
    )

  return (
    <Shell>
      <form onSubmit={submit} className="w-full max-w-sm text-left">
        <div className="flex items-center gap-2 text-white/50 text-sm">
          <Video className="w-4 h-4" /> {info.workspace} 화상회의
        </div>
        <div className="text-2xl font-bold mt-2">{info.meeting.title}</div>
        {info.meeting.hostName && <div className="text-white/60 text-sm mt-1">호스트: {info.meeting.hostName}</div>}
        {info.meeting.recordMode !== 'none' && (
          <div className="mt-4 text-sm bg-rose-500/15 text-rose-200 border border-rose-500/30 rounded-lg p-3">
            <Circle className="w-3 h-3 inline fill-rose-500 text-rose-500 mr-1" /> 이 회의는 <b>{MODE[info.meeting.recordMode]}</b>으로 기록됩니다. 참가하면 기록에 동의하는 것으로 간주됩니다.
          </div>
        )}
        <label className="block text-sm text-white/70 mt-5 mb-1.5">회의에 표시할 이름</label>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="예: 홍길동 (ABC상사)" maxLength={40} autoFocus className="!bg-white/10 !text-white !border-white/20" />
        <Button type="submit" variant="success" className="w-full mt-4" loading={busy} disabled={!name.trim()}>
          다음
        </Button>
        <div className="text-xs text-white/40 mt-3">
          계정 없이 이 회의에만 참가합니다.{info.requireApproval ? ' 회의 참가자가 승인하면 입장합니다.' : ''}
        </div>
        <div className="mt-5 text-center empty:hidden">
          <OpenInApp dark />
        </div>
      </form>
    </Shell>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="h-full bg-slate-950 text-white flex flex-col items-center justify-center text-center p-6">{children}</div>
}
