#!/usr/bin/env bash
# 只把「构建镜像 + 启动 demo」必需的源码同步到服务器，绝不传本地数据。
# 白名单传输 + --checksum：重复执行会覆盖同名文件，但不会删除服务器上的任何文件。
set -euo pipefail
cd "$(dirname "$0")"

REMOTE_HOST="${REMOTE_HOST:-qiang-tc2028}"
REMOTE_DIR="${REMOTE_DIR:-/home/workbench}"
# 高级用法：RSYNC_TARGET=/本地目录/ 可用同一份清单同步到本地，便于校验没有误传数据
TARGET="${RSYNC_TARGET:-${REMOTE_HOST}:${REMOTE_DIR}/}"

usage() {
  cat <<'EOF'
用法: ./upload_code.sh [--dry-run]
  --dry-run   只列出将要传输的文件，不写入目标
  -h, --help  显示帮助

默认目标: qiang-tc2028:/home/workbench
可覆盖: REMOTE_HOST=别名 REMOTE_DIR=/路径 ./upload_code.sh
校验:   RSYNC_TARGET=/tmp/检查目录/ ./upload_code.sh   （同步到本地，不连服务器）

只传白名单里的源码与部署文件；data/、密钥、数据库、node_modules、dist 等一律不传。
EOF
}

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $arg" >&2; usage >&2; exit 1 ;;
  esac
done

# 白名单：Dockerfile / compose / start.sh / 前后端源码，够在服务器直接跑 ./start.sh demo
SOURCES=(
  app
  web
  pyproject.toml
  uv.lock
  Dockerfile
  docker-compose.yml
  docker-compose.demo.yml
  start.sh
  .dockerignore
  README.md
)

# 防御性排除：即便白名单目录里混进了数据或构建产物，也不会被传走
FILTERS=(
  --exclude='.git/'
  --exclude='.gitignore'
  --exclude='.venv/'
  --exclude='.codebuddy/'
  --exclude='.DS_Store'
  --exclude='data/'
  --exclude='backups/'
  --exclude='uploads/'
  --exclude='vault/'
  --exclude='previews/'
  --exclude='thumbs/'
  --exclude='*.db'
  --exclude='*.db-wal'
  --exclude='*.db-shm'
  --exclude='*.key'
  --exclude='.env*'
  --exclude='*.log'
  --exclude='node_modules/'
  --exclude='dist/'
  --exclude='.vite/'
  --exclude='.playwright-cli/'
  --exclude='*.tsbuildinfo'
  --exclude='.npmrc'
  --exclude='__pycache__/'
  --exclude='*.py[cod]'
  --exclude='.pytest_cache/'
  --exclude='.mypy_cache/'
  --exclude='.ruff_cache/'
)

for p in "${SOURCES[@]}"; do
  if [ ! -e "$p" ]; then
    echo "缺少必需源码，已中止: $p" >&2
    exit 1
  fi
done

# -a 保留权限；--checksum 按内容判断差异，保证内容不同的同名文件一定被覆盖
OPTS=(-a --checksum -v -z)
if [ "$DRY_RUN" -eq 1 ]; then OPTS+=(--dry-run); fi

if [ "$DRY_RUN" -eq 0 ]; then
  if [ -n "${RSYNC_TARGET:-}" ]; then
    mkdir -p "$RSYNC_TARGET"
  else
    echo ">> 检查 $REMOTE_HOST 并创建 $REMOTE_DIR"
    ssh -o ConnectTimeout=10 "$REMOTE_HOST" "mkdir -p '$REMOTE_DIR'"
  fi
fi

echo ">> 同步到 $TARGET"
rsync "${OPTS[@]}" "${FILTERS[@]}" "${SOURCES[@]}" "$TARGET"

if [ "$DRY_RUN" -eq 0 ] && [ -n "${RSYNC_TARGET:-}" ]; then
  echo ">> 本地校验同步完成：$RSYNC_TARGET"
elif [ "$DRY_RUN" -eq 0 ]; then
  ssh "$REMOTE_HOST" "chmod +x '$REMOTE_DIR/start.sh'"
  echo
  echo "== 完成，服务器上执行 =="
  echo "启动 demo:  cd $REMOTE_DIR && DEMO_PASSWORD='换成你的口令' ./start.sh demo"
  echo "定时重置:  0 4 * * * cd $REMOTE_DIR && ./start.sh demo-reset >> /tmp/demo-reset.log 2>&1"
fi
