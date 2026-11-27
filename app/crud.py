"""通用 CRUD：tools 注册表驱动，按 schema 白名单过滤字段。"""
import os
import re
import uuid
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request

from .auth import require_auth
from .crypto import decrypt, encrypt, is_encrypted
from .db import CASCADE, DATA_TABLES, SCHEMAS, connect, now, rows_to_dicts
from .settings import UPLOAD_DIR, VAULT_DIR

router = APIRouter(prefix="/api/data", tags=["data"])

# 内嵌图片在内容字段里以 ![名](/api/files/{id}/preview) 引用；此正则可提取 file id
_IMG_RE = re.compile(r"/api/files/([0-9a-f]{32})/preview")
# 可能含内嵌图片的内容字段（表 -> 字段列表）
_CONTENT_FIELDS = {
    "todos": ["description"],
    "ideas": ["content"],
    "notes": ["content", "images"],
    "tasks": ["description", "note", "next_step"],
    "servers": ["note"],
    "deployments": ["note"],
    "deployment_steps": ["command", "expected", "actual", "note", "images"],
    "work_reports": ["content"],
    "week_reports": ["content"],
}


def _collect_img_ids(*texts):
    ids = set()
    for t in texts:
        if not t:
            continue
        for m in _IMG_RE.findall(str(t)):
            ids.add(m)
    return ids


def _cleanup_orphan_images(conn):
    """删除不再被任何内容字段引用的「内嵌图片」文件。

    仅处理 files 表里 library_type='library' 且 note='内嵌图片' 的记录（由前端粘贴上传产生），
    避免误删资料库/私档的正式文件。删除前会全库扫描内容字段确认无引用，再物理删除文件。
    """
    # 收集全库所有内容字段中仍被引用的图片 id
    referenced = set()
    for table, fields in _CONTENT_FIELDS.items():
        try:
            rows = conn.execute(f"SELECT {', '.join(fields)} FROM {table}").fetchall()
        except Exception:
            continue
        for r in rows:
            for f in fields:
                referenced |= _collect_img_ids(r[f] if f in r.keys() else None)
    # 找出内嵌图片里已无引用的
    rows = conn.execute(
        "SELECT id, path FROM files WHERE library_type='library' AND note='内嵌图片'"
    ).fetchall()
    for r in rows:
        fid, path = r["id"], r["path"]
        if fid in referenced:
            continue
        # 物理删除 + 记录删除
        if path:
            try:
                os.remove(path)
            except OSError:
                pass
        conn.execute("DELETE FROM files WHERE id=?", (fid,))


@router.get("/overview")
def overview(_=Depends(require_auth)):
    conn = connect()
    try:
        cutoff = (datetime.now() - timedelta(days=7)).isoformat(timespec="seconds")
        today = datetime.now().strftime("%Y-%m-%d")

        def one(sql, *args):
            return conn.execute(sql, args).fetchone()[0]

        # 待办
        week_done = one("SELECT COUNT(*) FROM todos WHERE status='done' AND completed_at>=?", cutoff)
        today_due = one("SELECT COUNT(*) FROM todos WHERE status!='done' AND due_date=?", today)
        todo_open = one("SELECT COUNT(*) FROM todos WHERE status!='done'")
        # 任务
        running = one("SELECT COUNT(*) FROM tasks WHERE status IN ('进行中','运行中')")
        task_total = one("SELECT COUNT(*) FROM tasks")
        task_done = one("SELECT COUNT(*) FROM tasks WHERE status='已完成'")
        # 灵感
        idea_total = one("SELECT COUNT(*) FROM ideas")
        idea_done = one("SELECT COUNT(*) FROM ideas WHERE done_flag='1'")
        # 随记
        note_total = one("SELECT COUNT(*) FROM notes")
        note_done = one("SELECT COUNT(*) FROM notes WHERE done_flag='1'")
        # 部署
        dep_total = one("SELECT COUNT(*) FROM deployments")
        dep_week = one("SELECT COUNT(*) FROM deployments WHERE COALESCE(executed_at, created_at, '')>=?", cutoff)
        # 脑图 / 服务器 / 私档 / 文件
        mm_total = one("SELECT COUNT(*) FROM mindmaps")
        server_total = one("SELECT COUNT(*) FROM servers")
        file_total = one("SELECT COUNT(*) FROM files")
        vault_total = one("SELECT COUNT(*) FROM files WHERE library_type='vault'")

        # 最近部署
        last_dep = conn.execute(
            "SELECT title, executed_at FROM deployments "
            "ORDER BY COALESCE(executed_at, created_at, '') DESC, rowid DESC LIMIT 1"
        ).fetchone()

        # 近 7 日各日完成待办数（迷你趋势）
        trend = {}
        rows = conn.execute(
            "SELECT substr(completed_at,1,10) d, COUNT(*) c FROM todos "
            "WHERE status='done' AND completed_at>=? GROUP BY d", (cutoff,)
        ).fetchall()
        trend = {r["d"]: r["c"] for r in rows}

        return {
            "week_done": week_done,
            "today_due": today_due,
            "running_tasks": running,
            "last_deploy": dict(last_dep) if last_dep else None,
            "todos": {"open": todo_open, "week_done": week_done, "today_due": today_due},
            "tasks": {"total": task_total, "running": running, "done": task_done},
            "ideas": {"total": idea_total, "done": idea_done},
            "notes": {"total": note_total, "done": note_done},
            "deployments": {"total": dep_total, "week": dep_week},
            "mindmaps": {"total": mm_total},
            "servers": {"total": server_total},
            "files": {"total": file_total, "vault": vault_total},
            "trend": trend,
        }
    finally:
        conn.close()


@router.get("/todos/view/{scope}")
def todos_view(scope: str, _=Depends(require_auth)):
    """按 7 日窗口划分 recent / history，均为视图过滤，不物理删除。"""
    cutoff = (datetime.now() - timedelta(days=7)).isoformat(timespec="seconds")
    conn = connect()
    try:
        rows = conn.execute("SELECT * FROM todos WHERE scope=?", (scope,)).fetchall()
        items = rows_to_dicts(rows)

        def ordered(rows):
            """有截止日的排前面并按截止日倒序；其余按更新/创建时间倒序。"""
            with_due = sorted(
                (r for r in rows if r.get("due_date")),
                key=lambda r: r["due_date"], reverse=True,
            )
            without_due = sorted(
                (r for r in rows if not r.get("due_date")),
                key=lambda r: r.get("updated_at") or r.get("created_at") or "", reverse=True,
            )
            return with_due + without_due

        recent, history, open_items = [], [], []
        for it in items:
            if it["status"] != "done":
                open_items.append(it)
            elif (it["completed_at"] or "") >= cutoff:
                recent.append(it)
            else:
                history.append(it)
        return {"open": ordered(open_items), "recent": ordered(recent), "history": ordered(history)}
    finally:
        conn.close()


def _table(name: str):
    if name not in DATA_TABLES and name != "tools":
        raise HTTPException(404, "未知工具")
    return name


def _columns(name: str):
    return list(SCHEMAS[name]["columns"].keys())


# 通用列表的业务日期字段：有值的排前面并按日期倒序；其余按更新/创建时间倒序。
_TABLE_DATE = {
    "servers": "expiry_date",
    "tasks": "due_date",
    "deployments": "executed_at",
}


def _order_by(table: str) -> str:
    if table == "tools":
        return "ord ASC"
    if table == "deployment_steps":
        return "seq ASC"
    cols = _columns(table)
    parts = []
    # 部署记录常先建后补执行时间：空执行时间用创建时间兜底，避免最新记录沉到末尾
    if table == "deployments" and "created_at" in cols:
        parts.append("COALESCE(NULLIF(executed_at,''), created_at) DESC")
        parts.append("COALESCE(updated_at, '') DESC")
        parts.append("rowid DESC")
        return ", ".join(parts)
    date_col = _TABLE_DATE.get(table)
    if date_col and date_col in cols:
        parts.append(f"({date_col} IS NULL OR {date_col}='') ASC")
        parts.append(f"{date_col} DESC")
    if "updated_at" in cols:
        parts.append("COALESCE(updated_at, '') DESC")
    if "created_at" in cols:
        parts.append("COALESCE(created_at, '') DESC")
    parts.append("rowid DESC")
    return ", ".join(parts)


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
    order = _order_by(table)
    conn = connect()
    try:
        where, values = [], []
        for key, val in params.items():
            # `tag` 是 `tags` 的查询别名，必须在列白名单校验前归一化
            col = "tags" if key == "tag" else key
            if col in _columns(table):
                if col == "tags":
                    where.append("tags LIKE ?")
                    values.append(f"%{val}%")
                else:
                    where.append(f"{col}=?")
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
        # 内容字段可能移除了图片：清理不再被引用的内嵌图片，避免文件残留
        if table in _CONTENT_FIELDS:
            _cleanup_orphan_images(conn)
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
        # 内容字段可能含图片：清理不再被引用的内嵌图片，避免文件残留
        if table in _CONTENT_FIELDS:
            _cleanup_orphan_images(conn)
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
        # 调用方未传 done_note 时保留原备忘（⌘K 捕获面板只传标记，不应清空已有内容）
        if "done_note" in payload:
            cur = conn.execute(
                f"UPDATE {table} SET done_flag=?, done_note=?, updated_at=? WHERE id=?",
                (flag, payload.get("done_note") or "", now(), item_id),
            )
        else:
            cur = conn.execute(
                f"UPDATE {table} SET done_flag=?, updated_at=? WHERE id=?",
                (flag, now(), item_id),
            )
        if cur.rowcount == 0:
            raise HTTPException(404, "记录不存在")
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


# ---------------- 工作日报 / 周报 ----------------
@router.get("/reports/daily")
def daily_reports(_=Depends(require_auth)):
    """返回所有日报，按日期倒序；附带近 7 日列表由前端自行切片。"""
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT * FROM work_reports ORDER BY work_date DESC, rowid DESC"
        ).fetchall()
        return rows_to_dicts(rows)
    finally:
        conn.close()


@router.post("/reports/daily")
def save_daily_report(payload: dict, _=Depends(require_auth)):
    """按日期唯一：同一天新建/保存即覆盖当天内容。"""
    work_date = payload.get("work_date")
    content = payload.get("content", "")
    if not work_date:
        raise HTTPException(400, "缺少 work_date")
    conn = connect()
    try:
        row = conn.execute(
            "SELECT * FROM work_reports WHERE work_date=?", (work_date,)
        ).fetchone()
        if row:
            conn.execute(
                "UPDATE work_reports SET content=?, updated_at=? WHERE work_date=?",
                (content, now(), work_date),
            )
            conn.commit()
            return dict(conn.execute("SELECT * FROM work_reports WHERE work_date=?", (work_date,)).fetchone())
        rid = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO work_reports (id, work_date, content, created_at, updated_at) VALUES (?,?,?,?,?)",
            (rid, work_date, content, now(), now()),
        )
        conn.commit()
        return dict(conn.execute("SELECT * FROM work_reports WHERE work_date=?", (work_date,)).fetchone())
    finally:
        conn.close()


@router.get("/reports/weekly")
def weekly_reports(_=Depends(require_auth)):
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT * FROM week_reports ORDER BY COALESCE(week_start, created_at, '') DESC, rowid DESC"
        ).fetchall()
        return rows_to_dicts(rows)
    finally:
        conn.close()


@router.post("/reports/weekly")
def save_weekly_report(payload: dict, _=Depends(require_auth)):
    content = payload.get("content", "")
    week_label = payload.get("week_label", "")
    week_start = payload.get("week_start", "")
    conn = connect()
    try:
        rid = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO week_reports (id, week_start, week_label, content, created_at, updated_at) VALUES (?,?,?,?,?,?)",
            (rid, week_start, week_label, content, now(), now()),
        )
        conn.commit()
        return {"ok": True, "id": rid}
    finally:
        conn.close()


