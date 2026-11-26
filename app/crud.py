"""通用 CRUD：tools 注册表驱动，按 schema 白名单过滤字段。"""
import uuid
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request

from .auth import require_auth
from .crypto import decrypt, encrypt, is_encrypted
from .db import CASCADE, DATA_TABLES, SCHEMAS, connect, now, rows_to_dicts

router = APIRouter(prefix="/api/data", tags=["data"])


@router.get("/overview")
def overview(_=Depends(require_auth)):
    conn = connect()
    try:
        cutoff = (datetime.now() - timedelta(days=7)).isoformat(timespec="seconds")
        today = datetime.now().strftime("%Y-%m-%d")
        week_done = conn.execute(
            "SELECT COUNT(*) FROM todos WHERE status='done' AND completed_at>=?", (cutoff,)
        ).fetchone()[0]
        today_due = conn.execute(
            "SELECT COUNT(*) FROM todos WHERE status!='done' AND due_date=?", (today,)
        ).fetchone()[0]
        running = conn.execute(
            "SELECT COUNT(*) FROM tasks WHERE status IN ('进行中','运行中')"
        ).fetchone()[0]
        last_dep = conn.execute(
            "SELECT title, executed_at FROM deployments "
            "ORDER BY COALESCE(executed_at, created_at, '') DESC, rowid DESC LIMIT 1"
        ).fetchone()
        return {
            "week_done": week_done,
            "today_due": today_due,
            "running_tasks": running,
            "last_deploy": dict(last_dep) if last_dep else None,
        }
    finally:
        conn.close()


@router.get("/todos/view/{scope}")
def todos_view(scope: str, _=Depends(require_auth)):
    """按 7 日窗口划分 recent / history，均为视图过滤，不物理删除。"""
    cutoff = (datetime.now() - timedelta(days=7)).isoformat(timespec="seconds")
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT * FROM todos WHERE scope=? ORDER BY rowid", (scope,)
        ).fetchall()
        items = rows_to_dicts(rows)
        recent, history, open_items = [], [], []
        for it in items:
            if it["status"] != "done":
                open_items.append(it)
            elif (it["completed_at"] or "") >= cutoff:
                recent.append(it)
            else:
                history.append(it)
        return {"open": open_items, "recent": recent, "history": history}
    finally:
        conn.close()


def _table(name: str):
    if name not in DATA_TABLES and name != "tools":
        raise HTTPException(404, "未知工具")
    return name


def _columns(name: str):
    return list(SCHEMAS[name]["columns"].keys())


def _read_body(table: str, payload: dict, partial=False):
    allowed = _columns(table)
    clean = {k: v for k, v in payload.items() if k in allowed and k != "id"}
    enc = SCHEMAS.get(table, {}).get("encrypted", [])
    for key in enc:
        if key not in clean or not clean[key]:
            continue
        # 用能否解密判断，而非前缀猜测；合法密文保持原样，明文一律加密
        if not is_encrypted(str(clean[key])):
            clean[key] = encrypt(str(clean[key]))
    # 编辑时留空的加密字段视为"不修改"，从更新集中剔除
    if partial:
        for key in enc:
            if key in clean and not clean[key]:
                clean.pop(key)
    return clean


def _decode(table: str, rows: list[dict]):
    enc = SCHEMAS.get(table, {}).get("encrypted", [])
    for r in rows:
        for key in enc:
            if key in r:
                r[key] = decrypt(r.get(key) or "")
    return rows


@router.get("/{table}")
def list_items(table: str, request: Request, _=Depends(require_auth)):
    table = _table(table)
    params = dict(request.query_params)
    try:
        page = max(1, int(params.pop("page", "1")))
        size = min(max(1, int(params.pop("size", "200"))), 500)
    except (TypeError, ValueError):
        raise HTTPException(400, "page/size 必须为正整数")
    order = "ord" if table == "tools" else ("seq" if table == "deployment_steps" else "rowid")
    conn = connect()
    try:
        where, values = [], []
        for key, val in params.items():
            if key in _columns(table):
                if key == "tag" or key == "tags":
                    where.append(f"{key if key == 'tags' else 'tags'} LIKE ?")
                    values.append(f"%{val}%")
                else:
                    where.append(f"{key}=?")
                    values.append(val)
        clause = " WHERE " + " AND ".join(where) if where else ""
        total = conn.execute(f"SELECT COUNT(*) FROM {table}{clause}", values).fetchone()[0]
        rows = conn.execute(
            f"SELECT * FROM {table}{clause} ORDER BY {order} LIMIT ? OFFSET ?",
            values + [size, (page - 1) * size],
        ).fetchall()
        return {"total": total, "page": page, "items": _decode(table, rows_to_dicts(rows))}
    finally:
        conn.close()


@router.post("/{table}")
def create_item(table: str, payload: dict, _=Depends(require_auth)):
    table = _table(table)
    clean = _read_body(table, payload)
    now_str = now()
    if "created_at" in _columns(table) and "created_at" not in clean:
        clean["created_at"] = now_str
    if "updated_at" in _columns(table) and "updated_at" not in clean:
        clean["updated_at"] = now_str
    if "id" in _columns(table):
        clean["id"] = uuid.uuid4().hex
    cols = ", ".join(clean)
    marks = ", ".join("?" for _ in clean)
    conn = connect()
    try:
        conn.execute(f"INSERT INTO {table} ({cols}) VALUES ({marks})", list(clean.values()))
        conn.commit()
        row = conn.execute(f"SELECT * FROM {table} WHERE id=?", (clean.get("id"),)).fetchone()
        return _decode(table, [dict(row)])[0] if row else clean
    finally:
        conn.close()


@router.put("/{table}/{item_id}")
def update_item(table: str, item_id: str, payload: dict, _=Depends(require_auth)):
    table = _table(table)
    clean = _read_body(table, payload, partial=True)
    if "updated_at" in _columns(table):
        clean["updated_at"] = now()
    if not clean:
        raise HTTPException(400, "无可更新字段")
    sets = ", ".join(f"{k}=?" for k in clean)
    conn = connect()
    try:
        exists = conn.execute(f"SELECT 1 FROM {table} WHERE id=?", (item_id,)).fetchone()
        if not exists:
            raise HTTPException(404, "记录不存在")
        conn.execute(f"UPDATE {table} SET {sets} WHERE id=?", list(clean.values()) + [item_id])
        conn.commit()
        return _decode(table, [dict(conn.execute(f"SELECT * FROM {table} WHERE id=?", (item_id,)).fetchone())])[0]
    finally:
        conn.close()


@router.delete("/{table}/{item_id}")
def delete_item(table: str, item_id: str, _=Depends(require_auth)):
    table = _table(table)
    conn = connect()
    try:
        conn.execute(f"DELETE FROM {table} WHERE id=?", (item_id,))
        # 按声明式 CASCADE 配置清理关联子表
        for child, fk in CASCADE.get(table, []):
            conn.execute(f"DELETE FROM {child} WHERE {fk}=?", (item_id,))
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@router.patch("/todos/{item_id}/complete")
def complete_todo(item_id: str, payload: dict | None = None, _=Depends(require_auth)):
    payload = payload or {}
    status = payload.get("status", "done")
    conn = connect()
    try:
        if status == "done":
            conn.execute(
                "UPDATE todos SET status=?, completed_at=?, updated_at=? WHERE id=?",
                (status, now(), now(), item_id),
            )
        else:
            conn.execute(
                "UPDATE todos SET status=?, completed_at=NULL, updated_at=? WHERE id=?",
                (status, now(), item_id),
            )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


@router.patch("/{table}/{item_id}/done")
def toggle_done(table: str, item_id: str, payload: dict, _=Depends(require_auth)):
    if table not in ("ideas", "notes"):
        raise HTTPException(404, "不支持该工具")
    flag = "1" if payload.get("done_flag") in (1, "1", True, "true") else "0"
    conn = connect()
    try:
        conn.execute(
            f"UPDATE {table} SET done_flag=?, done_note=?, updated_at=? WHERE id=?",
            (flag, payload.get("done_note", ""), now(), item_id),
        )
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


