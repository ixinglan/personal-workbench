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
    if group_id:
        chk = connect()
        try:
            grp = chk.execute("SELECT library_type FROM groups WHERE id=?", (group_id,)).fetchone()
        finally:
            chk.close()
        if not grp or grp["library_type"] != library_type:
            raise HTTPException(400, "分组不属于该资料库")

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
def list_files(library_type: str, group_id: str = "", ungrouped: int = 0, _=Depends(require_auth)):
    conn = connect()
    try:
        sql = "SELECT * FROM files WHERE library_type=?"
        vals = [library_type]
        if ungrouped:
            sql += " AND (group_id IS NULL OR group_id='')"
        elif group_id:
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
    mime = item["mime"] or ""
    # 与前端 isImage 口径一致：所有 image/* 都允许预览；其它类型走白名单
    if mime not in PREVIEW_MIMES and not mime.startswith("image/"):
        raise HTTPException(415, "该类型不支持预览，请下载")
    headers = {"X-Content-Type-Options": "nosniff"}
    if mime in _ACTIVE_MIMES:
        # SVG/HTML 等可执行内容：禁用脚本、对象、内联事件与一切外部加载，仅作纯静态展示
        headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; sandbox"
    return FileResponse(item["path"], media_type=mime or "application/octet-stream", headers=headers)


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
            "SELECT g.*, (SELECT COUNT(*) FROM files f WHERE f.group_id=g.id) AS file_count "
            "FROM groups g WHERE g.library_type=? ORDER BY g.sort_order, g.rowid", (library_type,)
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


@router.post("/groups")
def create_group(payload: dict, _=Depends(require_auth)):
    name = str(payload.get("name", "")).strip()
    lib = payload.get("library_type", "library")
    if not name:
        raise HTTPException(400, "分组名不能为空")
    if lib not in ("library", "work_library", "vault"):
        raise HTTPException(400, "unknown library_type")
    conn = connect()
    try:
        if conn.execute("SELECT 1 FROM groups WHERE library_type=? AND name=?", (lib, name)).fetchone():
            raise HTTPException(400, "同名分组已存在")
        order = conn.execute(
            "SELECT COALESCE(MAX(sort_order), -1) FROM groups WHERE library_type=?", (lib,)
        ).fetchone()[0] + 1
        gid = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO groups (id,name,library_type,created_at,sort_order) VALUES (?,?,?,?,?)",
            (gid, name, lib, now(), order),
        )
        conn.commit()
        return {"id": gid, "ok": True}
    finally:
        conn.close()


@router.put("/groups/order")
def reorder_groups(payload: dict, _=Depends(require_auth)):
    lib = payload.get("library_type")
    ids = payload.get("ordered_ids")
    if lib not in ("library", "work_library", "vault") or not isinstance(ids, list):
        raise HTTPException(400, "参数错误")
    conn = connect()
    try:
        known = [r["id"] for r in conn.execute("SELECT id FROM groups WHERE library_type=?", (lib,))]
        if len(ids) != len(known) or set(ids) != set(known):
            raise HTTPException(400, "分组列表不完整")
        for index, gid in enumerate(ids):
            conn.execute("UPDATE groups SET sort_order=? WHERE id=?", (index, gid))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@router.patch("/groups/{group_id}")
def rename_group(group_id: str, payload: dict, _=Depends(require_auth)):
    name = str(payload.get("name", "")).strip()
    if not name:
        raise HTTPException(400, "分组名不能为空")
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM groups WHERE id=?", (group_id,)).fetchone()
        if not row:
            raise HTTPException(404, "分组不存在")
        lib = payload.get("library_type") or row["library_type"]
        if lib != row["library_type"]:
            raise HTTPException(400, "不能跨资料库修改分组")
        dup = conn.execute(
            "SELECT 1 FROM groups WHERE library_type=? AND name=? AND id<>?", (lib, name, group_id)
        ).fetchone()
        if dup:
            raise HTTPException(400, "同名分组已存在")
        conn.execute("UPDATE groups SET name=? WHERE id=?", (name, group_id))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@router.delete("/groups/{group_id}")
def delete_group(group_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM groups WHERE id=?", (group_id,)).fetchone()
        if not row:
            raise HTTPException(404, "分组不存在")
        cur = conn.execute(
            "UPDATE files SET group_id='' WHERE group_id=? AND library_type=?",
            (group_id, row["library_type"]),
        )
        moved = cur.rowcount
        conn.execute("DELETE FROM groups WHERE id=?", (group_id,))
        conn.commit()
        return {"ok": True, "moved": moved}
    finally:
        conn.close()


@router.patch("/{file_id}/group")
def move_file(file_id: str, payload: dict, _=Depends(require_auth)):
    gid = payload.get("group_id") or ""
    conn = connect()
    try:
        row = conn.execute("SELECT library_type FROM files WHERE id=?", (file_id,)).fetchone()
        if not row:
            raise HTTPException(404, "文件不存在")
        if gid:
            grp = conn.execute("SELECT library_type FROM groups WHERE id=?", (gid,)).fetchone()
            if not grp or grp["library_type"] != row["library_type"]:
                raise HTTPException(400, "分组不属于该资料库")
        conn.execute("UPDATE files SET group_id=? WHERE id=?", (gid, file_id))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@router.post("/move")
def move_files(payload: dict, _=Depends(require_auth)):
    ids = payload.get("file_ids")
    gid = payload.get("group_id") or ""
    if not isinstance(ids, list) or not ids:
        raise HTTPException(400, "请先选择文件")
    conn = connect()
    try:
        marks = ",".join("?" for _ in ids)
        libs = conn.execute(
            f"SELECT DISTINCT library_type FROM files WHERE id IN ({marks})", ids
        ).fetchall()
        if len(libs) != 1:
            raise HTTPException(400, "只能批量移动同一资料库的文件")
        if gid:
            grp = conn.execute("SELECT library_type FROM groups WHERE id=?", (gid,)).fetchone()
            if not grp or grp["library_type"] != libs[0]["library_type"]:
                raise HTTPException(400, "分组不属于该资料库")
        conn.execute(
            f"UPDATE files SET group_id=? WHERE id IN ({marks})", [gid] + list(ids)
        )
        conn.commit()
        return {"ok": True, "moved": len(ids)}
    finally:
        conn.close()
