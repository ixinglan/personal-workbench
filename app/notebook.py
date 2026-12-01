"""笔记本：两级目录、笔记实时保存、资料库图片检索。

独立于通用 CRUD 的原因：
- 目录有一级子结构与同级拖动排序，删除父目录时子目录同删、笔记回落到「未分类」；
- 笔记正文按字段增量保存，updated_at 一律由服务端生成，避免客户端整条快照覆盖时间戳；
- 图片检索只查资料库 / 工作资料库，私档（vault）无论解锁与否都不出现在结果里。
"""
import re
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request

from .auth import require_auth
from .db import connect, now

router = APIRouter(prefix="/api/notebook", tags=["notebook"])

_MAX_NAME = 60
_MAX_TITLE = 200
_MAX_CONTENT = 2_000_000
_IMG_MD = re.compile(r"!\[[^\]]*\]\([^)]*\)")
# 名称要作为 Markdown 的 alt 文本，先去掉会截断语法的字符
_MD_ALT_BAD = re.compile(r"[\[\]()\r\n]")


def _name(payload, key="name", limit=_MAX_NAME):
    return str(payload.get(key) or "").strip()[:limit]


def _content(payload):
    return str(payload.get("content") or "")[:_MAX_CONTENT]


def _like_escape(s: str) -> str:
    """与 crud.py 同口径：检索词里的 % / _ 是字面量，不能被当成 LIKE 通配符。"""
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _summary(content, limit=200):
    """列表摘要只留文字：去掉标题 / 列表 / 引用 / 行内标记，图片折成 [图片] 占位。"""
    text = _IMG_MD.sub(" [图片] ", str(content or ""))
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"(?m)^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)", "", text)
    text = re.sub(r"[*`_~]", "", text)
    return re.sub(r"\s+", " ", text).strip()[:limit]


def md_alt(text):
    return _MD_ALT_BAD.sub(" ", str(text or "")).strip()[:80] or "图片"


def _folder_dict(row):
    return {
        "id": row["id"], "name": row["name"],
        "parent_id": row["parent_id"] or "",
        "sort_order": row["sort_order"],
        "created_at": row["created_at"], "updated_at": row["updated_at"],
    }


def _note_dict(row, with_content=False):
    data = {
        "id": row["id"], "folder_id": row["folder_id"] or "",
        "title": row["title"] or "", "sort_order": row["sort_order"],
        "created_at": row["created_at"], "updated_at": row["updated_at"],
    }
    if with_content:
        data["content"] = row["content"] or ""
    else:
        data["summary"] = _summary(row["content"])
    return data


_NOTE_COLS = "id, COALESCE(folder_id,'') AS folder_id, title, content, sort_order, created_at, updated_at"
# 列表态只需要摘要：SQL 层截断正文，避免长笔记被整篇读出再丢掉
_NOTE_META_COLS = ("id, COALESCE(folder_id,'') AS folder_id, title, "
                   "substr(COALESCE(content,''), 1, 1200) AS content, "
                   "sort_order, created_at, updated_at")
_FOLDER_COLS = "id, name, COALESCE(parent_id,'') AS parent_id, sort_order, created_at, updated_at"


@router.get("/state")
def state(_=Depends(require_auth)):
    """一次拉齐目录树与笔记元数据（不含正文），列表排序 / 摘要都在前端即时完成。"""
    conn = connect()
    try:
        folders = [_folder_dict(r) for r in conn.execute(
            f"SELECT {_FOLDER_COLS} FROM notebook_folders "
            "ORDER BY COALESCE(parent_id,''), sort_order, rowid"
        )]
        notes = [_note_dict(r) for r in conn.execute(
            f"SELECT {_NOTE_META_COLS} FROM notebook_notes ORDER BY updated_at DESC, rowid DESC"
        )]
        return {"folders": folders, "notes": notes}
    finally:
        conn.close()


# ---- 目录：只允许一层子目录，顶层与同级子目录各自排序 ----

@router.post("/folders")
def create_folder(request: Request, payload: dict, _=Depends(require_auth)):
    name = _name(payload)
    parent_id = _name(payload, "parent_id", 64)
    if not name:
        raise HTTPException(400, "目录名不能为空")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if parent_id:
            parent = conn.execute(
                "SELECT parent_id FROM notebook_folders WHERE id=?", (parent_id,)
            ).fetchone()
            if not parent:
                raise HTTPException(404, "父目录不存在")
            if (parent["parent_id"] or "").strip():
                raise HTTPException(400, "只支持一级子目录")
        if conn.execute(
            "SELECT 1 FROM notebook_folders WHERE name=? AND COALESCE(parent_id,'')=?",
            (name, parent_id),
        ).fetchone():
            raise HTTPException(400, "同级已有同名目录")
        order = conn.execute(
            "SELECT COALESCE(MAX(sort_order), -1) FROM notebook_folders "
            "WHERE COALESCE(parent_id,'')=?", (parent_id,)
        ).fetchone()[0] + 1
        fid = uuid.uuid4().hex
        stamp = now()
        conn.execute(
            "INSERT INTO notebook_folders (id,name,parent_id,sort_order,created_at,updated_at) "
            "VALUES (?,?,?,?,?,?)", (fid, name, parent_id, order, stamp, stamp),
        )
        conn.commit()
        return {"id": fid, "name": name, "parent_id": parent_id,
                "sort_order": order, "created_at": stamp, "updated_at": stamp}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.put("/folders/order")
def reorder_folders(request: Request, payload: dict, _=Depends(require_auth)):
    """同级整体重排：提交该层的全部 id，顺序不完整的请求一律拒绝，避免误删序号。"""
    parent_id = _name(payload, "parent_id", 64)
    ids = payload.get("ordered_ids")
    if not isinstance(ids, list) or not all(isinstance(x, str) for x in ids):
        raise HTTPException(400, "参数错误")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        known = [r["id"] for r in conn.execute(
            "SELECT id FROM notebook_folders WHERE COALESCE(parent_id,'')=? "
            "ORDER BY sort_order, rowid", (parent_id,)
        )]
        if len(ids) != len(known) or set(ids) != set(known):
            raise HTTPException(400, "目录列表不完整")
        for index, fid in enumerate(ids):
            conn.execute("UPDATE notebook_folders SET sort_order=? WHERE id=?", (index, fid))
        conn.commit()
        return {"ok": True}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.patch("/folders/{folder_id}")
def rename_folder(request: Request, folder_id: str, payload: dict, _=Depends(require_auth)):
    name = _name(payload)
    if not name:
        raise HTTPException(400, "目录名不能为空")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            f"SELECT {_FOLDER_COLS} FROM notebook_folders WHERE id=?", (folder_id,)
        ).fetchone()
        if not row:
            raise HTTPException(404, "目录不存在")
        if conn.execute(
            "SELECT 1 FROM notebook_folders WHERE name=? AND id<>? "
            "AND COALESCE(parent_id,'')=?", (name, folder_id, row["parent_id"]),
        ).fetchone():
            raise HTTPException(400, "同级已有同名目录")
        conn.execute(
            "UPDATE notebook_folders SET name=?, updated_at=? WHERE id=?", (name, now(), folder_id)
        )
        conn.commit()
        return {"ok": True, "name": name}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.delete("/folders/{folder_id}")
def delete_folder(request: Request, folder_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT parent_id FROM notebook_folders WHERE id=?", (folder_id,)
        ).fetchone()
        if not row:
            raise HTTPException(404, "目录不存在")
        ids = [folder_id]
        if not (row["parent_id"] or "").strip():
            ids.extend(r["id"] for r in conn.execute(
                "SELECT id FROM notebook_folders WHERE COALESCE(parent_id,'')=?", (folder_id,)
            ))
        marks = ",".join("?" for _ in ids)
        # 笔记不随目录删除，一律回落到「未分类」，避免误删正文。
        # 同时按原顺序追加到未分类末尾，避免带入旧目录序号、与其它笔记的自定义序号撞车。
        affected = conn.execute(
            f"SELECT id FROM notebook_notes WHERE folder_id IN ({marks}) "
            "ORDER BY COALESCE(folder_id,''), sort_order, rowid", ids
        ).fetchall()
        next_order = conn.execute(
            "SELECT COALESCE(MAX(sort_order), -1) FROM notebook_notes "
            "WHERE COALESCE(folder_id,'')=''"
        ).fetchone()[0] + 1
        for index, r in enumerate(affected):
            conn.execute(
                "UPDATE notebook_notes SET folder_id='', sort_order=? WHERE id=?",
                (next_order + index, r["id"]),
            )
        moved = len(affected)
        conn.execute(f"DELETE FROM notebook_folders WHERE id IN ({marks})", ids)
        conn.commit()
        return {"ok": True, "moved": moved}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ---- 笔记 ----

@router.get("/notes/{note_id}")
def get_note(request: Request, note_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        row = conn.execute(
            f"SELECT {_NOTE_COLS} FROM notebook_notes WHERE id=?", (note_id,)
        ).fetchone()
        if not row:
            raise HTTPException(404, "笔记不存在")
        return _note_dict(row, with_content=True)
    finally:
        conn.close()


@router.post("/notes")
def create_note(request: Request, payload: dict, _=Depends(require_auth)):
    folder_id = _name(payload, "folder_id", 64)
    title = _name(payload, "title", _MAX_TITLE)
    content = _content(payload)
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if folder_id and not conn.execute(
            "SELECT 1 FROM notebook_folders WHERE id=?", (folder_id,)
        ).fetchone():
            raise HTTPException(404, "目录不存在")
        order = conn.execute(
            "SELECT COALESCE(MAX(sort_order), -1) FROM notebook_notes "
            "WHERE COALESCE(folder_id,'')=?", (folder_id,)
        ).fetchone()[0] + 1
        nid, stamp = uuid.uuid4().hex, now()
        conn.execute(
            "INSERT INTO notebook_notes "
            "(id,folder_id,title,content,sort_order,created_at,updated_at) "
            "VALUES (?,?,?,?,?,?,?)", (nid, folder_id, title, content, order, stamp, stamp),
        )
        conn.commit()
        return {"id": nid, "folder_id": folder_id, "title": title, "content": content,
                "sort_order": order, "created_at": stamp, "updated_at": stamp,
                "summary": _summary(content)}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.patch("/notes/{note_id}")
def save_note(request: Request, note_id: str, payload: dict, _=Depends(require_auth)):
    """实时保存：只改提交的字段；内容没变化时不动 updated_at，避免空输入也把笔记顶到最前。"""
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            f"SELECT {_NOTE_COLS} FROM notebook_notes WHERE id=?", (note_id,)
        ).fetchone()
        if not row:
            raise HTTPException(404, "笔记不存在")
        fields = {}
        if "title" in payload:
            fields["title"] = _name(payload, "title", _MAX_TITLE)
        if "content" in payload:
            fields["content"] = _content(payload)
        if "folder_id" in payload:
            target = _name(payload, "folder_id", 64)
            if target and not conn.execute(
                "SELECT 1 FROM notebook_folders WHERE id=?", (target,)
            ).fetchone():
                raise HTTPException(404, "目录不存在")
            fields["folder_id"] = target
            # 换目录时重新取目标目录末尾的序号：直接沿用旧目录序号会和
            # 目标目录已有笔记撞号，自定义排序就会出现两条并列。
            if target != (row["folder_id"] or ""):
                fields["sort_order"] = conn.execute(
                    "SELECT COALESCE(MAX(sort_order), -1) FROM notebook_notes "
                    "WHERE COALESCE(folder_id,'')=? AND id<>?", (target, note_id)
                ).fetchone()[0] + 1
        changed = {k: v for k, v in fields.items() if (row[k] or "") != v}
        stamp = ""
        if changed:
            stamp = now()
            sets = ", ".join(f"{k}=?" for k in changed) + ", updated_at=?"
            conn.execute(
                f"UPDATE notebook_notes SET {sets} WHERE id=?",
                list(changed.values()) + [stamp, note_id],
            )
            conn.commit()
        else:
            conn.rollback()
        return {
            "ok": True, "id": note_id,
            "title": changed.get("title", row["title"] or ""),
            "folder_id": changed.get("folder_id", row["folder_id"] or ""),
            "sort_order": changed.get("sort_order", row["sort_order"]),
            "updated_at": stamp or (row["updated_at"] or ""),
            "summary": _summary(changed.get("content", row["content"] or "")),
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.put("/notes/order")
def reorder_notes(request: Request, payload: dict, _=Depends(require_auth)):
    """自定义排序：只传被拖项与目标项，服务端按该目录全量序号重排，不受搜索 / 筛选影响。"""
    moved_id = _name(payload, "moved_id", 64)
    target_id = _name(payload, "target_id", 64)
    folder_id = _name(payload, "folder_id", 64)
    position = payload.get("position", "before")
    if not moved_id or not target_id or moved_id == target_id or position not in ("before", "after"):
        raise HTTPException(400, "参数错误")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(
            "SELECT id FROM notebook_notes WHERE COALESCE(folder_id,'')=? "
            "ORDER BY sort_order, rowid", (folder_id,)
        ).fetchall()
        ids = [r["id"] for r in rows]
        if moved_id not in ids or target_id not in ids:
            raise HTTPException(400, "笔记不在同一目录")
        ids.remove(moved_id)
        index = ids.index(target_id) + (1 if position == "after" else 0)
        ids.insert(index, moved_id)
        for order, nid in enumerate(ids):
            conn.execute("UPDATE notebook_notes SET sort_order=? WHERE id=?", (order, nid))
        conn.commit()
        return {"ok": True, "items": [{"id": nid, "sort_order": i} for i, nid in enumerate(ids)]}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.delete("/notes/{note_id}")
def delete_note(request: Request, note_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if not conn.execute("SELECT 1 FROM notebook_notes WHERE id=?", (note_id,)).fetchone():
            raise HTTPException(404, "笔记不存在")
        conn.execute("DELETE FROM notebook_notes WHERE id=?", (note_id,))
        conn.commit()
        return {"ok": True}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ---- 正文检索与批量替换 ----

_MAX_QUERY = 100
_MAX_REPLACEMENT = 500
_SEARCH_ID_LIMIT = 2000
_SNIPPET_LIMIT = 200
# 命中词靠前放：列表摘要只显示两行，关键词太靠后会被省略号吃掉
_SNIPPET_BEFORE = 24
_SNIPPET_AFTER = 72


def _match_where(needle):
    """字面子串匹配：instr 没有通配符语义，lower 只作用于 ASCII，中文按原字符命中。"""
    return ("instr(lower(COALESCE(content,'')), ?) > 0 "
            "OR instr(lower(COALESCE(title,'')), ?) > 0"), (needle, needle)


def _snippet(text, keyword):
    """只回匹配点附近的短片段，正文全文永远不下发到前端。"""
    m = re.search(re.escape(keyword), text, re.IGNORECASE)
    if not m:
        return _summary(text, 120)
    start = max(0, m.start() - _SNIPPET_BEFORE)
    end = min(len(text), m.end() + _SNIPPET_AFTER)
    frag = re.sub(r"\s+", " ", text[start:end]).strip()
    return ("…" if start else "") + frag + ("…" if end < len(text) else "")


@router.get("/search")
def search_notes(request: Request, q: str = "", limit: int = _SEARCH_ID_LIMIT,
                 _=Depends(require_auth)):
    """服务端全文检索：先拿全部命中 id，再只为前 200 条生成片段。

    笔记多时也不会把正文搬到前端，前端只需防抖请求 + 按目录做集合过滤。
    """
    keyword = str(q or "").strip()[:_MAX_QUERY]
    if not keyword:
        return {"total": 0, "truncated": False, "ids": [], "items": []}
    cap = min(max(1, limit), _SEARCH_ID_LIMIT)
    where, vals = _match_where(keyword.lower())
    conn = connect()
    try:
        total = conn.execute(
            f"SELECT COUNT(*) FROM notebook_notes WHERE {where}", vals
        ).fetchone()[0]
        ids = [r["id"] for r in conn.execute(
            f"SELECT id FROM notebook_notes WHERE {where} "
            "ORDER BY updated_at DESC, rowid DESC LIMIT ?", vals + (cap,)
        )]
        items = []
        if ids:
            head = ids[:_SNIPPET_LIMIT]
            marks = ",".join("?" for _ in head)
            rows = conn.execute(
                f"SELECT id, content FROM notebook_notes WHERE id IN ({marks})", head
            ).fetchall()
            by_id = {r["id"]: str(r["content"] or "") for r in rows}
            for nid in head:
                text = by_id.get(nid, "")
                items.append({
                    "id": nid,
                    "snippet": _snippet(text, keyword),
                    "hits": len(re.findall(re.escape(keyword), text, re.IGNORECASE)),
                })
        return {"total": total, "truncated": total > len(ids), "ids": ids, "items": items}
    finally:
        conn.close()


@router.post("/replace")
def replace_all(request: Request, payload: dict, _=Depends(require_auth)):
    """按前端给定的检索结果批量替换正文，单事务；只动 content，不动标题与归属。"""
    keyword = str(payload.get("q") or "").strip()[:_MAX_QUERY]
    replacement = str(payload.get("replacement") or "")[:_MAX_REPLACEMENT]
    ids = payload.get("ids")
    if not keyword:
        raise HTTPException(400, "替换关键词不能为空")
    if keyword == replacement:
        raise HTTPException(400, "替换内容与原关键词相同")
    if (not isinstance(ids, list) or len(ids) > _SEARCH_ID_LIMIT
            or not all(isinstance(x, str) for x in ids)):
        raise HTTPException(400, "替换范围无效")
    needle = keyword.lower()
    pattern = re.compile(re.escape(keyword), re.IGNORECASE)
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        changed_ids, hits = [], 0
        # 分批避开 SQLite 绑定变量上限；整批共用一个时间戳，避免列表顺序抖动
        for offset in range(0, len(ids), 400):
            chunk = ids[offset:offset + 400]
            marks = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"SELECT id, content FROM notebook_notes WHERE id IN ({marks}) "
                "AND instr(lower(COALESCE(content,'')), ?) > 0",
                chunk + [needle],
            ).fetchall()
            stamp = now()
            for r in rows:
                # 用 callable 作为替换值：replacement 里的 \1 / $& 一律按字面量处理
                new_text, count = pattern.subn(lambda _m: replacement, str(r["content"] or ""))
                if not count:
                    continue
                conn.execute(
                    "UPDATE notebook_notes SET content=?, updated_at=? WHERE id=?",
                    (new_text, stamp, r["id"]),
                )
                changed_ids.append(r["id"])
                hits += count
        conn.commit()
        return {"ok": True, "notes": len(changed_ids), "hits": hits, "ids": changed_ids}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ---- 从资料库插入已有图片 ----

@router.get("/images")
def search_images(request: Request, q: str = "", limit: int = 60, _=Depends(require_auth)):
    """按名称 / 备注模糊检索资料库图片；私档由 SQL 硬排除，与解锁状态无关。"""
    limit = min(max(1, limit), 100)
    like = f"%{_like_escape(q.strip()[:100])}%"
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT id, original_name, mime, size, uploaded_at, library_type, note "
            "FROM files WHERE library_type IN ('library','work_library') "
            "AND mime LIKE 'image/%' "
            "AND (COALESCE(original_name,'') LIKE ? ESCAPE '\\' "
            "OR COALESCE(note,'') LIKE ? ESCAPE '\\') "
            "ORDER BY uploaded_at DESC, rowid DESC LIMIT ?", (like, like, limit),
        ).fetchall()
        return [{
            "id": r["id"], "name": r["original_name"] or "未命名图片",
            "url": f"/api/files/{r['id']}/preview", "mime": r["mime"],
            "size": r["size"], "uploaded_at": r["uploaded_at"],
            "library_type": r["library_type"], "alt": md_alt(r["original_name"]),
        } for r in rows]
    finally:
        conn.close()
