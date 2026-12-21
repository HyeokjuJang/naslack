# naslack-push — 앱 푸시 중계 서버 (Cloudflare Worker)

NASlack 서버가 기기 키로 암호화한 알림(`ct`)을 받아 **iOS 는 APNs 로 직접, Android 는 FCM HTTP v1 로** 전달한다. 공식 NASlack 앱의 알림에 쓰는 서버의 소스다.
내용은 암호문만 지나가고, 토큰·암호문·요청 내용은 저장하거나 로그에 남기지 않는다.

웹앱(PWA) 알림은 이 서버를 거치지 않는다. 각 NASlack 서버가 브라우저 푸시 서비스로 직접 보낸다.

| 경로 | 하는 일 |
|---|---|
| `POST /v1/send` | `{ messages: [...] }` (최대 100개) → `{ results: [...] }` (같은 순서, `ok` / `unregistered` / `error`) |
| `GET /v1/status` | 이용권 상태 |
| `POST /v1/iap/claim` | 스토어 구독을 확인하고 활성화 코드(`NSP-…`)를 돌려준다 |

인증은 `Authorization: Bearer <활성화 코드 또는 라이선스>`.

## 파일

- `src/index.ts` — 경로·인증·이용권·속도 제한·메시지 확인
- `src/apns.ts` — APNs (ES256 JWT, 50분 캐시)
- `src/fcm.ts` — FCM HTTP v1 (서비스 계정 RS256 JWT → OAuth 접근 토큰, 50분 캐시), 데이터 전용 메시지
- `src/jwt.ts` — WebCrypto JWT 서명
- `../shared/license.ts` — 라이선스 검증 (update-server 와 공용, wrangler 가 묶어 넣는다)
- `test/relay.test.ts` — 시험 (`npm test`)

## 시험

```sh
cd push-relay
npm install
npm test          # node --test (Node 22.18 이상). 외부 요청·KV 는 가짜
npm run typecheck
```

## 규약 (v1)

서버·중계·앱이 이 규약을 함께 쓴다.

### 기기 키와 암호문
- 기기 키 `k`: 앱이 서버마다 만든 무작위 32바이트, base64url. 등록 때 서버에 보낸다 (로그인 세션 + TLS).
- 평문 (UTF-8 JSON): `{ "v":1, "d":"<기기 id>", "o":"<서버 origin>", "title":"…", "body":"…", "url":"/c/…", "tag":"…", "kind":"dm|mention|thread|meeting|…", "ws":"<워크스페이스 이름>", "badge":3 }`
- 암호화: AES-256-GCM, 무작위 12바이트 nonce, AAD = ASCII `naslack-push-v1`. `ct = base64url(nonce ‖ ciphertext ‖ tag16)`.
- 크기: base64 뒤 `ct` 가 3,000자를 넘지 않게 서버가 body 를 줄인다 (APNs 4KB, FCM 4KB 데이터 한도 안).

### 앱 → 고객 서버
- `POST /api/push/app-devices` (requireUser) `{ provider:"apns"|"fcm", token, key, platform:"ios"|"android", env:"production"|"sandbox", appVersion, label }` → `{ id }`. 같은 token 이 있으면 그 행을 이 사용자/키로 갱신.
- `DELETE /api/push/app-devices/:id` (본인 것만). 로그아웃 때 앱이 먼저 부른다.
- `GET /api/push/config` 응답에 `appDevices` 목록과 `appPush: { available: boolean, reason?: "no_license"|"not_commercial"|"no_entitlement"|"relay_error", until?: number }` 추가.

### 고객 서버 → 중계 서버
- `POST {relay}/v1/send`, `Authorization: Bearer <라이선스 NASLACK1…>`, `content-type: application/json`
  ```json
  { "messages": [ { "provider":"apns", "token":"…", "env":"production", "ct":"…", "badge":3, "collapse":"n_abc", "priority":"high" } ] }
  ```
  최대 100개. 응답 200: `{ "results": [ { "status":"ok" } | { "status":"unregistered" } | { "status":"error", "error":"…" } ] }` (같은 순서).
  401 라이선스 오류, 402 이용권 없음/만료, 403 상업용 아님, 413 너무 많음, 429 속도 제한 (`retry-after`).
- `GET {relay}/v1/status` (같은 인증) → `{ "license": { "id", "kind" }, "push": { "active": true, "until": 1798675200000, "seats": 30 } }`
- 고객 서버는 402/403 을 받으면 1시간, 429 면 retry-after 만큼 앱 기기 발송을 멈춘다. `unregistered` 기기는 지운다.

### 중계 서버 → APNs / FCM
- APNs: `POST https://api.push.apple.com/3/device/<token>` (env=sandbox 면 `api.sandbox.push.apple.com`), 헤더 `authorization: bearer <JWT>` (50분 캐시), `apns-topic: dev.spade6.naslack`, `apns-push-type: alert`, `apns-priority: 10|5`, `apns-collapse-id`. 본문:
  `{ "aps": { "alert": { "title":"NASlack", "body":"새 알림이 있습니다" }, "mutable-content":1, "badge":3, "sound":"default" }, "ct":"…" }`
  410 또는 400 BadDeviceToken/Unregistered → `unregistered`.
- FCM: `POST https://fcm.googleapis.com/v1/projects/<id>/messages:send`, OAuth 토큰 (서비스 계정 JWT RS256 → 50분 캐시). **데이터 전용** 메시지: `{ "message": { "token", "data": { "ct":"…", "v":"1" }, "android": { "priority":"HIGH"|"NORMAL", "collapse_key", "ttl":"86400s" } } }`. 404 / UNREGISTERED / INVALID_ARGUMENT(token) → `unregistered`.
- 비밀값 (wrangler secret): `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `FCM_SERVICE_ACCOUNT` (JSON). 공개값 (vars): `LICENSE_PUBLIC_KEY` (update-server 와 같음), `REVOKED`, `APNS_TOPIC`. KV 바인딩 `ENTITLEMENTS`: 키 `push:<licenseId>` → `{ "until": ms, "seats": n|null }`. owner 라이선스는 이용권 없이 통과.

### 앱이 받았을 때
- iOS: Notification Service Extension 이 App Group 키체인에서 서버별 기기 키들을 읽어 `ct` 를 풀고 제목/본문/스레드 식별자/배지를 바꾼다. 실패하면 "새 알림이 있습니다" 그대로. 알림 `userInfo` 에 복호화한 `o`, `url` 을 넣어 탭할 때 이동.
- Android: 데이터 메시지를 expo-notifications 백그라운드 작업이 받아 JS 에서 풀고 로컬 알림으로 표시 (채널: messages / meetings / work / system).
- 앱이 앞에 떠 있으면 표시하지 않는다. 알림을 누르면 `o` 가 지금 서버면 `url` 로 이동, 아니면 그 서버로 전환 확인.
