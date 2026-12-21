#!/usr/bin/env bash
# 맥미니 로그인 시 NASlack 자동 실행 (launchd LaunchAgent)
# scripts/naslack-run.sh 를 거쳐 실행한다 (업데이트 뒤 새 버전이 계속 죽으면 이전 버전으로 되돌림)
#   NASLACK_STORAGE=/Volumes/NASRAID/naslack HTTPS=1 scripts/install-launchd.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
NODE="$(command -v node)"
LABEL="com.naslack.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$HOME/Library/LaunchAgents" "$ROOT/data/logs"

env_entries=""
for k in NASLACK_DATA NASLACK_STORAGE HTTPS HTTPS_PORT TLS_CERT TLS_KEY PORT RTC_ANNOUNCED_IP RTC_PUBLIC_IP RTC_PORT PUBLIC_URL S3_PORT S3_PUBLIC_URL OLLAMA_URL EMBED_MODEL; do
  v="${!k:-}"
  [ -n "$v" ] && env_entries+="    <key>$k</key><string>$v</string>"$'\n'
done

cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>WorkingDirectory</key><string>$ROOT/server</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$ROOT/scripts/naslack-run.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>NASLACK_NODE</key><string>$NODE</string>
$env_entries  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$ROOT/data/logs/server.log</string>
  <key>StandardErrorPath</key><string>$ROOT/data/logs/server.err.log</string>
</dict>
</plist>
PL

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# bootout 은 비동기라 바로 bootstrap 하면 "5: Input/output error" 로 실패할 수 있다 → 내려갈 때까지 기다렸다가 몇 번 시도
for i in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 1; done
ok=0
for i in 1 2 3 4 5; do
  if launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then ok=1; break; fi
  sleep 2
done
[ "$ok" = 1 ] || { echo "launchd 등록 실패. 다음을 직접 실행하세요: launchctl bootstrap gui/$(id -u) $PLIST" >&2; exit 1; }
echo "등록 완료: $PLIST"

# 실제로 뜨는지 확인 (처음에는 몇 초 걸린다)
if [ -n "${TLS_CERT:-}" ] || [ "${HTTPS:-}" = 1 ] || [ "${HTTPS:-}" = true ]; then URL="https://localhost:${HTTPS_PORT:-8443}"; else URL="http://localhost:${PORT:-8787}"; fi
up=0
for i in $(seq 1 30); do curl -kfs --max-time 2 "$URL/api/health" >/dev/null && { up=1; break; }; sleep 1; done
if [ "$up" = 1 ]; then echo "실행 확인: $URL"; else echo "아직 응답이 없습니다 ($URL). 로그를 확인하세요: $ROOT/data/logs/server.err.log" >&2; exit 1; fi
echo "로그: $ROOT/data/logs/server.log"
echo "중지: launchctl bootout gui/$(id -u)/$LABEL"
