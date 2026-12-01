"""速记草稿转正：一个事务里生成摘录并删除草稿。

前端分两步（create notes + delete draft）任意一步失败都会留下重复或丢内容，
所以这里用单事务保证原子性。转正后 done_flag='0'，与「未整理」列表口径一致。
"""
import uuid

from fastapi import APIRouter, Depends, HTTPException

from .auth import require_auth
from .db import connect, now

router = APIRouter(prefix="/api/drafts", tags=["drafts"])


@router.post("/{draft_id}/promote")
def promote_draft(draft_id: str, _=Depends(require_auth)):
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM note_drafts WHERE id=?", (draft_id,)).fetchone()
        if not row:
            raise HTTPException(404, "草稿不存在")
        note_id, ts = uuid.uuid4().hex, now()
        conn.execute(
            "INSERT INTO notes "
            "(id,title,content,source,tags,done_flag,done_note,images,created_at,updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?)",
            (note_id, row["title"] or "", row["content"] or "", row["source"] or "",
             row["tags"] or "personal", "0", "", "", ts, ts),
        )
        conn.execute("DELETE FROM note_drafts WHERE id=?", (draft_id,))
        conn.commit()
        return {"id": note_id, "ok": True}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
