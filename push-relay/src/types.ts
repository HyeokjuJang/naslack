export interface RelayEnv {
  /** 이용권 push:<licenseId> → { until: ms, seats: n|null } */
  ENTITLEMENTS: KVNamespace
  /** Workers Rate Limiting 바인딩. 없으면 (테스트) Worker 메모리 안의 간단한 제한을 쓴다 */
  RATE_LIMITER?: RateLimit
  LICENSE_PUBLIC_KEY: string
  REVOKED?: string
  APNS_TOPIC: string
  // 비밀값 (wrangler secret put)
  APNS_KEY_P8?: string
  APNS_KEY_ID?: string
  APNS_TEAM_ID?: string
  FCM_SERVICE_ACCOUNT?: string
  /** 공식 앱 푸시 구독 (D1, migrations/0001_billing.sql). 없으면 코드 결제 경로를 쓰지 않는다 */
  BILLING?: D1Database
  /** 코드 발급(claim) 속도 제한: IP 별. 없으면 메모리 안의 간단한 제한 */
  CLAIM_LIMITER?: RateLimit
  /** App Store Server API 키 (App Store Connect → 사용자 및 액세스 → 통합 → 앱 내 구입) */
  APPLE_IAP_KEY_P8?: string
  APPLE_IAP_KEY_ID?: string
  APPLE_IAP_ISSUER_ID?: string
  /** Google Play Developer API 서비스 계정 JSON. 없으면 FCM_SERVICE_ACCOUNT 를 쓴다 (Play Console 에서 권한을 줘야 한다) */
  PLAY_SERVICE_ACCOUNT?: string
  /** 안드로이드 패키지 이름. 없으면 APNS_TOPIC */
  ANDROID_PACKAGE?: string
  /** 있으면 스토어 알림 웹훅 주소에 ?key=<값> 이 있어야 받는다 */
  NOTIFY_SECRET?: string
  /**
   * 테스트 전용. 설정하면 APNs/FCM/OAuth 요청을 진짜 주소 대신 이 주소로 보낸다:
   *   APNs production → {TEST_UPSTREAM}/apns/production/3/device/<token>
   *   APNs sandbox    → {TEST_UPSTREAM}/apns/sandbox/3/device/<token>
   *   FCM             → {TEST_UPSTREAM}/fcm/v1/projects/<id>/messages:send
   *   OAuth 토큰       → {TEST_UPSTREAM}/oauth/token
   * 배포 설정(wrangler.jsonc vars)에는 넣지 않는다.
   */
  TEST_UPSTREAM?: string
}

export interface RelayMessage {
  provider: 'apns' | 'fcm'
  token: string
  env?: 'production' | 'sandbox'
  ct: string
  badge?: number
  collapse?: string
  priority?: 'high' | 'normal'
}

export type SendResult = { status: 'ok' } | { status: 'unregistered' } | { status: 'error'; error: string }
