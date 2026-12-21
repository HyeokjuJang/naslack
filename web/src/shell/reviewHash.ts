/**
 * 스토어 심사용 계정의 기본 해시: sha256("naslack-review:review@naslack.app:<비밀번호>").
 * 비밀번호 자체는 저장소에 두지 않고 App Store Connect · Play Console 심사 메모에만 적는다.
 * 빌드할 때 VITE_REVIEW_HASH 를 주면 그 값이 이긴다.
 */
export const DEFAULT_REVIEW_HASH = 'dcf676325c3a6d764aa918a4111d6df4b781f04aafe898cce6eb753ab851c291'
