#!/usr/bin/env bash
# git 으로 설치한 NASlack 을 최신 버전으로 올린다: DB 백업 → 새 소스 받기 → 빌드 → 재시작
#   scripts/update.sh
set -euo pipefail
cd "$(dirname "$0")/.."
# git pull 이 이 파일을 바꿔도 안전하도록 전체를 함수로 읽은 뒤 실행한다
main() {
  local label="com.naslack.server" plist="$HOME/Library/LaunchAgents/com.naslack.server.plist"
  local old new data managed=0

  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "git 으로 받은 폴더가 아닙니다." >&2; exit 1; }
  if ! git diff --quiet HEAD --; then
    echo "직접 고친 파일이 있어 멈춥니다. 커밋하거나 되돌린 뒤 다시 실행하세요:" >&2
    git status --short --untracked-files=no >&2
    exit 1
  fi

  # 자동 실행이 이 폴더의 것일 때만 재시작한다
  if [ -f "$plist" ] && [ "$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$plist" 2>/dev/null)" = "$(pwd)/server" ]; then managed=1; fi
  data="${NASLACK_DATA:-}"
  if [ -z "$data" ] && [ "$managed" = 1 ]; then
    data="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:NASLACK_DATA' "$plist" 2>/dev/null || true)"
  fi
  data="${data:-data}"

  old="$(git rev-parse --short HEAD)"
  git fetch --quiet
  git merge-base --is-ancestor HEAD '@{u}' || { echo "이 폴더에 따로 만든 커밋이 있어 자동으로 합칠 수 없습니다. git pull 을 직접 실행하세요." >&2; exit 1; }

  if [ -f "$data/naslack.db" ]; then
    mkdir -p "$data/update-backups"
    local bak="$data/update-backups/naslack-$(date +%Y%m%d-%H%M%S)-$old.db"
    sqlite3 "$data/naslack.db" ".timeout 10000" ".backup '$bak'"
    echo "▶ DB 백업: $bak"
  fi

  git merge --ff-only --quiet '@{u}'
  new="$(git rev-parse --short HEAD)"
  echo "▶ $old → $new, 빌드합니다"
  if ! { pnpm install --frozen-lockfile && pnpm build; }; then
    echo "빌드에 실패했습니다. 서버를 재시작하지 않았습니다." >&2
    echo "이전 버전으로 되돌리기: git reset --keep $old && pnpm install --frozen-lockfile && pnpm build" >&2
    exit 1
  fi

  if [ "$managed" = 1 ] && launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
    launchctl kickstart -k "gui/$(id -u)/$label"
    echo "▶ 완료. 서버를 재시작했습니다."
  else
    echo "▶ 완료. 켜 둔 서버가 있으면 끄고 pnpm start 로 다시 실행하세요."
  fi
}
main "$@"; exit
