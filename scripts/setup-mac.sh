#!/usr/bin/env bash
# NASlack 맥미니 설치 스크립트. 여러 번 돌려도 안전하다 (있는 것은 건너뛴다).
#   scripts/setup-mac.sh              필요한 프로그램·모델 설치 + 빌드
#   scripts/setup-mac.sh --autostart  위 작업 뒤 자동 실행 등록까지 (scripts/install-launchd.sh)
# 환경 변수: EMBED_MODEL, WHISPER_MODEL, WITH_WHISPER_MODEL=0 (받아쓰기 모델 건너뛰기)
set -euo pipefail
cd "$(dirname "$0")/.."

AUTOSTART=0
for a in "$@"; do
  case "$a" in
    --autostart) AUTOSTART=1 ;;
    -h|--help) sed -n '2,5p' scripts/setup-mac.sh | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "모르는 옵션: $a (--help 참고)" >&2; exit 2 ;;
  esac
done

say()  { printf "\n\033[1;34m▶ %s\033[0m\n" "$*"; }
ok()   { echo "  ✓ $*"; }
die()  { printf "\n\033[1;31m✗ %s\033[0m\n" "$*" >&2; exit 1; }
WARNINGS=()
warn() { printf "  \033[1;33m! %s\033[0m\n" "$*"; WARNINGS+=("$*"); }

say "이 맥 확인"
[ "$(uname -s)" = "Darwin" ] || die "macOS 에서만 설치할 수 있습니다."
[ "$(id -u)" != 0 ] || die "sudo 없이 실행하세요 (Homebrew 는 root 로 돌지 않습니다)."
[ "$(uname -m)" = "arm64" ] || warn "Apple Silicon 이 아닙니다. 검색 모델과 받아쓰기가 느릴 수 있습니다."
xcode-select -p >/dev/null 2>&1 || die "Xcode 명령줄 도구가 필요합니다. 터미널에서 xcode-select --install 을 실행하고, 설치가 끝나면 다시 실행하세요."
FREE_GB=$(df -g . | awk 'NR==2 {print $4}')
[ "$FREE_GB" -ge 10 ] || warn "디스크 여유가 ${FREE_GB}GB 입니다. 10GB 이상을 권장합니다."
ok "macOS $(sw_vers -productVersion), $(uname -m), 여유 공간 ${FREE_GB}GB"

# 방금 설치한 Homebrew 는 아직 PATH 에 없을 수 있다
if ! command -v brew >/dev/null 2>&1; then
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if [ -x "$b" ]; then eval "$("$b" shellenv)"; break; fi
  done
fi
command -v brew >/dev/null 2>&1 || die "Homebrew 가 필요합니다. https://brew.sh 의 설치 명령을 실행한 뒤 다시 실행하세요."
ok "Homebrew"

say "필요한 프로그램 확인"
# 실제로 쓰는 명령이 있는지로 판단한다 (예: Python 용 whisper 가 있어도 whisper-cli 는 따로 필요하다)
need() { # 명령 패키지
  if command -v "$1" >/dev/null 2>&1; then ok "$2"; else brew install "$2"; hash -r; fi
  command -v "$1" >/dev/null 2>&1 || die "$2 를 설치했지만 $1 명령을 찾지 못했습니다. 새 터미널에서 다시 실행하세요."
}
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

need ffmpeg ffmpeg
need ollama ollama
need whisper-cli whisper-cpp
if [ "$(node_major)" -lt 22 ]; then
  command -v node >/dev/null 2>&1 && echo "  Node $(node -v) 는 오래됐습니다. 22 이상을 설치합니다."
  if brew list --formula node >/dev/null 2>&1; then brew upgrade node; else brew install node; fi
  export PATH="$(brew --prefix)/bin:$PATH"
  hash -r
fi
[ "$(node_major)" -ge 22 ] || die "Node 22 이상이 필요합니다 (지금 $(node -v 2>/dev/null || echo 없음)). nvm 을 쓴다면 nvm install 22 를 실행하세요."
ok "Node $(node -v)"
need pnpm pnpm

ollama_up()   { curl -fs --max-time 3 http://127.0.0.1:11434/api/tags >/dev/null; }
wait_ollama() { for _ in $(seq 1 30); do ollama_up && return 0; sleep 1; done; return 1; }

say "Ollama 켜기"
if ! ollama_up; then
  brew services start ollama >/dev/null 2>&1 || true
  wait_ollama || true
fi

MODEL="${EMBED_MODEL:-embeddinggemma-2}"
pull_model() {
  ollama pull "$MODEL" && return 0
  # Homebrew 목록이 오래됐으면 옛 Ollama 가 깔려 새 모델을 못 받는다 (412: requires a newer version)
  brew list --formula ollama >/dev/null 2>&1 || return 1
  echo "  Ollama 를 업데이트하고 다시 시도합니다"
  brew update >/dev/null || true
  brew upgrade ollama || true
  brew services restart ollama >/dev/null 2>&1 || true
  wait_ollama || true
  ollama pull "$MODEL"
}
# 모델이 없어도 키워드 검색과 나머지 기능은 되므로, 실패해도 설치를 끝까지 한다
if ollama_up; then
  ok "Ollama 실행 중"
  say "검색 모델 내려받기: $MODEL (약 1.3GB)"
  pull_model || warn "검색 모델을 받지 못했습니다. 나중에 실행하세요: ollama pull $MODEL"
else
  warn "Ollama 가 켜지지 않았습니다. 켠 뒤 실행하세요: ollama pull $MODEL"
fi

if [ "${WITH_WHISPER_MODEL:-1}" = "1" ]; then
  mkdir -p models
  # 16GB 맥에도 부담 없는 압축판 (원본 1.6GB 와 정확도 차이가 거의 없고 메모리는 절반 이하)
  WM="models/${WHISPER_MODEL:-ggml-large-v3-turbo-q5_0.bin}"
  if [ -f "$WM" ]; then
    ok "받아쓰기 모델"
  else
    say "받아쓰기 모델 내려받기: $(basename "$WM") (약 550MB)"
    if curl -L --fail --retry 3 -o "$WM.part" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$(basename "$WM")"; then
      mv "$WM.part" "$WM"
    else
      rm -f "$WM.part"
      warn "받아쓰기 모델을 받지 못했습니다. 이 스크립트를 다시 실행하면 받습니다."
    fi
  fi
fi

say "패키지 설치 / 빌드"
pnpm install --frozen-lockfile
pnpm build

if [ "$AUTOSTART" = 1 ]; then
  say "자동 실행 등록"
  scripts/install-launchd.sh
fi

IP="$(ipconfig getifaddr "$(route -n get default 2>/dev/null | awk '/interface:/ {print $2}')" 2>/dev/null || true)"
say "설치 완료"
if [ "${#WARNINGS[@]}" -gt 0 ]; then
  echo "  확인할 것:"
  for w in "${WARNINGS[@]}"; do echo "   ! $w"; done
fi
if [ "$AUTOSTART" = 0 ]; then
  echo "  실행:           pnpm start            → http://${IP:-<맥미니 IP>}:8787"
  echo "  HTTPS 로 실행:  HTTPS=1 pnpm start    → https://${IP:-<맥미니 IP>}:8443 (다른 PC 에서 화상회의를 쓸 때)"
  echo "  자동 실행 등록: scripts/install-launchd.sh"
fi
echo "  업데이트:       scripts/update.sh"
