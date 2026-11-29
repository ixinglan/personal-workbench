#!/usr/bin/env bash
# 把本地 data/ 整个数据目录打包成带时间戳的 zip，部署到 iCloud Drive 指定目录。
#
# 设计（与「不要把运行库直接放进云同步目录」配套）：
#   - data/ 始终留在本地，iCloud 里只放写完的单个压缩包；
#   - work.db 用 sqlite3 的 .backup 生成一致性快照，WAL/SHM 与恢复临时产物不进包；
#   - zip 先在临时目录写完并校验，再以「隐藏 .part → 同目录 mv」部署，
#     保证 iCloud 只会同步到完整包；包内以 data/ 为根，解压即得完整目录。
#
# 恢复：停服后用解压得到的 data/ 替换本地数据目录再重启。本包是「整目录迁移包」，
# 不能直接喂给 ./start.sh restore（后者用 ./start.sh backup 生成的包）。
# 包内含 secret.key（服务器/站点密码的加密密钥），请评估 iCloud 账户安全。
#
# 注：变量一律写成 ${VAR}。macOS 自带 bash 3.2 会把紧跟在 $VAR 后面的中文
# 高位字节误当成变量名的一部分，导致 set -u 报 unbound variable。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DEFAULT_DEST="${HOME}/Library/Mobile Documents/com~apple~CloudDocs/workbench_back"

usage() {
  cat <<EOF
用法: ./backup_to_icloud.sh [目标目录] [选项]

默认目标目录: ${DEFAULT_DEST}
默认源目录  : \$DATA_DIR 或 <项目根>/data

选项:
  --dest 目录          目标目录（可含 ~，优先级高于位置参数）
  --data-dir 目录      源数据目录
  --exclude-backups    跳过 data/backups/ 里的历史备份，减小包体积
  -h, --help           显示帮助

示例:
  ./backup_to_icloud.sh
  ./backup_to_icloud.sh "~/Library/Mobile Documents/com~apple~CloudDocs/我的备份"
  ./backup_to_icloud.sh --dest /path/to/dir --exclude-backups
EOF
}

DEST=""
DATA_DIR="${DATA_DIR:-${SCRIPT_DIR}/data}"
EXCLUDE_BACKUPS=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dest)
      [ $# -ge 2 ] || { echo "--dest 后需要目录" >&2; exit 2; }
      DEST="$2"; shift 2 ;;
    --data-dir)
      [ $# -ge 2 ] || { echo "--data-dir 后需要目录" >&2; exit 2; }
      DATA_DIR="$2"; shift 2 ;;
    --exclude-backups) EXCLUDE_BACKUPS=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "未知参数：$1" >&2; exit 2 ;;
    *)
      [ -z "${DEST}" ] || { echo "目标目录只能指定一次" >&2; exit 2; }
      DEST="$1"; shift ;;
  esac
done
DEST="${DEST:-${DEFAULT_DEST}}"

# shell 不会自动展开参数里的 ~，这里手动处理；默认路径本身已用 ${HOME}
case "${DEST}" in
  "~") DEST="${HOME}" ;;
  "~/"*) DEST="${HOME}/${DEST#~/}" ;;
esac
case "${DATA_DIR}" in
  "~") DATA_DIR="${HOME}" ;;
  "~/"*) DATA_DIR="${HOME}/${DATA_DIR#~/}" ;;
esac

for cmd in sqlite3 tar unzip; do
  command -v "${cmd}" >/dev/null 2>&1 || {
    echo "缺少依赖：${cmd}（macOS 自带 sqlite3 / tar / unzip）" >&2
    exit 2
  }
done

[ -d "${DATA_DIR}" ] || { echo "错误：数据目录不存在：${DATA_DIR}" >&2; exit 2; }
DB="${DATA_DIR}/work.db"
[ -f "${DB}" ] || { echo "错误：${DB} 不存在，请先启动一次服务生成数据目录" >&2; exit 2; }
if [ "${DEST}" = "${DEFAULT_DEST}" ] && [ ! -d "${HOME}/Library/Mobile Documents" ]; then
  echo "警告：未检测到 ~/Library/Mobile Documents，请确认 iCloud Drive 已登录" >&2
fi
mkdir -p "${DEST}" || { echo "错误：无法创建目标目录：${DEST}" >&2; exit 1; }

STAMP="$(date +%Y%m%d-%H%M%S)"
NAME="workbench-data-${STAMP}.zip"
N=2
while [ -e "${DEST}/${NAME}" ] || [ -e "${DEST}/.${NAME}.part" ]; do
  NAME="workbench-data-${STAMP}-${N}.zip"
  N=$((N + 1))
done

TMP="$(mktemp -d "${TMPDIR:-/tmp}/wb-backup.XXXXXX")"
trap 'rm -rf "${TMP}"' EXIT
SNAPSHOT="${TMP}/work.db"
PKG="${TMP}/${NAME}"
BASE="$(basename "${DATA_DIR}")"
STAGE="${TMP}/stage/${BASE}"

# 1) SQLite 在线备份：服务正在写 WAL 时也能拿到一致的已提交快照
if ! sqlite3 "${DB}" ".backup '${SNAPSHOT}'" >/dev/null 2>&1; then
  echo "错误：SQLite 快照生成失败（数据库损坏或被独占锁定），已中止，不生成不完整备份" >&2
  exit 1
fi
if [ "$(sqlite3 "${SNAPSHOT}" 'PRAGMA integrity_check;' 2>/dev/null)" != "ok" ]; then
  echo "错误：快照完整性校验失败，已中止" >&2
  exit 1
fi

# 2) 把 data/ 复制到本地临时 staging，排除运行态与恢复中间产物，再放入快照
mkdir -p "${STAGE}"
(
  cd "${DATA_DIR}"
  find . -type f -print0 | while IFS= read -r -d '' rel; do
    case "${rel}" in
      ./work.db|./work.db-wal|./work.db-shm|./.DS_Store) continue ;;
      ./_restore-*|./_stage-*|./_work-*|./_old-*) continue ;;
      */_restore-*|*/_stage-*|*/_work-*|*/_old-*) continue ;;
      */.DS_Store) continue ;;
    esac
    if [ "${EXCLUDE_BACKUPS}" -eq 1 ]; then
      case "${rel}" in ./backups/*) continue ;; esac
    fi
    mkdir -p "${STAGE}/$(dirname "${rel}")"
    cp -p "${rel}" "${STAGE}/${rel}"
  done
)
cp "${SNAPSHOT}" "${STAGE}/work.db"

# 3) 一次打包（包内前缀就是 data/），随后校验完整性。
#    用 bsdtar 的 zip writer：macOS 自带 zip / ditto 不写 UTF-8 文件名标志，
#    中文文件名在其它系统/工具里会乱码；tar -a 按 .zip 扩展名输出标准 deflate zip。
#    COPYFILE_DISABLE=1 避免把 ._* 与扩展属性打进包。
COPYFILE_DISABLE=1 tar -a -cf "${PKG}" -C "${TMP}/stage" "${BASE}"
unzip -t -q "${PKG}" >/dev/null || { echo "错误：压缩包校验失败，已中止" >&2; exit 1; }
COUNT="$(unzip -Z -1 "${PKG}" | wc -l | tr -d ' ')" || COUNT="?"
SIZE="$(wc -c < "${PKG}" | tr -d ' ')"

# 4) 先写隐藏临时名，再同目录原子改名：iCloud 不会同步到半截 zip
PART="${DEST}/.${NAME}.part"
cp "${PKG}" "${PART}"
mv "${PART}" "${DEST}/${NAME}"

echo "源数据目录 : ${DATA_DIR}"
echo "目标目录   : ${DEST}"
echo "备份包     : ${NAME}（$(awk -v b="${SIZE}" 'BEGIN { printf "%.2f", b/1024/1024 }') MB，${COUNT} 个条目）"
echo "已部署     : ${DEST}/${NAME}"
echo "提示：data/ 仍保留在本地；包内含 secret.key，请妥善保管。"
