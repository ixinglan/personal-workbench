"""备份与恢复：SQLite .backup 一致性快照 + 打包文件。"""
import os
import re
import shutil
import sqlite3
import uuid
import zipfile
from datetime import datetime
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, File, UploadFile
from fastapi.responses import FileResponse

from .auth import require_auth
from .settings import BACKUP_DIR, DATA_DIR, DB_PATH, SECRET_PATH, UPLOAD_DIR, VAULT_DIR, ensure_dirs

router = APIRouter(prefix="/api/system", tags=["system"])

# 归档解压后的体积上限，避免 zip bomb 打满内存/磁盘
_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
_MAX_ENTRY_BYTES = 200 * 1024 * 1024
_BACKUP_NAME_RE = re.compile(r"^backup-\d{8}-\d{6}(?:-[0-9a-f]{8})?\.zip$")


def _stamp() -> str:
    return f"{datetime.now():%Y%m%d-%H%M%S}-{uuid.uuid4().hex[:8]}"


def _write_backup_zip(pkg: Path, db_path: Path, tmp_db: Path):
    """用 SQLite 在线备份 API 生成一致快照，再与文件、密钥一起打包。"""
    src = sqlite3.connect(db_path)
    dst = sqlite3.connect(tmp_db)
    try:
        src.backup(dst)  # WAL 安全快照
    finally:
        dst.close()
        src.close()
    try:
        with zipfile.ZipFile(pkg, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.write(tmp_db, "work.db")
            if SECRET_PATH.exists():  # 恢复后需能解密服务器密码，密钥必须一同备份
                zf.write(SECRET_PATH, "secret.key")
            for base, label in ((UPLOAD_DIR, "uploads"), (VAULT_DIR, "vault")):
                for p in base.rglob("*"):
                    if p.is_file():
                        zf.write(p, f"{label}/{p.relative_to(base)}")
    finally:
        tmp_db.unlink(missing_ok=True)


@router.post("/backup")
def backup(_=Depends(require_auth)):
    ensure_dirs()
    stamp = _stamp()
    pkg = BACKUP_DIR / f"backup-{stamp}.zip"
    _write_backup_zip(pkg, DB_PATH, BACKUP_DIR / f"_work-{stamp}.db")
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
    # 只允许下载正式备份包，防止读取目录内临时库 / pre-restore 快照
    if not _BACKUP_NAME_RE.fullmatch(name):
        raise HTTPException(404, "备份不存在")
    p = (BACKUP_DIR / name).resolve()
    if not p.is_relative_to(BACKUP_DIR.resolve()) or not p.is_file():
        raise HTTPException(404, "备份不存在")
    return FileResponse(p, filename=name, media_type="application/zip")


@router.post("/restore")
def restore(file: UploadFile = File(...), _=Depends(require_auth)):
    """恢复会覆盖当前数据：先完整校验归档，再原子切换，失败保持现状。

    调用方必须停写并在完成后重启服务；恢复前的完整快照会留在备份目录。
    """
    ensure_dirs()
    stamp = _stamp()
    tmp = DATA_DIR / f"_restore-{uuid.uuid4().hex}.zip"
    stage = DATA_DIR / f"_stage-{uuid.uuid4().hex}"
    pre = BACKUP_DIR / f"pre-restore-{stamp}.zip"
    tmp.write_bytes(file.file.read())
    try:
        if not zipfile.is_zipfile(tmp):
            raise HTTPException(400, "备份包不是有效的 zip 文件")
        stage.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(tmp) as zf:
            infos = [i for i in zf.infolist() if not i.is_dir()]
            names = [i.filename for i in infos]
            if "work.db" not in names:
                raise HTTPException(400, "备份包缺少 work.db")
            if sum(i.file_size for i in infos) > _MAX_ARCHIVE_BYTES or any(
                i.file_size > _MAX_ENTRY_BYTES for i in infos
            ):
                raise HTTPException(400, "备份包体积异常，已拒绝恢复")
            # 全部解到暂存目录，校验完之前绝不触碰现有数据
            for i in infos:
                n = i.filename
                if n in ("work.db", "secret.key"):
                    dest = stage / n
                elif n.startswith(("uploads/", "vault/")):
                    rel = n.split("/", 1)[1]
                    if not rel or rel.startswith("/") or ".." in Path(rel).parts:
                        raise HTTPException(400, "备份包含非法路径")
                    target = UPLOAD_DIR if n.startswith("uploads/") else VAULT_DIR
                    if not (target / rel).resolve().is_relative_to(target.resolve()):
                        raise HTTPException(400, "备份包含越界路径")
                    dest = stage / n
                else:
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(zf.read(n))
            legacy_key = "secret.key" not in names

        # 校验归档内数据库是完整 SQLite 且含必要表，避免坏库/伪造库被直接换上
        try:
            chk = sqlite3.connect(stage / "work.db")
            try:
                if chk.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                    raise HTTPException(400, "备份内数据库损坏")
                tables = {r[0] for r in chk.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if not {"tools", "settings", "sessions"}.issubset(tables):
                    raise HTTPException(400, "备份内数据库结构不完整")
            finally:
                chk.close()
        except sqlite3.DatabaseError:
            raise HTTPException(400, "备份内数据库不是有效的 SQLite 文件")

        # 完整快照现状（含 db / uploads / vault / 密钥），任何后续失败都有回滚依据
        _write_backup_zip(pre, DB_PATH, BACKUP_DIR / f"_work-{stamp}.db")
        # 先把 WAL 合并进主库并清掉 WAL/SHM，避免新主库配旧 WAL 导致数据错乱
        live = sqlite3.connect(DB_PATH)
        try:
            live.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        finally:
            live.close()
        for suffix in ("-wal", "-shm"):
            Path(str(DB_PATH) + suffix).unlink(missing_ok=True)

        os.replace(stage / "work.db", DB_PATH)
        if (stage / "secret.key").exists():
            os.replace(stage / "secret.key", SECRET_PATH)
        for label, target in (("uploads", UPLOAD_DIR), ("vault", VAULT_DIR)):
            src_dir = stage / label
            if not src_dir.exists():
                continue
            old = DATA_DIR / f"_old-{label}-{stamp}"
            if target.exists():
                target.rename(old)
            try:
                src_dir.rename(target)
            except Exception:
                if old.exists():
                    old.rename(target)
                raise

        msg = "恢复完成，请立即重启服务；恢复期间的写入不会保留"
        if legacy_key:
            msg += "（该备份不含 secret.key，已保留当前密钥；若曾加密保存服务器密码，可能需要重新录入）"
        return {"ok": True, "message": msg}
    finally:
        tmp.unlink(missing_ok=True)
        shutil.rmtree(stage, ignore_errors=True)
