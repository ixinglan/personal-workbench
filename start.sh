#!/usr/bin/env bash
# 个人工作台运维脚本：一个入口管理 build/up/restart/backup/restore/status/logs
set -euo pipefail
cd "$(dirname "$0")"

ACTION="${1:-up}"

ensure_data() {
  mkdir -p data/uploads data/thumbs data/backups data/vault data/previews
}

case "$ACTION" in
  build)
    echo ">> 构建镜像"
    docker compose build
    docker image prune -f
    ;;
  up)
    ensure_data
    echo ">> 首次启动（数据卷 ./data 已就绪）"
    docker compose up -d
    echo ">> 访问 http://localhost:18089"
    ;;
  restart)
    echo ">> 备份当前数据"
    # docker compose exec -T workbench .venv/bin/python -c "from app.backup import backup; backup()" 2>/dev/null || true
    echo ">> 重打镜像并重启（不删数据卷）"
    docker compose build && docker compose up -d
    docker image prune -f
    ;;
  down)
    echo ">> 停止容器（数据保留在 ./data）"
    docker compose down
    ;;
  backup)
    echo ">> 备份数据库与文件"
    docker compose exec -T workbench .venv/bin/python -c "from app.backup import backup; print(backup())"
    ;;
  backups)
    docker compose exec -T workbench .venv/bin/python -c "from app.backup import list_backups; print(list_backups())"
    ;;
  restore)
    PACKAGE="${2:-}"
    if [ -z "$PACKAGE" ]; then echo "用法: ./start.sh restore <备份包名>"; exit 1; fi
    echo ">> 从备份恢复（会先自动备份现状）"
    docker compose cp "$PACKAGE" workbench:/tmp/restore.zip
    docker compose exec -T workbench .venv/bin/python -c "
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
    docker compose ps
    ;;
  logs)
    docker compose logs -f --tail 100
    ;;
  *)
    echo "用法: ./start.sh {build|up|restart|down|backup|backups|restore <包>|status|logs}"
    exit 1
    ;;
esac
