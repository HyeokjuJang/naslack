/// <reference types="vite/client" />

/** 앱 셸 빌드(vite.app.config.ts)에서만 쓰는 값. 서버에 실리는 일반 빌드는 읽지 않는다. */
interface ImportMetaEnv {
  /** 소개 페이지 주소 (기본: workers.dev) */
  readonly VITE_LANDING_URL?: string
  /** '0' 이면 첫 화면의 "데모 둘러보기" 버튼을 숨긴다 */
  readonly VITE_PUBLIC_DEMO?: string
  /** 심사용 계정의 sha256 (app/README.md 참고). 평문 비밀번호는 빌드에 들어가지 않는다. */
  readonly VITE_REVIEW_HASH?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
