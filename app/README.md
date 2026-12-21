# NASlack 앱 (app/)

Tauri 2 로 만든 NASlack 앱입니다. macOS · Windows · iPhone · iPad · Android 가 같은 코드입니다.

- 앱에 **내장된 화면** (`web/dist-app`): 서버 주소 입력, 서버 목록, 연결 실패 화면, 심사용 데모. 네트워크에 나가지 않습니다.
- **연결한 회사 서버의 화면**: 그 서버가 주는 웹 화면을 창에 그대로 띄웁니다. 앱은 일곱 명령짜리 다리(알림 · 배지 · 바깥 링크 · 회의 창 · 서버 바꾸기)만 놓습니다.

`app/` 은 pnpm 워크스페이스 밖에 있고 npm 을 씁니다 (`update-server/` 와 같은 방식). 서버 릴리스(`tools/release/release.mjs`)와는 무관합니다.

```
app/
  package.json            @tauri-apps/cli 고정 (2.12.6)
  src-tauri/
    tauri.conf.json       identifier dev.spade6.naslack, 내장 화면의 CSP, naslack:// 링크
    build.rs              앱 명령 14개를 권한 목록에 올린다 (적지 않은 명령은 부를 수 없다)
    permissions/bridge.toml   bridge(서버 화면용 7개) · local-shell(내장 화면용)
    capabilities/default.json 내장 화면에만 local-shell. remote 항목 없음
    src/lib.rs            창, 내비게이션 정책, 내려받기, 메뉴
    src/servers.rs        servers.json, 내장 화면 전용 명령, 연결 감시
    src/bridge.rs + init.js   서버 화면용 명령 7개, 창에 심는 스크립트
    src/probe.rs          주소 다듬기와 연결 확인 (단위 테스트)
    src/deeplink.rs       naslack://open?server=…&path=…
    src/selftest.rs       자동 점검용 (기본 빌드에는 들어가지 않는다)
    Info.plist · Entitlements.plist   macOS: 카메라 · 마이크 · 사내망 http
```

## 준비물

| | |
|---|---|
| Node 22, pnpm 10 | 내장 화면(`web/`)을 빌드합니다 |
| Rust (rustup, stable. 1.100 에서 확인) | `rustup target add aarch64-apple-darwin x86_64-apple-darwin aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android` |
| Xcode + iOS 시뮬레이터 | iPhone · iPad 빌드 |
| Android SDK + NDK 28.2, JDK 17 | `export ANDROID_HOME=~/Library/Android/sdk NDK_HOME=$ANDROID_HOME/ndk/28.2.13676358 JAVA_HOME=/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home` |

```sh
cd app
npm ci
```

## 실행 · 빌드

```sh
# 데스크톱 개발 실행: web 의 dev:app (http://localhost:5174) 을 띄우고 앱 창을 연다
npm run dev

# 테스트 (주소 다듬기 · 연결 확인 · 링크 검증 · 저장 형식)
npm test

# 데스크톱 배포 빌드 (.app + .dmg, Windows 에서는 NSIS 설치 파일)
npm run build

# 서명 없이 .app 만 빨리 만들어 보기
npm run build:debug        # src-tauri/target/debug/bundle/macos/NASlack.app
```

`npm run dev` / `npm run build` 는 `web/` 에서 `pnpm dev:app` / `pnpm build:app` 을 먼저 돌립니다 (tauri.conf.json 의 `beforeDevCommand` / `beforeBuildCommand`, 작업 폴더 `../../web`). 5174 포트를 다른 프로세스가 쓰고 있으면 `dev:app` 이 실패하므로 먼저 끄거나, 이미 떠 있는 것을 그대로 쓰려면 `npm run dev -- --config '{"build":{"beforeDevCommand":""}}'` 로 실행합니다.

macOS 의 카메라 · 마이크는 `.app` 번들에서만 됩니다 (`npm run dev` 의 맨 실행 파일에는 Info.plist 가 없어 `navigator.mediaDevices` 가 없습니다). 회의는 `build:debug` 로 만든 `.app` 으로 확인합니다.

### iPhone · iPad / Android

`src-tauri/gen/apple`, `src-tauri/gen/android` 는 `tauri ios init` / `tauri android init` 으로 만들어 저장소에 넣어 두었습니다 (빌드 산출물은 .gitignore).

```sh
npm run ios:dev           # 시뮬레이터 / 기기
npm run android:dev
npm run ios:build         # TestFlight 용
npm run android:build -- --aab
```

실제로 돌려 본 것 (2026-11-26, 화면 캡처로 확인):

- iPhone 시뮬레이터(iOS 26.5): 첫 화면, 키보드, 가로 화면, HTTP 경고, 사내 HTTP 서버 연결과 초기 설정 화면, 서버 목록, 데모, 딥 링크(같은 서버 · 초대 · 다른 서버 확인 · 앱이 꺼진 상태에서 열기)
- iPad 시뮬레이터: 첫 화면, 데모(세로)
- Android 14 폰 에뮬레이터: 첫 화면, 키보드, 서버 연결과 초기 설정 화면, 딥 링크, 알림 권한 요청과 알림 표시
- Android 릴리스 APK(서명 없음)는 빌드까지만 했습니다.

아직 하지 않은 것: Android 태블릿 실행, 릴리스 빌드 실행, 실제 기기의 카메라 · 마이크와 회의, 스토어 서명.

생성된 프로젝트에 넣어 둔 설정 (다시 만들면 같은 내용을 넣어야 합니다):

- **iOS `gen/apple/naslack-app_iOS/Info.plist`**: `NSCameraUsageDescription`(화상회의와 영상 메시지에 카메라를 사용합니다), `NSMicrophoneUsageDescription`, `NSLocalNetworkUsageDescription`(회사 안의 NASlack 서버에 연결합니다), `NSAppTransportSecurity { NSAllowsLocalNetworking: true }` (**`NSAllowsArbitraryLoads` 는 쓰지 않습니다**), `ITSAppUsesNonExemptEncryption` false, 기기 1,2(iPhone · iPad), iPad 모든 방향, `UIRequiresFullScreen` 없음, `UIBackgroundModes` 없음. `naslack` URL 스킴은 deep-link 플러그인이 설정에서 넣습니다.
- **iOS 서명**: `bundle.iOS.developmentTeam` 을 tauri.conf.json 에 넣거나 `APPLE_DEVELOPMENT_TEAM` 환경 변수로 줍니다 (저장소에는 팀 ID 를 넣어 두지 않았습니다).
- **Android `AndroidManifest.xml`**: `INTERNET`, `CAMERA`, `RECORD_AUDIO`, `MODIFY_AUDIO_SETTINGS`, `POST_NOTIFICATIONS`, `android:networkSecurityConfig="@xml/network_security_config"`, `windowSoftInputMode="adjustResize"`. `res/xml/network_security_config.xml` 은 평문 허용 + 신뢰 기준 `system` 만. (템플릿은 디버그 빌드에서만 평문을 허용합니다.)

## 빌드 값

| 변수 | 뜻 |
|---|---|
| `VITE_REVIEW_HASH` | 심사용 계정의 해시. 주지 않으면 `web/src/shell/reviewHash.ts` 의 기본값(계정 `review@naslack.app`)을 씁니다. 비밀번호를 바꿀 때만 줍니다. |
| `VITE_LANDING_URL` | 소개 · 설치 안내 페이지 주소 (기본 `https://naslack.spade6.dev`). |
| `VITE_PUBLIC_DEMO` | `0` 이면 첫 화면의 "데모 둘러보기" 버튼을 숨깁니다 (기본: 보임). |

## 보안 모델

- **서버 화면이 부를 수 있는 것은 일곱 명령뿐**: `app_ready`, `app_info`, `notify`, `set_badge`, `open_external`, `open_window`, `switch_server`. 저장소 · 파일 · 셸에 닿는 명령은 없습니다. Tauri 플러그인 명령(store, opener, notification 등)과 core 명령은 어느 화면에도 주지 않았습니다.
- 이 권한은 `capabilities/` 에 적혀 있지 않고, **사용자가 연결한 origin 하나에만 실행 중에** 줍니다 (`Shell::attach`). 명령마다 부른 문서의 주소도 다시 확인합니다 (Tauri 는 준 권한을 거둘 수 없어, 서버를 바꾼 뒤의 전 서버는 여기서 걸러집니다).
- 서버 목록 · 연결 · 데모 명령은 내장 화면만 부를 수 있고, **방금 NASlack 서버로 확인된 주소**에만 연결합니다.
- `init.js` 는 연결된 서버의 문서가 아니면 아무것도 하지 않습니다 (SSO 로그인 제공자, 그 밖의 모든 origin).
- 창에는 내장 화면과 연결된 서버만 띄웁니다. 다른 origin 으로의 이동은 취소하고 시스템 브라우저로 넘깁니다. 예외는 SSO 로그인 중(`/api/auth/sso/start` 부터 서버로 돌아올 때까지)뿐입니다.
- `open_external` 은 http/https 만 엽니다.
- **TLS 검증은 끄지 않습니다.** 인증서를 기기가 믿지 못하면 `tls_untrusted` 안내를 보일 뿐입니다. macOS · iOS · Windows 는 OS 의 검증기를 쓰고 (키체인에 설치한 사내 인증서도 통과), Android 는 앱에 내장된 공인 루트로 검증합니다.
- http 는 사내망 주소(사설 IP, 100.64/10, 링크 로컬, localhost, `*.local`, 점 없는 이름)에만 허용합니다.
- `naslack://` 링크의 값은 검증합니다: 서버는 http/https origin, 경로는 `/` 로 시작하는 화면 경로 (`//`, `\`, `#`, `://`, `/api/…`, `/ws` 거부). 다른 서버의 링크는 확인 화면을 거친 뒤에만 연결합니다.
- 알려진 한계: 암호화되지 않은 사내 http 서버에서는 같은 망의 공격자가 화면에 스크립트를 끼워 넣어 다리를 부를 수 있습니다. 할 수 있는 일은 가짜 알림, http(s) 주소 열기, 회의 창 열기, 서버 목록으로 보내기까지입니다.

### 계획과 달라진 점

- **tauri-plugin-dialog 를 쓰지 않습니다.** 이 플러그인은 모든 문서의 `window.confirm` 을 Promise 를 돌려주는 함수로 바꿔 놓습니다. 서버 화면의 `if (confirm('삭제할까요?'))` 가 묻지도 않고 항상 참이 되어, 삭제가 확인 없이 실행됩니다. 휴대폰의 "파일 내려받기는 서버 0.3.0 이상에서 됩니다" 안내는 화면 안의 작은 안내로 대신했습니다.
- **`naslack-bridge://` 대체 경로는 꺼 두었습니다** (`bridge.rs` 의 `NAV_BRIDGE = false`, 파서와 테스트만 있음). 확인한 세 플랫폼에서 Tauri IPC 가 되고, 이 방식은 어느 프레임이 보냈는지 알 수 없어서입니다.
- 내장 화면의 권한은 `local-shell` 하나입니다 (계획의 core 기본 권한 · 플러그인 권한은 화면이 쓰지 않아 뺐습니다).
- 실행 중에 새로 연결한 서버에는 `#k=<실행마다 바뀌는 값>` 으로 "앱 안"임을 알립니다 (창을 만든 뒤에는 심어 둔 스크립트를 바꿀 수 없어서. 스파이크에서 확인한 방식).
- 앱 아이콘 배지는 Tauri 2.12 에서 데스크톱만 지원합니다. iPhone · Android 에서는 `set_badge` 가 아무 일도 하지 않습니다.
- `beforeDevCommand` / `beforeBuildCommand` 는 `{ script, cwd: "../../web" }` 모양입니다 (문자열로 적으면 작업 폴더가 `app/` 이라 `../../web` 이 저장소 밖을 가리킵니다).
- 서버의 `/api/app-info` 가 버전을 주지 않으면 연결 확인 결과의 `version` 은 `null` 입니다 (화면은 쓰지 않습니다).

## 자동 점검 (selftest)

`--features selftest` 로 빌드한 앱은 환경 변수 `NASLACK_SELFTEST=<폴더>` 가 있을 때, 그 폴더의 `cmd-*.js` 를 창에서 실행해 결과를 `out-*.json` 에 쓰고, 내비게이션 판단 · 화면 불러오기 · 연결 감시를 `log.txt` 에 적습니다. `NASLACK_SELFTEST_NO_BROWSER=1` 이면 시스템 브라우저를 실제로 열지 않습니다. **배포 빌드에는 이 기능이 컴파일되지 않습니다** (`npm run build` 는 feature 를 켜지 않습니다).

```sh
npx tauri build --debug --bundles app --features selftest --config '{"identifier":"dev.spade6.naslack.selftest"}'
NASLACK_SELFTEST=/tmp/st src-tauri/target/debug/bundle/macos/NASlack.app/Contents/MacOS/naslack-app
```

identifier 를 바꿔 실행하면 실제 앱의 저장 데이터(`~/Library/Application Support/dev.spade6.naslack`)를 건드리지 않습니다.

## 확인한 것

### 스파이크 (버리는 앱, Tauri 2.12.7 / wry 0.57.4)

| 항목 | macOS | iOS 26.5 시뮬레이터 | Android 14 에뮬레이터 |
|---|---|---|---|
| 실행 중에 준 원격 권한으로 서버 화면에서 IPC | 됨 (http) | 됨 (http, https) | 됨 (http) |
| 권한 없는 origin · 내장 화면 전용 명령 거부 | 됨 | 됨 | 됨 |
| 심는 스크립트가 서버 문서의 첫 스크립트보다 먼저 실행 | 됨 | 됨 | 됨 |
| 서버 화면에서 내장 화면으로 돌아오기 | 됨 | 됨 | 됨 |
| 다른 origin 으로의 이동 취소 | 됨 | 됨 | 됨 |
| 쿠키 · localStorage 가 재시작 뒤에도 남음 | 됨 | 됨 | 됨 |
| store 플러그인 저장 | 됨 | 됨 | 됨 |
| `window.confirm()` | 대화 상자 없이 false | 대화 상자 없이 false | 실제 대화 상자 |
| `<a download>` 저장 (`on_download`) | 됨 | 이벤트 없음 | 이벤트 없음 |
| 믿지 못하는 HTTPS 인증서 | - | 화면 이벤트가 전혀 없음 | - |
| Windows (WebView2) | 확인 못 함 | | |

### 이 구현 (macOS, 디버그 `.app` 번들 + selftest, 2026-11-26)

| 항목 | 결과 |
|---|---|
| `cargo test` 28개 (자체 서명 인증서 -> `tls_untrusted`, 요청이 나가지 않음 포함) | 통과 |
| 첫 화면이 `tauri://localhost` 에서 CSP 와 함께 뜸 | 됨 |
| 주소 입력 -> 확인 -> 암호화 경고 -> 연결 -> 서버의 로그인 -> 채널 목록 | 됨 (127.0.0.1, 사내 IP) |
| 다시 켜면 서버 화면으로 바로 (로그인 유지) | 됨 (프로세스 시작에서 문서 완료까지 약 0.4초) |
| 서버를 끄고 켜면 연결 실패 화면, 서버를 켜면 스스로 복구 | 됨 (창이 보이는 동안) |
| 쓰는 중에 서버가 꺼진 채 새로 고침 -> 연결 실패 화면 | 됨 (약 1.5초) |
| 명령 표: 서버 화면에서 다리 7개만 되고 나머지(내장 화면 전용 6개, 플러그인 · core 13개)는 거부 | 됨 (메인 창, 회의 창) |
| 다른 origin (SSO 제공자 흉내): `__NASLACK_APP__` 없음, 모든 명령 거부 | 됨 |
| SSO 흐름 동안만 다른 origin 허용, 끝나면 다시 취소 | 됨 |
| 전에 연결했던 서버로의 이동 · iframe 취소 | 됨 |
| 오류 안내: 인증서 · HTTPS 필요 · 주소 없음 · 응답 없음 | 됨 |
| 데모 켜기 · 다시 켜도 유지 · 나가기, 데모에서 바깥 요청 차단 | 됨 |
| 옛 서버(app-info 없음): 연결, 로그인 화면의 "서버" 버튼, `window.open` · 새 탭 링크 -> 회의 창, 바깥 링크 -> 브라우저 | 됨 |
| 내려받기가 다운로드 폴더에 저장되고 안내가 뜸 | 됨 |
| Dock 배지 | 됨 |
| `naslack://` 링크: 같은 서버 이동, 다른 서버 확인 화면 -> 게스트 연결(목록에 남기지 않음), 잘못된 링크 무시 | 됨 |
| `npm run dev` (devUrl `http://localhost:5174`) | 됨 |
| 알림 띄우기 | 호출 성공까지만 확인 (화면의 배너와 눌렀을 때의 이동은 확인 못 함) |
| 시스템 브라우저가 실제로 열리는지 | 확인 안 함 (점검 중에는 열지 않게 막아 둠) |
| 카메라 · 마이크 · 회의 | 확인 안 함 |
| `.dmg` 만들기 | 이 기기의 점검 환경에서 `hdiutil create` 가 실패해 확인 못 함 (`.app` 은 됨) |
| iOS 시뮬레이터 · Android 에뮬레이터 | 위 "실제로 돌려 본 것" 참고 |
| Windows | 확인 못 함 |

## 알려진 제한

- 휴대폰에서는 앱이 열려 있을 때만 알림이 옵니다 (푸시 중계 서버 없음).
- macOS · iOS 의 WebView 는 `window.confirm()` 을 띄우지 않고 false 를 돌려줍니다. 서버 화면이 자체 확인 창을 쓰는 버전(0.3.0)이어야 삭제 같은 동작이 됩니다.
- 연결 실패 화면의 5초 재시도는 창이 보일 때만 돕니다 (다른 창에 완전히 가려져 있으면 쉬고, 다시 보이면 곧바로 시도).
- 서버 화면 안의 다른 origin iframe 은 뜨지 않고 그 주소가 시스템 브라우저로 열립니다 (WebView 가 프레임 구분 없이 주소만 알려 줍니다). 지금 웹 화면에는 같은 origin 의 PDF 미리보기 iframe 뿐입니다.
- macOS 에서 창을 닫으면 앱은 Dock 에 남습니다 (알림 유지). 끝내려면 ⌘Q.
