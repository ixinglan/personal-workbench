"""备份与恢复：SQLite .backup 一致性快照 + 打包文件。"""
import shutil
import sqlite3
import uuid
from datetime import datetime
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from fastapi.responses import FileResponse

from .auth import require_auth
from .settings import BACKUP_DIR, DATA_DIR, DB_PATH, SECRET_PATH, UPLOAD_DIR, VAULT_DIR, ensure_dirs

router = APIRouter(prefix="/api/system", tags=["system"])


@router.post("/backup")
def backup(_=Depends(require_auth)):
    ensure_dirs()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    pkg = BACKUP_DIR / f"backup-{stamp}.zip"
    tmp_db = BACKUP_DIR / f"_work-{stamp}.db"

    src = sqlite3.connect(DB_PATH)
    dst = sqlite3.connect(tmp_db)
    try:
        src.backup(dst)  # WAL 安全快照
    finally:
        dst.close()
        src.close()

    import zipfile
    with zipfile.ZipFile(pkg, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.write(tmp_db, "work.db")
        if SECRET_PATH.exists():  # 恢复后需能解密服务器密码，密钥必须一同备份
            zf.write(SECRET_PATH, "secret.key")
        for base, label in ((UPLOAD_DIR, "uploads"), (VAULT_DIR, "vault")):
            for p in base.rglob("*"):
                if p.is_file():
                    zf.write(p, f"{label}/{p.relative_to(base)}")
    tmp_db.unlink(missing_ok=True)
    return {"ok": True, "file": pkg.name, "size": pkg.stat().st_size}


@router.get("/backups")
def list_backups(_=Depends(require_auth)):
    ensure_dirs()
    return [
        {"name": p.name, "size": p.stat().st_size}
        for p in sorted(BACKUP_DIR.glob("backup-*.zip"), reverse=True)
    ]


@router.get("/backup/{name}/download")
def download_backup(name: str, _=Depends(require_auth)):
    p = (BACKUP_DIR / name).resolve()
    if not p.is_relative_to(BACKUP_DIR.resolve()) or not p.is_file():
        raise HTTPException(404, "备份不存在")
    return FileResponse(p, filename=name, media_type="application/zip")


@router.post("/restore")
def restore(file: UploadFile = File(...), _=Depends(require_auth)):
    """恢复会覆盖当前数据，调用方需二次确认。"""
    import zipfile
    ensure_dirs()
    tmp = DATA_DIR / f"_restore-{uuid.uuid4().hex}.zip"
    tmp.write_bytes(file.file.read())
    try:
        with zipfile.ZipFile(tmp) as zf:
            names = zf.namelist()
            if "work.db" not in names:
                raise HTTPException(400, "备份包缺少 work.db")
            # 先备份现状
            src = sqlite3.connect(DB_PATH)
            mark = BACKUP_DIR / f"pre-restore-{datetime.now():%Y%m%d-%H%M%S}.db"
            dst = sqlite3.connect(mark)
            try:
                src.backup(dst)
            finally:
                dst.close()
                src.close()
            # 逐条校验目标路径，拒绝 ../ 越界条目（zip-slip）
            for label, target in (("uploads", UPLOAD_DIR), ("vault", VAULT_DIR)):
                root = target.resolve()
                for n in names:
                    if not n.startswith(label + "/"):
                        continue
                    rel = n[len(label) + 1:]
                    if not rel or rel.startswith("/"):
                        raise HTTPException(400, "备份包含非法路径")
                    dest = (target / rel).resolve()
                    if not dest.is_relative_to(root):
                        raise HTTPException(400, "备份包含越界路径")
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(zf.read(n))
            # work.db 用固定名写入，避免 extract 受归档内路径影响
            (DATA_DIR / "work.db").write_bytes(zf.read("work.db"))
            if "secret.key" in names:
                (DATA_DIR / "secret.key").write_bytes(zf.read("secret.key"))
    finally:
        tmp.unlink(missing_ok=True)
    return {"ok": True, "message": "恢复完成，请重启服务"}
