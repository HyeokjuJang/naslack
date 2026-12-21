/** 채널 6개 + DM 3개 + 그룹 DM 1개. 메시지는 seed/messages.ts 가 넣는다 */
import type { DbChannel, DbMember, DemoDb } from '../types'
import { DAY, ago } from '../util'
import { U } from './users'

/** 채널 id */
export const C = {
  notice: 'c_demo_notice',
  general: 'c_demo_general',
  design: 'c_demo_design',
  dev: 'c_demo_dev',
  lunch: 'c_demo_lunch',
  office: 'c_demo_office',
  dmLead: 'd_demo_junho',
  dmDesigner: 'd_demo_minji',
  dmDev: 'd_demo_woojin',
  groupDesign: 'd_demo_design3',
} as const

/** 내 사이드바 섹션 id (seed/misc.ts 가 섹션을 만든다) */
export const SECTION_PROJECT = 'sec_demo_project'

const ALL = Object.values(U)

export function seedChannels(db: DemoDb) {
  const member = (o: Partial<DbMember> = {}): DbMember => ({
    role: 'member',
    joinedAt: ago(120 * DAY),
    lastReadAt: Date.now(),
    muted: false,
    starred: false,
    sectionId: null,
    notifyLevel: null,
    ...o,
  })
  const mk = (
    id: string,
    kind: DbChannel['kind'],
    name: string | null,
    memberIds: string[],
    o: Partial<DbChannel> & { mine?: Partial<DbMember> } = {},
  ): DbChannel => {
    const { mine, ...rest } = o
    const createdBy = rest.createdBy ?? (kind === 'dm' || kind === 'group' ? [...memberIds].sort()[0] : U.ceo)
    const members: Record<string, DbMember> = {}
    for (const u of memberIds) members[u] = member({ role: u === createdBy && kind !== 'dm' && kind !== 'group' ? 'admin' : 'member', ...(u === U.me ? mine : {}) })
    return {
      id,
      name,
      kind,
      topic: null,
      description: null,
      createdBy,
      createdAt: ago(300 * DAY),
      archived: false,
      lastMessageAt: null,
      posting: 'everyone',
      retentionDays: null,
      dmKey: kind === 'dm' || kind === 'group' ? [...memberIds].sort().join(',') : null,
      members,
      ...rest,
    }
  }

  db.channels = [
    mk(C.notice, 'public', '공지', ALL, { topic: '전사 공지 (관리자만 글쓰기)', description: '회사 전체에 알리는 내용을 올립니다.', posting: 'admins_threads', mine: { starred: true } }),
    mk(C.general, 'public', '일반', ALL, { topic: '업무 이야기와 가벼운 대화', description: '누구나 자유롭게 이야기하는 채널입니다.' }),
    mk(C.design, 'public', '디자인', [U.me, U.lead, U.designer, U.dev1, U.marketer], {
      topic: '시안 공유 · 피드백',
      description: '디자인 시안과 피드백을 나눕니다.',
      createdBy: U.lead,
      mine: { sectionId: SECTION_PROJECT, notifyLevel: 'all' },
    }),
    // 참여하지 않은 공개 채널: "채널 찾아보기" 에서 들어가 볼 수 있다
    mk(C.dev, 'public', '개발', [U.dev1, U.dev2, U.lead], { topic: '배포 · 버그 · 코드 리뷰', description: '개발팀 채널입니다. 누구나 참여할 수 있습니다.', createdBy: U.dev1 }),
    mk(C.lunch, 'public', '점심', [U.me, U.lead, U.designer, U.dev1, U.dev2, U.marketer, U.office], { topic: '오늘 뭐 먹지', createdBy: U.marketer, mine: { muted: true } }),
    mk(C.office, 'private', '경영지원', [U.me, U.ceo, U.office, U.lead], { topic: '휴가 · 비용 · 장비 문의', description: '경영지원팀에 문의하는 비공개 채널입니다.', createdBy: U.office }),
    mk(C.dmLead, 'dm', null, [U.me, U.lead]),
    mk(C.dmDesigner, 'dm', null, [U.me, U.designer]),
    mk(C.dmDev, 'dm', null, [U.me, U.dev1]),
    mk(C.groupDesign, 'group', null, [U.me, U.lead, U.designer]),
  ]
}
