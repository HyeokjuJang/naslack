/** 내 목표 · 보드 2개. 연간 → 월간 → 주간 → 하루 로 이어지고, 하루 목표 하나는 매일 반복 · #디자인 스레드에 연결된다 */
import { occursOn, type Goal } from '../../pages/goals/model'
import type { DemoDb } from '../types'
import { dateStr } from '../util'
import { C } from './channels'
import { M } from './messages'
import { U } from './users'

/** 보드 id */
export const GB = {
  work: 'board_demo_work',
  growth: 'board_demo_growth',
} as const

export function seedGoals(db: DemoDb) {
  const today = dateStr()
  const year = today.slice(0, 4) + '-01-01'
  const month = today.slice(0, 8) + '01'
  const goal = (id: string, o: Partial<Goal> & Pick<Goal, 'title' | 'horizon'>): Goal => ({
    id,
    note: '',
    date: today,
    parentId: null,
    done: 0,
    onCalendar: 0,
    startTime: null,
    endTime: null,
    repeatRule: 'none',
    repeatUntil: null,
    boardId: GB.work,
    channelId: null,
    threadId: null,
    ...o,
  })

  db.ext.goalBoards = {
    [U.me]: [
      { id: GB.work, name: '업무' },
      { id: GB.growth, name: '자기계발' },
    ],
  }
  db.ext.goalPrefs = { [U.me]: { calendarDefault: 1 } }
  db.ext.goals = {
    [U.me]: [
      goal('goal_demo_year', { title: '온보딩 리뉴얼 출시', horizon: 'year', date: year, note: '가입 후 첫 주 이탈률 30% → 20%' }),
      goal('goal_demo_month', { title: '온보딩 시안 확정', horizon: 'month', date: month, parentId: 'goal_demo_year' }),
      goal('goal_demo_week', { title: '내부 리뷰 피드백 반영', horizon: 'week', date: today, parentId: 'goal_demo_month' }),
      goal('goal_demo_day1', {
        title: '시안 v3 스레드 답변 정리',
        horizon: 'day',
        parentId: 'goal_demo_week',
        onCalendar: 1,
        startTime: '10:00',
        endTime: '11:00',
        channelId: C.design,
        threadId: M.designDraft,
      }),
      goal('goal_demo_day2', { title: '브랜드 가이드 의견 남기기', horizon: 'day', parentId: 'goal_demo_week', done: 1, onCalendar: 1 }),
      goal('goal_demo_daily', {
        title: '디자인 레퍼런스 30분',
        horizon: 'day',
        date: dateStr(6),
        boardId: GB.growth,
        onCalendar: 1,
        startTime: '09:00',
        endTime: '09:30',
        repeatRule: 'weekdays',
        // 평일만 반복하므로 주말은 뺀다
        completedDates: [dateStr(6), dateStr(5), dateStr(4), dateStr(1)].filter((d) => occursOn({ date: dateStr(6), repeatRule: 'weekdays' }, d)),
      }),
      goal('goal_demo_growth', { title: '모션 디자인 강의 완강', horizon: 'month', date: month, boardId: GB.growth, note: '한 주에 두 강씩' }),
    ],
  }
}
