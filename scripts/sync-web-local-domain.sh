#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

BACKEND_SERVICE="${BACKEND_SERVICE:-vibe-kanban-backend.service}"
FRONTEND_SERVICE="${FRONTEND_SERVICE:-vibe-kanban-frontend.service}"
FRONTEND_PORT="${FRONTEND_PORT:-16384}"
BACKEND_PORT="${BACKEND_PORT:-16385}"

SKIP_BUILD=0
SKIP_FRONTEND_RESTART=0

usage() {
  cat <<'EOF'
Usage: scripts/sync-web-local-domain.sh [--skip-build] [--skip-frontend-restart]

Sync local frontend (16384) and domain backend static frontend (16385):
1) build local-web dist
2) force backend re-embed static assets
3) restart backend (and frontend by default)
4) wait until ports are healthy

Options:
  --skip-build             Skip `pnpm --filter @vibe/local-web run build`
  --skip-frontend-restart  Restart backend only
  -h, --help               Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --skip-frontend-restart)
      SKIP_FRONTEND_RESTART=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

wait_http() {
  local url="$1"
  local name="$2"
  local retries="${3:-60}"
  local interval="${4:-1}"
  local code

  for ((i=1; i<=retries; i++)); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "$url" || true)"
    if [[ "$code" == "200" ]]; then
      echo "✓ ${name} healthy (${url})"
      return 0
    fi
    sleep "$interval"
  done

  echo "✗ ${name} unhealthy after ${retries}s (${url})" >&2
  return 1
}

cd "$ROOT_DIR"

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "[1/4] Building local-web dist..."
  pnpm --filter @vibe/local-web run build
else
  echo "[1/4] Skipped build."
fi

echo "[2/4] Forcing backend static asset re-embed..."
touch crates/server/src/routes/frontend.rs

echo "[3/4] Restarting services..."
systemctl restart "$BACKEND_SERVICE"
if [[ "$SKIP_FRONTEND_RESTART" -eq 0 ]]; then
  systemctl restart "$FRONTEND_SERVICE"
fi

echo "[4/4] Waiting for health checks..."
wait_http "http://127.0.0.1:${BACKEND_PORT}/" "backend"
wait_http "http://127.0.0.1:${FRONTEND_PORT}/" "frontend"

echo "Done. Local and domain-serving frontend are now synced."
