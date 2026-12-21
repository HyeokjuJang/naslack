/**
 * 드라이브: 폴더 · 파일 · 공유 · 받아쓰기
 * 내 드라이브(users/review) · 팀 드라이브(shared) · 공유받은 파일(users/minji) · 채널 첨부(channels/<id>) · 휴지통.
 * 내용은 assets/ 의 번들 파일(`asset:<키>`)이나 짧은 글(data:)이다. 검색이 읽을 글은 db.ext.fileText 에 둔다.
 */
import type { FileItem } from '../../lib/types'
import { ASSET_INFO, textDataUrl } from '../assets/assets'
import type { DemoDb } from '../types'
import { guessMime, mimeKind } from '../upload'
import { DAY, HOUR, ago, past } from '../util'
import { C } from './channels'
import { M } from './messages'
import { U } from './users'

/** 다른 seed · routes 가 가리키는 파일 id */
export const F = {
  /** #디자인 온보딩 시안 (그림) */
  draft: 'f_demo_draft',
  /** #디자인 브랜드 가이드 (PDF) */
  brandGuide: 'f_demo_brandguide',
  /** 최민지 DM 음성 메모 */
  voiceMemo: 'f_demo_voicememo',
  /** 정우진 DM 화면 녹화 (영상) */
  screenRec: 'f_demo_screenrec',
  /** 내 드라이브의 전환 효과 영상 */
  driveVideo: 'f_demo_transition',
  /** 내 드라이브의 인터뷰 녹음 */
  interview: 'f_demo_interview',
} as const

interface Opt {
  id?: string
  /** assets.ts 의 ASSETS 키 */
  asset?: string
  /** 글 파일의 내용 */
  text?: string
  owner?: string
  /** 만든 때 */
  at?: number
  messageId?: string
  trashedAt?: number
  /** 검색에 걸릴 설명 (그림 설명 · 문서 본문 요약) */
  about?: string
}

const bytes = (s: string) => new TextEncoder().encode(s).length

export function seedFiles(db: DemoDb) {
  let n = 0
  const fileText: Record<string, string> = {}
  const handleId = (h: string) => db.users.find((u) => u.handle === h)?.id ?? null

  const add = (path: string, o: Opt = {}, isDir = false): FileItem => {
    const parts = path.split('/')
    const name = parts[parts.length - 1]
    const mime = isDir ? null : guessMime(name)
    const kind: FileItem['kind'] = isDir ? 'dir' : mimeKind(mime ?? '', name)
    const info = o.asset ? ASSET_INFO[o.asset] : undefined
    const id = o.id ?? `f_demo_${String(++n).padStart(3, '0')}`
    const ts = o.at ?? ago(20 * DAY)
    let media: FileItem['media'] = {}
    if (kind === 'image') media = { width: info?.width, height: info?.height, thumb: true }
    else if (kind === 'video') media = { width: info?.width, height: info?.height, duration: info?.duration, direct: true, hls: false, poster: true }
    else if (kind === 'audio') media = { duration: info?.duration, audio: true }
    const f: FileItem = {
      id,
      name,
      path,
      parentPath: parts.slice(0, -1).join('/'),
      space: parts[0] === 'users' ? 'user' : parts[0] === 'channels' ? 'channel' : 'shared',
      spaceId: parts[0] === 'users' ? handleId(parts[1]) : parts[0] === 'channels' ? parts[1] : null,
      isDir,
      mime,
      size: isDir ? 0 : (info?.size ?? (o.text !== undefined ? bytes(o.text) : 0)),
      kind,
      ownerId: o.owner ?? U.me,
      messageId: o.messageId ?? null,
      createdAt: ts,
      updatedAt: ts,
      media,
      procStatus: isDir ? 'none' : 'ready',
      procProgress: null,
      indexStatus: isDir ? 'none' : 'done',
      trashedAt: o.trashedAt ?? null,
    }
    db.files.push(f)
    if (o.asset) db.fileSrc[id] = `asset:${o.asset}`
    else if (o.text !== undefined) db.fileSrc[id] = textDataUrl(o.text, mime ?? 'text/plain')
    if (kind === 'video' && o.asset) db.fileSrc[`${id}#poster`] = `asset:${o.asset}Poster`
    const about = [o.about, o.text].filter(Boolean).join('\n')
    if (about) fileText[id] = about
    if (o.messageId) db.messages.find((m) => m.id === o.messageId)?.fileIds.push(id)
    return f
  }
  const dir = (path: string, o: Opt = {}) => add(path, o, true)

  // ───────── 내 드라이브 ─────────
  const my = 'users/review'
  dir(`${my}/디자인`, { at: past(40, 10, 0) })
  dir(`${my}/디자인/온보딩`, { at: past(12, 9, 30) })
  dir(`${my}/디자인/아이콘`, { at: past(9, 14, 0) })
  dir(`${my}/촬영`, { at: past(7, 11, 0) })
  dir(`${my}/문서`, { at: past(30, 16, 0) })

  add(`${my}/디자인/온보딩/온보딩 시안 v3.webp`, { asset: 'onboardingDraft', at: past(6, 15, 20), about: '온보딩 화면 시안. 휴대폰 화면 세 장: 대화, 파일, 회의. 건너뛰기 버튼과 다음 버튼' })
  add(`${my}/디자인/온보딩/일러스트 1차 스케치.webp`, { asset: 'sketch', owner: U.designer, at: past(2, 14, 15), about: '온보딩 일러스트 스케치. 사람보다 사물 중심. 대화 창, 폴더, 카메라 그림' })
  add(`${my}/디자인/온보딩/전환 효과 녹화.mp4`, { id: F.driveVideo, asset: 'transition', at: past(4, 15, 30), about: '온보딩 화면이 옆으로 넘어가는 전환 효과를 녹화한 영상' })
  add(`${my}/디자인/아이콘/아이콘 세트 24종.webp`, { asset: 'icons', owner: U.designer, at: past(3, 17, 10), about: '선으로 그린 아이콘 24개. 집, 검색, 편지, 달력, 하트, 마이크, 카메라' })
  add(`${my}/디자인/로고 변형안.webp`, { asset: 'logoVariants', owner: U.designer, at: past(12, 17, 40), about: '로고 변형안 세 가지. 밝은 바탕, 브랜드 색, 어두운 바탕' })
  add(`${my}/디자인/색상 팔레트.webp`, { asset: 'palette', at: past(10, 10, 5), about: '색상 팔레트. Indigo, Teal, Amber, Slate. 주 색상, 보조, 강조, 알림' })
  add(`${my}/디자인/상세 배너 A안.webp`, { asset: 'bannerA', at: past(1, 15, 35), about: '상세 페이지 배너 A안. 노란 바탕, 매일 쓰는 것을 더 좋게, 가을 컬렉션' })
  add(`${my}/촬영/제품 컷 01.webp`, { asset: 'shoot1', at: past(5, 13, 0), about: '제품 사진. 노란 바탕에 갈색 병과 유리 용기' })
  add(`${my}/촬영/제품 컷 02.webp`, { asset: 'shoot2', at: past(5, 13, 1), about: '제품 사진. 하늘색 바탕에 파란 병과 흰 공' })
  add(`${my}/촬영/제품 컷 03.webp`, { asset: 'shoot3', at: past(5, 13, 2), about: '제품 사진. 분홍 바탕에 자주색 용기와 병' })
  add(`${my}/문서/브랜드 가이드 v1.pdf`, {
    asset: 'brandGuide',
    owner: U.designer,
    at: past(10, 11, 10),
    about: '[p.1] 브랜드 가이드. 색상 · 글꼴 · 로고 사용 규칙\n[p.2] 1. 색상. 주 색상은 화면마다 한 곳에만 씁니다. 보조 색상은 SNS 템플릿에도 그대로 씁니다. 글자와 바탕의 대비는 4.5:1 이상으로 맞춥니다.\n[p.3] 2. 글꼴과 로고. 간격은 4 · 8 · 12 · 16 · 24 · 32 단위로 씁니다. 로고 둘레에는 로고 높이의 절반만큼 여백을 둡니다.',
  })
  add(`${my}/문서/사용성 테스트 메모.txt`, {
    asset: 'usabilityNotes',
    at: past(2, 10, 40),
    about:
      '사용성 테스트 메모 (온보딩 개선안). 참가자 5명. 건너뛰기 버튼을 2명이 찾지 못함 → 오른쪽 위로 옮기고 글자를 키우기로 함. 주소 입력 단계에서 https:// 를 직접 써야 하는지 물어봄. 전환 효과 300ms 는 조금 느리다는 의견 → 250ms.',
  })
  add(`${my}/문서/디자인 토큰.json`, {
    at: past(9, 16, 30),
    text: JSON.stringify(
      {
        color: { primary: '#4f46e5', secondary: '#818cf8', accent: '#0d9488', warning: '#f59e0b', text: '#0f172a', surface: '#f1f5f9' },
        space: [4, 8, 12, 16, 24, 32],
        radius: { sm: 6, md: 10, lg: 16, pill: 999 },
        font: { title: { size: 32, weight: 700 }, subtitle: { size: 20, weight: 600 }, body: { size: 15, weight: 400, lineHeight: 1.6 } },
        motion: { fast: 150, normal: 250 },
      },
      null,
      2,
    ),
  })
  add(`${my}/문서/주간 보고 (이번 주).md`, {
    at: past(1, 17, 50),
    text: `# 주간 보고 · 김리뷰

## 한 일
- 온보딩 화면 시안 v3 공유, 팀 피드백 반영 (건너뛰기 위치 · 글자 크기)
- 사용성 테스트 5명 진행, 결과를 #디자인 캔버스에 정리
- 상세 페이지 배너 A · B 안 비교

## 할 일
- 주소 입력 단계 수정본 만들기
- 수정본으로 3명 추가 테스트
- 금요일 내부 리뷰 화면 공유 준비

## 막힌 것
- 없음
`,
  })
  add(`${my}/인터뷰 녹음 (사용성 테스트 3번).m4a`, { id: F.interview, asset: 'memo', at: past(2, 10, 10), about: '사용성 테스트 인터뷰 녹음' })
  add(`${my}/발표 자료 메모.md`, {
    at: past(1, 9, 15),
    text: `# 발표 자료 메모

1. 왜 온보딩을 고치나: 첫 화면에서 떠나는 사람이 많다
2. 무엇을 바꿨나: 할 일을 하나로, 건너뛰기는 오른쪽 위
3. 테스트 결과: 5명 중 5명이 '다음' 을 바로 찾음
4. 다음 단계: 주소 입력 안내 문구

> 이준호 팀장 의견: 두 번째 장은 조금 줄이기
`,
  })

  // ───────── 팀 드라이브 ─────────
  dir('shared/브랜드', { owner: U.designer, at: past(60, 10, 0) })
  dir('shared/양식', { owner: U.office, at: past(90, 9, 0) })
  dir('shared/워크숍', { owner: U.office, at: past(8, 13, 0) })
  add('shared/브랜드/브랜드 가이드.pdf', { asset: 'brandGuide', owner: U.designer, at: past(10, 11, 20), about: '[p.1] 브랜드 가이드. 색상 · 글꼴 · 로고 사용 규칙\n[p.2] 1. 색상\n[p.3] 2. 글꼴과 로고' })
  add('shared/브랜드/로고 변형안.webp', { asset: 'logoVariants', owner: U.designer, at: past(12, 17, 45), about: '로고 변형안 세 가지' })
  add('shared/브랜드/색상 팔레트.webp', { asset: 'palette', owner: U.designer, at: past(10, 10, 30), about: '색상 팔레트' })
  add('shared/양식/견적서 양식.csv', {
    owner: U.office,
    at: past(45, 11, 0),
    text: `품목,규격,수량,단가,금액,비고
브랜드 디자인,로고 · 색상 · 글꼴,1,3500000,3500000,
상세 페이지 디자인,PC · 모바일,2,800000,1600000,
제품 촬영,컷 20장,1,1200000,1200000,스튜디오 포함
SNS 템플릿,6종,1,600000,600000,
합계,,,,6900000,부가세 별도
`,
  })
  add('shared/양식/휴가 신청 안내.md', {
    owner: U.office,
    at: past(70, 15, 0),
    text: `# 휴가 신청 안내

- 연차는 근태 메뉴의 *휴가* 탭에서 신청합니다.
- 하루 전까지 신청하고, 팀장이 승인하면 캘린더에 자동으로 표시됩니다.
- 반차는 오전(09:00~13:00) · 오후(14:00~18:00) 중에서 고릅니다.
- 급한 일은 #경영지원 채널에 남겨 주세요.

문의: 윤지아 (경영지원)
`,
  })
  add('shared/워크숍/장소 후보.md', {
    owner: U.office,
    at: past(8, 13, 20),
    text: `# 가을 워크숍 장소 후보

| 후보 | 이동 | 장점 | 아쉬운 점 |
| --- | --- | --- | --- |
| 양평 숲속 연수원 | 차로 1시간 | 회의실이 넓고 산책로가 있음 | 주변 식당이 적음 |
| 강화도 바다 펜션 | 차로 1시간 30분 | 바다가 보임, 바비큐 가능 | 회의 공간이 좁음 |
| 가평 리버사이드 | 차로 1시간 20분 | 강가, 단체 식사 가능 | 주말 예약이 어려움 |

투표는 #일반 채널 스레드에서 진행 중입니다.
`,
  })
  add('shared/온보딩 안내 (새로 오신 분).txt', {
    owner: U.office,
    at: past(100, 10, 0),
    text: `한빛디자인에 오신 것을 환영합니다.

1. 첫날: #공지 채널의 고정된 글을 읽어 주세요.
2. 장비: 노트북과 모니터는 경영지원(윤지아)에게 받습니다.
3. 근무 시간: 10:00 ~ 19:00, 수요일은 재택 가능합니다.
4. 파일: 팀이 함께 쓰는 파일은 팀 드라이브에, 작업 중인 파일은 내 드라이브에 둡니다.
5. 회의: 회의 메뉴에서 바로 열 수 있고, 끝나면 회의록이 자동으로 정리됩니다.
`,
  })

  // ───────── 공유받은 파일 (최민지의 드라이브) ─────────
  const bannerB = add('users/minji/상세 배너 B안.webp', { asset: 'bannerB', owner: U.designer, at: past(1, 15, 38), about: '상세 페이지 배너 B안. 남색 바탕, 가을 컬렉션' })
  const moodNote = add('users/minji/일러스트 작업 노트.md', {
    owner: U.designer,
    at: past(2, 14, 50),
    text: `# 일러스트 작업 노트

- 방향: 사람보다 사물 중심 (대화 창 · 폴더 · 카메라)
- 색: 브랜드 Indigo 를 기본으로, 장면마다 강조색 하나
- 세 번째 장면(회의)은 조금 더 밝게 수정 → 반영 완료
- 선 굵기는 아이콘 세트와 같은 2.5
`,
  })
  for (const f of [bannerB, moodNote]) db.fileShares.push({ file_id: f.id, target_type: 'user', target_id: U.me, permission: 'read', created_by: U.designer, created_at: f.createdAt + HOUR })
  // 내가 팀장에게 공유해 둔 파일 (공유 창에 이미 한 줄 보이게)
  const shared = db.files.find((f) => f.name === '온보딩 시안 v3.webp')
  if (shared) db.fileShares.push({ file_id: shared.id, target_type: 'user', target_id: U.lead, permission: 'write', created_by: U.me, created_at: past(6, 15, 25) })

  // ───────── 휴지통 ─────────
  add(`${my}/디자인/온보딩 시안 v1 (옛 버전).webp`, { asset: 'onboardingDraft', at: past(14, 11, 0), trashedAt: past(6, 15, 0), about: '온보딩 화면 시안 옛 버전' })
  add(`${my}/임시 메모.txt`, { at: past(9, 18, 0), trashedAt: past(3, 9, 0), text: '금요일 리뷰 전에 확인할 것\n- 건너뛰기 위치\n- 버튼 색 대비\n' })

  // ───────── 채널 · DM 첨부 ─────────
  const msgAt = (id: string) => db.messages.find((m) => m.id === id)?.createdAt ?? ago(5 * DAY)
  add(`channels/${C.design}/온보딩 시안 v3.webp`, { id: F.draft, asset: 'onboardingDraft', messageId: M.designDraft, at: msgAt(M.designDraft), about: '온보딩 화면 시안. 휴대폰 화면 세 장' })
  add(`channels/${C.design}/브랜드 가이드 초안.pdf`, {
    id: F.brandGuide,
    asset: 'brandGuide',
    owner: U.designer,
    messageId: M.brandGuide,
    at: msgAt(M.brandGuide),
    about: '[p.1] 브랜드 가이드 초안\n[p.2] 1. 색상. 보조 색상은 SNS 템플릿에도 그대로 씁니다.\n[p.3] 2. 글꼴과 로고',
  })
  for (const [i, key] of ['shoot1', 'shoot2', 'shoot3'].entries()) {
    add(`channels/${C.design}/제품 컷 0${i + 1}.webp`, { asset: key, owner: U.designer, messageId: M.photoShoot, at: msgAt(M.photoShoot), about: '제품 촬영 사진' })
  }
  add(`channels/${C.dmDesigner}/음성 메모.m4a`, { id: F.voiceMemo, asset: 'memo', owner: U.designer, messageId: M.voiceMemo, at: msgAt(M.voiceMemo), about: '온보딩 일러스트 방향 음성 메모' })
  add(`channels/${C.dmDev}/온보딩 전환 효과.mp4`, { id: F.screenRec, asset: 'transition', owner: U.dev1, messageId: M.screenRecording, at: msgAt(M.screenRecording), about: '온보딩 전환 효과 화면 녹화' })

  // ───────── 받아쓰기 (미리보기 오른쪽에 보인다. 데모의 소리는 합성음이라 글은 예시다) ─────────
  db.transcripts[F.interview] = [
    { start: 0, end: 2.2, text: '첫 화면에서 무엇을 해야 할지 바로 보이시나요?' },
    { start: 2.2, end: 4.4, text: '네, 다음 버튼이 커서 바로 눌렀어요.' },
    { start: 4.4, end: 6.6, text: '건너뛰기는 어디 있는지 조금 찾았어요.' },
    { start: 6.6, end: 9, text: '주소는 예시가 같이 보이면 좋겠습니다.' },
  ]
  db.transcripts[F.voiceMemo] = [
    { start: 0, end: 3, text: '일러스트는 사람보다 사물 중심으로 가면 어떨까요.' },
    { start: 3, end: 6, text: '대화 창, 폴더, 카메라 세 가지로 장면을 나누고요.' },
    { start: 6, end: 9, text: '색은 브랜드 색에 강조색 하나씩만 쓰려고 합니다.' },
  ]
  for (const id of [F.driveVideo, F.screenRec]) {
    db.transcripts[id] = [
      { start: 0, end: 1.6, text: '(첫 화면: 팀과 바로 이야기하세요)' },
      { start: 1.6, end: 3.8, text: '(두 번째 화면으로 넘어감: 파일은 한곳에)' },
      { start: 3.8, end: 6, text: '(세 번째 화면으로 넘어감: 회의도 여기서)' },
    ]
  }

  db.ext.fileText = fileText
}
