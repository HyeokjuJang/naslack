import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { Device } from 'mediasoup-client'
import type { types } from 'mediasoup-client'
import { Mic, MicOff, Video, VideoOff, MonitorUp, MonitorX, PhoneOff, MessageSquare, Users, Link2, Circle, X, SendHorizontal, Loader2, UserPlus, Hourglass } from 'lucide-react'
import { api } from '../lib/api'
import { rt } from '../lib/ws'
import { useStore } from '../lib/store'
import { cx, fmtDuration, fmtTime } from '../lib/format'
import { Avatar, Button, Modal, toast, Toaster } from '../components/ui'
import { GuestLinksPanel } from '../components/GuestLinks'
import { isIOS, isStandalone, useWakeLock } from '../lib/pwa'
import { isNativeApp, shareOrigin } from '../lib/runtime'
import type { Meeting, User } from '../lib/types'

type Source = 'mic' | 'cam' | 'screen'
interface RemotePeer {
  peerId: string
  userId: string
  name?: string
  visitor?: boolean
  tracks: Partial<Record<Source, MediaStreamTrack>>
  producers: Record<string, Source> // producerId → source
  muted: Partial<Record<Source, boolean>>
}
interface ProducerInfo {
  id: string
  kind: 'audio' | 'video'
  source: Source
  paused?: boolean
}

const MODE_LABEL: Record<string, string> = { none: '기록 안 함', minutes: '회의록 작성 중', audio: '음성 녹음 중', video: '화면 녹화 중' }

type RoomMeeting = Pick<Meeting, 'id' | 'title' | 'recordMode'> & Partial<Meeting>
type Me = Pick<User, 'id' | 'name' | 'role'> & Partial<User>
interface Knock {
  userId: string
  name: string
  since: number
}

/** 사내 구성원용 회의실 (/meet/:id) */
export default function MeetingRoom() {
  const { id } = useParams()
  const me = useStore((s) => s.me!)
  return <MeetingRoomView meetingId={id!} me={me} />
}

/**
 * 회의실 화면. visitor=true 면 계정 없는 외부 참가자 (/join/<token>):
 * 사내 정보(회의 목록·기록)는 보이지 않고, 승인 대기 → 입장 흐름을 거친다.
 */
export function MeetingRoomView({ meetingId, me, visitor = false, initialMeeting }: { meetingId: string; me: Me; visitor?: boolean; initialMeeting?: RoomMeeting }) {
  const users = useStore((s) => s.users)
  const [meeting, setMeeting] = useState<RoomMeeting | null>(initialMeeting ?? null)
  const [stage, setStage] = useState<'lobby' | 'joining' | 'waiting' | 'in' | 'ended' | 'kicked' | 'denied' | 'error'>('lobby')
  // 회의 중에는 화면이 꺼지지 않게 (폰은 화면이 꺼지면 마이크·카메라가 끊긴다)
  useWakeLock(stage === 'in' || stage === 'waiting')
  const [iosNotice, setIosNotice] = useState(() => isIOS() && (isStandalone() || isNativeApp()))
  const canShareScreen = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia
  const [waitReason, setWaitReason] = useState<'approval' | 'no-host'>('approval')
  const [knocks, setKnocks] = useState<Knock[]>([])
  const [names, setNames] = useState<Record<string, { name: string; visitor?: boolean }>>({ [me.id]: { name: me.name, visitor } })
  const [linksOpen, setLinksOpen] = useState(false)
  // 확인 창 (앱의 WebView 에서는 window.confirm 이 뜨지 않을 수 있어 화면 안에서 묻는다)
  const [ask, setAsk] = useState<{ message: string; ok: string; run: () => void } | null>(null)
  const [error, setError] = useState('')
  const [micOn, setMicOn] = useState(true)
  const [camOn, setCamOn] = useState(true)
  const [sharing, setSharing] = useState(false)
  const [preview, setPreview] = useState<MediaStream | null>(null)
  const [peers, setPeers] = useState<Record<string, RemotePeer>>({})
  const [active, setActive] = useState<string | null>(null)
  const [recordMode, setRecordMode] = useState<string>('none')
  const [startedAt, setStartedAt] = useState<number>(Date.now())
  const [now, setNow] = useState(Date.now())
  const [side, setSide] = useState<'chat' | 'people' | null>(null)
  const [chat, setChat] = useState<{ userId: string; text: string; at: number }[]>([])
  const [unreadChat, setUnreadChat] = useState(0)
  const nav = useNavigate()

  const device = useRef<Device | null>(null)
  const sendT = useRef<types.Transport | null>(null)
  const recvT = useRef<types.Transport | null>(null)
  const producers = useRef<Partial<Record<Source, types.Producer>>>({})
  const localStream = useRef<MediaStream>(new MediaStream())
  const consumers = useRef(new Map<string, types.Consumer>()) // producerId → consumer
  const myPeerId = useRef<string>('')
  const joined = useRef(false)

  useEffect(() => {
    if (visitor) {
      if (initialMeeting) document.title = `🎥 ${initialMeeting.title}`
      return
    }
    api
      .get<Meeting>(`/meetings/${meetingId}`)
      .then((m) => {
        setMeeting(m)
        setRecordMode(m.recordMode)
        document.title = `🎥 ${m.title}`
      })
      .catch((e) => {
        setError(e.message)
        setStage('error')
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meetingId])

  const rememberNames = (list: { userId: string; name?: string; visitor?: boolean }[]) =>
    setNames((n) => {
      const next = { ...n }
      for (const p of list) if (p.name) next[p.userId] = { name: p.name, visitor: p.visitor }
      return next
    })
  /** 아바타/이름 표시용: 사내 사용자는 사용자 목록, 외부 참가자는 시그널링으로 받은 이름 */
  const people = useMemo(() => {
    const out: Record<string, User> = {}
    for (const [id, n] of Object.entries(names)) out[id] = users[id] ?? ({ id, name: n.name, avatarColor: '#64748b', role: n.visitor ? 'visitor' : 'member' } as User)
    for (const [id, u] of Object.entries(users)) out[id] = u
    if (!users[me.id]) out[me.id] = { avatarColor: '#64748b', ...me } as User
    return out
  }, [names, users, me])
  const label = (id: string) => `${people[id]?.name ?? '참가자'}${names[id]?.visitor ? ' (외부)' : ''}`

  // 로비 미리보기
  useEffect(() => {
    if (stage !== 'lobby' || preview) return
    let stream: MediaStream | null = null
    navigator.mediaDevices
      ?.getUserMedia({ audio: true, video: { width: 1280, height: 720 } })
      .then((s) => {
        stream = s
        setPreview(s)
      })
      .catch(() => {
        navigator.mediaDevices
          ?.getUserMedia({ audio: true })
          .then((s) => {
            stream = s
            setPreview(s)
            setCamOn(false)
          })
          .catch(() => {
            setMicOn(false)
            setCamOn(false)
          })
      })
    return () => {
      if (stage === 'lobby' && !joined.current) stream?.getTracks().forEach((t) => t.stop())
    }
  }, [stage])

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const consume = useCallback(
    async (peerId: string, userId: string, p: ProducerInfo) => {
      if (!device.current || !recvT.current || consumers.current.has(p.id)) return
      const info = await rt.request('rtc.consume', { meetingId, transportId: recvT.current.id, producerId: p.id, rtpCapabilities: device.current.rtpCapabilities })
      const consumer = await recvT.current.consume({ id: info.id, producerId: info.producerId, kind: info.kind, rtpParameters: info.rtpParameters })
      consumers.current.set(p.id, consumer)
      await rt.request('rtc.resumeConsumer', { meetingId, consumerId: consumer.id })
      setPeers((ps) => {
        const peer = ps[peerId] ?? { peerId, userId, tracks: {}, producers: {}, muted: {} }
        return { ...ps, [peerId]: { ...peer, tracks: { ...peer.tracks, [p.source]: consumer.track }, producers: { ...peer.producers, [p.id]: p.source }, muted: { ...peer.muted, [p.source]: !!p.paused } } }
      })
    },
    [meetingId],
  )

  const removeProducer = (peerId: string, producerId: string) => {
    consumers.current.get(producerId)?.close()
    consumers.current.delete(producerId)
    setPeers((ps) => {
      const peer = ps[peerId]
      if (!peer) return ps
      const src = peer.producers[producerId]
      const tracks = { ...peer.tracks }
      const prods = { ...peer.producers }
      if (src) delete tracks[src]
      delete prods[producerId]
      return { ...ps, [peerId]: { ...peer, tracks, producers: prods } }
    })
  }

  const produce = async (track: MediaStreamTrack, source: Source) => {
    if (!sendT.current) return
    const opts: any = { track, appData: { source }, stopTracks: false }
    if (source === 'mic') opts.codecOptions = { opusStereo: false, opusDtx: true, opusFec: true }
    if (source === 'cam') opts.codecOptions = { videoGoogleStartBitrate: 1000 }
    if (source === 'screen') opts.encodings = [{ maxBitrate: 2_500_000 }]
    const p = await sendT.current.produce(opts)
    producers.current[source] = p
    return p
  }

  const joining = useRef(false)
  const join = async () => {
    if (joining.current) return
    joining.current = true
    setStage('joining')
    joined.current = true
    try {
      const r = await rt.request('rtc.join', { meetingId }, 20_000)
      if (r.waiting) {
        // 외부 참가자: 승인 또는 사내 참가자 입장을 기다린다 (rtc.admitted 를 받으면 다시 join)
        setWaitReason(r.reason)
        setMeeting((m) => ({ ...m, ...r.meeting }))
        setStage('waiting')
        return
      }
      myPeerId.current = r.peerId
      rememberNames(r.peers)
      setKnocks(r.knocks ?? [])
      setRecordMode(r.recordMode)
      setStartedAt(r.startedAt)
      setMeeting(r.meeting)
      const dev = new Device()
      await dev.load({ routerRtpCapabilities: r.routerRtpCapabilities })
      device.current = dev

      const mk = async (direction: 'send' | 'recv') => {
        const t = await rt.request('rtc.createTransport', { meetingId, direction })
        const transport = direction === 'send' ? dev.createSendTransport(t) : dev.createRecvTransport(t)
        transport.on('connect', ({ dtlsParameters }, cb, eb) => {
          rt.request('rtc.connectTransport', { meetingId, transportId: transport.id, dtlsParameters }).then(() => cb(), eb)
        })
        if (direction === 'send')
          transport.on('produce', ({ kind, rtpParameters, appData }, cb, eb) => {
            rt.request('rtc.produce', { meetingId, transportId: transport.id, kind, rtpParameters, source: (appData as any).source })
              .then((res) => cb({ id: res.id }))
              .catch(eb)
          })
        transport.on('connectionstatechange', (s) => {
          if (s === 'failed') toast.error('미디어 연결 실패 — 방화벽/포트(UDP·TCP) 설정을 확인하세요')
        })
        return transport
      }
      sendT.current = await mk('send')
      recvT.current = await mk('recv')

      // 로컬 미디어
      const stream = preview ?? new MediaStream()
      localStream.current = stream
      const mic = stream.getAudioTracks()[0]
      const cam = stream.getVideoTracks()[0]
      if (mic) {
        const p = await produce(mic, 'mic')
        if (!micOn) p?.pause()
        if (!micOn && p) rt.request('rtc.setMuted', { meetingId, producerId: p.id, muted: true })
      }
      if (cam) {
        const p = await produce(cam, 'cam')
        if (!camOn && p) {
          p.pause()
          rt.request('rtc.setMuted', { meetingId, producerId: p.id, muted: true })
        }
      }
      // 기존 참가자 수신
      const init: Record<string, RemotePeer> = {}
      for (const p of r.peers) init[p.peerId] = { peerId: p.peerId, userId: p.userId, name: p.name, visitor: p.visitor, tracks: {}, producers: {}, muted: {} }
      setPeers(init)
      for (const p of r.peers) for (const pr of p.producers) await consume(p.peerId, p.userId, pr).catch((e) => console.warn(e))
      setStage('in')
    } catch (e: any) {
      setError(e.message)
      setStage('error')
    } finally {
      joining.current = false
    }
  }
  const joinRef = useRef(join)
  joinRef.current = join

  // 시그널링 이벤트
  useEffect(() => {
    const offs = [
      rt.on('rtc.peerJoined', ({ peerId, userId, name, visitor: v }) => {
        rememberNames([{ userId, name, visitor: v }])
        setPeers((ps) => ({ ...ps, [peerId]: ps[peerId] ?? { peerId, userId, name, visitor: v, tracks: {}, producers: {}, muted: {} } }))
      }),
      rt.on('rtc.peerLeft', ({ peerId }) =>
        setPeers((ps) => {
          const n = { ...ps }
          for (const pid of Object.keys(n[peerId]?.producers ?? {})) {
            consumers.current.get(pid)?.close()
            consumers.current.delete(pid)
          }
          delete n[peerId]
          return n
        }),
      ),
      rt.on('rtc.newProducer', (d) => void consume(d.peerId, d.userId, { id: d.producerId, kind: d.kind, source: d.source }).catch((e) => console.warn(e))),
      rt.on('rtc.producerClosed', ({ peerId, producerId }) => removeProducer(peerId, producerId)),
      rt.on('rtc.consumerClosed', ({ producerId }) => {
        for (const p of Object.values(peersRef.current)) if (p.producers[producerId]) removeProducer(p.peerId, producerId)
      }),
      rt.on('rtc.producerMuted', ({ peerId, producerId, muted }) =>
        setPeers((ps) => {
          const p = ps[peerId]
          if (!p) return ps
          const src = p.producers[producerId]
          return src ? { ...ps, [peerId]: { ...p, muted: { ...p.muted, [src]: muted } } } : ps
        }),
      ),
      rt.on('rtc.activeSpeaker', ({ peerId }) => setActive(peerId)),
      rt.on('rtc.recordMode', ({ mode }) => {
        setRecordMode(mode)
        toast.info(mode === 'none' ? '기록이 중지되었습니다' : `${MODE_LABEL[mode]}`)
      }),
      rt.on('rtc.chat', (m) => {
        rememberNames([m])
        setChat((c) => [...c, m])
        setUnreadChat((n) => n + 1)
      }),
      rt.on('rtc.ended', () => {
        cleanup()
        setStage('ended')
      }),
      // 외부 참가자 대기실
      rt.on('rtc.waiting', (list: Knock[]) => setKnocks(list)),
      rt.on('rtc.admitted', () => void joinRef.current()),
      rt.on('rtc.denied', () => {
        cleanup()
        setStage('denied')
      }),
      rt.on('rtc.kicked', () => {
        joined.current = false
        cleanup()
        setStage('kicked')
      }),
      rt.on('rtc.notice', ({ text }) => toast.info(text)),
    ]
    return () => offs.forEach((o) => o())
  }, [consume])

  const peersRef = useRef(peers)
  peersRef.current = peers

  const cleanup = () => {
    localStream.current.getTracks().forEach((t) => t.stop())
    producers.current.screen?.track?.stop()
    sendT.current?.close()
    recvT.current?.close()
  }

  useEffect(() => {
    const onUnload = () => {
      if (joined.current) rt.request('rtc.leave', { meetingId }).catch(() => {})
    }
    window.addEventListener('beforeunload', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      onUnload()
      cleanup()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meetingId])

  const toggleMic = () => {
    const p = producers.current.mic
    if (!p) return toast.error('마이크가 없습니다')
    const next = !micOn
    next ? p.resume() : p.pause()
    setMicOn(next)
    rt.request('rtc.setMuted', { meetingId, producerId: p.id, muted: !next })
  }
  const toggleCam = async () => {
    let p = producers.current.cam
    if (!p) {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } })
        const t = s.getVideoTracks()[0]
        localStream.current.addTrack(t)
        p = await produce(t, 'cam')
        setCamOn(true)
      } catch {
        toast.error('카메라를 사용할 수 없습니다')
      }
      return
    }
    const next = !camOn
    next ? p.resume() : p.pause()
    setCamOn(next)
    rt.request('rtc.setMuted', { meetingId, producerId: p.id, muted: !next })
  }
  const toggleShare = async () => {
    if (sharing) {
      const p = producers.current.screen
      if (p) {
        p.track?.stop()
        p.close()
        await rt.request('rtc.closeProducer', { meetingId, producerId: p.id })
        delete producers.current.screen
      }
      setSharing(false)
      return
    }
    try {
      const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false })
      const t = s.getVideoTracks()[0]
      t.addEventListener('ended', () => sharing || void toggleShareOff())
      await produce(t, 'screen')
      setSharing(true)
    } catch {}
  }
  const toggleShareOff = async () => {
    const p = producers.current.screen
    if (!p) return
    p.close()
    await rt.request('rtc.closeProducer', { meetingId, producerId: p.id }).catch(() => {})
    delete producers.current.screen
    setSharing(false)
  }

  const leave = async () => {
    await rt.request('rtc.leave', { meetingId }).catch(() => {})
    joined.current = false
    cleanup()
    setStage('ended')
  }
  const endAll = () =>
    setAsk({
      message: '모든 참가자의 회의를 종료할까요? 기록 정리(전사/회의록)가 시작됩니다.',
      ok: '회의 종료',
      run: () => void rt.request('rtc.end', { meetingId }).catch((e) => toast.error(e.message)),
    })
  const changeMode = async (mode: string) => {
    await rt.request('rtc.setRecordMode', { meetingId, mode }).catch((e) => toast.error(e.message))
  }
  const admit = async (k: Knock, allow: boolean) => {
    setKnocks((ks) => ks.filter((x) => x.userId !== k.userId))
    await rt.request('rtc.admit', { meetingId, userId: k.userId, allow }).catch((e) => toast.error(e.message))
  }
  const kick = (peerId: string, userId: string) =>
    setAsk({
      message: `${label(userId)} 님을 회의에서 내보낼까요?`,
      ok: '내보내기',
      run: () => void rt.request('rtc.kick', { meetingId, peerId }).catch((e) => toast.error(e.message)),
    })

  const isHost = !visitor && (meeting?.hostId === me.id || me.role === 'owner' || me.role === 'admin')
  const canAdmit = !visitor && me.role !== 'guest'
  const remote = Object.values(peers)
  const screenPeer = remote.find((p) => p.tracks.screen)
  const tiles = useMemo(
    () => [
      { tid: 'me', userId: me.id, video: camOn ? localStream.current.getVideoTracks()[0] ?? preview?.getVideoTracks()[0] : undefined, muted: !micOn, isMe: true, peerId: myPeerId.current },
      ...remote.map((p) => ({ tid: p.peerId, userId: p.userId, video: p.muted.cam ? undefined : p.tracks.cam, muted: !!p.muted.mic || !p.tracks.mic, isMe: false, peerId: p.peerId })),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [peers, camOn, micOn, me.id, preview, stage],
  )

  if (stage === 'error')
    return (
      <Center>
        <div className="text-lg font-semibold">회의에 참가할 수 없습니다</div>
        <div className="text-white/60 mt-1">{error}</div>
        {!visitor && (
          <Button className="mt-6" variant="secondary" onClick={() => nav('/meetings')}>
            회의 목록으로
          </Button>
        )}
      </Center>
    )
  if (stage === 'denied' || stage === 'kicked')
    return (
      <Center>
        <div className="text-lg font-semibold">{stage === 'denied' ? '입장이 거절되었습니다' : '회의에서 내보내졌습니다'}</div>
        <div className="text-white/60 mt-1">{visitor ? '이 창을 닫아도 됩니다.' : ''}</div>
        {!visitor && (
          <Button className="mt-6" variant="secondary" onClick={() => nav('/meetings')}>
            회의 목록으로
          </Button>
        )}
      </Center>
    )
  if (stage === 'ended')
    return (
      <Center>
        <div className="text-lg font-semibold">회의에서 나왔습니다</div>
        <div className="text-white/60 mt-1">
          {visitor ? '이 창을 닫아도 됩니다.' : recordMode !== 'none' ? '회의가 끝나면 맥미니에서 전사·회의록을 정리해 알려드립니다.' : ''}
        </div>
        <div className="flex gap-2 mt-6">
          <Button onClick={() => location.reload()}>다시 참가</Button>
          {!visitor && (
            <Button variant="secondary" onClick={() => nav(`/meetings/${meetingId}`)}>
              회의 기록 보기
            </Button>
          )}
        </div>
      </Center>
    )

  if (stage === 'lobby' || stage === 'joining' || stage === 'waiting')
    return (
      <div className="h-full bg-slate-950 text-white flex items-center justify-center p-6">
        <div className="flex flex-col md:flex-row gap-6 md:gap-10 items-center max-w-5xl w-full">
          <div className="w-full md:w-auto md:flex-1 aspect-video bg-slate-800 rounded-2xl overflow-hidden relative">
            {preview && camOn && preview.getVideoTracks()[0] ? <VideoEl track={preview.getVideoTracks()[0]} mirror /> : <div className="absolute inset-0 flex items-center justify-center"><Avatar user={people[me.id]} size={96} /></div>}
            <div className="absolute bottom-4 inset-x-0 flex justify-center gap-3">
              <RoundBtn on={micOn} onClick={() => setMicOn((v) => !v)} title="마이크">
                {micOn ? <Mic /> : <MicOff />}
              </RoundBtn>
              <RoundBtn on={camOn} onClick={() => setCamOn((v) => !v)} title="카메라">
                {camOn ? <Video /> : <VideoOff />}
              </RoundBtn>
            </div>
          </div>
          <div className="w-full md:w-80">
            <div className="text-2xl font-bold">{meeting?.title ?? '회의'}</div>
            {meeting && meeting.recordMode !== 'none' && (
              <div className="mt-3 text-sm bg-rose-500/15 text-rose-200 border border-rose-500/30 rounded-lg p-3">
                <Circle className="w-3 h-3 inline fill-rose-500 text-rose-500 mr-1" /> 이 회의는 <b>{MODE_LABEL[meeting.recordMode]}</b>입니다. 참가하면 기록에 동의하는 것으로 간주됩니다.
              </div>
            )}
            <div className="text-sm text-white/60 mt-3">모든 영상/음성은 회사 맥미니(NAS)를 통해서만 중계됩니다.</div>
            {visitor && <div className="text-sm text-white/80 mt-3">{me.name} 님(외부 참가자)으로 참가합니다.</div>}
            {stage === 'waiting' ? (
              <div className="mt-6 rounded-lg bg-white/10 p-4 text-sm flex gap-3">
                <Hourglass className="w-5 h-5 shrink-0 text-amber-300 animate-pulse" />
                <div>
                  {waitReason === 'no-host' ? '아직 회사 쪽 참가자가 들어오지 않았습니다. 들어오면 자동으로 입장을 요청합니다.' : '회의 참가자가 입장을 승인하면 바로 들어갑니다.'}
                  <div className="text-white/50 text-xs mt-1">이 창을 열어 두세요.</div>
                </div>
              </div>
            ) : (
              <Button className="mt-6 w-full" variant="success" loading={stage === 'joining'} onClick={join}>
                {visitor ? '참가 요청' : '지금 참가'}
              </Button>
            )}
          </div>
        </div>
      </div>
    )

  const elapsed = Math.max(0, (now - startedAt) / 1000)
  return (
    <div className="relative h-full bg-slate-950 text-white flex flex-col pt-[env(safe-area-inset-top)]">
      <div className="h-12 shrink-0 flex items-center px-3 md:px-4 gap-2 md:gap-3 text-sm">
        <span className="font-semibold truncate min-w-0">{meeting?.title}</span>
        <span className="text-white/50 font-mono">{fmtDuration(elapsed)}</span>
        {recordMode !== 'none' && (
          <span className="flex items-center gap-1.5 bg-rose-600/20 text-rose-200 rounded-full px-2.5 py-0.5 text-xs">
            <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" /> {MODE_LABEL[recordMode]}
          </span>
        )}
        <div className="flex-1" />
        {isHost && (
          <button onClick={() => setLinksOpen(true)} className="flex items-center gap-1 text-white/70 hover:text-white" title="계정 없는 외부인을 초대하는 링크">
            <UserPlus className="w-4 h-4" /> <span className="hidden sm:inline">외부 초대</span>
          </button>
        )}
        {isHost && (
          <button onClick={endAll} className="md:hidden text-xs text-rose-300 whitespace-nowrap">
            모두 종료
          </button>
        )}
        {isHost && (
          <select value={recordMode} onChange={(e) => changeMode(e.target.value)} className="bg-white/10 rounded px-2 py-1 text-xs">
            <option value="none">기록 안 함</option>
            <option value="minutes">회의록만</option>
            <option value="audio">음성 녹음</option>
            <option value="video">화면 녹화</option>
          </select>
        )}
        {!visitor && (
          <button
            onClick={() => {
              navigator.clipboard.writeText(`${shareOrigin()}/meet/${meetingId}`)
              toast.info('사내용 회의 링크를 복사했습니다')
            }}
            className="flex items-center gap-1 text-white/70 hover:text-white"
            title="사내 구성원용 링크 (로그인 필요)"
          >
            <Link2 className="w-4 h-4" /> 링크
          </button>
        )}
      </div>

      {canAdmit && knocks.length > 0 && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-[60] w-[min(28rem,calc(100%-2rem))] space-y-2">
          {knocks.map((k) => (
            <div key={k.userId} className="bg-slate-800 border border-white/15 rounded-xl shadow-xl p-3 flex items-center gap-3">
              <UserPlus className="w-5 h-5 text-amber-300 shrink-0" />
              <div className="flex-1 min-w-0 text-sm">
                <b>{k.name}</b> 님(외부)이 입장을 요청했습니다
              </div>
              <Button size="sm" variant="secondary" onClick={() => admit(k, false)}>
                거절
              </Button>
              <Button size="sm" variant="success" onClick={() => admit(k, true)}>
                입장 허용
              </Button>
            </div>
          ))}
        </div>
      )}
      <Modal open={linksOpen} onClose={() => setLinksOpen(false)} title="외부인 초대 링크">
        <GuestLinksPanel meetingId={meetingId} />
      </Modal>
      <Modal
        open={!!ask}
        onClose={() => setAsk(null)}
        width="max-w-sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAsk(null)}>
              취소
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                ask?.run()
                setAsk(null)
              }}
            >
              {ask?.ok}
            </Button>
          </>
        }
      >
        <div className="text-sm text-slate-800">{ask?.message}</div>
      </Modal>

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 p-3 flex flex-col gap-3">
          {screenPeer || sharing ? (
            <>
              <div className="flex-1 min-h-0 bg-black rounded-xl overflow-hidden relative">
                {screenPeer ? <VideoEl track={screenPeer.tracks.screen!} contain /> : <VideoEl track={producers.current.screen?.track ?? undefined} contain />}
                <div className="absolute bottom-2 left-2 text-xs bg-black/60 rounded px-2 py-0.5">{label((screenPeer ?? { userId: me.id }).userId)} 님의 화면</div>
              </div>
              <div className="h-32 flex gap-2 overflow-x-auto">
                {tiles.map((t) => (
                  <Tile key={t.tid} {...t} user={people[t.userId]} name={label(t.userId)} active={active === t.peerId} small />
                ))}
              </div>
            </>
          ) : (
            <div className={cx('flex-1 grid gap-3 auto-rows-fr', gridCols(tiles.length))}>
              {tiles.map((t) => (
                <Tile key={t.tid} {...t} user={people[t.userId]} name={label(t.userId)} active={active === t.peerId} />
              ))}
            </div>
          )}
        </div>
        {side && (
          <aside className="fixed inset-0 z-30 pt-[env(safe-area-inset-top)] md:pt-0 md:static md:z-auto md:w-80 shrink-0 bg-slate-900 md:border-l border-white/10 flex flex-col">
            <div className="h-11 flex items-center px-3 border-b border-white/10">
              <span className="font-semibold text-sm">{side === 'chat' ? '채팅' : `참가자 ${tiles.length}명`}</span>
              <div className="flex-1" />
              <button onClick={() => setSide(null)}>
                <X className="w-4 h-4 text-white/60" />
              </button>
            </div>
            {side === 'chat' ? <ChatPanel chat={chat} meetingId={meetingId} label={label} /> : (
              <div className="p-2 space-y-1 overflow-y-auto">
                {tiles.map((t) => (
                  <div key={t.tid} className="group flex items-center gap-2 px-2 py-1.5 rounded hover:bg-white/5">
                    <Avatar user={people[t.userId]} size={26} />
                    <span className="text-sm flex-1 min-w-0 truncate">
                      {label(t.userId)} {t.isMe && '(나)'} {meeting?.hostId === t.userId && <span className="text-xs text-amber-300">호스트</span>}
                    </span>
                    {isHost && !t.isMe && (
                      <button onClick={() => kick(t.peerId, t.userId)} className="hidden group-hover:block text-xs text-rose-300 hover:text-rose-200">
                        내보내기
                      </button>
                    )}
                    {t.muted ? <MicOff className="w-4 h-4 text-rose-400" /> : <Mic className="w-4 h-4 text-white/50" />}
                  </div>
                ))}
              </div>
            )}
          </aside>
        )}
      </div>

      {iosNotice && (
        <div className="shrink-0 mx-3 mb-1 text-xs bg-amber-500/15 text-amber-200 rounded-lg px-3 py-2 flex gap-2">
          <span className="flex-1">아이폰 앱에서는 화면을 끄거나 다른 앱으로 넘어가면 마이크와 카메라가 끊깁니다. 회의 중에는 이 화면을 켜 두세요.</span>
          <button onClick={() => setIosNotice(false)} title="닫기">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      <div className="h-20 shrink-0 flex items-center justify-center gap-2 md:gap-3 relative pb-[env(safe-area-inset-bottom)] box-content">
        <RoundBtn on={micOn} onClick={toggleMic} title={micOn ? '음소거' : '음소거 해제'}>
          {micOn ? <Mic /> : <MicOff />}
        </RoundBtn>
        <RoundBtn on={camOn} onClick={toggleCam} title={camOn ? '카메라 끄기' : '카메라 켜기'}>
          {camOn ? <Video /> : <VideoOff />}
        </RoundBtn>
        {/* 폰 브라우저는 화면 공유를 지원하지 않는다 (다른 사람의 공유 화면은 볼 수 있다) */}
        {canShareScreen && (
          <RoundBtn on={!sharing} onClick={toggleShare} title={sharing ? '공유 중지' : '화면 공유'} accent={sharing}>
            {sharing ? <MonitorX /> : <MonitorUp />}
          </RoundBtn>
        )}
        <RoundBtn on onClick={() => (setSide(side === 'chat' ? null : 'chat'), setUnreadChat(0))} title="채팅" badge={side !== 'chat' ? unreadChat : 0}>
          <MessageSquare />
        </RoundBtn>
        <RoundBtn on onClick={() => setSide(side === 'people' ? null : 'people')} title="참가자">
          <Users />
        </RoundBtn>
        <button onClick={leave} className="h-12 px-4 md:px-5 rounded-full bg-rose-600 hover:bg-rose-700 flex items-center gap-2 font-medium" title="나가기">
          <PhoneOff className="w-5 h-5" /> <span className="hidden sm:inline">나가기</span>
        </button>
        {isHost && (
          <button onClick={endAll} className="hidden md:block absolute right-6 text-sm text-rose-300 hover:text-rose-200">
            모두에게 회의 종료
          </button>
        )}
      </div>
      {remote.map((p) => p.tracks.mic && <AudioEl key={p.peerId} track={p.tracks.mic} />)}
      <Toaster />
    </div>
  )
}

const gridCols = (n: number) => (n <= 1 ? 'grid-cols-1' : n <= 4 ? 'grid-cols-2' : n <= 9 ? 'grid-cols-3' : 'grid-cols-4')

function Center({ children }: { children: React.ReactNode }) {
  return <div className="h-full bg-slate-950 text-white flex flex-col items-center justify-center text-center p-6">{children}</div>
}

function RoundBtn({ on, onClick, title, children, accent, badge }: { on: boolean; onClick: () => void; title: string; children: React.ReactNode; accent?: boolean; badge?: number }) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={cx(
        'relative w-12 h-12 rounded-full flex items-center justify-center [&>svg]:w-5 [&>svg]:h-5 transition-colors',
        accent ? 'bg-emerald-600 hover:bg-emerald-700' : on ? 'bg-white/10 hover:bg-white/20' : 'bg-rose-600 hover:bg-rose-700',
      )}
    >
      {children}
      {!!badge && <span className="absolute -top-0.5 -right-0.5 min-w-5 h-5 rounded-full bg-rose-500 text-[11px] font-bold flex items-center justify-center">{badge}</span>}
    </button>
  )
}

function VideoEl({ track, mirror, contain }: { track?: MediaStreamTrack; mirror?: boolean; contain?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.srcObject = track ? new MediaStream([track]) : null
  }, [track])
  return <video ref={ref} autoPlay playsInline muted className={cx('w-full h-full', contain ? 'object-contain' : 'object-cover', mirror && '-scale-x-100')} />
}

function AudioEl({ track }: { track: MediaStreamTrack }) {
  const ref = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    if (ref.current) {
      ref.current.srcObject = new MediaStream([track])
      ref.current.play().catch(() => {})
    }
  }, [track])
  return <audio ref={ref} autoPlay />
}

function Tile({ user: u, name, video, muted, isMe, active, small }: { tid?: string; userId: string; user?: User; name: string; video?: MediaStreamTrack; muted: boolean; isMe: boolean; active: boolean; small?: boolean; peerId: string }) {
  return (
    <div className={cx('relative bg-slate-800 rounded-xl overflow-hidden ring-2 transition-all', active && !muted ? 'ring-emerald-400' : 'ring-transparent', small ? 'w-48 shrink-0' : 'min-h-0')}>
      {video ? (
        <VideoEl track={video} mirror={isMe} />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center">
          <Avatar user={u} size={small ? 48 : 88} />
        </div>
      )}
      <div className="absolute bottom-2 left-2 flex items-center gap-1.5 text-xs bg-black/60 rounded px-2 py-0.5">
        {muted && <MicOff className="w-3 h-3 text-rose-400" />}
        {name} {isMe && '(나)'}
      </div>
    </div>
  )
}

function ChatPanel({ chat, meetingId, label }: { chat: { userId: string; text: string; at: number }[]; meetingId: string; label: (id: string) => string }) {
  const [text, setText] = useState('')
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // scrollIntoView 가 값을 돌려주는 브라우저가 있어 그대로 return 하면 React 가 정리 함수로 부른다
    end.current?.scrollIntoView()
  }, [chat.length])
  const send = async () => {
    if (!text.trim()) return
    await rt.request('rtc.chat', { meetingId, text })
    setText('')
  }
  return (
    <>
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {chat.length === 0 && <div className="text-xs text-white/40 text-center mt-6">회의 중 채팅은 회의록과 함께 보관됩니다</div>}
        {chat.map((m, i) => (
          <div key={i}>
            <div className="text-xs text-white/50">
              {label(m.userId)} · {fmtTime(m.at)}
            </div>
            <div className="text-sm whitespace-pre-wrap">{m.text}</div>
          </div>
        ))}
        <div ref={end} />
      </div>
      <div className="p-2 border-t border-white/10 flex gap-2">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && send()}
          placeholder="메시지"
          className="flex-1 bg-white/10 rounded px-2 py-1.5 text-sm outline-none"
        />
        <button onClick={send} className="p-2 rounded bg-indigo-600">
          <SendHorizontal className="w-4 h-4" />
        </button>
      </div>
    </>
  )
}

void Loader2
