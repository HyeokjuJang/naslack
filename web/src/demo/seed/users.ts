/** 데모 워크스페이스의 사람들: 나(김리뷰) + 동료 7명 */
import type { User } from '../../lib/types'
import type { DemoDb } from '../types'
import { DAY, HOUR, MIN, ago } from '../util'

/** 사람 id. 다른 seed 와 routes 가 이 이름으로 가리킨다 */
export const U = {
  me: 'u_demo_review',
  ceo: 'u_demo_seoyeon',
  lead: 'u_demo_junho',
  designer: 'u_demo_minji',
  dev1: 'u_demo_woojin',
  dev2: 'u_demo_sohee',
  marketer: 'u_demo_taeyang',
  office: 'u_demo_jia',
} as const

/** 아바타 파일 id (urls.ts 가 사람 그림을 그려 준다) */
export const avatarFileId = (userId: string) => `f_avatar_${userId.slice(2)}`

export function seedUsers(db: DemoDb) {
  const mk = (id: string, handle: string, name: string, o: Partial<User>): User => ({
    id,
    handle,
    name,
    email: `${handle}@hanbit.example`,
    role: 'member',
    title: null,
    department: null,
    phone: null,
    avatarColor: '#6366f1',
    avatarFileId: avatarFileId(id),
    statusEmoji: null,
    statusText: null,
    statusExpiresAt: null,
    timezone: 'Asia/Seoul',
    active: true,
    managerId: U.lead,
    online: false,
    lastSeenAt: ago(3 * HOUR),
    createdAt: ago(400 * DAY),
    ...o,
  })

  db.meId = U.me
  db.users = [
    mk(U.me, 'review', '김리뷰', {
      email: 'review@naslack.app',
      title: 'UX 디자이너',
      department: '디자인팀',
      phone: '010-0000-0000',
      avatarColor: '#4f46e5',
      // 내 아바타는 비워 둔다 (프로필에서 직접 올려 볼 수 있게)
      avatarFileId: null,
      createdAt: ago(120 * DAY),
      lastSeenAt: ago(MIN),
    }),
    mk(U.ceo, 'seoyeon', '박서연', { role: 'owner', title: '대표', department: '경영', avatarColor: '#ec4899', managerId: null, statusEmoji: '✈️', statusText: '부산 출장 중' }),
    mk(U.lead, 'junho', '이준호', { role: 'admin', title: '디자인팀장', department: '디자인팀', avatarColor: '#0ea5e9', managerId: U.ceo }),
    mk(U.designer, 'minji', '최민지', { title: '브랜드 디자이너', department: '디자인팀', avatarColor: '#f97316', statusEmoji: '🎧', statusText: '집중 근무' }),
    mk(U.dev1, 'woojin', '정우진', { title: '프런트엔드 개발자', department: '개발팀', avatarColor: '#22c55e', managerId: U.ceo }),
    mk(U.dev2, 'sohee', '한소희', { title: '백엔드 개발자', department: '개발팀', avatarColor: '#14b8a6', managerId: U.dev1, statusEmoji: '🏠', statusText: '재택근무' }),
    mk(U.marketer, 'taeyang', '오태양', { title: '마케터', department: '마케팅팀', avatarColor: '#eab308', managerId: U.ceo, lastSeenAt: ago(26 * HOUR) }),
    mk(U.office, 'jia', '윤지아', { title: '경영지원 매니저', department: '경영지원', avatarColor: '#a855f7', managerId: U.ceo }),
  ]
  db.online = [U.me, U.lead, U.designer, U.dev1, U.office]
}
