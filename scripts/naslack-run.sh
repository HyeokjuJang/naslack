#!/usr/bin/env bash
# launchd 가 실행하는 시작 스크립트.
# 업데이트 직후(data/updates/pending.json 이 있음) 새 버전이 3번 넘게 시작에 실패하면
# data/updates/rollback 에 보관해 둔 이전 버전으로 되돌린다. 정상으로 뜨면 서버가 pending.json 을 지운다.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="${NASLACK_DATA:-$ROOT/data}"
U="$DATA/updates"
NODE="${NASLACK_NODE:-$(command -v node)}"

if [ -f "$U/pending.json" ]; then
  n=$(( $(cat "$U/attempts" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$U/attempts"
  if [ "$n" -gt 3 ] && [ -d "$U/rollback" ]; then
    echo "[naslack-run] 새 버전이 ${n}번째 시작 시도 — 이전 버전으로 되돌립니다" >&2
    lock_changed=0
    cmp -s "$U/rollback/pnpm-lock.yaml" "$ROOT/pnpm-lock.yaml" || lock_changed=1
    for p in package.json pnpm-lock.yaml pnpm-workspace.yaml server/package.json server/dist web/package.json web/dist scripts; do
      if [ -e "$U/rollback/$p" ]; then
        rm -rf "$ROOT/$p"
        mkdir -p "$(dirname "$ROOT/$p")"
        cp -R "$U/rollback/$p" "$ROOT/$p"
      fi
    done
    if [ "$lock_changed" = 1 ]; then (cd "$ROOT" && CI=1 pnpm install --frozen-lockfile) >&2 || true; fi
    mv "$U/pending.json" "$U/pending.failed.json"
    rm -f "$U/attempts"
  fi
fi

cd "$ROOT/server"
NASLACK_SUPERVISED=1 exec "$NODE" "$ROOT/server/dist/index.js"
