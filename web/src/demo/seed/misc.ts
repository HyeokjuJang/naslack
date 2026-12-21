/** 알림 · 사이드바 섹션 · 사용자 그룹 · 커스텀 이모지 · 예약 메시지 · 리마인더 · 알림 설정 */
import type { DemoDb } from '../types'
import { emojiSvg } from '../assets/assets'
import { DAY, HOUR, MIN, ago, at, past } from '../util'
import { C, SECTION_PROJECT } from './channels'
import { M } from './messages'
import { U } from './users'

export function seedMisc(db: DemoDb) {
  db.sections = [{ id: SECTION_PROJECT, name: '진행 중인 프로젝트', position: 0 }]

  db.groups = [
    { id: 'g_demo_design', handle: '디자인팀', name: '디자인팀', description: '디자인팀 전체', createdBy: U.lead, createdAt: ago(200 * DAY), memberIds: [U.lead, U.designer, U.me] },
    { id: 'g_demo_dev', handle: '개발팀', name: '개발팀', description: '프런트엔드 · 백엔드', createdBy: U.dev1, createdAt: ago(200 * DAY), memberIds: [U.dev1, U.dev2] },
    { id: 'g_demo_leads', handle: 'leads', name: '팀장 모임', description: null, createdBy: U.ceo, createdAt: ago(150 * DAY), memberIds: [U.ceo, U.lead, U.dev1] },
  ]

  db.emoji = [
    { name: '한빛', url: emojiSvg('한', '#1f1a3d'), createdBy: U.designer, createdAt: ago(90 * DAY) },
    { name: '수고', url: emojiSvg('수고', '#16a34a'), createdBy: U.marketer, createdAt: ago(60 * DAY) },
    { name: '확인', url: emojiSvg('확인', '#4f46e5'), createdBy: U.lead, createdAt: ago(45 * DAY) },
    { name: 'lgtm', url: emojiSvg('OK', '#0ea5e9'), createdBy: U.dev1, createdAt: ago(30 * DAY) },
  ]

  db.notifications = [
    {
      id: 'n_demo_0001',
      kind: 'mention',
      title: '이준호 · #디자인',
      body: '@김리뷰 님, 고객사 공유 자료에 온보딩 시안 최신본을 넣어도 될까요?',
      link: `/c/${C.design}?m=${M.mentionMe}`,
      read_at: null,
      created_at: ago(95 * MIN),
    },
    {
      id: 'n_demo_0002',
      kind: 'dm',
      title: '최민지 · DM',
      body: '고친 일러스트 올렸어요. 시간 될 때 한번 봐 주세요 🙂',
      link: `/c/${C.dmDesigner}?m=${M.dmUnread}`,
      read_at: null,
      created_at: ago(25 * MIN),
    },
    {
      id: 'n_demo_0003',
      kind: 'thread',
      title: '정우진 · #디자인',
      body: '애니메이션은 300ms 안쪽이면 구현에 문제없습니다.',
      link: `/c/${C.design}?thread=${M.designDraft}`,
      read_at: past(5, 10, 0),
      created_at: past(5, 9, 40),
    },
    {
      id: 'n_demo_0004',
      kind: 'mention',
      title: '이준호 · #일반',
      body: '@김리뷰 님이 잡은 내비게이션 구조가 특히 반응이 좋았습니다.',
      link: `/c/${C.general}`,
      read_at: past(11, 10, 12),
      created_at: past(11, 10, 10),
    },
    {
      id: 'n_demo_0005',
      kind: 'mention',
      title: '박서연 · #공지',
      body: '이번 달 전사 회의는 다음 주 금요일 오후 4시, 3층 라운지에서 합니다.',
      link: `/c/${C.notice}?m=${M.noticeAllHands}`,
      read_at: past(13, 10, 30),
      created_at: past(13, 10, 0),
    },
  ]

  db.scheduled = [
    {
      id: 'sch_demo_0001',
      channelId: C.design,
      parentId: null,
      text: '내일 오전 10시 내부 리뷰 잊지 마세요. 화면 공유 준비 부탁드립니다.',
      fileIds: [],
      sendAt: at(-1, 9, 0),
      createdAt: ago(3 * HOUR),
      sentAt: null,
      sentMessageId: null,
      error: null,
    },
  ]

  const guide = db.messages.find((m) => m.id === M.brandGuide)
  db.reminders = [
    {
      id: 'rem_demo_0001',
      text: '브랜드 가이드에 의견 남기기',
      messageId: M.brandGuide,
      message: guide ? { id: guide.id, channelId: guide.channelId, userId: guide.userId, text: guide.text, parentId: guide.parentId } : null,
      remindAt: at(-1, 14, 0),
      createdAt: ago(2 * DAY),
      firedAt: null,
      doneAt: null,
    },
  ]

  db.push = {
    prefs: {
      categories: { messages: true, meetings: true, work: true, system: true },
      preview: true,
      skipWhenActive: true,
      quiet: { enabled: false, start: '22:00', end: '08:00', weekends: false },
      snoozeUntil: null,
    },
    devices: [],
  }
  db.apiKeys = []
}
