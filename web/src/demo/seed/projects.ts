/**
 * 프로젝트 2개 · 작업 21개 · 댓글.
 * counts · canManage · isMember · commentCount 처럼 서버가 그때그때 세는 값은 routes/projects.ts 가 다시 채운다.
 */
import type { Priority, Project, Task, TaskStatus } from '../../pages/projects/types'
import type { DemoDb } from '../types'
import { DAY, ago, dateStr, past } from '../util'
import { C } from './channels'
import { U } from './users'

/** 프로젝트 id */
export const P = {
  onboarding: 'p_demo_onboarding',
  brand: 'p_demo_brand',
} as const

export function seedProjects(db: DemoDb) {
  const project = (id: string, key: string, name: string, o: Partial<Project> & { members: Project['members'] }): Project => ({
    id,
    key,
    name,
    description: null,
    color: '#0ea5e9',
    channelId: null,
    ownerId: o.members[0].userId,
    private: false,
    createdAt: ago(40 * DAY),
    archived: false,
    memberIds: o.members.map((m) => m.userId),
    counts: { todo: 0, doing: 0, review: 0, done: 0, total: 0, overdue: 0 },
    ...o,
  })

  db.projects = [
    project(P.onboarding, 'ONB', '모바일 앱 온보딩 개편', {
      description: '처음 설치한 사람이 세 화면 안에 핵심 기능을 써 보게 만드는 것이 목표입니다. 12월 둘째 주 출시.',
      color: '#6366f1',
      channelId: C.design,
      members: [
        { userId: U.lead, role: 'admin' },
        { userId: U.me, role: 'admin' },
        { userId: U.designer, role: 'member' },
        { userId: U.dev1, role: 'member' },
        { userId: U.dev2, role: 'member' },
      ],
      createdAt: ago(35 * DAY),
    }),
    project(P.brand, 'BR', '브랜드 리뉴얼', {
      description: '로고 · 색 · 글꼴을 새로 정하고 명함, 소개서, 누리집에 차례로 적용합니다.',
      color: '#f97316',
      members: [
        { userId: U.designer, role: 'admin' },
        { userId: U.lead, role: 'admin' },
        { userId: U.me, role: 'member' },
        { userId: U.marketer, role: 'member' },
        { userId: U.office, role: 'member' },
      ],
      createdAt: ago(60 * DAY),
    }),
  ]

  /** 오늘에서 d 일 뒤의 날짜 (음수면 지난 날) */
  const due = (d: number) => dateStr(-d)
  const seq: Record<string, number> = {}
  const pos: Record<string, number> = {}
  db.tasks = []
  db.taskComments = {}

  const task = (
    projectId: string,
    status: TaskStatus,
    title: string,
    assigneeId: string | null,
    o: Partial<Task> & { priority?: Priority; daysAgo?: number; comments?: [userId: string, text: string, hoursAgo: number][] } = {},
  ) => {
    const { daysAgo = 10, comments = [], ...rest } = o
    const p = db.projects.find((x) => x.id === projectId)!
    const number = (seq[projectId] = (seq[projectId] ?? 0) + 1)
    const col = `${projectId}:${status}`
    const createdAt = past(daysAgo, 10, number)
    const t: Task = {
      id: `t_demo_${p.key.toLowerCase()}${String(number).padStart(2, '0')}`,
      projectId,
      number,
      key: `${p.key}-${number}`,
      title,
      description: null,
      status,
      priority: 'medium',
      assigneeId,
      reporterId: U.lead,
      startDate: null,
      dueDate: null,
      position: (pos[col] = (pos[col] ?? 0) + 1024),
      labels: [],
      meetingId: null,
      createdAt,
      updatedAt: createdAt,
      completedAt: status === 'done' ? past(Math.max(0, daysAgo - 4), 17, 30) : null,
      commentCount: comments.length,
      ...rest,
    }
    db.tasks.push(t)
    if (comments.length) {
      db.taskComments[t.id] = comments.map(([userId, text, hoursAgo], i) => ({ id: `tc_demo_${t.id.slice(7)}_${i + 1}`, userId, text, createdAt: ago(hoursAgo * 3600_000) }))
      t.updatedAt = Math.max(...db.taskComments[t.id].map((c) => c.createdAt))
    }
    return t
  }

  // ───── 모바일 앱 온보딩 개편 (ONB) ─────
  const O = P.onboarding
  task(O, 'done', '기존 온보딩 이탈 구간 분석', U.me, {
    priority: 'high',
    daysAgo: 30,
    reporterId: U.lead,
    labels: ['리서치'],
    description: '설치 뒤 첫 실행에서 어디서 가장 많이 나가는지 지난 석 달 기록으로 확인한다.\n\n- 두 번째 화면(알림 허용)에서 38% 이탈\n- 회원가입 화면에서 21% 이탈',
    comments: [
      [U.lead, '알림 허용을 맨 뒤로 미루는 쪽으로 가죠. 정리 고맙습니다.', 28 * 24],
      [U.me, '네, 시안에 반영하겠습니다.', 28 * 24 - 1],
    ],
  })
  task(O, 'done', '경쟁 앱 온보딩 조사 (5개)', U.designer, { daysAgo: 28, labels: ['리서치'] })
  task(O, 'done', '새 온보딩 흐름 와이어프레임', U.me, { priority: 'high', daysAgo: 22, reporterId: U.me, labels: ['디자인'] })
  task(O, 'review', '온보딩 시안 2차 (세 화면)', U.me, {
    priority: 'high',
    daysAgo: 9,
    reporterId: U.lead,
    startDate: due(-6),
    dueDate: due(1),
    labels: ['디자인'],
    description: '1차 리뷰 의견을 반영한 시안.\n\n- 첫 화면 문구를 한 줄로\n- "건너뛰기" 는 오른쪽 위로\n- 마지막 화면에서 바로 첫 프로젝트 만들기',
    comments: [
      [U.lead, '첫 화면 문구가 훨씬 읽기 편해졌네요. 건너뛰기 위치만 한 번 더 봅시다.', 26],
      [U.dev1, '화면 전환은 300ms 안쪽이면 구현에 문제없습니다.', 22],
      [U.me, '건너뛰기를 오른쪽 위로 옮긴 판을 #디자인 에 올렸습니다.', 3],
    ],
  })
  task(O, 'review', '온보딩 문구 검수', U.marketer, { daysAgo: 6, dueDate: due(2), labels: ['문구'], comments: [[U.marketer, '"시작하기" 와 "계속" 이 섞여 있어요. 하나로 맞추면 좋겠습니다.', 20]] })
  task(O, 'doing', '일러스트 세 장 그리기', U.designer, { priority: 'medium', daysAgo: 7, startDate: due(-4), dueDate: due(3), labels: ['디자인', '일러스트'] })
  task(O, 'doing', '온보딩 화면 구현 (iOS · Android)', U.dev1, {
    priority: 'high',
    daysAgo: 5,
    startDate: due(-3),
    dueDate: due(6),
    labels: ['개발'],
    comments: [[U.dev1, '첫 화면은 붙였습니다. 나머지는 시안이 확정되면 이어서 하겠습니다.', 30]],
  })
  task(O, 'doing', '사용성 테스트 대본 쓰기', U.me, { daysAgo: 4, reporterId: U.me, dueDate: due(2), labels: ['리서치'], description: '참가자 다섯 명, 한 명당 20분. 과제 세 개와 마무리 질문.' })
  task(O, 'todo', '알림 허용 요청 시점 바꾸기', U.dev2, { priority: 'high', daysAgo: 4, dueDate: due(7), labels: ['개발'] })
  task(O, 'todo', '사용성 테스트 참가자 모으기', U.me, { priority: 'urgent', daysAgo: 6, reporterId: U.lead, dueDate: due(-1), labels: ['리서치'], description: '기존 고객 가운데 가입 한 달 안쪽인 분들로 다섯 명.' })
  task(O, 'todo', '온보딩 완료율 측정 이벤트 넣기', U.dev2, { daysAgo: 3, dueDate: due(8), labels: ['개발', '분석'] })
  task(O, 'todo', '접근성 점검 (글자 크기 · 대비)', null, { priority: 'low', daysAgo: 2, labels: ['디자인'] })

  // ───── 브랜드 리뉴얼 (BR) ─────
  const B = P.brand
  task(B, 'done', '브랜드 핵심 낱말 정하기', U.lead, { daysAgo: 50, reporterId: U.ceo, labels: ['전략'] })
  task(B, 'done', '로고 시안 세 가지', U.designer, {
    priority: 'high',
    daysAgo: 40,
    reporterId: U.lead,
    labels: ['로고'],
    comments: [
      [U.ceo, 'B안이 가장 한빛답습니다. B안으로 다듬어 주세요.', 30 * 24],
      [U.designer, '네! 굵기 두 가지로 다시 올리겠습니다.', 30 * 24 - 2],
    ],
  })
  task(B, 'done', '색 팔레트 확정', U.designer, { daysAgo: 25, reporterId: U.lead, labels: ['색'] })
  task(B, 'review', '브랜드 가이드 v2 문서', U.designer, {
    priority: 'high',
    daysAgo: 8,
    reporterId: U.lead,
    dueDate: due(1),
    labels: ['가이드'],
    comments: [[U.me, '아이콘 여백 규칙에 예시 그림이 하나 더 있으면 좋겠어요.', 18]],
  })
  task(B, 'doing', '명함 · 봉투 디자인', U.me, { daysAgo: 6, reporterId: U.designer, startDate: due(-2), dueDate: due(5), labels: ['인쇄물'], description: '새 로고와 색으로 명함 앞뒤, 대봉투, 소봉투.' })
  task(B, 'doing', '회사 소개서 새 판 짜기', U.marketer, { daysAgo: 5, reporterId: U.lead, dueDate: due(9), labels: ['소개서'] })
  task(B, 'todo', '누리집 첫 화면 시안', U.me, { priority: 'high', daysAgo: 3, reporterId: U.lead, dueDate: due(10), labels: ['웹'] })
  task(B, 'todo', '명함 인쇄 견적 받기', U.office, { priority: 'low', daysAgo: 3, reporterId: U.designer, dueDate: due(12), labels: ['인쇄물'] })
  task(B, 'todo', 'SNS 프로필 그림 바꾸기', U.marketer, { daysAgo: 2, reporterId: U.designer, labels: ['SNS'] })

  // 다음 작업 번호 (서버의 projects.task_seq)
  db.ext.projects = { seq }
}
