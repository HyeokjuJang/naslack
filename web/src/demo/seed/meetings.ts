/**
 * 회의: 진행 중 1 · 예정 1 · 끝난 회의 3 (회의록 · 전사본, 하나는 녹화 포함)
 * 사람 · 채널 id 는 ./users (U), ./channels (C) 에 있고, 시간은 ../util 의 at · past · ago 로 지금 기준으로 만든다.
 * 녹화 영상은 드라이브 seed 가 넣어 둔 영상의 내용을 같이 쓴다 (없으면 녹화 없이 회의록 · 전사본만 보인다).
 */
import type { Meeting } from '../../lib/types'
import { textDataUrl } from '../assets/assets'
import type { DbMessage, DemoDb } from '../types'
import { makeFile } from '../upload'
import { DAY, MIN, ago, at, past } from '../util'
import { C } from './channels'
import { U } from './users'

/** 회의 id. routes/meetings.ts · DemoMeetingRoom.tsx 가 이 이름으로 가리킨다 */
export const MT = {
  live: 'mt_demo_weekly_sync',
  scheduled: 'mt_demo_kickoff',
  review: 'mt_demo_site_review',
  retro: 'mt_demo_marketing_retro',
  onboarding: 'mt_demo_onboarding',
} as const

/** 예정 회의에 미리 만들어 둔 외부 참가 링크 */
export const DEMO_LINK_TOKEN = 'demoGuestLink2024a'

type Line = [start: number, end: number, userId: string, text: string]

const NAMES: Record<string, string> = {
  [U.me]: '김리뷰',
  [U.ceo]: '박서연',
  [U.lead]: '이준호',
  [U.designer]: '최민지',
  [U.dev1]: '정우진',
  [U.dev2]: '한소희',
  [U.marketer]: '오태양',
  [U.office]: '윤지아',
}

const transcript = (lines: Line[]) => lines.map(([start, end, userId, text]) => ({ start, end, userId, name: NAMES[userId] ?? '참가자', text }))

const REVIEW_LINES: Line[] = [
  [4, 15, U.lead, '다들 들어오셨죠? 오늘은 홈페이지 개편 시안 두 가지를 보고 방향을 정하겠습니다.'],
  [17, 34, U.designer, '네, A안은 사진을 크게 쓰는 구성이고 B안은 글과 숫자를 앞세운 구성입니다. 화면 공유하겠습니다.'],
  [38, 58, U.me, 'A안은 첫 화면에서 우리가 어떤 일을 하는지 바로 보여서 좋습니다. 다만 모바일에서 사진이 너무 길게 잡힙니다.'],
  [61, 79, U.dev1, '모바일은 사진 비율을 4대 3으로 자르면 됩니다. 이미지 용량은 webp 로 바꾸면 절반 정도로 줄어듭니다.'],
  [83, 101, U.designer, 'B안은 포트폴리오 숫자가 눈에 잘 들어오는데, 처음 오는 분에게는 조금 딱딱하다는 의견이 있었습니다.'],
  [104, 121, U.lead, '그러면 A안을 기본으로 하고, B안의 숫자 영역을 두 번째 화면으로 가져오는 건 어떨까요?'],
  [124, 139, U.me, '좋습니다. 숫자 영역은 세 개만 남기고, 나머지는 포트폴리오 페이지로 옮기겠습니다.'],
  [142, 160, U.dev1, '문의 양식은 지금 항목이 아홉 개인데 다섯 개로 줄이면 좋겠습니다. 끝까지 쓰는 분이 절반이 안 됩니다.'],
  [163, 178, U.designer, '동의합니다. 회사 규모와 예산 항목은 선택으로 돌리겠습니다.'],
  [182, 201, U.lead, '일정은 이번 주 금요일까지 A안 수정본, 다음 주 수요일에 개발 착수로 잡겠습니다.'],
  [204, 219, U.dev1, '수요일 착수면 그 다음 주 금요일에 검수 서버에 올릴 수 있습니다.'],
  [222, 236, U.me, '접근성 점검은 제가 맡겠습니다. 색 대비와 키보드 이동부터 보겠습니다.'],
  [239, 252, U.lead, '좋습니다. 오늘 결정한 내용은 회의록으로 남기겠습니다. 수고하셨습니다.'],
]

const REVIEW_MINUTES = `# 홈페이지 개편 리뷰

## 요약
A안(사진 중심)을 기본으로 정하고, B안의 숫자 영역을 두 번째 화면으로 가져오기로 했습니다.

## 결정한 것
- 첫 화면은 **A안**으로 간다. 모바일에서는 사진을 4:3 으로 자른다.
- 숫자 영역은 3개만 남기고 나머지는 포트폴리오 페이지로 옮긴다.
- 문의 양식 항목을 9개에서 5개로 줄인다. 회사 규모 · 예산은 선택 항목으로 바꾼다.
- 이미지는 webp 로 바꿔 용량을 줄인다.

## 할 일
- [ ] 최민지: A안 수정본 (이번 주 금요일까지)
- [ ] 김리뷰: 숫자 영역 정리, 접근성 점검 (색 대비 · 키보드 이동)
- [ ] 정우진: 다음 주 수요일 개발 착수, 그 다음 주 금요일 검수 서버 반영

## 아직 열린 질문
- 포트폴리오 페이지의 분류 기준 (업종별 / 연도별)
`

const RETRO_LINES: Line[] = [
  [3, 16, U.marketer, '3분기 마케팅 결과부터 말씀드리겠습니다. 뉴스레터 구독자가 1,200명에서 1,850명으로 늘었습니다.'],
  [19, 33, U.ceo, '많이 늘었네요. 어떤 글이 가장 반응이 좋았나요?'],
  [36, 54, U.marketer, '작업 과정을 그대로 보여 준 글이 열람률이 가장 높았습니다. 완성본만 올린 글의 두 배 정도입니다.'],
  [57, 72, U.designer, '과정 글은 준비 시간이 오래 걸려서, 작업 중에 화면을 조금씩 남겨 두면 좋겠습니다.'],
  [75, 92, U.me, '프로젝트 채널에 올라오는 중간 시안을 모아 두면 글감으로 쓸 수 있을 것 같습니다.'],
  [95, 110, U.marketer, '좋습니다. 반대로 광고는 비용에 비해 문의가 적어서 4분기에는 절반으로 줄이려고 합니다.'],
  [113, 127, U.ceo, '줄인 예산은 사례 영상 한 편에 쓰는 걸로 하죠. 고객사 동의부터 받아 주세요.'],
  [130, 141, U.marketer, '네, 다음 주까지 두 곳에 요청하겠습니다.'],
]

const RETRO_MINUTES = `# 3분기 마케팅 회고

## 요약
뉴스레터 구독자가 1,200명에서 1,850명으로 늘었습니다. 작업 과정을 보여 주는 글의 반응이 가장 좋았습니다.

## 결정한 것
- 4분기 광고 예산을 절반으로 줄이고, 줄인 만큼 **사례 영상 한 편**을 만든다.
- 프로젝트 채널의 중간 시안을 모아 뉴스레터 글감으로 쓴다.

## 할 일
- [ ] 오태양: 고객사 두 곳에 사례 영상 동의 요청 (다음 주)
- [ ] 최민지 · 김리뷰: 작업 중 화면을 주 1회 이상 남기기
`

const ONBOARD_LINES: Line[] = [
  [5, 19, U.office, '다음 달에 디자이너 한 분이 입사합니다. 첫 주 일정을 정리해 보려고 합니다.'],
  [22, 37, U.lead, '첫날은 장비 받고 계정 만드는 데 오전을 쓰고, 오후에는 팀 소개를 하면 좋겠습니다.'],
  [40, 55, U.me, '제가 처음 왔을 때는 진행 중인 프로젝트 자료를 찾기 어려웠습니다. 읽을 자료 목록이 있으면 좋겠습니다.'],
  [58, 72, U.office, '좋은 의견입니다. 드라이브에 온보딩 폴더를 만들고 목록을 넣어 두겠습니다.'],
  [75, 88, U.lead, '첫 주 과제는 작은 배너 작업 하나로 하고, 김리뷰 님이 옆에서 도와주시면 좋겠습니다.'],
  [91, 99, U.me, '네, 제가 맡겠습니다.'],
]

const ONBOARD_MINUTES = `# 신규 입사자 온보딩 준비

## 요약
다음 달 입사하는 디자이너의 첫 주 일정을 정했습니다.

## 결정한 것
- 첫날 오전: 장비 · 계정, 오후: 팀 소개
- 드라이브에 **온보딩 폴더**를 만들고 읽을 자료 목록을 넣는다.
- 첫 주 과제는 작은 배너 작업 하나. 김리뷰 님이 함께한다.

## 할 일
- [ ] 윤지아: 온보딩 폴더와 자료 목록
- [ ] 이준호: 첫 주 과제 정하기
- [ ] 김리뷰: 첫 주 동안 함께 작업
`

const NO_PURGE = { video: null, audio: null, all: null }

export function seedMeetings(db: DemoDb) {
  const mk = (id: string, o: Partial<Meeting> & Pick<Meeting, 'title' | 'hostId' | 'status'>): Meeting => ({
    id,
    channelId: null,
    messageId: null,
    recordMode: 'minutes',
    scheduledAt: null,
    startedAt: null,
    endedAt: null,
    transcript: [],
    minutes: null,
    recordingFileId: null,
    audioFileId: null,
    participants: [],
    error: null,
    processLog: null,
    createdAt: o.startedAt ?? o.scheduledAt ?? ago(DAY),
    keepForever: false,
    mediaPurgedAt: null,
    purgeAt: NO_PURGE,
    ...o,
  })
  const people = (ids: string[], joinedAt: number, leftAt: number | null) => ids.map((userId, i) => ({ userId, joinedAt: joinedAt + i * 20_000, leftAt }))

  // ── 진행 중: #디자인 에서 열린 주간 회의 ──
  const liveStart = ago(18 * MIN)
  const card: DbMessage = {
    id: 'm_demo_meeting_live',
    channelId: C.design,
    userId: U.lead,
    parentId: null,
    text: '🎥 회의를 시작합니다: *주간 디자인 싱크*',
    kind: 'user',
    meta: { meetingId: MT.live, card: 'meeting' },
    fileIds: [],
    createdAt: liveStart,
    editedAt: null,
    deleted: false,
    replyCount: 0,
    lastReplyAt: null,
    replyUsers: [],
    alsoChannel: false,
    pinned: false,
    reactions: [],
  }
  const design = db.channels.find((c) => c.id === C.design)
  if (design) {
    db.messages.push(card)
    design.lastMessageAt = Math.max(design.lastMessageAt ?? 0, liveStart)
  }

  // ── 끝난 회의 1: 녹화 · 전사본 · 회의록 ──
  const reviewStart = past(1, 15, 0)
  const reviewEnd = Math.min(reviewStart + 42 * MIN, Date.now() - MIN)
  // 드라이브 seed 가 이 회의의 녹화를 이미 넣어 두었으면 그것을 쓰고, 아니면 다른 영상의 내용을 빌려 온다
  let recording = db.files.find((f) => f.space === 'meeting' && f.spaceId === MT.review && f.kind === 'video')
  if (!recording) {
    const src = db.files.find((f) => f.kind === 'video' && !f.isDir && db.fileSrc[f.id])
    if (src) {
      recording = makeFile(`meetings/${MT.review}/홈페이지 개편 리뷰.mp4`, {
        ownerId: U.me,
        size: src.size,
        media: { ...src.media, direct: true, hls: false },
        createdAt: reviewEnd,
      })
      db.files.push(recording)
      db.fileSrc[recording.id] = db.fileSrc[src.id]
      for (const k of ['thumb', 'poster'] as const) {
        const v = db.fileSrc[`${src.id}#${k}`]
        if (v) db.fileSrc[`${recording.id}#${k}`] = v
      }
    }
  }
  if (!db.files.some((f) => f.space === 'meeting' && f.spaceId === MT.review && f.name === '회의록.md')) {
    const md = makeFile(`meetings/${MT.review}/회의록.md`, { ownerId: U.me, size: new Blob([REVIEW_MINUTES]).size, createdAt: reviewEnd })
    db.files.push(md)
    db.fileSrc[md.id] = textDataUrl(REVIEW_MINUTES, 'text/markdown')
  }

  const retroStart = past(4, 11, 0)
  const onboardStart = past(8, 16, 30)

  db.meetings = [
    mk(MT.live, {
      title: '주간 디자인 싱크',
      hostId: U.lead,
      status: 'live',
      channelId: C.design,
      messageId: design ? card.id : null,
      startedAt: liveStart,
      participants: people([U.lead, U.designer, U.dev1], liveStart, null),
    }),
    mk(MT.scheduled, {
      title: '브랜드 리뉴얼 킥오프',
      hostId: U.me,
      status: 'scheduled',
      recordMode: 'video',
      scheduledAt: at(-1, 14, 0),
      createdAt: ago(5 * 60 * MIN),
    }),
    mk(MT.review, {
      title: '홈페이지 개편 리뷰',
      hostId: U.me,
      status: 'ended',
      recordMode: recording ? 'video' : 'minutes',
      startedAt: reviewStart,
      endedAt: reviewEnd,
      transcript: transcript(REVIEW_LINES),
      minutes: REVIEW_MINUTES,
      recordingFileId: recording?.id ?? null,
      participants: people([U.me, U.lead, U.designer, U.dev1], reviewStart, reviewEnd),
      processLog: recording ? '녹화 합성 완료\n화자 4명 전사 완료 (13문장)\n회의록 요약 완료' : '화자 4명 전사 완료 (13문장)\n회의록 요약 완료',
    }),
    mk(MT.retro, {
      title: '3분기 마케팅 회고',
      hostId: U.marketer,
      status: 'ended',
      startedAt: retroStart,
      endedAt: retroStart + 31 * MIN,
      transcript: transcript(RETRO_LINES),
      minutes: RETRO_MINUTES,
      participants: people([U.marketer, U.ceo, U.designer, U.me], retroStart, retroStart + 31 * MIN),
    }),
    mk(MT.onboarding, {
      title: '신규 입사자 온보딩 준비',
      hostId: U.office,
      status: 'ended',
      startedAt: onboardStart,
      endedAt: onboardStart + 24 * MIN,
      transcript: transcript(ONBOARD_LINES),
      minutes: ONBOARD_MINUTES,
      keepForever: true,
      participants: people([U.office, U.lead, U.me], onboardStart, onboardStart + 24 * MIN),
    }),
  ]

  // "다시 요약" 이 돌려줄 원래 회의록 (routes/meetings.ts)
  db.ext.meetingMinutes = { [MT.review]: REVIEW_MINUTES, [MT.retro]: RETRO_MINUTES, [MT.onboarding]: ONBOARD_MINUTES }

  // url 은 응답할 때 붙인다 (routes/meetings.ts)
  db.meetingLinks = [
    {
      token: DEMO_LINK_TOKEN,
      path: `/join/${DEMO_LINK_TOKEN}`,
      url: '',
      meetingId: MT.scheduled,
      createdBy: U.me,
      createdAt: ago(4 * 60 * MIN),
      expiresAt: Date.now() + 7 * DAY,
      revokedAt: null,
      requireApproval: true,
      uses: 0,
      lastUsedAt: null,
      active: true,
    },
  ]
}
