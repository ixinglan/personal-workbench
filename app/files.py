"""文件服务：上传（含粘贴图片）、预览白名单、下载、重命名、分组。"""
import mimetypes
import re
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse

from . import demo, office_preview, vault
from .auth import require_auth
from .crud import content_field_references
from .db import connect, now
from .settings import MAX_UPLOAD, PREVIEW_MIMES, UPLOAD_DIR, VAULT_DIR, ensure_dirs

router = APIRouter(prefix="/api/files", tags=["files"])

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
_FILENAME_MAX = 200
_STORED_NAME_RE = re.compile(r"^[0-9a-f]{32}(\.[A-Za-z0-9]{1,10})?$")
# 列表只投影前端需要的列，绝不下发服务端绝对路径 / 存储名
_FILE_PUBLIC_COLS = "id, original_name, mime, size, group_id, library_type, note, uploaded_at"


def _norm_mime(raw: str | None) -> str:
    """归一化 Content-Type：去参数、转小写；客户端声明不能影响 CSP 判定。"""
    return (raw or "").split(";")[0].strip().lower() or "application/octet-stream"


def _active_mime(mime: str) -> bool:
    """可能被浏览器当文档执行的内容类型，预览时必须隔离脚本。"""
    return (
        mime in ("image/svg+xml", "text/html", "application/xhtml+xml")
        or mime.endswith("+xml")
        or mime.endswith("+html")
    )


def _safe_stored_path(item) -> Path | None:
    """只允许访问 uploads/vault 根目录下、由服务端生成的存储文件。

    即便 files 表被历史数据或外部导入污染，也无法借此读写/删除任意路径。
    """
    raw = (item.get("path") or "").strip()
    if not raw:
        return None
    p = Path(raw)
    if not p.is_absolute():
        return None
    try:
        resolved = p.resolve()
    except OSError:
        return None
    root = (VAULT_DIR if item.get("library_type") == "vault" else UPLOAD_DIR).resolve()
    if resolved.parent != root or not _STORED_NAME_RE.fullmatch(resolved.name):
        return None
    stored = item.get("stored_name")
    if stored and resolved.name != stored:
        return None
    return resolved


def _sanitize_filename(name: str | None) -> str:
    """清洗上传文件名：去控制字符、去路径分隔、截断长度，防响应头注入与目录歧义。"""
    if not name:
        return "unnamed"
    name = _CTRL_RE.sub("", name)
    name = name.replace("\\", "/").split("/")[-1].strip() or "unnamed"
    return name[:_FILENAME_MAX]


_BAD_RENAME_RE = re.compile(r"[\x00-\x1f\x7f/\\]")


def _validate_rename_name(raw) -> str:
    """重命名的名称同时用于展示与下载响应头，必须拒绝控制字符 / 路径分隔符。

    与上传不同，这里不静默截断或改写用户输入：非法内容直接 400，
    避免界面上显示的名字与用户刚输入的不一致。
    """
    if not isinstance(raw, str):
        raise HTTPException(400, "文件名格式不正确")
    name = raw.strip()
    if not name:
        raise HTTPException(400, "文件名不能为空")
    if len(name) > _FILENAME_MAX:
        raise HTTPException(400, f"文件名不能超过 {_FILENAME_MAX} 个字符")
    if name in (".", "..") or _BAD_RENAME_RE.search(name):
        raise HTTPException(400, "文件名不能包含路径分隔符或控制字符")
    return name


def _dir_for(library_type: str):
    ensure_dirs()
    return VAULT_DIR if library_type == "vault" else UPLOAD_DIR


def _guard_lib(request: Request, library_type: str):
    """按目标资料库判断：只有私档需要解锁，其它库完全不受影响。"""
    if library_type == "vault":
        vault.require_unlock(request)


def _guard_row(request: Request, row):
    """按 DB 记录判断：按 id 的接口不带 library_type 参数，归属只能以记录为准。"""
    if row is not None and row["library_type"] == "vault":
        vault.require_unlock(request)


def store_upload(data: bytes, filename: str, content_type: str | None,
                 library_type: str = "library", group_id: str = "",
                 note: str = "") -> dict:
    """落盘 + 入库的唯一入口：HTTP 上传、粘贴图片与笔记导入共用这套规则。

    调用方负责鉴权（私档解锁由 /upload 的 _guard_lib 处理）；这里只做
    大小 / 库归属 / 分组校验、安全存储名、单事务写盘与入库。
    """
    if not data:
        raise HTTPException(400, "空文件")
    if len(data) > MAX_UPLOAD:
        raise HTTPException(413, f"文件超过 {MAX_UPLOAD // 1024 // 1024}MB")
    if library_type not in ("library", "work_library", "vault"):
        raise HTTPException(400, "unknown library_type")
    demo.check_upload(len(data))

    mime = _norm_mime(content_type)
    ext = mimetypes.guess_extension(mime) or ""
    if not re.fullmatch(r"(\.[A-Za-z0-9]{1,10})?", ext):
        ext = ""
    stored = uuid.uuid4().hex + ext
    path = _dir_for(library_type) / stored
    fid = uuid.uuid4().hex
    conn = connect()
    try:
        # 分组归属校验与入库在同一写事务里，消除 TOCTOU
        conn.execute("BEGIN IMMEDIATE")
        if group_id:
            grp = conn.execute("SELECT library_type FROM groups WHERE id=?", (group_id,)).fetchone()
            if not grp or grp["library_type"] != library_type:
                raise HTTPException(400, "分组不属于该资料库")
        path.write_bytes(data)
        try:
            conn.execute(
                "INSERT INTO files (id,original_name,stored_name,path,mime,size,group_id,library_type,note,uploaded_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?)",
                (fid, _sanitize_filename(filename), stored, str(path), mime,
                 len(data), group_id, library_type, note, now()),
            )
            conn.commit()
        except Exception:
            conn.rollback()
            path.unlink(missing_ok=True)  # 入库失败不留孤儿磁盘文件
            raise
    finally:
        conn.close()
    return {
        "id": fid,
        "name": _sanitize_filename(filename),
        "url": f"/api/files/{fid}/preview",
        "mime": mime,
        "size": len(data),
    }


@router.post("/upload")
async def upload(
    request: Request,
    file: UploadFile = File(...),
    library_type: str = Form("library"),
    group_id: str = Form(""),
    note: str = Form(""),
    _=Depends(require_auth),
):
    # 分块读取，超限立即中断，避免超大 body 一次性占满内存
    buf = bytearray()
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        buf += chunk
        if len(buf) > MAX_UPLOAD:
            raise HTTPException(413, f"文件超过 {MAX_UPLOAD // 1024 // 1024}MB")
    if not buf:
        raise HTTPException(400, "空文件")
    _guard_lib(request, library_type)
    return store_upload(bytes(buf), file.filename, file.content_type, library_type, group_id, note)


@router.get("/list/{library_type}")
def list_files(request: Request, library_type: str, group_id: str = "", ungrouped: int = 0,
               page: int = 1, size: int = 20, _=Depends(require_auth)):
    """资料库列表按页取数；total 为当前分组筛选后的总数，total_all 为整库总数。"""
    if library_type not in ("library", "work_library", "vault"):
        raise HTTPException(400, "unknown library_type")
    _guard_lib(request, library_type)
    page, size = max(1, page), min(max(1, size), 200)
    conn = connect()
    try:
        extra, vals = "", [library_type]
        if ungrouped:
            extra = " AND (group_id IS NULL OR group_id='')"
        elif group_id:
            # 点父目录看整棵子树（只一层）；子目录 / 无子目录仍是精确匹配。
            # 分组 id 也限定 library_type，避免跨库 id 串入筛选。
            ids = [group_id]
            ids.extend(r["id"] for r in conn.execute(
                "SELECT id FROM groups WHERE COALESCE(parent_id,'')=? AND library_type=?",
                (group_id, library_type),
            ).fetchall())
            if len(ids) == 1:
                extra = " AND group_id=?"
                vals.append(ids[0])
            else:
                extra = " AND group_id IN (" + ",".join("?" for _ in ids) + ")"
                vals.extend(ids)
        total = conn.execute(
            f"SELECT COUNT(*) FROM files WHERE library_type=?{extra}", vals
        ).fetchone()[0]
        total_all = conn.execute(
            "SELECT COUNT(*) FROM files WHERE library_type=?", (library_type,)
        ).fetchone()[0]
        rows = conn.execute(
            f"SELECT {_FILE_PUBLIC_COLS} FROM files WHERE library_type=?{extra} "
            "ORDER BY uploaded_at DESC, rowid DESC LIMIT ? OFFSET ?",
            vals + [size, (page - 1) * size],
        ).fetchall()
        return {
            "total": total, "total_all": total_all, "page": page, "size": size,
            "items": [dict(r) for r in rows],
        }
    finally:
        conn.close()


@router.get("/{file_id}/preview")
def preview(request: Request, file_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM files WHERE id=?", (file_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(404, "文件不存在")
    _guard_row(request, row)
    item = dict(row)
    path = _safe_stored_path(item)
    if not path or not path.is_file():
        raise HTTPException(404, "文件不存在或存储路径非法")
    mime = _norm_mime(item.get("mime"))
    # 只内联渲染明确白名单类型；未知/伪造 MIME 一律拒绝，避免绕过 CSP
    if mime not in PREVIEW_MIMES:
        raise HTTPException(415, "该类型不支持预览，请下载")
    # 锁定后不能被浏览器缓存命中，否则不经过服务端也能看到旧内容
    headers = {"X-Content-Type-Options": "nosniff", "Content-Disposition": "inline",
               "Cache-Control": "no-store"}
    if _active_mime(mime):
        # SVG/HTML 等可执行内容：禁用脚本、对象、内联事件与一切外部加载，仅作纯静态展示
        headers["Content-Security-Policy"] = (
            "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; "
            "form-action 'none'; base-uri 'none'; sandbox"
        )
    return FileResponse(path, media_type=mime, headers=headers)


@router.get("/{file_id}/preview/rendered")
def preview_rendered(request: Request, file_id: str, _=Depends(require_auth)):
    """Word/Excel/PPT → PDF 预览：权限 / 私档锁 / 路径校验口径与 /preview 完全一致。

    Office 文件不进入 PREVIEW_MIMES，浏览器拿到的永远是服务端转换后的 PDF，
    而不是可能夹带脚本或外部资源的原始 OOXML。
    """
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM files WHERE id=?", (file_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(404, "文件不存在")
    _guard_row(request, row)
    item = dict(row)
    path = _safe_stored_path(item)
    if not path or not path.is_file():
        raise HTTPException(404, "文件不存在或存储路径非法")
    ext = office_preview.office_extension(item)
    if not ext:
        raise HTTPException(415, "该类型不支持预览，请下载")
    try:
        pdf = office_preview.render_pdf(file_id, path, ext)
    except office_preview.OfficePreviewUnavailable:
        raise HTTPException(503, "服务端缺少 LibreOffice，无法生成 Office 预览")
    except office_preview.OfficePreviewBusy:
        raise HTTPException(503, "文档转换排队中，请稍后重试")
    except office_preview.OfficePreviewFailed as e:
        raise HTTPException(422, str(e))
    except OSError:
        raise HTTPException(500, "预览生成失败，请下载原文件查看")
    # 锁档后不能命中浏览器缓存，与 /preview 保持一致
    return FileResponse(
        pdf, media_type="application/pdf",
        headers={"X-Content-Type-Options": "nosniff", "Content-Disposition": "inline",
                 "Cache-Control": "no-store"},
    )


@router.get("/{file_id}/download")
def download(request: Request, file_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM files WHERE id=?", (file_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(404, "文件不存在")
    _guard_row(request, row)
    item = dict(row)
    path = _safe_stored_path(item)
    if not path or not path.is_file():
        raise HTTPException(404, "文件不存在或存储路径非法")
    return FileResponse(
        path, filename=item["original_name"],
        media_type="application/octet-stream",
        headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"},
    )


@router.delete("/{file_id}")
def delete_file(request: Request, file_id: str, _=Depends(require_auth)):
    conn = connect()
    path = None
    try:
        row = conn.execute("SELECT * FROM files WHERE id=?", (file_id,)).fetchone()
        if not row:
            raise HTTPException(404, "文件不存在")
        _guard_row(request, row)
        item = dict(row)
        # 仍被富文本引用的图片不允许直接删除，避免内容变成永久死链
        if content_field_references(conn, file_id):
            raise HTTPException(409, "该文件仍被内容引用，请先在内容里移除后再删除")
        path = _safe_stored_path(item)
        conn.execute("DELETE FROM files WHERE id=?", (file_id,))
        conn.commit()
    finally:
        conn.close()
    # commit 成功后才删磁盘：事务失败不会留下指向已删文件的记录
    if path and path.is_file():
        try:
            path.unlink()
        except OSError:
            pass
    office_preview.drop_cache(file_id)
    return {"ok": True}


@router.get("/groups/{library_type}")
def list_groups(request: Request, library_type: str, _=Depends(require_auth)):
    if library_type not in ("library", "work_library", "vault"):
        raise HTTPException(400, "unknown library_type")
    _guard_lib(request, library_type)
    conn = connect()
    try:
        # 父目录计数含其一级子目录里的文件，与「点父目录看整棵子树」的列表口径一致
        rows = conn.execute(
            "SELECT g.*, (SELECT COUNT(*) FROM files f WHERE f.group_id=g.id "
            "  OR (COALESCE(g.parent_id,'')='' AND f.group_id IN "
            "    (SELECT c.id FROM groups c WHERE COALESCE(c.parent_id,'')=g.id "
            "     AND c.library_type=g.library_type))) AS file_count "
            "FROM groups g WHERE g.library_type=? ORDER BY g.sort_order, g.rowid", (library_type,)
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


@router.post("/groups")
def create_group(request: Request, payload: dict, _=Depends(require_auth)):
    name = str(payload.get("name", "")).strip()
    lib = payload.get("library_type", "library")
    parent_id = str(payload.get("parent_id") or "").strip()
    if not name:
        raise HTTPException(400, "分组名不能为空")
    if lib not in ("library", "work_library", "vault"):
        raise HTTPException(400, "unknown library_type")
    _guard_lib(request, lib)
    conn = connect()
    try:
        # 查重 + 取最大序号 + 插入必须串行，避免并发创建同名分组
        conn.execute("BEGIN IMMEDIATE")
        if parent_id:
            parent = conn.execute("SELECT * FROM groups WHERE id=?", (parent_id,)).fetchone()
            if not parent:
                raise HTTPException(404, "父分组不存在")
            if parent["library_type"] != lib:
                raise HTTPException(400, "父分组不属于该资料库")
            # 只支持一层：子目录不能再建子目录
            if str(parent["parent_id"] or "").strip():
                raise HTTPException(400, "只支持一级子目录")
        if conn.execute(
            "SELECT 1 FROM groups WHERE library_type=? AND name=? AND COALESCE(parent_id,'')=?",
            (lib, name, parent_id),
        ).fetchone():
            raise HTTPException(400, "同名分组已存在")
        order = conn.execute(
            "SELECT COALESCE(MAX(sort_order), -1) FROM groups "
            "WHERE library_type=? AND COALESCE(parent_id,'')=?", (lib, parent_id)
        ).fetchone()[0] + 1
        gid = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO groups (id,name,library_type,parent_id,created_at,sort_order) "
            "VALUES (?,?,?,?,?,?)",
            (gid, name, lib, parent_id, now(), order),
        )
        conn.commit()
        return {"id": gid, "ok": True}
    finally:
        conn.close()


@router.put("/groups/order")
def reorder_groups(request: Request, payload: dict, _=Depends(require_auth)):
    lib = payload.get("library_type")
    ids = payload.get("ordered_ids")
    if lib not in ("library", "work_library", "vault") or not isinstance(ids, list):
        raise HTTPException(400, "参数错误")
    _guard_lib(request, lib)
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        # 只有顶层分组参与拖动排序；子目录按创建顺序展示，避免跨层级拖拽打乱树结构
        known = [r["id"] for r in conn.execute(
            "SELECT id FROM groups WHERE library_type=? AND COALESCE(parent_id,'')=''", (lib,)
        )]
        if len(ids) != len(known) or set(ids) != set(known):
            raise HTTPException(400, "分组列表不完整")
        for index, gid in enumerate(ids):
            conn.execute("UPDATE groups SET sort_order=? WHERE id=?", (index, gid))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@router.patch("/groups/{group_id}")
def rename_group(request: Request, group_id: str, payload: dict, _=Depends(require_auth)):
    name = str(payload.get("name", "")).strip()
    if not name:
        raise HTTPException(400, "分组名不能为空")
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM groups WHERE id=?", (group_id,)).fetchone()
        if not row:
            raise HTTPException(404, "分组不存在")
        _guard_row(request, row)
        lib = payload.get("library_type") or row["library_type"]
        if lib != row["library_type"]:
            raise HTTPException(400, "不能跨资料库修改分组")
        # 同名查重只在同级内生效：父子同名、不同父下的子目录同名都允许
        scope = str(row["parent_id"] or "").strip()
        dup = conn.execute(
            "SELECT 1 FROM groups WHERE library_type=? AND name=? AND id<>? "
            "AND COALESCE(parent_id,'')=?", (lib, name, group_id, scope)
        ).fetchone()
        if dup:
            raise HTTPException(400, "同名分组已存在")
        conn.execute("UPDATE groups SET name=? WHERE id=?", (name, group_id))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@router.delete("/groups/{group_id}")
def delete_group(request: Request, group_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM groups WHERE id=?", (group_id,)).fetchone()
        if not row:
            raise HTTPException(404, "分组不存在")
        _guard_row(request, row)
        conn.execute("BEGIN IMMEDIATE")
        ids = [group_id]
        # 删父目录时一级子目录一并删除，两者下面的文件都回到「未分组」，不留悬空 group_id
        if not str(row["parent_id"] or "").strip():
            ids.extend(r["id"] for r in conn.execute(
                "SELECT id FROM groups WHERE COALESCE(parent_id,'')=? AND library_type=?",
                (group_id, row["library_type"]),
            ).fetchall())
        marks = ",".join("?" for _ in ids)
        cur = conn.execute(
            f"UPDATE files SET group_id='' WHERE group_id IN ({marks}) AND library_type=?",
            ids + [row["library_type"]],
        )
        moved = cur.rowcount
        conn.execute(f"DELETE FROM groups WHERE id IN ({marks})", ids)
        conn.commit()
        return {"ok": True, "moved": moved}
    finally:
        conn.close()


@router.patch("/{file_id}/name")
def rename_file(request: Request, file_id: str, payload: dict, _=Depends(require_auth)):
    """改资料库里的显示名（同时是下载文件名），磁盘存储名与内容始终不变。

    files 表不开放通用 /api/data 写入，这里走专用接口并校验资料库归属，
    避免前端在「资料库 / 工作资料库 / 私档」之间误改其它库的文件。
    """
    name = _validate_rename_name(payload.get("name"))
    lib = payload.get("library_type")
    if lib is not None and lib not in ("library", "work_library", "vault"):
        raise HTTPException(400, "unknown library_type")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT library_type FROM files WHERE id=?", (file_id,)).fetchone()
        if not row:
            raise HTTPException(404, "文件不存在")
        _guard_row(request, row)
        if lib is not None and lib != row["library_type"]:
            raise HTTPException(400, "不能跨资料库修改文件")
        conn.execute("UPDATE files SET original_name=? WHERE id=?", (name, file_id))
        conn.commit()
        return {"ok": True, "name": name}
    finally:
        conn.close()


@router.patch("/{file_id}/group")
def move_file(request: Request, file_id: str, payload: dict, _=Depends(require_auth)):
    gid = payload.get("group_id") or ""
    conn = connect()
    try:
        row = conn.execute("SELECT library_type FROM files WHERE id=?", (file_id,)).fetchone()
        if not row:
            raise HTTPException(404, "文件不存在")
        _guard_row(request, row)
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
def move_files(request: Request, payload: dict, _=Depends(require_auth)):
    ids = payload.get("file_ids")
    gid = payload.get("group_id") or ""
    if not isinstance(ids, list) or not ids:
        raise HTTPException(400, "请先选择文件")
    unique_ids = list(dict.fromkeys(ids))
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        marks = ",".join("?" for _ in unique_ids)
        rows = conn.execute(
            f"SELECT id, library_type FROM files WHERE id IN ({marks})", unique_ids
        ).fetchall()
        libs = {r["library_type"] for r in rows}
        if len(rows) != len(unique_ids) or len(libs) != 1:
            raise HTTPException(400, "只能批量移动同一资料库存在的文件")
        if "vault" in libs:
            vault.require_unlock(request)
        if gid:
            grp = conn.execute("SELECT library_type FROM groups WHERE id=?", (gid,)).fetchone()
            if not grp or grp["library_type"] != rows[0]["library_type"]:
                raise HTTPException(400, "分组不属于该资料库")
        cur = conn.execute(
            f"UPDATE files SET group_id=? WHERE id IN ({marks})", [gid] + unique_ids
        )
        conn.commit()
        return {"ok": True, "moved": cur.rowcount}
    finally:
        conn.close()
