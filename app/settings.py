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

PREVIEW_MIMES = {
    "application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp",
    "image/svg+xml", "text/markdown", "text/plain", "text/html", "application/xhtml+xml",
}
MAX_UPLOAD = 50 * 1024 * 1024


def ensure_dirs():
    for p in (DATA_DIR, UPLOAD_DIR, THUMB_DIR, BACKUP_DIR, VAULT_DIR):
        p.mkdir(parents=True, exist_ok=True)
