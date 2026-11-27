"""文件服务：上传（含粘贴图片）、预览白名单、下载、分组。"""
import mimetypes
import re
import uuid

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from .auth import require_auth
from .db import connect, now
from .settings import MAX_UPLOAD, PREVIEW_MIMES, THUMB_DIR, UPLOAD_DIR, VAULT_DIR, ensure_dirs

router = APIRouter(prefix="/api/files", tags=["files"])

# 需要隔离脚本执行的内容类型：预览时强制禁止一切脚本/外链，防 SVG/HTML 注入 XSS
_ACTIVE_MIMES = {"image/svg+xml", "text/html", "application/xhtml+xml"}

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
_FILENAME_MAX = 200


def _sanitize_filename(name: str | None) -> str:
    """清洗上传文件名：去控制字符、去路径分隔、截断长度，防响应头注入与目录歧义。"""
    if not name:
        return "unnamed"
    name = _CTRL_RE.sub("", name)
    name = name.replace("\\", "/").split("/")[-1].strip() or "unnamed"
    return name[:_FILENAME_MAX]


def _dir_for(library_type: str):
    ensure_dirs()
    return VAULT_DIR if library_type == "vault" else UPLOAD_DIR


@router.post("/upload")
async def upload(
    file: UploadFile = File(...),
    library_type: str = Form("library"),
    group_id: str = Form(""),
    note: str = Form(""),
    _=Depends(require_auth),
):
    data = await file.read()
    if not data:
        raise HTTPException(400, "空文件")
    if len(data) > MAX_UPLOAD:
        raise HTTPException(413, "文件超过 50MB")
    if library_type not in ("library", "work_library", "vault"):
        raise HTTPException(400, "unknown library_type")

    ext = mimetypes.guess_extension(file.content_type or "") or ""
    stored = uuid.uuid4().hex + ext
    target_dir = _dir_for(library_type)
    path = target_dir / stored
    path.write_bytes(data)

    fid = uuid.uuid4().hex
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO files (id,original_name,stored_name,path,mime,size,group_id,library_type,note,uploaded_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?)",
            (fid, _sanitize_filename(file.filename), stored, str(path), file.content_type or "application/octet-stream",
             len(data), group_id, library_type, note, now()),
        )
        conn.commit()
    finally:
        conn.close()
    return {
        "id": fid,
        "name": file.filename,
        "url": f"/api/files/{fid}/preview",
        "mime": file.content_type,
        "size": len(data),
    }


@router.get("/list/{library_type}")
def list_files(library_type: str, group_id: str = "", _=Depends(require_auth)):
    conn = connect()
    try:
        sql = "SELECT * FROM files WHERE library_type=?"
        vals = [library_type]
        if group_id:
            sql += " AND group_id=?"
            vals.append(group_id)
        sql += " ORDER BY uploaded_at DESC, rowid DESC"
        rows = conn.execute(sql, vals).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


@router.get("/{file_id}/preview")
def preview(file_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM files WHERE id=?", (file_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(404, "文件不存在")
    item = dict(row)
    if item["mime"] not in PREVIEW_MIMES:
        raise HTTPException(415, "该类型不支持预览，请下载")
    headers = {}
    if item["mime"] in _ACTIVE_MIMES:
        # SVG/HTML 等可执行内容：禁用脚本、对象、内联事件与一切外部加载，仅作纯静态展示
        headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; sandbox"
        headers["X-Content-Type-Options"] = "nosniff"
    return FileResponse(item["path"], media_type=item["mime"], headers=headers)


@router.get("/{file_id}/download")
def download(file_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM files WHERE id=?", (file_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(404, "文件不存在")
    item = dict(row)
    return FileResponse(
        item["path"], filename=item["original_name"],
        media_type="application/octet-stream",
    )


@router.delete("/{file_id}")
def delete_file(file_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM files WHERE id=?", (file_id,)).fetchone()
        if not row:
            raise HTTPException(404, "文件不存在")
        import os
        try:
            os.remove(row["path"])
        except OSError:
            pass
        conn.execute("DELETE FROM files WHERE id=?", (file_id,))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@router.get("/groups/{library_type}")
def list_groups(library_type: str, _=Depends(require_auth)):
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT * FROM groups WHERE library_type=? ORDER BY rowid", (library_type,)
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


@router.post("/groups")
def create_group(payload: dict, _=Depends(require_auth)):
    gid = uuid.uuid4().hex
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO groups (id,name,library_type,created_at) VALUES (?,?,?,?)",
            (gid, payload.get("name", "未命名分组"), payload.get("library_type", "library"), now()),
        )
        conn.commit()
        return {"id": gid, "ok": True}
    finally:
        conn.close()
