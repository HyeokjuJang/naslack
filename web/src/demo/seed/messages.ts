/** 2주치 대화 약 120개: 반응 · 멘션 · 고정 · 투표 · 링크 미리보기 · 스레드 · 안 읽음 */
import type { DbMessage, DemoDb } from '../types'
import { thumbSvg } from '../assets/assets'
import { HOUR, MIN, ago, past } from '../util'
import { C } from './channels'
import { U } from './users'

/**
 * 다른 seed 가 가리키는 메시지 id.
 * 첨부를 붙이려면: db.files 에 파일(space 'channel', spaceId 채널 id, messageId)을 넣고 그 메시지의 fileIds 에 파일 id 를 더한다.
 */
export const M = {
  /** #공지 전사 회의 안내 (고정) */
  noticeAllHands: 'm_demo_allhands',
  /** #디자인 온보딩 화면 시안 (그림 첨부 자리, 스레드 있음) */
  designDraft: 'm_demo_draft',
  /** #디자인 브랜드 가이드 (PDF 첨부 자리, 고정) */
  brandGuide: 'm_demo_brandguide',
  /** #디자인 촬영 사진 공유 (그림 여러 장 자리) */
  photoShoot: 'm_demo_photoshoot',
  /** #일반 접근성 글 링크 (미리보기) */
  a11yLink: 'm_demo_a11y',
  /** #일반 워크숍 장소 스레드 */
  workshop: 'm_demo_workshop',
  /** #점심 투표 */
  lunchPoll: 'm_demo_lunchpoll',
  /** 최민지 DM: 음성 메모 자리 */
  voiceMemo: 'm_demo_voicememo',
  /** 정우진 DM: 화면 녹화 자리 (영상) */
  screenRecording: 'm_demo_screenrec',
  /** #디자인 나를 멘션한 안 읽은 글 */
  mentionMe: 'm_demo_mentionme',
  /** 최민지 DM 의 안 읽은 글 */
  dmUnread: 'm_demo_dmunread',
} as const

interface Opt {
  id?: string
  parent?: string
  /** 스레드 답글을 채널에도 보냄 */
  also?: boolean
  react?: Record<string, string[]>
  pinned?: boolean
  meta?: Record<string, any>
  kind?: DbMessage['kind']
  edited?: boolean
}

export function seedMessages(db: DemoDb) {
  let n = 0
  const say = (channelId: string, userId: string, createdAt: number, text: string, o: Opt = {}) => {
    const id = o.id ?? `m_demo_${String(++n).padStart(4, '0')}`
    db.messages.push({
      id,
      channelId,
      userId,
      parentId: o.parent ?? null,
      text,
      kind: o.kind ?? 'user',
      meta: o.meta ?? {},
      fileIds: [],
      createdAt,
      editedAt: o.edited ? createdAt + 4 * MIN : null,
      deleted: false,
      replyCount: 0,
      lastReplyAt: null,
      replyUsers: [],
      alsoChannel: !!o.also,
      pinned: !!o.pinned,
      reactions: Object.entries(o.react ?? {}).map(([emoji, users]) => ({ emoji, users })),
    })
    return id
  }
  const me = `<@${U.me}>`

  // ───────── #공지 ─────────
  say(C.notice, U.ceo, past(13, 10, 0), '이번 달 전사 회의는 다음 주 금요일 오후 4시, 3층 라운지에서 합니다. 팀별로 5분씩 진행 상황을 공유해 주세요. <!channel>', {
    id: M.noticeAllHands,
    pinned: true,
    react: { '👍': [U.lead, U.designer, U.dev1, U.office], '✅': [U.me, U.dev2] },
  })
  say(C.notice, U.office, past(10, 9, 30), '3층 정수기를 내일 오전에 교체합니다. 10시부터 30분 정도 쓸 수 없습니다.', { react: { '🙏': [U.marketer, U.dev1] } })
  say(C.notice, U.lead, past(7, 14, 5), `새 브랜드 가이드 초안을 <#${C.design}|디자인> 채널에 올렸습니다. 이번 주 안에 의견을 남겨 주세요.`, { react: { '👀': [U.ceo, U.marketer, U.me] } })
  const leave = say(C.notice, U.office, past(3, 11, 0), '하반기 연차 사용 계획을 *근태 → 휴가* 메뉴에서 신청해 주세요. 팀장 승인 뒤 캘린더에 자동으로 표시됩니다.', {
    react: { '👍': [U.me, U.designer, U.dev2, U.marketer] },
  })
  say(C.notice, U.dev2, past(3, 11, 20), '반차도 같은 메뉴에서 신청하면 되나요?', { parent: leave })
  say(C.notice, U.office, past(3, 11, 24), '네, 신청할 때 오전 · 오후 반차를 고를 수 있습니다.', { parent: leave, react: { '🙏': [U.dev2] } })
  say(C.notice, U.ceo, ago(3 * HOUR + 10 * MIN), '이번 주 금요일은 창립기념일이라 오후 3시에 일찍 마칩니다. 모두 고생 많으셨습니다 🎉', {
    react: { '🎉': [U.lead, U.designer, U.dev1, U.dev2, U.marketer, U.office], '❤️': [U.me, U.office] },
  })

  // ───────── #일반 ─────────
  say(C.general, U.marketer, past(13, 9, 12), '좋은 아침입니다! 이번 주 뉴스레터 초안 오늘 중으로 공유하겠습니다.')
  say(C.general, U.dev1, past(13, 9, 40), '앱 2.3 버전 어젯밤에 배포했습니다. 이상한 점 보이면 바로 알려 주세요.', { react: { '🚀': [U.ceo, U.lead, U.me], '👍': [U.dev2] } })
  say(C.general, U.me, past(13, 9, 55), '결제 화면 버튼 간격이 훨씬 편해졌네요. 수고하셨습니다!', { react: { '🙏': [U.dev1] } })
  say(C.general, U.office, past(12, 13, 30), '택배 3개가 1층 데스크에 도착해 있습니다. 최민지 님, 오태양 님, 정우진 님 찾아가세요.')
  say(C.general, U.designer, past(12, 13, 34), '감사합니다, 바로 내려갈게요.')
  say(C.general, U.ceo, past(11, 10, 2), '한빛가구 리뉴얼 건, 고객사에서 1차 시안을 아주 좋게 봤다고 합니다. 디자인팀 고생 많았어요 👏', {
    react: { '👏': [U.lead, U.designer, U.me, U.marketer, U.office], '🎉': [U.dev1] },
  })
  say(C.general, U.lead, past(11, 10, 10), `${me} 님이 잡은 내비게이션 구조가 특히 반응이 좋았습니다.`, { react: { '❤️': [U.me] } })
  say(C.general, U.me, past(11, 10, 15), '감사합니다. 2차에서는 모바일 화면을 더 다듬어 보겠습니다.')
  say(C.general, U.dev2, past(10, 16, 45), '내일 오전 10시에 서버 점검이 10분 정도 있습니다. 드라이브 업로드가 잠깐 멈출 수 있어요.', { react: { '👍': [U.lead, U.office, U.me] } })
  say(C.general, U.marketer, past(9, 11, 20), '인스타그램 팔로워 5천 명 넘었습니다 🎉', { react: { '🎉': [U.ceo, U.designer, U.me, U.office], '🔥': [U.dev1] } })
  say(C.general, U.me, past(8, 15, 3), '접근성 기준을 다시 정리하다가 찾은 글입니다. 색 대비와 키보드 사용 부분이 잘 설명되어 있어요.\nhttps://www.w3.org/WAI/fundamentals/accessibility-intro/', {
    id: M.a11yLink,
    meta: {
      unfurls: [
        {
          url: 'https://www.w3.org/WAI/fundamentals/accessibility-intro/',
          title: 'Introduction to Web Accessibility',
          description: '웹 접근성이 무엇이고 왜 중요한지, 누구에게 필요한지 설명하는 W3C 의 안내 글입니다.',
          image: thumbSvg('Web Accessibility', '#005a9c', 640, 360),
          siteName: 'W3C WAI',
        },
      ],
    },
    react: { '👍': [U.lead, U.dev1], '🙏': [U.designer] },
  })
  say(C.general, U.dev1, past(8, 15, 20), '개발팀도 같이 읽어 볼게요. 포커스 표시가 빠진 화면이 몇 군데 있었습니다.')
  say(C.general, U.office, past(7, 9, 5), '오늘 오후 2시부터 4시까지 회의실 A 는 외부 미팅으로 예약되어 있습니다.')
  const workshop = say(C.general, U.ceo, past(6, 10, 30), '다음 달 워크숍 장소를 정하려고 합니다. 가 보고 싶은 곳이 있으면 스레드에 남겨 주세요.', {
    id: M.workshop,
    react: { '👀': [U.dev2, U.marketer] },
  })
  say(C.general, U.marketer, past(6, 10, 41), '강릉 어떨까요? 바다 보면서 회의하면 아이디어가 잘 나올 것 같습니다.', { parent: workshop, react: { '👍': [U.designer, U.me, U.dev1] } })
  say(C.general, U.designer, past(6, 10, 50), '저는 가평도 좋아요. 이동 시간이 짧아서요.', { parent: workshop })
  say(C.general, U.me, past(6, 11, 2), '강릉에 한 표입니다. KTX 로 2시간이면 갑니다.', { parent: workshop })
  say(C.general, U.dev1, past(6, 11, 30), '강릉이면 숙소는 제가 알아볼게요.', { parent: workshop, react: { '🙏': [U.ceo] } })
  say(C.general, U.office, past(5, 14, 0), '강릉으로 정리하고 견적을 받아 보겠습니다.', { parent: workshop, also: true })
  say(C.general, U.lead, past(5, 17, 40), '금요일 주간 회의는 15분 늦춰서 10시 15분에 시작합니다.')
  say(C.general, U.dev2, past(4, 9, 18), '오늘 재택입니다. 메신저로 불러 주세요.')
  say(C.general, U.marketer, past(4, 13, 22), '뉴스레터 오픈율이 지난달보다 6% 올랐습니다. 제목에 숫자를 넣은 게 효과가 있었던 것 같아요.', { react: { '📈': [U.ceo, U.lead], '👍': [U.me] } })
  say(C.general, U.me, past(3, 10, 12), '온보딩 화면 사용성 테스트 참가자를 구합니다. 내일 오후 20분 정도면 됩니다. 가능하신 분 계신가요?')
  say(C.general, U.office, past(3, 10, 20), '저 가능합니다.', { react: { '🙏': [U.me] } })
  say(C.general, U.dev2, past(3, 10, 26), '저도요. 3시 이후면 좋습니다.')
  say(C.general, U.me, past(3, 10, 31), '두 분 감사합니다! 일정 초대 보내 드릴게요.', { edited: true })
  say(C.general, U.dev1, past(2, 16, 8), '앱 2.3.1 배포했습니다. 알림 배지가 안 지워지던 문제를 고쳤습니다.', { react: { '👍': [U.me, U.lead, U.office], '🚀': [U.dev2] } })
  say(C.general, U.designer, past(1, 11, 47), '2층 프린터 토너를 교체했습니다. 이제 잘 나옵니다.')
  say(C.general, U.ceo, past(1, 18, 5), '오늘도 수고 많았습니다. 내일 뵙겠습니다.', { react: { '🙏': [U.marketer, U.office, U.designer] } })
  // 여기부터 안 읽음
  say(C.general, U.office, ago(2 * HOUR + 20 * MIN), '점심 이후에 3층 회의실 공기청정기 필터를 교체합니다.')
  say(C.general, U.marketer, ago(70 * MIN), '다음 주 촬영 소품 목록을 드라이브에 올렸습니다. 필요한 게 더 있으면 알려 주세요.')
  say(C.general, U.dev1, ago(18 * MIN), '오후 4시에 10분 정도 배포가 있습니다. 화면이 잠깐 새로 고쳐질 수 있어요.', { react: { '👍': [U.lead] } })

  // ───────── #디자인 ─────────
  say(C.design, U.lead, past(12, 10, 0), '한빛가구 리뉴얼 2차 일정입니다.\n• 수요일: 모바일 주요 화면\n• 금요일: 내부 리뷰\n• 다음 주 화요일: 고객사 공유', {
    pinned: true,
    react: { '👍': [U.me, U.designer] },
  })
  say(C.design, U.designer, past(12, 10, 22), '로고 변형안 세 가지를 오늘 중으로 올리겠습니다.')
  say(C.design, U.me, past(11, 14, 30), '모바일 홈 화면 구조를 잡아 봤습니다. 상단에 검색, 아래에 추천 카테고리 순서입니다.', { react: { '👀': [U.lead, U.designer] } })
  say(C.design, U.lead, past(11, 14, 52), '방향 좋습니다. 카테고리는 4개까지만 보이게 하고 나머지는 가로로 넘기는 걸로 해 보죠.')
  say(C.design, U.me, past(11, 15, 1), '네, 그렇게 고쳐서 다시 올리겠습니다.')
  say(C.design, U.designer, past(10, 11, 15), '브랜드 가이드 초안입니다. 색상 · 글꼴 · 로고 사용 규칙을 정리했습니다.', {
    id: M.brandGuide,
    pinned: true,
    react: { '👏': [U.lead, U.me, U.marketer], '🔥': [U.dev1] },
  })
  say(C.design, U.marketer, past(10, 11, 40), '보조 색상이 SNS 템플릿에도 잘 어울리네요. 그대로 써도 될까요?')
  say(C.design, U.designer, past(10, 11, 44), '네, 가이드 12쪽에 있는 색상 값 그대로 쓰시면 됩니다.')
  say(C.design, U.dev1, past(9, 16, 10), '디자인 토큰을 코드로 옮기는 중인데, 간격 값이 4 단위가 맞는지 확인 부탁드립니다.')
  say(C.design, U.me, past(9, 16, 18), '맞습니다. 4 · 8 · 12 · 16 · 24 · 32 로 씁니다.', { react: { '👍': [U.dev1] } })
  const draft = say(C.design, U.me, past(6, 15, 30), '온보딩 화면 시안 올립니다. 첫 화면에서 할 일을 하나로 줄였습니다. 의견 부탁드려요!', {
    id: M.designDraft,
    react: { '👍': [U.lead, U.dev1], '❤️': [U.designer] },
  })
  say(C.design, U.lead, past(6, 15, 48), '훨씬 깔끔해졌네요. 다만 건너뛰기 버튼이 너무 눈에 띄지 않는 것 같습니다.', { parent: draft })
  say(C.design, U.designer, past(6, 16, 2), '일러스트는 제가 브랜드 톤에 맞춰 다시 그려 볼게요.', { parent: draft, react: { '🙏': [U.me] } })
  say(C.design, U.me, past(6, 16, 10), '건너뛰기는 오른쪽 위로 옮기고 글자 크기를 키우겠습니다.', { parent: draft })
  say(C.design, U.dev1, past(5, 9, 40), '애니메이션은 300ms 안쪽이면 구현에 문제없습니다.', { parent: draft })
  say(C.design, U.designer, past(5, 13, 12), '지난주 제품 촬영 사진 중에 쓸 만한 컷을 골랐습니다.', { id: M.photoShoot, react: { '😍': [U.marketer, U.me], '👍': [U.lead] } })
  say(C.design, U.marketer, past(5, 13, 30), '두 번째 컷은 상세 페이지 대표 이미지로 쓰고 싶어요.')
  say(C.design, U.lead, past(4, 10, 5), '금요일 내부 리뷰는 회의 메뉴에서 열겠습니다. 화면 공유 준비해 주세요.')
  say(C.design, U.me, past(4, 10, 9), '네, 준비하겠습니다.')
  say(C.design, U.designer, past(3, 17, 20), '아이콘 세트 24개 정리 끝났습니다. 드라이브 *디자인/아이콘* 폴더에 있습니다.', { react: { '🎉': [U.me, U.lead] } })
  say(C.design, U.me, past(2, 11, 0), '사용성 테스트 결과를 캔버스에 정리했습니다. 채널 위쪽 캔버스 버튼에서 볼 수 있어요.', { react: { '👀': [U.lead, U.designer, U.dev1] } })
  say(C.design, U.lead, past(2, 11, 25), '잘 봤습니다. 3번 항목(주소 입력 단계)은 이번 주 안에 고치는 걸로 하죠.')
  say(C.design, U.designer, past(1, 15, 42), '상세 페이지 배너 2종 올렸습니다. A 안이 가독성이 더 좋은 것 같아요.')
  say(C.design, U.me, past(1, 15, 50), '저도 A 안이 좋습니다. 글자 대비가 충분해요.')
  // 여기부터 안 읽음 (멘션 포함)
  say(C.design, U.lead, ago(95 * MIN), `${me} 님, 고객사 공유 자료에 온보딩 시안 최신본을 넣어도 될까요?`, { id: M.mentionMe })
  say(C.design, U.designer, ago(40 * MIN), '배너 A 안으로 마무리해서 오후에 전달하겠습니다.')

  // ───────── #개발 (참여하지 않은 공개 채널) ─────────
  say(C.dev, U.dev1, past(9, 10, 0), '이번 스프린트 목표: 알림 배지 버그, 검색 속도, 온보딩 화면 구현.', { pinned: true })
  say(C.dev, U.dev2, past(9, 10, 12), '검색은 색인 구조를 바꾸면 2배 정도 빨라질 것 같습니다.')
  say(C.dev, U.dev1, past(6, 14, 30), '코드 리뷰 요청: 온보딩 화면 1차 구현. 디자인 시안은 #디자인 채널 참고.')
  say(C.dev, U.dev2, past(6, 15, 5), '리뷰 남겼습니다. 입력 검증 부분만 고치면 될 것 같아요.', { react: { '🙏': [U.dev1] } })
  say(C.dev, U.lead, past(4, 11, 0), '디자인 토큰 파일 최신본은 드라이브 공유 폴더에 있습니다.')
  say(C.dev, U.dev1, past(2, 16, 0), '2.3.1 배포 완료. 모니터링 이상 없습니다.', { react: { '🚀': [U.dev2, U.lead] } })
  say(C.dev, U.dev2, past(1, 10, 30), '오늘은 검색 색인 작업 이어서 합니다.')

  // ───────── #점심 ─────────
  say(C.lunch, U.marketer, past(8, 11, 30), '오늘 김치찌개 어떠세요? 12시에 1층에서 모여요.', { react: { '👍': [U.designer, U.dev1, U.office] } })
  say(C.lunch, U.dev1, past(8, 11, 34), '좋습니다. 저 갑니다.')
  say(C.lunch, U.office, past(6, 11, 45), '새로 생긴 쌀국수집 다녀왔는데 괜찮았어요. 줄은 좀 깁니다.')
  say(C.lunch, U.designer, past(4, 11, 20), '샐러드 같이 주문하실 분?', { react: { '🙋': [U.me, U.office] } })
  say(C.lunch, U.me, past(4, 11, 24), '저요! 닭가슴살로 부탁드려요.')
  say(C.lunch, U.marketer, past(1, 11, 5), '📊 *금요일 팀 점심 어디로 갈까요?*', {
    id: M.lunchPoll,
    meta: {
      poll: {
        question: '금요일 팀 점심 어디로 갈까요?',
        options: ['한식 뷔페', '파스타', '초밥', '쌀국수'],
        multi: false,
        anonymous: false,
        counts: [2, 1, 2, 1],
        voterCount: 6,
        voters: [[U.marketer, U.office], [U.designer], [U.dev1, U.lead], [U.dev2]],
      },
    },
  })
  db.pollVotes[M.lunchPoll] = [
    { userId: U.marketer, option: 0, at: past(1, 11, 5) },
    { userId: U.office, option: 0, at: past(1, 11, 12) },
    { userId: U.designer, option: 1, at: past(1, 11, 14) },
    { userId: U.dev1, option: 2, at: past(1, 11, 20) },
    { userId: U.lead, option: 2, at: past(1, 11, 31) },
    { userId: U.dev2, option: 3, at: past(1, 12, 2) },
  ]
  say(C.lunch, U.dev1, past(1, 11, 21), '초밥에 한 표 던졌습니다 🍣')
  say(C.lunch, U.office, ago(4 * HOUR), '금요일 점심은 회사에서 삽니다. 투표해 주세요!')

  // ───────── #경영지원 (비공개) ─────────
  say(C.office, U.office, past(12, 10, 0), '이 채널에서는 휴가 · 비용 처리 · 장비 관련 문의를 받습니다.', { pinned: true })
  say(C.office, U.me, past(9, 14, 10), '모니터 받침대를 하나 신청하고 싶습니다. 어디에 올리면 될까요?')
  say(C.office, U.office, past(9, 14, 25), '여기에 품목과 링크를 남겨 주시면 됩니다. 5만 원 이하는 바로 주문해 드려요.')
  say(C.office, U.me, past(9, 14, 31), '감사합니다. 높이 조절되는 걸로 부탁드립니다.', { react: { '👍': [U.office] } })
  say(C.office, U.lead, past(5, 9, 30), '디자인팀 폰트 라이선스가 다음 달에 끝납니다. 갱신 부탁드립니다.')
  say(C.office, U.office, past(5, 9, 52), '확인했습니다. 이번 주 안에 갱신하겠습니다.')
  say(C.office, U.office, past(2, 13, 0), '김리뷰 님 모니터 받침대가 도착했습니다. 자리에 가져다 두었어요.', { react: { '🙏': [U.me] } })
  say(C.office, U.ceo, past(1, 10, 15), '출장 경비는 다녀온 뒤 일주일 안에 올려 주세요.')

  // ───────── DM: 이준호 팀장 ─────────
  say(C.dmLead, U.lead, past(7, 16, 0), '리뷰 님, 다음 주 고객사 발표에서 온보딩 부분을 직접 설명해 줄 수 있을까요?')
  say(C.dmLead, U.me, past(7, 16, 6), '네, 가능합니다. 발표 시간은 어느 정도로 준비하면 될까요?')
  say(C.dmLead, U.lead, past(7, 16, 9), '10분 정도면 충분합니다. 흐름 위주로 보여 주세요.')
  say(C.dmLead, U.me, past(7, 16, 12), '알겠습니다. 목요일까지 자료 초안 공유드릴게요.', { react: { '👍': [U.lead] } })
  say(C.dmLead, U.me, past(3, 9, 40), '', {
    meta: {
      forward: {
        messageId: M.workshop,
        channelId: C.general,
        channelName: '일반',
        channelKind: 'public',
        userId: U.ceo,
        text: '다음 달 워크숍 장소를 정하려고 합니다. 가 보고 싶은 곳이 있으면 스레드에 남겨 주세요.',
        createdAt: past(6, 10, 30),
        files: [],
      },
    },
  })
  say(C.dmLead, U.me, past(3, 9, 41), '워크숍 날짜가 발표 주간과 겹치지 않는지 확인 부탁드립니다.')
  say(C.dmLead, U.lead, past(3, 10, 2), '확인해 보니 그다음 주라 괜찮습니다.')
  say(C.dmLead, U.lead, past(1, 17, 30), '발표 자료 초안 잘 봤습니다. 두 번째 장만 조금 줄이면 좋겠어요.')
  say(C.dmLead, U.me, past(1, 17, 38), '네, 내일 오전에 고쳐서 다시 보내 드리겠습니다.')

  // ───────── DM: 최민지 ─────────
  say(C.dmDesigner, U.designer, past(5, 10, 30), '리뷰 님, 온보딩 일러스트 방향 잠깐 이야기할 수 있을까요?')
  say(C.dmDesigner, U.me, past(5, 10, 33), '네, 지금 괜찮아요.')
  say(C.dmDesigner, U.designer, past(5, 10, 50), '말로 설명하는 게 빠를 것 같아서 음성으로 남겨요.', { id: M.voiceMemo })
  say(C.dmDesigner, U.me, past(5, 11, 5), '들었습니다. 사람보다 사물 중심으로 가는 안이 좋네요.', { react: { '❤️': [U.designer] } })
  say(C.dmDesigner, U.designer, past(2, 14, 20), '1차 스케치 올려 뒀어요. 드라이브 *디자인/온보딩* 폴더입니다.')
  say(C.dmDesigner, U.me, past(2, 14, 45), '색감이 정말 좋아요. 세 번째 장면만 조금 밝게 해 주실 수 있을까요?')
  say(C.dmDesigner, U.designer, past(2, 14, 48), '네, 바로 고쳐 볼게요.')
  // 안 읽음
  say(C.dmDesigner, U.designer, ago(25 * MIN), '고친 일러스트 올렸어요. 시간 될 때 한번 봐 주세요 🙂', { id: M.dmUnread })

  // ───────── DM: 정우진 ─────────
  say(C.dmDev, U.dev1, past(4, 15, 0), '온보딩 화면 구현 중인데 전환 효과를 녹화해 봤습니다. 의도하신 느낌이 맞나요?', { id: M.screenRecording })
  say(C.dmDev, U.me, past(4, 15, 12), '거의 맞습니다! 두 번째 화면으로 넘어갈 때만 조금 더 빠르면 좋겠어요.')
  say(C.dmDev, U.dev1, past(4, 15, 15), '250ms 로 줄여 보겠습니다.')
  say(C.dmDev, U.me, past(4, 15, 16), '좋아요, 감사합니다.', { react: { '👍': [U.dev1] } })
  say(C.dmDev, U.dev1, past(1, 11, 0), '반영해서 테스트 서버에 올렸습니다.')
  say(C.dmDev, U.me, past(1, 11, 20), '확인했습니다. 이대로 가면 될 것 같아요 👍')

  // ───────── 그룹 DM: 디자인팀 셋 ─────────
  say(C.groupDesign, U.lead, past(6, 9, 10), '오늘 주간 회의 전에 각자 진행 상황 한 줄씩만 남겨 주세요.')
  say(C.groupDesign, U.designer, past(6, 9, 14), '브랜드 가이드 초안 마무리, 아이콘 세트 60%.')
  say(C.groupDesign, U.me, past(6, 9, 16), '온보딩 시안 1차 완료, 오후에 채널에 올리겠습니다.')
  say(C.groupDesign, U.lead, past(6, 9, 20), '좋습니다. 둘 다 고생 많아요.', { react: { '🙏': [U.me, U.designer] } })
  say(C.groupDesign, U.designer, past(2, 18, 5), '내일 오전 반차입니다. 급한 건 메신저로 주세요.')
  say(C.groupDesign, U.lead, past(2, 18, 9), '네, 푹 쉬고 오세요.')

  // ───────── 마무리: 시간순 정렬, 스레드 · 채널 값 계산, 내가 읽은 곳 ─────────
  db.messages.sort((a, b) => a.createdAt - b.createdAt)
  const byId = new Map(db.messages.map((m) => [m.id, m]))
  for (const m of db.messages) {
    if (!m.parentId) continue
    const p = byId.get(m.parentId)
    if (!p) continue
    p.replyCount++
    p.lastReplyAt = Math.max(p.lastReplyAt ?? 0, m.createdAt)
    if (!p.replyUsers.includes(m.userId)) p.replyUsers = [...p.replyUsers, m.userId].slice(-5)
  }
  for (const ch of db.channels) {
    const own = db.messages.filter((m) => m.channelId === ch.id)
    ch.lastMessageAt = own.length ? own[own.length - 1].createdAt : null
    for (const mem of Object.values(ch.members)) mem.lastReadAt = Date.now()
  }
  // 안 읽은 메시지를 남길 곳: 그 시각 이후의 글이 안 읽음으로 보인다
  const unreadFrom: Record<string, number> = {
    [C.general]: ago(2 * HOUR + 30 * MIN),
    [C.design]: ago(2 * HOUR),
    [C.dmDesigner]: ago(HOUR),
  }
  for (const [channelId, ts] of Object.entries(unreadFrom)) {
    const mem = db.channels.find((c) => c.id === channelId)?.members[U.me]
    if (mem) mem.lastReadAt = ts
  }

  db.saved = [
    { messageId: M.brandGuide, at: past(9, 18, 0) },
    { messageId: M.a11yLink, at: past(8, 15, 30) },
  ]
}
