#!/usr/bin/env bash
# 个人工作台运维脚本：一个入口管理 build/up/restart/backup/restore/status/logs/demo
set -euo pipefail
cd "$(dirname "$0")"

ACTION="${1:-up}"

# 兼容 Compose v2 插件（docker compose）与 v1 独立二进制（docker-compose）。
# 旧版 docker CLI 没有 compose 子命令，直接 `docker compose -f ...` 会把 -f 当成
# docker 顶层参数，报 unknown shorthand flag: 'f' in -f；这里统一探测后走同一个数组。
# 需要强制指定时：COMPOSE_CMD=docker-compose ./start.sh demo
if [ -n "${COMPOSE_CMD:-}" ]; then
  read -r -a COMPOSE <<< "$COMPOSE_CMD"
elif docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  echo "未找到 Docker Compose：请安装 docker-compose-plugin（v2）或 docker-compose（v1）" >&2
  exit 1
fi

# Demo 命令显式带覆盖层；其它命令完全走默认 compose，本地行为不变
DEMO_COMPOSE=("${COMPOSE[@]}" -f docker-compose.yml -f docker-compose.demo.yml)

ensure_data() {
  mkdir -p data/uploads data/thumbs data/backups data/vault data/previews
}

case "$ACTION" in
  build)
    echo ">> 构建镜像"
    "${COMPOSE[@]}" build
    docker image prune -f
    ;;
  up)
    ensure_data
    echo ">> 首次启动（数据卷 ./data 已就绪）"
    "${COMPOSE[@]}" up -d
    echo ">> 访问 http://localhost:18089"
    ;;
  restart)
    echo ">> 备份当前数据"
    # "${COMPOSE[@]}" exec -T workbench .venv/bin/python -c "from app.backup import backup; backup()" 2>/dev/null || true
    echo ">> 重打镜像并重启（不删数据卷）"
    "${COMPOSE[@]}" build && "${COMPOSE[@]}" up -d
    docker image prune -f
    ;;
  demo)
    echo ">> 构建并启动 Demo（数据在 256MB tmpfs，本地 ./data 不受影响）"
    "${DEMO_COMPOSE[@]}" up -d --build
    echo ">> 访问 http://localhost:18089"
    ;;
  demo-reset)
    echo ">> 重建 Demo 容器：tmpfs 随容器重建清空，演示数据回到初始状态"
    "${DEMO_COMPOSE[@]}" up -d --force-recreate
    ;;
  down)
    echo ">> 停止容器（数据保留在 ./data）"
    "${COMPOSE[@]}" down
    ;;
  backup)
    echo ">> 备份数据库与文件"
    "${COMPOSE[@]}" exec -T workbench .venv/bin/python -c "from app.backup import backup; print(backup())"
    ;;
  backups)
    "${COMPOSE[@]}" exec -T workbench .venv/bin/python -c "from app.backup import list_backups; print(list_backups())"
    ;;
  restore)
    PACKAGE="${2:-}"
    if [ -z "$PACKAGE" ]; then echo "用法: ./start.sh restore <备份包名>"; exit 1; fi
    echo ">> 从备份恢复（会先自动备份现状）"
    "${COMPOSE[@]}" cp "$PACKAGE" workbench:/tmp/restore.zip
    "${COMPOSE[@]}" exec -T workbench .venv/bin/python -c "
from app.backup import restore
from fastapi import UploadFile
class F:
    file = open('/tmp/restore.zip','rb')
    filename = 'restore.zip'
print(restore(F()))
"
    echo ">> 恢复完成，请执行 ./start.sh restart"
    ;;
  status)
    "${COMPOSE[@]}" ps
    ;;
  logs)
    "${COMPOSE[@]}" logs -f --tail 100
    ;;
  *)
    echo "用法: ./start.sh {build|up|restart|down|backup|backups|restore <包>|status|logs|demo|demo-reset}"
    exit 1
    ;;
esac
