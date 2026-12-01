"""私档密码本：只在私档解锁窗口内可读写，敏感字段用 Fernet 加密后落库。

安全边界（四处缺一不可）：
1. vault_credentials 不在 DATA_TABLES 中 → 通用 /api/data/{table} 读不到；
2. crud._PROTECTED_TABLES 也拦截它 → 通用写接口无法绕过；
3. 每个端点 require_auth + vault.require_unlock → 未解锁返回 423，前端统一广播回锁定态；
4. 列表只投影非敏感列，password / note 只能通过单条 /secret 按需取，全部 no-store。

注意：这是「应用内访问闸门 + 服务端字段加密」，密钥落在 data/secret.key，
不是端到端加密；能读服务器文件的人不受此锁约束（与项目既有私档口径一致）。
"""
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import crypto
from .auth import require_auth
from .db import connect, now
from .vault import require_unlock

router = APIRouter(prefix="/api/vault/credentials", tags=["vault_credentials"])

_PUBLIC_COLS = "id, site, username, url, created_at, updated_at"


class CredentialIn(BaseModel):
    site: str = ""
    username: str = ""
    url: str = ""
    # None = 不修改（仅更新时）；空字符串 = 清空该字段
    password: str | None = None
    note: str | None = None


def _no_store(payload):
    return JSONResponse(payload, headers={"Cache-Control": "no-store", "Pragma": "no-cache"})


@router.get("")
def list_credentials(request: Request, page: int = 1, size: int = 20, q: str = "",
                     _=Depends(require_auth)):
    """服务端分页 + 搜索：只投影非敏感列，返回 {items,total,page,size}。

    搜索用 instr() 做子串匹配，避免用户输入里的 % / _ 被 LIKE 当成通配符；
    搜索下推到 SQL 后再分页，否则只会过滤当前页、结果与 total 对不上。
    """
    require_unlock(request)
    page, size = max(1, page), min(max(1, size), 100)
    kw = q.strip().lower()
    where, vals = "", []
    if kw:
        where = (" WHERE instr(LOWER(COALESCE(site,'') || ' ' || "
                 "COALESCE(username,'') || ' ' || COALESCE(url,'')), ?) > 0")
        vals.append(kw)
    conn = connect()
    try:
        total = conn.execute(
            f"SELECT COUNT(*) FROM vault_credentials{where}", vals
        ).fetchone()[0]
        rows = conn.execute(
            f"SELECT {_PUBLIC_COLS} FROM vault_credentials{where} "
            "ORDER BY LOWER(COALESCE(site,'')), rowid LIMIT ? OFFSET ?",
            vals + [size, (page - 1) * size],
        ).fetchall()
        return _no_store({"items": [dict(r) for r in rows], "total": total,
                          "page": page, "size": size})
    finally:
        conn.close()


@router.post("")
def create_credential(request: Request, body: CredentialIn, _=Depends(require_auth)):
    require_unlock(request)
    site = body.site.strip()
    if not site:
        raise HTTPException(400, "名称不能为空")
    cid, ts = uuid.uuid4().hex, now()
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO vault_credentials "
            "(id,site,username,url,password,note,created_at,updated_at) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (cid, site, body.username.strip(), body.url.strip(),
             crypto.encrypt(body.password or ""), crypto.encrypt(body.note or ""), ts, ts),
        )
        conn.commit()
        return _no_store({"id": cid, "ok": True})
    finally:
        conn.close()


@router.put("/{cred_id}")
def update_credential(cred_id: str, request: Request, body: CredentialIn, _=Depends(require_auth)):
    require_unlock(request)
    site = body.site.strip()
    if not site:
        raise HTTPException(400, "名称不能为空")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if not conn.execute("SELECT 1 FROM vault_credentials WHERE id=?", (cred_id,)).fetchone():
            raise HTTPException(404, "记录不存在")
        sets = ["site=?", "username=?", "url=?", "updated_at=?"]
        vals = [site, body.username.strip(), body.url.strip(), now()]
        if body.password is not None:
            sets.append("password=?")
            vals.append(crypto.encrypt(body.password))
        if body.note is not None:
            sets.append("note=?")
            vals.append(crypto.encrypt(body.note))
        conn.execute(
            f"UPDATE vault_credentials SET {', '.join(sets)} WHERE id=?", vals + [cred_id]
        )
        conn.commit()
        return _no_store({"ok": True})
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.delete("/{cred_id}")
def delete_credential(cred_id: str, request: Request, _=Depends(require_auth)):
    require_unlock(request)
    conn = connect()
    try:
        cur = conn.execute("DELETE FROM vault_credentials WHERE id=?", (cred_id,))
        conn.commit()
        if not cur.rowcount:
            raise HTTPException(404, "记录不存在")
        return _no_store({"ok": True})
    finally:
        conn.close()


@router.get("/{cred_id}/secret")
def reveal_credential(cred_id: str, request: Request, _=Depends(require_auth)):
    """按需单条取明文：列表不下发密码，前端也不整表常驻敏感内容。"""
    require_unlock(request)
    conn = connect()
    try:
        row = conn.execute(
            "SELECT password, note FROM vault_credentials WHERE id=?", (cred_id,)
        ).fetchone()
        if not row:
            raise HTTPException(404, "记录不存在")
        return _no_store({
            "password": crypto.decrypt(row["password"] or ""),
            "note": crypto.decrypt(row["note"] or ""),
        })
    finally:
        conn.close()
