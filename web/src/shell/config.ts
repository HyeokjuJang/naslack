/**
 * 앱 셸(첫 화면 · 서버 목록 · 데모) 설정과 문구.
 * 값은 앱 빌드 때 VITE_* 로 정해진다 (app/README.md).
 */
import type { ProbeErrorCode } from './state'
import { DEFAULT_REVIEW_HASH } from './reviewHash'

const env = import.meta.env

/** 소개 · 설치 안내 페이지. 끝의 `/` 는 뺀다. */
export const LANDING_URL = (env.VITE_LANDING_URL || 'https://naslack.spade6.dev').replace(/\/+$/, '')

/** 첫 화면에 "데모 둘러보기" 버튼을 보일지 (기본 켬) */
export const PUBLIC_DEMO = env.VITE_PUBLIC_DEMO !== '0'

/** sha256("naslack-review:" + 아이디 소문자 + ":" + 비밀번호). VITE_REVIEW_HASH 가 없으면 reviewHash.ts 의 기본값. */
export const REVIEW_HASH = (env.VITE_REVIEW_HASH || DEFAULT_REVIEW_HASH).trim().toLowerCase()

/** 서버 주소 칸에 넣으면 어디에도 접속하지 않고 데모 로그인 화면으로 가는 주소 */
export const DEMO_ADDRESSES = ['demo', 'demo.naslack.app']

/** HTTPS 인증서 안내 */
export const HTTPS_GUIDE_URL = `${LANDING_URL}/start/#https`

/** 설치 안내. 개인 정보는 싣지 않는다 (어느 기기에서 왔는지만). */
export const startGuideUrl = (platform: string | null) => `${LANDING_URL}/start/?from=app${platform ? `&platform=${platform}` : ''}`

export const ADDRESS_PLACEHOLDER = '회사이름.ts.net 또는 192.168.0.10'

export interface ProbeErrorCopy {
  title: string
  body?: string
  /** 인증서 해결 방법 세 가지와 안내 링크를 함께 보인다 */
  httpsGuide?: boolean
}

export const PROBE_ERRORS: Record<ProbeErrorCode, ProbeErrorCopy> = {
  dns: { title: '주소를 찾을 수 없습니다.', body: '철자를 확인하세요.' },
  timeout: { title: '응답이 없습니다.', body: '사내 Wi-Fi나 Tailscale에 연결되어 있는지 확인하세요.' },
  refused: { title: '응답이 없습니다.', body: '사내 Wi-Fi나 Tailscale에 연결되어 있는지 확인하세요.' },
  not_naslack: { title: 'NASlack 서버가 아닙니다.', body: '주소를 다시 확인하세요.' },
  tls_untrusted: { title: '이 서버의 인증서를 기기가 신뢰하지 않습니다.', body: '관리자가 아래 방법 중 하나로 서버를 설정하면 연결할 수 있습니다.', httpsGuide: true },
  cleartext_blocked: { title: 'HTTPS 주소가 필요합니다.', body: '사내망 밖의 서버는 https:// 주소로만 연결할 수 있습니다.', httpsGuide: true },
}

/** 기기가 신뢰하는 인증서를 쓰는 세 가지 방법 */
export const HTTPS_FIXES = ['Tailscale 주소(…ts.net)로 연결하기', "회사 도메인에 Let's Encrypt 인증서 달기", 'Cloudflare Tunnel로 연결하기']

export const INSECURE_HTTP_WARNING = { title: '이 주소는 암호화되지 않습니다.', body: '회의 · 음성 메시지는 HTTPS에서만 됩니다.' }

export const NO_SERVER_POINTS = [
  'NASlack은 회사 맥미니 한 대에 설치해 쓰는 메신저 · 드라이브 · 화상회의입니다.',
  '이미 회사에서 쓰고 있다면 관리자에게 주소나 초대 링크를 받으세요.',
  '처음이라면 설치 방법을 안내해 드립니다.',
]
