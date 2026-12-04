#!/usr/bin/env bash
# 本地调试入口：不构建 Docker 镜像，直接启动后端 FastAPI 与前端 Vite。
set -euo pipefail
cd "$(dirname "$0")"

ACTION="${1:-all}"

export DATA_DIR="${DATA_DIR:-$PWD/data}"
export PYTHONUNBUFFERED=1

ensure_data() {
  mkdir -p "$DATA_DIR" "$DATA_DIR/uploads" "$DATA_DIR/thumbs" "$DATA_DIR/backups" "$DATA_DIR/vault" "$DATA_DIR/previews"
}

need_uv() {
  command -v uv >/dev/null 2>&1 || { echo "缺少 uv，请先安装 uv"; exit 1; }
}

need_npm() {
  command -v npm >/dev/null 2>&1 || { echo "缺少 npm，请先安装 Node.js"; exit 1; }
}

backend() {
  need_uv
  ensure_data
  echo ">> 后端 API: http://127.0.0.1:8000/docs  (数据目录: $DATA_DIR)"
  exec uv run --extra pdf uvicorn app.main:app \
    --host 127.0.0.1 --port 8000 --reload --reload-dir app
}

web() {
  need_npm
  if [ ! -x web/node_modules/.bin/vite ]; then
    echo ">> 安装前端依赖"
    (cd web && (npm ci || npm install))
  fi
  echo ">> 前端页面: http://127.0.0.1:5173"
  cd web
  exec ./node_modules/.bin/vite --host 127.0.0.1 --port 5173
}

cleanup() {
  trap - EXIT INT TERM
  [ -n "${backend_pid:-}" ] && kill "$backend_pid" 2>/dev/null || true
  [ -n "${web_pid:-}" ] && kill "$web_pid" 2>/dev/null || true
}

case "$ACTION" in
  all)
    need_uv
    need_npm
    ensure_data
    backend &
    backend_pid=$!
    web &
    web_pid=$!
    trap cleanup EXIT INT TERM
    echo ">> Ctrl+C 停止"
    wait
    ;;
  api|backend)
    backend
    ;;
  web|frontend)
    web
    ;;
  *)
    echo "用法: ./local.sh [all|api|web]"
    echo "  all      同时启动后端(:8000)和前端(:5173)，默认"
    echo "  api      只启动后端 FastAPI(:8000)"
    echo "  web      只启动前端 Vite(:5173)"
    exit 1
    ;;
esac
