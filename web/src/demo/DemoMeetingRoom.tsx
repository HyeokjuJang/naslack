/**
 * 데모 회의 방 (/meet/:id). lib/runtime.ts 의 overrides.MeetingRoom 으로 실제 회의 방(pages/MeetingRoom.tsx) 대신 끼운다.
 * 로비(내 카메라 · 마이크 미리보기) → 예시 참가자 세 명이 있는 방 → 나가면 회의가 끝나고 회의록 화면으로 간다.
 * 중계 서버(mediasoup)는 쓰지 않는다. 내 카메라 영상은 이 기기 안에서만 보이고 어디로도 보내지 않는다.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { Circle, Info, Link2, MessageSquare, Mic, MicOff, PhoneOff, SendHorizontal, Users, Video, VideoOff, X } from 'lucide-react'
import { cx, fmtDuration, fmtTime } from '../lib/format'
import { shareOrigin } from '../lib/runtime'
import { useStore } from '../lib/store'
import type { Meeting, User } from '../lib/types'
import { Avatar, Button, toast, Toaster } from '../components/ui'
import { thumbSvg } from './assets/assets'
import { MEETING_CAST, MEETING_CHAT, MEETING_SCRIPT, meetingReply } from './bots'
import { db } from './db'
import { addParticipants, enterMeeting, leaveMeeting } from './routes/meetings'

const MODE_LABEL: Record<string, string> = { none: '기록 안 함', minutes: '회의록만', audio: '음성 녹음', video: '화면 녹화' }
const DEMO_NOTE = '데모 회의입니다 · 다른 참가자는 예시입니다'

/** 예시 참가자가 화면 공유로 보여 주는 장표 */
const SLIDE = thumbSvg('홈페이지 개편 · 첫 화면 시안 A', '#4f46e5', 1280, 720)
/** 방에 들어온 뒤 화면 공유가 켜졌다 꺼지는 때 */
const SHARE_FROM = 16_000
const SHARE_FOR = 34_000

type ChatLine = { userId: string; text: string; at: number }

/** 카메라 · 마이크를 되는 만큼 연다. 둘 다 안 되면 null (권한 거부, 장치 없음, 지원하지 않는 환경) */
async function openMedia(want: { video: boolean; audio: boolean }): Promise<MediaStream | null> {
  const md = navigator.mediaDevices
  if (!md?.getUserMedia) return null
  const tries: MediaStreamConstraints[] = []
  if (want.video && want.audio) tries.push({ video: { facingMode: 'user' }, audio: true })
  if (want.video) tries.push({ video: { facingMode: 'user' } })
  if (want.audio) tries.push({ audio: true })
  for (const c of tries) {
    try {
      return await md.getUserMedia(c)
    } catch {
      // 다음 조합으로 다시 해 본다
    }
  }
  return null
}

export default function DemoMeetingRoom() {
  const { id = '' } = useParams()
  const nav = useNavigate()
  const me = useStore((s) => s.me)
  const users = useStore((s) => s.users)

  const [meeting, setMeeting] = useState<Meeting | null>(() => db.meetings.find((m) => m.id === id) ?? null)
  const [stage, setStage] = useState<'lobby' | 'room'>('lobby')
  const [stream, setStream] = useState<MediaStream | null>(null)
  const [asked, setAsked] = useState(false)
  const [micOn, setMicOn] = useState(true)
  const [camOn, setCamOn] = useState(true)
  const [cast, setCast] = useState<string[]>([])
  const [joinedAt, setJoinedAt] = useState(0)
  const [nowTs, setNowTs] = useState(Date.now())
  const [speaking, setSpeaking] = useState<{ userId: string; text: string } | null>(null)
  const [sharing, setSharing] = useState(false)
  const [chat, setChat] = useState<ChatLine[]>([])
  const [side, setSide] = useState<'chat' | 'people' | null>(null)
  const [unread, setUnread] = useState(0)

  const streamRef = useRef<MediaStream | null>(null)
  const spoken = useRef<{ at: number; userId: string; text: string }[]>([])
  const inRoom = useRef(false)
  const sideRef = useRef(side)
  sideRef.current = side

  const stopMedia = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
  }

  // 로비: 내 카메라 · 마이크 미리보기 (이때 기기의 권한 요청이 뜬다)
  useEffect(() => {
    let dead = false
    openMedia({ video: true, audio: true }).then((s) => {
      if (dead) return s?.getTracks().forEach((t) => t.stop())
      streamRef.current = s
      setStream(s)
      setAsked(true)
      setCamOn(!!s?.getVideoTracks().length)
      setMicOn(!!s?.getAudioTracks().length)
    })
    return () => {
      dead = true
      stopMedia()
      // 나가기 버튼 없이 화면을 떠나도 회의는 끝난 것으로 둔다
      if (inRoom.current) {
        inRoom.current = false
        leaveMeeting(id, spoken.current)
      }
    }
  }, [id])

  // 켜고 끈 것을 실제 장치에 반영한다
  useEffect(() => {
    stream?.getAudioTracks().forEach((t) => (t.enabled = micOn))
    stream?.getVideoTracks().forEach((t) => (t.enabled = camOn))
  }, [stream, micOn, camOn])

  /** 끈 장치를 켤 때: 아직 못 받은 장치면 다시 요청한다 */
  const toggle = async (kind: 'audio' | 'video') => {
    const on = kind === 'audio' ? micOn : camOn
    const set = kind === 'audio' ? setMicOn : setCamOn
    if (on) return set(false)
    const has = kind === 'audio' ? stream?.getAudioTracks().length : stream?.getVideoTracks().length
    if (has) return set(true)
    const more = await openMedia({ video: kind === 'video', audio: kind === 'audio' })
    const track = kind === 'audio' ? more?.getAudioTracks()[0] : more?.getVideoTracks()[0]
    if (!track) return void toast.info(kind === 'audio' ? '마이크를 쓸 수 없습니다. 기기 설정에서 권한을 확인해 주세요' : '카메라를 쓸 수 없습니다. 기기 설정에서 권한을 확인해 주세요')
    const next = new MediaStream([...(streamRef.current?.getTracks() ?? []), track])
    streamRef.current = next
    setStream(next)
    set(true)
  }

  const join = () => {
    const m = enterMeeting(id)
    if (!m) return
    // 이미 들어와 있는 사람이 있으면 그 사람들과, 없으면 예시 참가자와 회의한다
    const present = m.participants.filter((p) => !p.leftAt && p.userId !== db.meId && db.users.some((u) => u.id === p.userId)).map((p) => p.userId)
    const people = [...new Set([...present, ...MEETING_CAST.filter((u) => db.users.some((x) => x.id === u))])].slice(0, 3)
    addParticipants(id, people)
    setCast(people)
    setMeeting({ ...m })
    setJoinedAt(Date.now())
    inRoom.current = true
    setStage('room')
  }

  const leave = () => {
    inRoom.current = false
    stopMedia()
    leaveMeeting(id, spoken.current)
    nav(`/meetings/${id}`, { replace: true })
  }

  // 방 안: 시계, 발언 순서, 화면 공유, 채팅
  useEffect(() => {
    if (stage !== 'room' || !cast.length) return
    const timers: number[] = []
    const later = (ms: number, fn: () => void) => timers.push(window.setTimeout(fn, ms))
    const clock = window.setInterval(() => setNowTs(Date.now()), 1000)

    let i = 0
    const speak = () => {
      const line = MEETING_SCRIPT[i % MEETING_SCRIPT.length]
      const userId = cast[line.who % cast.length]
      // 대본 한 바퀴만 전사본에 남긴다
      if (i < MEETING_SCRIPT.length) spoken.current.push({ at: Date.now(), userId, text: line.text })
      i++
      setSpeaking({ userId, text: line.text })
      later(line.ms, () => {
        setSpeaking(null)
        later(1400, speak)
      })
    }
    later(2200, speak)

    later(SHARE_FROM, () => setSharing(true))
    later(SHARE_FROM + SHARE_FOR, () => setSharing(false))

    for (const c of MEETING_CHAT)
      later(c.afterMs, () => {
        setChat((x) => [...x, { userId: cast[c.who % cast.length], text: c.text, at: Date.now() }])
        if (sideRef.current !== 'chat') setUnread((n) => n + 1)
      })

    return () => {
      timers.forEach((t) => clearTimeout(t))
      clearInterval(clock)
    }
  }, [stage, cast])

  const sendChat = (text: string) => {
    const meId = db.meId
    setChat((x) => [...x, { userId: meId, text, at: Date.now() }])
    spoken.current.push({ at: Date.now(), userId: meId, text })
    const who = cast[Math.floor(Math.random() * cast.length)]
    if (!who) return
    window.setTimeout(
      () => {
        if (!inRoom.current) return
        setChat((x) => [...x, { userId: who, text: meetingReply(text), at: Date.now() }])
        if (sideRef.current !== 'chat') setUnread((n) => n + 1)
      },
      1500 + Math.random() * 1500,
    )
  }

  const name = (userId: string) => users[userId]?.name ?? db.users.find((u) => u.id === userId)?.name ?? '참가자'
  const videoTrack = camOn ? stream?.getVideoTracks()[0] : undefined
  const tiles = useMemo(() => [db.meId, ...cast], [cast])

  if (!meeting || !me)
    return (
      <Center>
        <div className="text-lg font-semibold">회의를 찾을 수 없습니다</div>
        <Button className="mt-6" variant="secondary" onClick={() => nav('/meetings')}>
          회의 목록으로
        </Button>
      </Center>
    )

  if (stage === 'lobby')
    return (
      <div className="h-full bg-slate-950 text-white flex items-center justify-center p-6 overflow-y-auto">
        <div className="flex flex-col md:flex-row gap-6 md:gap-10 items-center max-w-5xl w-full">
          <div className="w-full md:w-auto md:flex-1 aspect-video bg-slate-800 rounded-2xl overflow-hidden relative">
            {videoTrack ? (
              <VideoEl track={videoTrack} mirror />
            ) : (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3">
                <Avatar user={me} size={96} />
                {asked && !stream && <div className="text-xs text-white/60 px-6 text-center">카메라와 마이크를 쓸 수 없어 프로필 사진으로 참가합니다</div>}
              </div>
            )}
            <div className="absolute bottom-4 inset-x-0 flex justify-center gap-3">
              <RoundBtn on={micOn} onClick={() => toggle('audio')} title="마이크">
                {micOn ? <Mic /> : <MicOff />}
              </RoundBtn>
              <RoundBtn on={camOn} onClick={() => toggle('video')} title="카메라">
                {camOn ? <Video /> : <VideoOff />}
              </RoundBtn>
            </div>
          </div>
          <div className="w-full md:w-80">
            <div className="text-2xl font-bold">{meeting.title}</div>
            {meeting.recordMode !== 'none' && (
              <div className="mt-3 text-sm bg-rose-500/15 text-rose-200 border border-rose-500/30 rounded-lg p-3">
                <Circle className="w-3 h-3 inline fill-rose-500 text-rose-500 mr-1" /> 이 회의는 <b>{MODE_LABEL[meeting.recordMode]}</b>입니다. 참가하면 기록에 동의하는 것으로 간주됩니다.
              </div>
            )}
            <div className="mt-3 text-sm bg-white/10 rounded-lg p-3 flex gap-2">
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-sky-300" />
              <div>
                {DEMO_NOTE}
                <div className="text-white/50 text-xs mt-1">카메라와 마이크는 이 기기 안에서만 쓰이고 어디로도 보내지 않습니다.</div>
              </div>
            </div>
            <Button className="mt-6 w-full" variant="success" onClick={join}>
              지금 참가
            </Button>
            <Button className="mt-2 w-full" variant="secondary" onClick={() => nav(-1)}>
              돌아가기
            </Button>
          </div>
        </div>
        <Toaster />
      </div>
    )

  const elapsed = Math.max(0, (nowTs - (meeting.startedAt ?? joinedAt)) / 1000)
  const sharer = cast[1] ?? cast[0]
  const tile = (userId: string, small?: boolean) => (
    <Tile
      key={userId}
      user={users[userId] ?? db.users.find((u) => u.id === userId)}
      name={name(userId)}
      video={userId === db.meId ? videoTrack : undefined}
      muted={userId === db.meId ? !micOn : false}
      isMe={userId === db.meId}
      active={speaking?.userId === userId}
      small={small}
    />
  )

  return (
    <div className="relative h-full bg-slate-950 text-white flex flex-col pt-[env(safe-area-inset-top)]">
      <div className="h-12 shrink-0 flex items-center px-3 md:px-4 gap-2 md:gap-3 text-sm">
        <span className="font-semibold truncate min-w-0">{meeting.title}</span>
        <span className="text-white/50 font-mono">{fmtDuration(elapsed)}</span>
        {meeting.recordMode !== 'none' && (
          <span className="flex items-center gap-1.5 bg-rose-600/20 text-rose-200 rounded-full px-2.5 py-0.5 text-xs whitespace-nowrap">
            <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" /> {MODE_LABEL[meeting.recordMode]}
          </span>
        )}
        <div className="flex-1" />
        <button
          onClick={() => {
            navigator.clipboard?.writeText(`${shareOrigin()}/meet/${id}`).catch(() => {})
            toast.info('사내용 회의 링크를 복사했습니다')
          }}
          className="flex items-center gap-1 text-white/70 hover:text-white whitespace-nowrap"
          title="사내 구성원용 링크 (로그인 필요)"
        >
          <Link2 className="w-4 h-4" /> 링크
        </button>
      </div>
      <div className="shrink-0 mx-3 mb-1 text-xs bg-sky-500/15 text-sky-100 rounded-lg px-3 py-1.5 flex items-center gap-2">
        <Info className="w-3.5 h-3.5 shrink-0" /> {DEMO_NOTE}
      </div>

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 p-3 flex flex-col gap-3">
          {sharing && sharer ? (
            <>
              <div className="flex-1 min-h-0 bg-black rounded-xl overflow-hidden relative">
                <img src={SLIDE} alt="" className="w-full h-full object-contain" />
                <div className="absolute bottom-2 left-2 text-xs bg-black/60 rounded px-2 py-0.5">{name(sharer)} 님의 화면</div>
              </div>
              <div className="h-28 md:h-32 flex gap-2 overflow-x-auto">{tiles.map((u) => tile(u, true))}</div>
            </>
          ) : (
            <div className={cx('flex-1 min-h-0 grid gap-3 auto-rows-fr', tiles.length <= 1 ? 'grid-cols-1' : 'grid-cols-2')}>{tiles.map((u) => tile(u))}</div>
          )}
        </div>
        {side && (
          <aside className="fixed inset-0 z-30 pt-[env(safe-area-inset-top)] md:pt-0 md:static md:z-auto md:w-80 shrink-0 bg-slate-900 md:border-l border-white/10 flex flex-col">
            <div className="h-11 shrink-0 flex items-center px-3 border-b border-white/10">
              <span className="font-semibold text-sm">{side === 'chat' ? '채팅' : `참가자 ${tiles.length}명`}</span>
              <div className="flex-1" />
              <button onClick={() => setSide(null)} title="닫기" className="p-2 -mr-2">
                <X className="w-4 h-4 text-white/60" />
              </button>
            </div>
            {side === 'chat' ? (
              <ChatPanel chat={chat} name={name} onSend={sendChat} />
            ) : (
              <div className="p-2 space-y-1 overflow-y-auto">
                {tiles.map((u) => (
                  <div key={u} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-white/5">
                    <Avatar user={users[u] ?? db.users.find((x) => x.id === u)} size={26} />
                    <span className="text-sm flex-1 min-w-0 truncate">
                      {name(u)} {u === db.meId && '(나)'} {meeting.hostId === u && <span className="text-xs text-amber-300">호스트</span>}
                    </span>
                    {u === db.meId && !micOn ? <MicOff className="w-4 h-4 text-rose-400" /> : <Mic className="w-4 h-4 text-white/50" />}
                  </div>
                ))}
              </div>
            )}
          </aside>
        )}
      </div>

      {/* 소리가 없는 예시 참가자의 말을 글로 보여 준다 */}
      <div className="min-h-9 shrink-0 flex items-center justify-center px-4 text-sm text-center" aria-live="polite">
        {speaking && (
          <div className="max-w-2xl bg-white/10 rounded-lg px-3 py-1.5">
            <span className="text-emerald-300 font-medium mr-1.5">{name(speaking.userId)}</span>
            {speaking.text}
          </div>
        )}
      </div>
      <div className="h-20 shrink-0 flex items-center justify-center gap-2 md:gap-3 relative pb-[env(safe-area-inset-bottom)] box-content">
        <RoundBtn on={micOn} onClick={() => toggle('audio')} title={micOn ? '음소거' : '음소거 해제'}>
          {micOn ? <Mic /> : <MicOff />}
        </RoundBtn>
        <RoundBtn on={camOn} onClick={() => toggle('video')} title={camOn ? '카메라 끄기' : '카메라 켜기'}>
          {camOn ? <Video /> : <VideoOff />}
        </RoundBtn>
        <RoundBtn
          on
          onClick={() => {
            setSide(side === 'chat' ? null : 'chat')
            setUnread(0)
          }}
          title="채팅"
          badge={side !== 'chat' ? unread : 0}
        >
          <MessageSquare />
        </RoundBtn>
        <RoundBtn on onClick={() => setSide(side === 'people' ? null : 'people')} title="참가자">
          <Users />
        </RoundBtn>
        <button onClick={leave} className="h-12 px-4 md:px-5 rounded-full bg-rose-600 hover:bg-rose-700 flex items-center gap-2 font-medium" title="나가기">
          <PhoneOff className="w-5 h-5" /> <span className="hidden sm:inline">나가기</span>
        </button>
      </div>
      <Toaster />
    </div>
  )
}

function Center({ children }: { children: React.ReactNode }) {
  return <div className="h-full bg-slate-950 text-white flex flex-col items-center justify-center text-center p-6">{children}</div>
}

function RoundBtn({ on, onClick, title, children, badge }: { on: boolean; onClick: () => void; title: string; children: React.ReactNode; badge?: number }) {
  return (
    <button
      onClick={onClick}
      title={title}
      aria-label={title}
      className={cx('relative w-12 h-12 rounded-full flex items-center justify-center [&>svg]:w-5 [&>svg]:h-5 transition-colors', on ? 'bg-white/10 hover:bg-white/20' : 'bg-rose-600 hover:bg-rose-700')}
    >
      {children}
      {!!badge && <span className="absolute -top-0.5 -right-0.5 min-w-5 h-5 rounded-full bg-rose-500 text-[11px] font-bold flex items-center justify-center">{badge}</span>}
    </button>
  )
}

function VideoEl({ track, mirror }: { track?: MediaStreamTrack; mirror?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.srcObject = track ? new MediaStream([track]) : null
  }, [track])
  return <video ref={ref} autoPlay playsInline muted className={cx('w-full h-full object-cover', mirror && '-scale-x-100')} />
}

function Tile({ user, name, video, muted, isMe, active, small }: { user?: User; name: string; video?: MediaStreamTrack; muted: boolean; isMe: boolean; active: boolean; small?: boolean }) {
  return (
    <div className={cx('relative bg-slate-800 rounded-xl overflow-hidden ring-2 transition-all', active && !muted ? 'ring-emerald-400' : 'ring-transparent', small ? 'w-40 md:w-48 shrink-0' : 'min-h-0')}>
      {video ? (
        <VideoEl track={video} mirror={isMe} />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center">
          <Avatar user={user} size={small ? 48 : 88} />
        </div>
      )}
      <div className="absolute bottom-2 left-2 flex items-center gap-1.5 text-xs bg-black/60 rounded px-2 py-0.5">
        {muted && <MicOff className="w-3 h-3 text-rose-400" />}
        {name} {isMe && '(나)'}
      </div>
    </div>
  )
}

function ChatPanel({ chat, name, onSend }: { chat: ChatLine[]; name: (id: string) => string; onSend: (text: string) => void }) {
  const [text, setText] = useState('')
  const end = useRef<HTMLDivElement>(null)
  // 값을 돌려주지 않게 감싼다 (최신 브라우저의 scrollIntoView 는 Promise 를 돌려주어, 그대로 두면 정리 함수로 오인된다)
  useEffect(() => {
    end.current?.scrollIntoView()
  }, [chat.length])
  const send = () => {
    if (!text.trim()) return
    onSend(text.trim())
    setText('')
  }
  return (
    <>
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {chat.length === 0 && <div className="text-xs text-white/40 text-center mt-6">회의 중 채팅은 회의록과 함께 보관됩니다</div>}
        {chat.map((m, i) => (
          <div key={i}>
            <div className="text-xs text-white/50">
              {name(m.userId)} · {fmtTime(m.at)}
            </div>
            <div className="text-sm whitespace-pre-wrap">{m.text}</div>
          </div>
        ))}
        <div ref={end} />
      </div>
      <div className="p-2 border-t border-white/10 flex gap-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && send()}
          placeholder="메시지"
          className="flex-1 bg-white/10 rounded px-2 py-1.5 text-sm outline-none"
        />
        <button onClick={send} title="보내기" aria-label="보내기" className="p-2 rounded bg-indigo-600">
          <SendHorizontal className="w-4 h-4" />
        </button>
      </div>
    </>
  )
}
