/**
 * 동료가 살아 있는 것처럼 보이게 하는 대본.
 * - DM · 그룹 DM 에 내가 글을 올리면 상대가 "입력 중…" 을 보이고 2~4초 뒤 답한다.
 * - 채널에서 동료를 @로 부르면 그 사람이 스레드에 답한다.
 * - #일반 에 가끔 글이나 반응이 올라오고, 몇몇 동료의 접속 상태가 바뀐다.
 * - 데모 회의 방(DemoMeetingRoom.tsx)이 쓰는 발언 · 채팅 대본도 여기에 있다.
 * 글은 ./chat 의 postMessage 로 올린다 (message.new · 알림까지 알아서 나간다).
 */
import { isEn } from '../lib/i18n'
import { postMessage, toggleReaction } from './chat'
import { db, findChannel, findMessage, findUser, online, save } from './db'
import { onEvent, publish } from './rt'
import { C } from './seed/channels'
import { U } from './seed/users'
import { now } from './util'

const rand = (a: number, b: number) => a + Math.random() * (b - a)
const pick = <T,>(list: T[]): T => list[Math.floor(Math.random() * list.length)]

// ───────── 답장 ─────────
/** 내가 쓴 말에 맞춰 고르는 답. 위에서부터 먼저 맞는 것을 쓴다 */
const REPLIES: [RegExp, string[]][] = [
  [/안녕|좋은 아침|hello|hi\b/i, ['안녕하세요! 좋은 하루 보내고 계신가요?', '안녕하세요 😊 무슨 일이세요?']],
  [/감사|고마|thanks/i, ['별말씀을요!', '도움이 됐다니 다행입니다 🙌']],
  [/회의|미팅/, ['네, 회의 전에 자료 한 번 더 확인해 둘게요.', '회의 시간 괜찮습니다. 캘린더에 넣어 둘게요.']],
  [/점심|밥|식사|커피/, ['좋아요! 12시 반에 1층에서 봬요.', '오늘은 국수 어때요? 🍜']],
  [/시안|디자인|파일|자료|공유/, ['방금 확인했습니다. 전체 방향은 좋고, 의견은 스레드에 남길게요.', '드라이브에 올려 두셨죠? 지금 열어 보겠습니다.']],
  [/일정|언제|마감|까지/, ['금요일 오전까지는 가능할 것 같습니다.', '일정 확인해 보고 오늘 안에 다시 말씀드릴게요.']],
  [/휴가|연차|반차/, ['네, 다녀오세요! 급한 건 제가 챙겨 둘게요.']],
  [/죄송|미안|늦/, ['괜찮습니다, 천천히 하세요.']],
  [/\?|까요|나요|할까|어때/, ['좋은 생각입니다. 그렇게 진행하죠.', '음, 저는 괜찮은데 팀장님께도 한 번 여쭤보면 좋겠습니다.', '네, 가능합니다. 확인하고 다시 알려 드릴게요.']],
]
const FALLBACK = ['네, 확인했습니다!', '알겠습니다 👍', '좋습니다. 그렇게 할게요.', '넵, 조금 이따가 자세히 볼게요.', '오, 좋네요. 이어서 진행해 주세요.']

/** 영어 화면(휴대폰 앱)의 답 */
const REPLIES_EN: [RegExp, string[]][] = [
  [/\b(hello|hi|hey|good morning)\b|안녕/i, ['Hi! How is your day going?', 'Hey 😊 What can I do for you?']],
  [/thank|thx|감사/i, ['Anytime!', 'Glad it helped 🙌']],
  [/meeting|call|sync/i, ["Sure, I'll go over the materials once more before the meeting.", "That time works for me. I'll add it to my calendar."]],
  [/lunch|coffee|food|eat/i, ['Sounds good! See you on the 1st floor at 12:30.', 'How about noodles today? 🍜']],
  [/draft|design|file|deck|share|mockup/i, ["Just checked it. The overall direction looks good; I'll leave comments in the thread.", "It's in the drive, right? Opening it now."]],
  [/when|deadline|schedule|by (mon|tues|wednes|thurs|fri)day/i, ['I think I can have it by Friday morning.', "Let me check my schedule and get back to you today."]],
  [/vacation|leave|day off|pto/i, ["Of course, enjoy! I'll cover anything urgent."]],
  [/sorry|late/i, ['No worries, take your time.']],
  [/\?/, ["Good idea. Let's go with that.", 'Works for me, but maybe check with James too.', "Yes, that's doable. I'll confirm and get back to you."]],
]
const FALLBACK_EN = ['Got it, thanks!', 'Sounds good 👍', "Great, I'll do that.", "Sure, I'll take a closer look in a bit.", 'Nice! Keep going.']

function replyFor(text: string) {
  for (const [re, list] of isEn() ? REPLIES_EN : REPLIES) if (re.test(text)) return pick(list)
  return pick(isEn() ? FALLBACK_EN : FALLBACK)
}

/** 겹쳐서 답하지 않게: 채널(또는 스레드)마다 예약된 답 하나 */
const pending = new Map<string, number[]>()

function scheduleReply(channelId: string, parentId: string | null, userId: string, text: string, delay: number) {
  const key = `${channelId}:${parentId ?? ''}`
  for (const t of pending.get(key) ?? []) clearTimeout(t)
  const timers: number[] = []
  const typing = () => db.loggedIn && publish('typing', { channelId, parentId, userId })
  // 답이 오기 전까지 "입력 중…" 이 이어지게 (화면은 5초 지나면 지운다)
  timers.push(window.setTimeout(typing, Math.min(700, delay / 2)))
  if (delay > 3000) timers.push(window.setTimeout(typing, delay - 1500))
  timers.push(
    window.setTimeout(() => {
      pending.delete(key)
      if (!db.loggedIn || !findChannel(channelId)?.members[userId]) return
      if (parentId && !findMessage(parentId)) return
      try {
        postMessage({ channelId, userId, text, parentId })
      } catch {
        // 채널이 그사이 없어졌으면 그만둔다
      }
    }, delay),
  )
  pending.set(key, timers)
}

function onMyMessage(m: { id: string; channelId: string; userId: string; parentId: string | null; text: string; kind: string }) {
  if (m.userId !== db.meId || m.kind !== 'user') return
  const ch = findChannel(m.channelId)
  if (!ch) return
  const others = Object.keys(ch.members).filter((u) => u !== db.meId && findUser(u))
  if (ch.kind === 'dm' || ch.kind === 'group') {
    if (!others.length) return
    // 그룹에서는 접속 중인 사람이 먼저 답한다
    const who = others.find((u) => online(u)) ?? others[0]
    scheduleReply(ch.id, m.parentId, ch.kind === 'group' ? pick(others.filter((u) => online(u)).concat(who)) : who, replyFor(m.text), rand(2000, 4000))
    return
  }
  // 채널: @로 부른 동료가 스레드에 답한다
  const mentioned = [...m.text.matchAll(/<@([a-z0-9_]+)/g)].map((x) => x[1]).find((u) => u !== db.meId && findUser(u))
  if (mentioned) scheduleReply(ch.id, m.parentId ?? m.id, mentioned, replyFor(m.text), rand(3000, 5500))
}

// ───────── #일반 의 가끔 올라오는 글 ─────────
const GENERAL_LINES: [string, string][] = [
  [U.office, '3층 라운지에 간식 채워 두었습니다. 편하게 드세요 🍪'],
  [U.dev1, '검수 서버 점검 끝났습니다. 다시 접속하셔도 됩니다.'],
  [U.designer, '뉴스레터 표지 시안 두 가지 #디자인 에 올렸어요. 편하게 의견 주세요!'],
  [U.lead, '이번 주 금요일 오후 4시에 주간 회고 있습니다. 10분 전에 알림 드릴게요.'],
  [U.office, '오후 2시에 택배 도착 예정입니다. 받으실 분은 1층에서 찾아가세요 📦'],
  [U.dev2, '재택 중인데 화상회의 음질 괜찮았나요? 마이크를 바꿔 봤습니다.'],
  [U.marketer, '지난달 뉴스레터 열람률이 48% 나왔습니다. 다들 감사합니다 🎉'],
  [U.lead, '회의실 예약은 캘린더에서 해 주세요. 겹치면 먼저 잡은 분이 우선입니다.'],
]
const GENERAL_LINES_EN: [string, string][] = [
  [U.office, 'Snacks are restocked in the 3rd-floor lounge. Help yourselves 🍪'],
  [U.dev1, 'Staging server maintenance is done. You can log back in.'],
  [U.designer, 'Posted two newsletter cover options in #design. Feedback welcome!'],
  [U.lead, "Weekly retro this Friday at 4 PM. I'll send a reminder 10 minutes before."],
  [U.office, 'A delivery is arriving at 2 PM. Please pick it up on the 1st floor 📦'],
  [U.dev2, 'Working from home today. How was my audio on the video call? I switched mics.'],
  [U.marketer, "Last month's newsletter hit a 48% open rate. Thanks, everyone 🎉"],
  [U.lead, 'Please book meeting rooms in the calendar. First come, first served if they overlap.'],
]
const REACTIONS = ['👍', '🎉', '🙌', '👀', '❤️']
/** 한 번 켠 동안 올리는 글 수 (채널이 글로 덮이지 않게) */
const MAX_GENERAL = 6

function generalActivity() {
  const st = (db.ext.bots ??= { general: 0 }) as { general: number }
  const ch = findChannel(C.general)
  if (!db.loggedIn || document.hidden || !ch) return
  // 가끔은 새 글 대신 최근 글에 반응을 단다
  const recent = db.messages.filter((m) => m.channelId === ch.id && !m.deleted && !m.parentId && m.kind === 'user').slice(-4)
  if (recent.length && (Math.random() < 0.4 || st.general >= MAX_GENERAL)) {
    const who = pick([U.designer, U.dev1, U.office, U.lead].filter((u) => ch.members[u]))
    if (who) toggleReactionOnce(pick(recent).id, who, pick(REACTIONS))
    return
  }
  if (st.general >= MAX_GENERAL) return
  const lines = isEn() ? GENERAL_LINES_EN : GENERAL_LINES
  const [userId, text] = lines[st.general % lines.length]
  st.general++
  if (!ch.members[userId]) return
  publish('typing', { channelId: ch.id, parentId: null, userId })
  window.setTimeout(() => {
    if (!db.loggedIn || !findChannel(ch.id)) return
    postMessage({ channelId: ch.id, userId, text })
  }, rand(1800, 3200))
}

/** 이미 단 반응이면 그대로 둔다 (toggle 이라 다시 부르면 빠진다) */
function toggleReactionOnce(messageId: string, userId: string, emoji: string) {
  const m = findMessage(messageId)
  if (!m || m.reactions.some((r) => r.emoji === emoji && r.users.includes(userId))) return
  toggleReaction(messageId, userId, emoji)
}

// ───────── 접속 상태 ─────────
/** 들락날락하는 사람들. 나머지는 seed 의 상태 그대로 둔다 */
const FLIPPERS = [U.marketer, U.dev2, U.office, U.ceo]

function flipPresence() {
  if (!db.loggedIn || document.hidden) return
  const userId = pick(FLIPPERS)
  const u = findUser(userId)
  if (!u) return
  const on = !online(userId)
  db.online = on ? [...db.online, userId] : db.online.filter((x) => x !== userId)
  if (!on) {
    u.lastSeenAt = now()
    publish('user.updated', { id: userId, lastSeenAt: u.lastSeenAt })
  }
  publish('presence', { userId, online: on })
  save()
}

/** 돌고 있는 반복 타이머 (stopBots 가 멈춘다) */
const loops = new Set<number>()

const every = (min: number, max: number, fn: () => void) => {
  const loop = () => {
    const id = window.setTimeout(() => {
      loops.delete(id)
      try {
        fn()
      } catch (e) {
        console.error('[demo] bots', e)
      }
      if (started) loop()
    }, rand(min, max))
    loops.add(id)
  }
  loop()
}

let started = false
let offMessage: (() => void) | null = null

export function startBots() {
  if (started) return
  started = true
  offMessage = onEvent('message.new', onMyMessage)
  every(70_000, 130_000, generalActivity)
  every(45_000, 80_000, flipPresence)
}

/** 데모를 떠날 때 (휴대폰 앱): 예약된 답 · 반복 활동을 모두 멈춘다. startBots 로 다시 시작할 수 있다 */
export function stopBots() {
  if (!started) return
  started = false
  offMessage?.()
  offMessage = null
  for (const id of loops) clearTimeout(id)
  loops.clear()
  for (const ts of pending.values()) for (const t of ts) clearTimeout(t)
  pending.clear()
}

// ───────── 데모 회의 방 대본 ─────────
/** 예시 참가자 (회의에 이미 들어와 있는 사람이 있으면 그 사람들이 우선이다) */
export const MEETING_CAST = [U.lead, U.designer, U.dev1]

/** 차례로 말하는 내용. who 는 참가자 순번, ms 는 말하는 시간 */
export const MEETING_SCRIPT: { who: number; ms: number; text: string }[] = [
  { who: 0, ms: 5200, text: '다들 들어오셨네요. 그럼 시작하겠습니다.' },
  { who: 1, ms: 6400, text: '지난주에 말씀드린 시안을 두 가지로 정리했습니다. 화면으로 보여 드릴게요.' },
  { who: 2, ms: 5600, text: '개발 쪽은 첫 화면 구조를 먼저 잡아 두었습니다.' },
  { who: 0, ms: 6200, text: '좋습니다. 일정은 이번 주 금요일 수정본, 다음 주 수요일 착수로 가겠습니다.' },
  { who: 1, ms: 5200, text: '모바일 화면은 사진 비율을 조금 줄여서 다시 올리겠습니다.' },
  { who: 2, ms: 5800, text: '이미지 용량은 제가 줄여 두겠습니다. 절반 정도로 가벼워질 겁니다.' },
  { who: 0, ms: 5000, text: '혹시 다른 의견 있으신가요? 채팅으로 남겨 주셔도 됩니다.' },
  { who: 1, ms: 5400, text: '색 대비는 접근성 기준에 맞춰 한 번 더 확인하겠습니다.' },
]

/** 들어온 뒤 채팅에 올라오는 글 (afterMs: 방에 들어온 뒤 지난 시간) */
export const MEETING_CHAT: { who: number; afterMs: number; text: string }[] = [
  { who: 1, afterMs: 7000, text: '안녕하세요! 소리 잘 들리시나요?' },
  { who: 2, afterMs: 21000, text: '시안 파일은 드라이브 > 공용 > 홈페이지 개편 폴더에 있습니다.' },
  { who: 0, afterMs: 48000, text: '오늘 나온 내용은 회의록으로 정리해 두겠습니다.' },
]

const MEETING_REPLIES: [RegExp, string[]][] = [
  [/안녕|들리|보이/, ['네, 잘 들립니다!', '안녕하세요 👋 화면도 잘 보여요.']],
  [/\?|까요|나요|어때/, ['좋은 질문입니다. 회의 끝나고 스레드로 정리해 드릴게요.', '네, 그 방향으로 가도 될 것 같습니다.']],
  [/감사|고마|수고/, ['수고하셨습니다 🙌', '감사합니다!']],
]

/** 회의 채팅에서 내가 쓴 글에 대한 답 */
export function meetingReply(text: string) {
  for (const [re, list] of MEETING_REPLIES) if (re.test(text)) return pick(list)
  return pick(['네, 확인했습니다.', '좋습니다 👍', '메모해 두겠습니다.'])
}
