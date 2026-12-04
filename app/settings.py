import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("DATA_DIR", str(BASE_DIR / "data")))
DB_PATH = DATA_DIR / "work.db"
UPLOAD_DIR = DATA_DIR / "uploads"
THUMB_DIR = DATA_DIR / "thumbs"
BACKUP_DIR = DATA_DIR / "backups"
VAULT_DIR = DATA_DIR / "vault"
SECRET_PATH = DATA_DIR / "secret.key"
# Office → PDF 转换产物缓存：只存派生文件，原文件永远不动
PREVIEW_DIR = DATA_DIR / "previews"
WEB_DIST = BASE_DIR / "web" / "dist"

# 内联预览严格白名单：未列出的类型一律只可下载，防止伪造 MIME 绕过 CSP
PREVIEW_MIMES = {
    "application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp",
    "image/svg+xml", "image/bmp", "image/avif", "image/tiff", "image/x-icon",
    "text/markdown", "text/plain", "text/html", "application/xhtml+xml",
}
# Word/Excel/PPT 不能原生内联渲染，只能经 /preview/rendered 转成 PDF 后展示。
# 故意不并入 PREVIEW_MIMES：否则原始 OOXML 会被当成可内联文档绕过 CSP 白名单。
# MIME → 交给 LibreOffice 使用的扩展名（上传时 Content-Type 常被浏览器写错或写空）。
OFFICE_MIME_EXTS = {
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.ms-word.document.macroenabled.12": ".docm",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.template": ".dotx",
    "application/vnd.ms-word.template.macroenabled.12": ".dotm",
    "application/msword": ".doc",
    "application/vnd.oasis.opendocument.text": ".odt",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.ms-excel.sheet.macroenabled.12": ".xlsm",
    "application/vnd.ms-excel.sheet.binary.macroenabled.12": ".xlsb",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.template": ".xltx",
    "application/vnd.ms-excel": ".xls",
    "application/vnd.oasis.opendocument.spreadsheet": ".ods",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/vnd.ms-powerpoint.presentation.macroenabled.12": ".pptm",
    "application/vnd.openxmlformats-officedocument.presentationml.slideshow": ".ppsx",
    "application/vnd.ms-powerpoint": ".ppt",
    "application/vnd.oasis.opendocument.presentation": ".odp",
    "application/rtf": ".rtf", "text/rtf": ".rtf",
}
# 白名单扩展名：MIME 缺失（application/octet-stream）时按文件名兜底，含旧版 Office 格式
OFFICE_EXTS = set(OFFICE_MIME_EXTS.values()) | {
    ".dot", ".xlt", ".pps", ".rtf",
}
MAX_UPLOAD = 100 * 1024 * 1024


def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


def _env_int(name: str, default: int, low: int, high: int) -> int:
    """非法/越界的配置退回默认值或夹紧，避免拼错环境变量导致服务起不来。"""
    try:
        value = int(os.environ.get(name, "").strip() or default)
    except ValueError:
        return default
    return max(low, min(high, value))


# Demo 模式：本地默认关闭（零开销），服务器用 docker-compose.demo.yml 开启。
# 只做应用层限制，不引入网关：网关看不到「累计条数 / 累计存储」这类业务配额。
DEMO_MODE = _env_flag("WORKBENCH_DEMO")
DEMO_MAX_FILE_MB = _env_int("WORKBENCH_DEMO_MAX_FILE_MB", 5, 1, 100)
DEMO_MAX_STORAGE_MB = _env_int("WORKBENCH_DEMO_MAX_STORAGE_MB", 200, 1, 4096)
DEMO_MAX_ROWS = _env_int("WORKBENCH_DEMO_MAX_ROWS", 2000, 1, 1_000_000)
DEMO_WRITE_RPM = _env_int("WORKBENCH_DEMO_WRITE_RPM", 30, 1, 10_000)
DEMO_UPLOAD_RPM = _env_int("WORKBENCH_DEMO_UPLOAD_RPM", 5, 1, 10_000)
DEMO_CPU_RPM = _env_int("WORKBENCH_DEMO_CPU_RPM", 10, 1, 10_000)
# 仅在确认请求只经过自己的反向代理时开启：从可信头里取真实来源 IP
DEMO_TRUST_PROXY = _env_flag("WORKBENCH_DEMO_TRUST_PROXY")


def ensure_dirs():
    for p in (DATA_DIR, UPLOAD_DIR, THUMB_DIR, BACKUP_DIR, VAULT_DIR, PREVIEW_DIR):
        p.mkdir(parents=True, exist_ok=True)
