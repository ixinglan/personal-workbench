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
WEB_DIST = BASE_DIR / "web" / "dist"

# 内联预览严格白名单：未列出的类型一律只可下载，防止伪造 MIME 绕过 CSP
PREVIEW_MIMES = {
    "application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp",
    "image/svg+xml", "image/bmp", "image/avif", "image/tiff", "image/x-icon",
    "text/markdown", "text/plain", "text/html", "application/xhtml+xml",
}
MAX_UPLOAD = 100 * 1024 * 1024


def ensure_dirs():
    for p in (DATA_DIR, UPLOAD_DIR, THUMB_DIR, BACKUP_DIR, VAULT_DIR):
        p.mkdir(parents=True, exist_ok=True)
