import * as mediasoup from 'mediasoup'
import type { types } from 'mediasoup'
import { config } from '../config'
import { q, insert } from '../db'
import { Client, onDisconnect, registerRpc, sendToClient, sendToChannel, sendToUser } from '../lib/realtime'
import { now } from '../lib/util'
import { getMeeting, meetingDTO, RecordMode } from './meetings'
import { meetingAccessible } from './storage'
import { audit, isAdmin } from '../lib/auth'
import { notifyUser } from './chat'
import { settings } from './settings'
import { meetingPublicIp, tailscaleIp } from './network'
import { startTrackRecording, stopTrackRecording, TrackRecording, finalizeMeeting } from './recorder'

/**
 * 화상회의 SFU (mediasoup). 맥미니가 중계 서버가 되어 모든 미디어가 이 프로세스를 거친다.
 * 시그널링은 기존 WebSocket RPC(rtc.*) 를 사용한다.
 */
const mediaCodecs: types.RouterRtpCodecCapability[] = [
  { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
  { kind: 'video', mimeType: 'video/VP8', clockRate: 90000, parameters: { 'x-google-start-bitrate': 1000 } },
]

interface Peer {
  id: string // client id
  userId: string
  client: Client
  transports: Map<string, types.WebRtcTransport>
  producers: Map<string, types.Producer>
  consumers: Map<string, types.Consumer>
  joinedAt: number
  name: string
  /** 계정 없는 외부 참가자 */
  visitor: boolean
}

export interface Room {
  meetingId: string
  router: types.Router
  peers: Map<string, Peer>
  audioObserver: types.AudioLevelObserver
  recordMode: RecordMode
  recordings: Map<string, TrackRecording> // producerId → 녹화
  startedAt: number
  emptyTimer?: NodeJS.Timeout
  closing?: boolean
}

let worker: types.Worker | null = null
let webRtcServer: types.WebRtcServer | null = null
const rooms = new Map<string, Room>()

// ───────── 외부 참가자 대기실 ─────────
interface Waiting {
  client: Client
  userId: string
  name: string
  since: number
}
const waiting = new Map<string, Map<string, Waiting>>() // meetingId → clientId → 대기 중인 외부 참가자
const knockNotified = new Set<string>() // 호스트에게 알림을 보낸 외부 참가자 (중복 알림 방지)

const visitorStatus = (userId: string) => q.get<{ status: string }>('SELECT status FROM meeting_visitors WHERE user_id=?', [userId])?.status ?? null

/** 외부 참가자의 링크가 아직 유효한지 + 현재 상태 */
function visitorAccess(userId: string) {
  const r = q.get<{ status: string; meeting_id: string; expires_at: number | null; revoked_at: number | null }>(
    `SELECT v.status, v.meeting_id, l.expires_at, l.revoked_at FROM meeting_visitors v JOIN meeting_links l ON l.token=v.link_token WHERE v.user_id=?`,
    [userId],
  )
  if (!r) return null
  const valid = settings().meetings.allowGuestLinks && !r.revoked_at && (!r.expires_at || r.expires_at > now())
  return { ...r, valid }
}

const internalPeers = (room: Room) => [...room.peers.values()].filter((p) => !p.visitor)

/** 승인을 기다리는 외부 참가자 목록 (이미 승인된 사람은 호스트 입장만 기다리는 중이라 제외) */
function waitingList(meetingId: string) {
  const seen = new Set<string>()
  const out: { userId: string; name: string; since: number }[] = []
  for (const w of waiting.get(meetingId)?.values() ?? []) {
    if (seen.has(w.userId) || visitorStatus(w.userId) !== 'waiting') continue
    seen.add(w.userId)
    out.push({ userId: w.userId, name: w.name, since: w.since })
  }
  return out
}

function broadcastWaiting(meetingId: string) {
  const room = rooms.get(meetingId)
  if (!room) return
  const list = waitingList(meetingId)
  for (const p of internalPeers(room)) sendToClient(p.client, 'rtc.waiting', list)
}

function addWaiting(meetingId: string, client: Client, name: string) {
  if (!waiting.has(meetingId)) waiting.set(meetingId, new Map())
  waiting.get(meetingId)!.set(client.id, { client, userId: client.userId, name, since: now() })
  broadcastWaiting(meetingId)
  const m = getMeeting(meetingId)
  const room = rooms.get(meetingId)
  const hostHere = !!room && internalPeers(room).some((p) => p.userId === m?.host_id)
  if (m && !hostHere && !knockNotified.has(client.userId)) {
    knockNotified.add(client.userId)
    notifyUser(m.host_id, { kind: 'meeting', title: `외부 참가자 ${name} 님이 회의 입장을 기다립니다`, body: m.title, link: `/meet/${m.id}` })
  }
}

function removeWaiting(meetingId: string, clientId: string) {
  const w = waiting.get(meetingId)
  if (!w?.delete(clientId)) return
  if (!w.size) waiting.delete(meetingId)
  broadcastWaiting(meetingId)
}

/** 대기 중인 외부 참가자 중 이미 승인된 사람에게 다시 입장하라고 알린다 (사내 참가자가 들어왔을 때) */
function releaseAdmitted(meetingId: string) {
  for (const w of waiting.get(meetingId)?.values() ?? []) if (visitorStatus(w.userId) === 'admitted') sendToClient(w.client, 'rtc.admitted', {})
}

/** 참가자 내보내기. 외부 참가자는 세션까지 끊어 같은 링크로 다시 들어오려면 새로 이름을 넣고 승인을 받아야 한다 */
async function kickPeer(room: Room, target: Peer) {
  sendToClient(target.client, 'rtc.kicked', { meetingId: room.meetingId })
  if (target.visitor) {
    q.run("UPDATE meeting_visitors SET status='kicked' WHERE user_id=?", [target.userId])
    q.run('DELETE FROM sessions WHERE user_id=?', [target.userId])
  }
  await removePeer(room, target.id)
}

/** 외부 참가자들을 회의와 대기실에서 내보낸다 (링크 취소 시) */
export async function kickVisitors(meetingId: string, userIds: string[]) {
  const ids = new Set(userIds)
  const room = rooms.get(meetingId)
  if (room) for (const p of [...room.peers.values()]) if (p.visitor && ids.has(p.userId)) await kickPeer(room, p)
  for (const [cid, w] of [...(waiting.get(meetingId)?.entries() ?? [])]) {
    if (!ids.has(w.userId)) continue
    sendToClient(w.client, 'rtc.denied', { reason: 'revoked' })
    removeWaiting(meetingId, cid)
  }
}

export function getRoom(id: string) {
  return rooms.get(id)
}

export async function initSfu() {
  worker = await mediasoup.createWorker({ logLevel: 'warn' })
  worker.on('died', () => {
    console.error('mediasoup worker died — 2초 후 재시작')
    rooms.clear()
    setTimeout(() => void initSfu(), 2000)
  })
  webRtcServer = await worker.createWebRtcServer({ listenInfos: await rtcListenInfos() })
}

/**
 * 회의 미디어 주소. 공인 IP 를 설정하면 두 주소를 함께 알려 준다:
 *  - RTC_PORT(40000)   → 공인 IP  (회사 밖: 공유기에서 이 포트를 맥미니로 포워딩)
 *  - RTC_PORT+1(40001) → 사내 IP  (사무실 안: 공유기를 거치지 않고 바로)
 *  - RTC_PORT+2(40002) → Tailscale IP (Tailscale 로 들어온 직원, 맥미니에 Tailscale 이 켜져 있을 때만)
 * 브라우저가 모두 시도해 되는 쪽으로 붙는다.
 */
let rtcSig = ''
async function rtcAddresses() {
  const pub = await meetingPublicIp().catch(() => null)
  return { lan: config.rtc.announcedIp, pub: pub && pub !== config.rtc.announcedIp ? pub : null, ts: tailscaleIp() }
}
async function rtcListenInfos(): Promise<types.WebRtcServerOptions['listenInfos']> {
  const a = await rtcAddresses()
  rtcSig = JSON.stringify(a)
  const pair = (port: number, announcedAddress: string) =>
    (['udp', 'tcp'] as const).map((protocol) => ({ protocol, ip: config.rtc.listenIp, announcedAddress, port }))
  const list = a.pub ? [...pair(config.rtc.port, a.pub), ...pair(config.rtc.port + 1, a.lan)] : pair(config.rtc.port, a.lan)
  if (a.ts) list.push(...pair(config.rtc.port + 2, a.ts))
  return list
}

/** 공인 IP 설정이 바뀌었거나 (자동 감지에서) IP 가 바뀌면 진행 중인 회의가 없을 때 미디어 주소를 다시 연다 */
export async function refreshRtcAddresses(): Promise<{ applied: boolean; publicIp: string | null; reason?: string }> {
  const a = await rtcAddresses()
  const pub = a.pub
  if (!worker || !webRtcServer) return { applied: false, publicIp: pub, reason: '회의 서버가 아직 준비되지 않았습니다' }
  if (JSON.stringify(a) === rtcSig) return { applied: true, publicIp: pub }
  if (rooms.size) return { applied: false, publicIp: pub, reason: '진행 중인 회의가 끝나면 적용됩니다' }
  webRtcServer.close()
  webRtcServer = await worker.createWebRtcServer({ listenInfos: await rtcListenInfos() })
  return { applied: true, publicIp: pub }
}
setInterval(() => void refreshRtcAddresses().catch(() => {}), 10 * 60_000).unref()

function peersInfo(room: Room) {
  return [...room.peers.values()].map((p) => ({
    peerId: p.id,
    userId: p.userId,
    name: p.name,
    visitor: p.visitor,
    producers: [...p.producers.values()].map((pr) => ({ id: pr.id, kind: pr.kind, source: (pr.appData as any).source, paused: !!(pr.appData as any).muted })),
  }))
}

function broadcastRoom(room: Room, ev: string, data: unknown, exceptPeer?: string) {
  for (const p of room.peers.values()) if (p.id !== exceptPeer) sendToClient(p.client, ev, data)
}

function notifyMeetingUpdated(meetingId: string) {
  const m = getMeeting(meetingId)
  if (!m) return
  const dto = meetingDTO(m)
  if (m.channel_id) sendToChannel(m.channel_id, 'meeting.updated', dto)
  for (const p of q.all<{ user_id: string }>('SELECT user_id FROM meeting_participants WHERE meeting_id=?', [meetingId])) sendToUser(p.user_id, 'meeting.updated', dto)
  sendToUser(m.host_id, 'meeting.updated', dto)
}

async function getOrCreateRoom(meetingId: string): Promise<Room> {
  const existing = rooms.get(meetingId)
  if (existing && !existing.closing) return existing
  if (!worker) throw new Error('미디어 서버가 준비되지 않았습니다')
  const router = await worker.createRouter({ mediaCodecs })
  const audioObserver = await router.createAudioLevelObserver({ maxEntries: 1, threshold: -60, interval: 400 })
  const m = getMeeting(meetingId)!
  const startedAt = m.started_at ?? now()
  const room: Room = { meetingId, router, peers: new Map(), audioObserver, recordMode: m.record_mode, recordings: new Map(), startedAt }
  audioObserver.on('volumes', (volumes) => {
    const producer = volumes[0]?.producer
    if (producer) broadcastRoom(room, 'rtc.activeSpeaker', { peerId: (producer.appData as any).peerId, userId: (producer.appData as any).userId })
  })
  audioObserver.on('silence', () => broadcastRoom(room, 'rtc.activeSpeaker', { peerId: null }))
  rooms.set(meetingId, room)
  q.run("UPDATE meetings SET status='live', started_at=coalesce(started_at, ?), ended_at=NULL WHERE id=?", [startedAt, meetingId])
  notifyMeetingUpdated(meetingId)
  return room
}

function shouldRecord(room: Room, kind: string) {
  if (room.recordMode === 'none') return false
  if (kind === 'audio') return true
  return room.recordMode === 'video'
}

async function maybeRecord(room: Room, producer: types.Producer, userId: string) {
  if (!shouldRecord(room, producer.kind) || room.recordings.has(producer.id)) return
  try {
    const rec = await startTrackRecording(room, producer, userId)
    room.recordings.set(producer.id, rec)
  } catch (e: any) {
    console.error('녹화 시작 실패', e?.message)
  }
}

function findPeer(client: Client, meetingId: string) {
  const room = rooms.get(meetingId)
  const peer = room?.peers.get(client.id)
  if (!room || !peer) throw new Error('회의에 참가하지 않았습니다')
  return { room, peer }
}

async function removePeer(room: Room, peerId: string) {
  const peer = room.peers.get(peerId)
  if (!peer) return
  room.peers.delete(peerId)
  for (const pr of peer.producers.values()) {
    const rec = room.recordings.get(pr.id)
    if (rec) {
      room.recordings.delete(pr.id)
      await stopTrackRecording(rec)
    }
    pr.close()
  }
  for (const t of peer.transports.values()) t.close()
  broadcastRoom(room, 'rtc.peerLeft', { peerId, userId: peer.userId })
  // 같은 사용자가 다른 탭으로 남아있지 않으면 퇴장 시각 기록
  if (![...room.peers.values()].some((p) => p.userId === peer.userId))
    q.run('UPDATE meeting_participants SET left_at=? WHERE meeting_id=? AND user_id=?', [now(), room.meetingId, peer.userId])
  notifyMeetingUpdated(room.meetingId)
  if (room.closing) return
  if (room.peers.size === 0) {
    // 모두 나가면 60초 후 종료 (재접속 여유)
    clearTimeout(room.emptyTimer)
    room.emptyTimer = setTimeout(() => void closeRoom(room.meetingId), 60_000)
  } else if (!peer.visitor && internalPeers(room).length === 0) {
    // 외부 참가자만 남으면 5분 뒤 종료 (사내 참가자가 돌아오면 취소)
    clearTimeout(room.emptyTimer)
    room.emptyTimer = setTimeout(() => void closeRoom(room.meetingId), 5 * 60_000)
    broadcastRoom(room, 'rtc.notice', { text: '사내 참가자가 모두 나갔습니다. 5분 안에 아무도 돌아오지 않으면 회의가 종료됩니다.' })
  }
}

/** 회의 종료: 모든 연결을 끊고 녹화를 마무리한 뒤 후처리 작업을 큐에 넣는다 */
export async function closeRoom(meetingId: string) {
  const room = rooms.get(meetingId)
  if (room) {
    if (room.closing) return
    room.closing = true
    clearTimeout(room.emptyTimer)
    broadcastRoom(room, 'rtc.ended', { meetingId })
    for (const peerId of [...room.peers.keys()]) await removePeer(room, peerId)
    clearTimeout(room.emptyTimer)
    for (const rec of room.recordings.values()) await stopTrackRecording(rec)
    room.recordings.clear()
    room.router.close()
    rooms.delete(meetingId)
  }
  const m = getMeeting(meetingId)
  if (!m || m.status === 'ended' || m.status === 'processing') return
  q.run('UPDATE meeting_participants SET left_at=coalesce(left_at, ?) WHERE meeting_id=?', [now(), meetingId])
  q.run('UPDATE meetings SET ended_at=? WHERE id=?', [now(), meetingId])
  await finalizeMeeting(meetingId)
  notifyMeetingUpdated(meetingId)
}

/** 회의 중 녹화 모드 변경 (호스트) */
export async function setRoomRecordMode(meetingId: string, mode: RecordMode) {
  q.run('UPDATE meetings SET record_mode=? WHERE id=?', [mode, meetingId])
  const room = rooms.get(meetingId)
  if (!room) return
  room.recordMode = mode
  for (const peer of room.peers.values()) {
    for (const pr of peer.producers.values()) {
      if (shouldRecord(room, pr.kind)) await maybeRecord(room, pr, peer.userId)
      else {
        const rec = room.recordings.get(pr.id)
        if (rec) {
          room.recordings.delete(pr.id)
          await stopTrackRecording(rec)
        }
      }
    }
  }
  broadcastRoom(room, 'rtc.recordMode', { mode })
  notifyMeetingUpdated(meetingId)
}

export function liveRooms() {
  return [...rooms.values()].map((r) => ({ meetingId: r.meetingId, peers: r.peers.size, recordings: r.recordings.size }))
}

// ───────── 시그널링 RPC ─────────
export function registerSfuRpc() {
  registerRpc('rtc.join', async (client, d: { meetingId: string }) => {
    const m = getMeeting(d.meetingId)
    if (!m) throw new Error('회의를 찾을 수 없습니다')
    const user = q.get<any>('SELECT id, role, name FROM users WHERE id=?', [client.userId])
    if (!user) throw new Error('참가자를 찾을 수 없습니다')
    const visitor = !!client.visitor
    let room: Room
    if (visitor) {
      // 외부 참가자: 링크가 살아 있고, 승인을 받았고, 사내 참가자가 회의에 있어야 입장
      const acc = visitorAccess(client.userId)
      if (!acc || acc.meeting_id !== m.id) throw new Error('이 회의에 참가할 권한이 없습니다')
      if (!acc.valid) throw new Error('초대 링크가 만료되었거나 취소되었습니다')
      if (acc.status === 'denied' || acc.status === 'kicked') throw new Error('입장이 거절되었습니다')
      const live = rooms.get(m.id)
      const hostPresent = !!live && !live.closing && internalPeers(live).length > 0
      if (acc.status !== 'admitted' || !hostPresent) {
        addWaiting(m.id, client, user.name)
        return { waiting: true, reason: hostPresent ? 'approval' : 'no-host', meeting: { id: m.id, title: m.title, hostId: m.host_id, recordMode: m.record_mode } }
      }
      removeWaiting(m.id, client.id)
      room = live!
    } else {
      if (!meetingAccessible(user, m.id) && !isAdmin(user)) {
        // 링크로 초대받은 사내 구성원은 참가 가능 (게스트 제외)
        if (user.role === 'guest') throw new Error('이 회의에 참가할 권한이 없습니다')
      }
      if (m.status === 'ended' || m.status === 'processing') {
        // 종료된 회의를 다시 열면 새 세션으로 이어서 진행
        q.run("UPDATE meetings SET status='scheduled' WHERE id=?", [m.id])
      }
      room = await getOrCreateRoom(m.id)
      clearTimeout(room.emptyTimer)
    }
    const peer: Peer = { id: client.id, userId: client.userId, client, transports: new Map(), producers: new Map(), consumers: new Map(), joinedAt: now(), name: user.name, visitor }
    room.peers.set(client.id, peer)
    q.run('INSERT INTO meeting_participants(meeting_id,user_id,joined_at) VALUES(?,?,?) ON CONFLICT(meeting_id,user_id) DO UPDATE SET left_at=NULL', [m.id, client.userId, now()])
    broadcastRoom(room, 'rtc.peerJoined', { peerId: peer.id, userId: peer.userId, name: peer.name, visitor }, peer.id)
    notifyMeetingUpdated(m.id)
    if (!visitor) releaseAdmitted(m.id)
    const cur = getMeeting(m.id)!
    return {
      peerId: peer.id,
      routerRtpCapabilities: room.router.rtpCapabilities,
      peers: peersInfo(room).filter((p) => p.peerId !== peer.id),
      recordMode: room.recordMode,
      startedAt: room.startedAt,
      meeting: visitor ? { id: cur.id, title: cur.title, hostId: cur.host_id, recordMode: cur.record_mode } : meetingDTO(cur),
      /** 승인을 기다리는 외부 참가자 (사내 참가자에게만) */
      knocks: visitor ? [] : waitingList(m.id),
    }
  })

  // 외부 참가자 입장 승인/거절 (회의에 들어와 있는 사내 구성원, 게스트 계정 제외)
  registerRpc('rtc.admit', async (client, d: { meetingId: string; userId: string; allow: boolean }) => {
    const { peer } = findPeer(client, d.meetingId)
    const role = q.get<{ role: string }>('SELECT role FROM users WHERE id=?', [client.userId])?.role
    if (peer.visitor || role === 'guest') throw new Error('입장을 승인할 권한이 없습니다')
    const v = q.get<{ status: string }>('SELECT status FROM meeting_visitors WHERE user_id=? AND meeting_id=?', [d.userId, d.meetingId])
    if (!v) throw new Error('대기 중인 참가자를 찾을 수 없습니다')
    q.run('UPDATE meeting_visitors SET status=?, decided_by=?, decided_at=? WHERE user_id=?', [d.allow ? 'admitted' : 'denied', client.userId, now(), d.userId])
    audit(client.userId, d.allow ? 'meeting.guest.admit' : 'meeting.guest.deny', d.meetingId, { visitor: d.userId })
    for (const [cid, w] of [...(waiting.get(d.meetingId)?.entries() ?? [])]) {
      if (w.userId !== d.userId) continue
      sendToClient(w.client, d.allow ? 'rtc.admitted' : 'rtc.denied', {})
      if (!d.allow) removeWaiting(d.meetingId, cid)
    }
    if (!d.allow) q.run('DELETE FROM sessions WHERE user_id=?', [d.userId])
    broadcastWaiting(d.meetingId)
    return true
  })

  // 참가자 내보내기 (호스트/관리자)
  registerRpc('rtc.kick', async (client, d: { meetingId: string; peerId: string }) => {
    const { room, peer } = findPeer(client, d.meetingId)
    const m = getMeeting(d.meetingId)!
    const user = q.get<any>('SELECT id, role FROM users WHERE id=?', [client.userId])
    if (peer.visitor || (m.host_id !== client.userId && !isAdmin(user))) throw new Error('호스트만 참가자를 내보낼 수 있습니다')
    const target = room.peers.get(d.peerId)
    if (!target || target.id === peer.id) throw new Error('참가자를 찾을 수 없습니다')
    audit(client.userId, 'meeting.kick', d.meetingId, { userId: target.userId, visitor: target.visitor })
    await kickPeer(room, target)
    return true
  })

  registerRpc('rtc.createTransport', async (client, d: { meetingId: string; direction: 'send' | 'recv' }) => {
    const { room, peer } = findPeer(client, d.meetingId)
    const t = await room.router.createWebRtcTransport({
      webRtcServer: webRtcServer!,
      enableUdp: true,
      enableTcp: true,
      preferUdp: true,
      initialAvailableOutgoingBitrate: 1_000_000,
      appData: { direction: d.direction },
    })
    peer.transports.set(t.id, t)
    return { id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters }
  })

  registerRpc('rtc.connectTransport', async (client, d: { meetingId: string; transportId: string; dtlsParameters: any }) => {
    const { peer } = findPeer(client, d.meetingId)
    const t = peer.transports.get(d.transportId)
    if (!t) throw new Error('transport 없음')
    await t.connect({ dtlsParameters: d.dtlsParameters })
    return true
  })

  registerRpc('rtc.produce', async (client, d: { meetingId: string; transportId: string; kind: 'audio' | 'video'; rtpParameters: any; source: 'mic' | 'cam' | 'screen' }) => {
    const { room, peer } = findPeer(client, d.meetingId)
    const t = peer.transports.get(d.transportId)
    if (!t) throw new Error('transport 없음')
    const producer = await t.produce({ kind: d.kind, rtpParameters: d.rtpParameters, appData: { source: d.source, peerId: peer.id, userId: peer.userId } })
    peer.producers.set(producer.id, producer)
    producer.on('transportclose', () => peer.producers.delete(producer.id))
    if (producer.kind === 'audio') await room.audioObserver.addProducer({ producerId: producer.id }).catch(() => {})
    broadcastRoom(room, 'rtc.newProducer', { peerId: peer.id, userId: peer.userId, producerId: producer.id, kind: producer.kind, source: d.source }, peer.id)
    await maybeRecord(room, producer, peer.userId)
    return { id: producer.id }
  })

  registerRpc('rtc.closeProducer', async (client, d: { meetingId: string; producerId: string }) => {
    const { room, peer } = findPeer(client, d.meetingId)
    const pr = peer.producers.get(d.producerId)
    if (!pr) return true
    const rec = room.recordings.get(pr.id)
    if (rec) {
      room.recordings.delete(pr.id)
      await stopTrackRecording(rec)
    }
    pr.close()
    peer.producers.delete(pr.id)
    broadcastRoom(room, 'rtc.producerClosed', { peerId: peer.id, producerId: pr.id })
    return true
  })

  // 음소거 표시 (트랙은 무음/검은 화면으로 계속 흘러 녹화 타임라인이 유지된다)
  registerRpc('rtc.setMuted', async (client, d: { meetingId: string; producerId: string; muted: boolean }) => {
    const { room, peer } = findPeer(client, d.meetingId)
    const pr = peer.producers.get(d.producerId)
    if (pr) (pr.appData as any).muted = d.muted
    broadcastRoom(room, 'rtc.producerMuted', { peerId: peer.id, producerId: d.producerId, muted: d.muted })
    return true
  })

  registerRpc('rtc.consume', async (client, d: { meetingId: string; transportId: string; producerId: string; rtpCapabilities: any }) => {
    const { room, peer } = findPeer(client, d.meetingId)
    if (!room.router.canConsume({ producerId: d.producerId, rtpCapabilities: d.rtpCapabilities })) throw new Error('수신할 수 없는 코덱입니다')
    const t = peer.transports.get(d.transportId)
    if (!t) throw new Error('transport 없음')
    const consumer = await t.consume({ producerId: d.producerId, rtpCapabilities: d.rtpCapabilities, paused: true })
    peer.consumers.set(consumer.id, consumer)
    consumer.on('transportclose', () => peer.consumers.delete(consumer.id))
    consumer.on('producerclose', () => {
      peer.consumers.delete(consumer.id)
      sendToClient(client, 'rtc.consumerClosed', { consumerId: consumer.id, producerId: d.producerId })
    })
    return { id: consumer.id, producerId: d.producerId, kind: consumer.kind, rtpParameters: consumer.rtpParameters }
  })

  registerRpc('rtc.resumeConsumer', async (client, d: { meetingId: string; consumerId: string }) => {
    const { peer } = findPeer(client, d.meetingId)
    const c = peer.consumers.get(d.consumerId)
    if (c) {
      await c.resume()
      if (c.kind === 'video') await c.requestKeyFrame().catch(() => {})
    }
    return true
  })

  registerRpc('rtc.leave', async (client, d: { meetingId: string }) => {
    const room = rooms.get(d.meetingId)
    if (room) await removePeer(room, client.id)
    removeWaiting(d.meetingId, client.id)
    return true
  })

  registerRpc('rtc.end', async (client, d: { meetingId: string }) => {
    const m = getMeeting(d.meetingId)
    const user = q.get<any>('SELECT id, role FROM users WHERE id=?', [client.userId])
    if (!m) throw new Error('회의 없음')
    if (m.host_id !== client.userId && !isAdmin(user)) throw new Error('호스트만 회의를 종료할 수 있습니다')
    await closeRoom(m.id)
    return true
  })

  registerRpc('rtc.setRecordMode', async (client, d: { meetingId: string; mode: RecordMode }) => {
    const m = getMeeting(d.meetingId)
    const user = q.get<any>('SELECT id, role FROM users WHERE id=?', [client.userId])
    if (!m) throw new Error('회의 없음')
    if (m.host_id !== client.userId && !isAdmin(user)) throw new Error('호스트만 녹화 설정을 바꿀 수 있습니다')
    if (!['none', 'minutes', 'audio', 'video'].includes(d.mode)) throw new Error('잘못된 모드')
    await setRoomRecordMode(m.id, d.mode)
    return true
  })

  // 회의 중 채팅 (회의 참여자에게만, 회의록 후처리 때 함께 보관)
  registerRpc('rtc.chat', async (client, d: { meetingId: string; text: string }) => {
    const { room, peer } = findPeer(client, d.meetingId)
    const text = String(d.text ?? '').slice(0, 4000)
    if (!text.trim()) return true
    const at = now()
    insert('meeting_tracks', {
      id: `chat_${at}_${peer.id}`,
      meeting_id: room.meetingId,
      user_id: peer.userId,
      kind: 'chat',
      source: 'chat',
      path: text,
      start_ms: at - room.startedAt,
      end_ms: at - room.startedAt,
    })
    broadcastRoom(room, 'rtc.chat', { userId: peer.userId, name: peer.name, visitor: peer.visitor, text, at })
    return true
  })

  onDisconnect((client) => {
    for (const room of rooms.values()) if (room.peers.has(client.id)) void removePeer(room, client.id)
    for (const meetingId of [...waiting.keys()]) removeWaiting(meetingId, client.id)
  })
}
