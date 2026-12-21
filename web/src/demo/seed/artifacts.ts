/** 채널에 공유된 아티팩트 2개 (댓글 포함). 서버가 계산하는 editable · canAssign · authorName 은 routes/artifacts.ts 가 채운다 */
import type { DemoDb } from '../types'
import type { DbArtifact } from '../routes/artifacts'
import { DAY, HOUR, ago } from '../util'
import { C } from './channels'
import { U } from './users'

export function seedArtifacts(db: DemoDb) {
  const list: DbArtifact[] = [
    {
      id: 'art_demo_onboarding',
      owner: U.lead,
      title: '온보딩 리뉴얼 화면 구성안',
      blocks: [
        {
          id: 'b_demo_goal',
          kind: 'markdown',
          text: '## 목표\n\n- 가입 후 **3단계 안에** 첫 채널에 들어가게 한다\n- 건너뛰기를 언제든 누를 수 있게 한다\n- 다크 모드에서도 일러스트가 잘 보이게 한다',
        },
        {
          id: 'b_demo_flow',
          kind: 'markdown',
          text: '## 화면 흐름\n\n1. 환영 · 워크스페이스 이름 확인\n2. 프로필 사진 · 표시 이름\n3. 추천 채널 고르기 (기본 3개 선택)\n4. 알림 설정 안내',
        },
        {
          id: 'b_demo_motion',
          kind: 'code',
          text: '/* 단계 전환 애니메이션 (정우진 님 확인: 300ms 이내) */\n.step-enter { opacity: 0; transform: translateX(16px); }\n.step-enter-active { opacity: 1; transform: none; transition: all 240ms ease-out; }',
        },
      ],
      version: 4,
      resolved: false,
      updated: ago(3 * HOUR),
      channels: [C.design],
      comments: [
        { id: 'ac_demo_0001', author: U.designer, block: 'b_demo_flow', text: '3단계 추천 채널은 팀별로 다르게 보여 주면 어떨까요?', created: ago(5 * HOUR), resolved: 0 },
        { id: 'ac_demo_0002', author: U.dev1, block: 'b_demo_motion', text: '240ms 좋습니다. 저사양 기기에서는 애니메이션을 끄도록 할게요.', created: ago(4 * HOUR), resolved: 1 },
      ],
    },
    {
      id: 'art_demo_workshop',
      owner: U.office,
      title: '하반기 워크숍 준비 체크리스트',
      blocks: [
        {
          id: 'b_demo_ws_plan',
          kind: 'markdown',
          text: '## 일정\n\n- 1일차: 팀별 회고 · 저녁 식사\n- 2일차: 내년 계획 발표 · 오후 자유 시간\n\n## 준비물\n\n- [x] 숙소 예약\n- [x] 버스 대절\n- [ ] 발표 자료 취합 (팀장님들)\n- [ ] 단체 티셔츠 사이즈 조사',
        },
      ],
      version: 2,
      resolved: false,
      updated: ago(2 * DAY),
      channels: [C.general],
      comments: [{ id: 'ac_demo_0003', author: U.marketer, block: null, text: '티셔츠 사이즈는 설문으로 받을게요!', created: ago(2 * DAY - HOUR), resolved: 0 }],
    },
  ]
  db.ext.artifacts = list

  // Codex · Claude Code 연결 하나 (프로필 → 연결 카드에서 권한을 바꾸거나 해제해 볼 수 있다)
  db.ext.agentConnections = [
    {
      id: 'agent_demo_laptop',
      userId: U.me,
      name: '내 맥북',
      channels: [C.design],
      scopes: ['read', 'post', 'artifactRead'],
      expires: Date.now() + 27 * DAY,
      pending: false,
    },
  ]
}
