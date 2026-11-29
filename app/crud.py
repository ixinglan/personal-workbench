"""通用 CRUD：tools 注册表驱动，按 schema 白名单过滤字段。"""
import os
import re
import sqlite3
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, Request

from .auth import require_auth
from .crypto import decrypt, encrypt, is_encrypted
from .db import CASCADE, DATA_TABLES, SCHEMAS, SCOPE_EXPR, connect, now, rows_to_dicts
from .settings import UPLOAD_DIR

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
    "sites": ["note"],
    "deployments": ["note"],
    "deployment_steps": ["command", "expected", "actual", "note", "images"],
    "work_reports": ["content"],
    "week_reports": ["content"],
}

# 服务端生成/只读列：客户端提交的整条记录快照不能覆盖它们，否则可伪造时间、
# 篡改完成统计，甚至把 files.path 指向任意文件。
# sort_order 不在此列：groups 由 /api/files 专用接口维护（_PROTECTED_TABLES 已拦截通用写入），
# tasks / sites 的序号需要由客户端表单提交。
_SERVER_COLUMNS = {
    "id", "created_at", "updated_at", "uploaded_at", "completed_at",
    "path", "stored_name", "size",
}
# 文件/分组只能通过 app/files.py 的专用接口维护（含归属校验与磁盘清理）
_PROTECTED_TABLES = {"files", "groups", "settings", "sessions"}
_FILE_PUBLIC_COLS = "id, original_name, mime, size, group_id, library_type, note, uploaded_at"
# 刚粘贴上传、尚未点保存的图片在宽限期内绝不回收
_IMG_GRACE_HOURS = 24
# 部署业务时间：空执行时间回退创建时间，overview / 列表共用同一口径。
# 统一截取到「日」或「分钟」再比较，避免 10/16/19 字符的历史值按字符串长短误判。
_DEP_TIME = "COALESCE(NULLIF(executed_at,''), created_at, '')"
_DEP_DAY = f"substr({_DEP_TIME}, 1, 10)"
_DEP_MINUTE = f"substr({_DEP_TIME}, 1, 16)"
_DEP_TIME_RE = re.compile(r"(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?)?")


def _normalize_executed_at(raw) -> str:
    """落库统一为 YYYY-MM-DDTHH:mm：兼容历史纯日期、带秒、空格分隔的值。"""
    s = str(raw or "").strip()
    if not s:
        return ""
    m = _DEP_TIME_RE.fullmatch(s)
    if not m:
        raise HTTPException(400, "执行时间格式不正确，请重新选择日期与时间")
    return f"{m.group(1)}T{m.group(2) or '00:00'}"


def _collect_img_ids(*texts):
    ids = set()
    for t in texts:
        if not t:
            continue
        for m in _IMG_RE.findall(str(t)):
            ids.add(m)
    return ids


def content_field_references(conn, fid: str) -> bool:
    """判断内嵌图片是否仍被任意内容字段引用；扫描失败按「仍被引用」保守处理。"""
    needle = f"%/api/files/{fid}/preview%"
    for table, fields in _CONTENT_FIELDS.items():
        try:
            actual = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
            usable = [f for f in fields if f in actual]
            if not usable:
                continue
            clause = " OR ".join(f"COALESCE({f}, '') LIKE ?" for f in usable)
            if conn.execute(
                f"SELECT 1 FROM {table} WHERE {clause} LIMIT 1", [needle] * len(usable)
            ).fetchone():
                return True
        except Exception:
            return True
    return False


def _cleanup_orphan_images(conn):
    """在同一事务内删除无引用的内嵌图片记录，返回 commit 之后才能删除的磁盘路径。

    安全原则：① 按实际表列扫描，任何扫描失败就一个都不删（读不到 ≠ 无引用）；
    ② 只回收宽限期之前上传的图片，保护「刚粘贴、尚未保存」的文件；
    ③ 磁盘删除延后到 DB commit 成功后，避免事务回滚造成永久死链。
    """
    cutoff = (datetime.now() - timedelta(hours=_IMG_GRACE_HOURS)).isoformat(timespec="seconds")
    selects = []
    for table, fields in _CONTENT_FIELDS.items():
        try:
            actual = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
        except Exception:
            return []
        usable = [f for f in fields if f in actual]
        if usable:
            selects.append((table, usable))
    referenced = set()
    for table, fields in selects:
        try:
            rows = conn.execute(f"SELECT {', '.join(fields)} FROM {table}").fetchall()
        except Exception:
            return []
        for r in rows:
            referenced |= _collect_img_ids(*(r[f] for f in fields))
    rows = conn.execute(
        "SELECT id, path FROM files WHERE library_type='library' AND note='内嵌图片' "
        "AND COALESCE(uploaded_at, '')<=?", (cutoff,),
    ).fetchall()
    pending = []
    for r in rows:
        if r["id"] in referenced:
            continue
        conn.execute("DELETE FROM files WHERE id=?", (r["id"],))
        raw = r["path"]
        if not raw:
            continue
        try:
            resolved = Path(raw).resolve()
            if resolved.is_relative_to(UPLOAD_DIR.resolve()):
                pending.append(str(resolved))
        except OSError:
            pass
    return pending


def _remove_files_after_commit(paths):
    for p in paths:
        try:
            os.remove(p)
        except OSError:
            pass


@router.get("/overview")
def overview(_=Depends(require_auth)):
    conn = connect()
    try:
        cutoff = (datetime.now() - timedelta(days=7)).isoformat(timespec="seconds")
        cutoff_day = (datetime.now() - timedelta(days=7)).strftime("%Y-%m-%d")
        today = datetime.now().strftime("%Y-%m-%d")

        def one(sql, *args):
            return conn.execute(sql, args).fetchone()[0]

        # 待办
        week_done = one("SELECT COUNT(*) FROM todos WHERE status='done' AND completed_at>=?", cutoff)
        today_due = one("SELECT COUNT(*) FROM todos WHERE status!='done' AND due_date=?", today)
        todo_open = one("SELECT COUNT(*) FROM todos WHERE status!='done'")
        # 总览驾驶舱：超期数、今日完成数，按服务端本地日期口径统计
        overdue = one(
            "SELECT COUNT(*) FROM todos WHERE status!='done' "
            "AND COALESCE(due_date,'')<>'' AND substr(due_date,1,10)<?", today
        )
        today_done = one(
            "SELECT COUNT(*) FROM todos WHERE status='done' AND substr(completed_at,1,10)=?", today
        )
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
        # 部署按日期归档：与 cutoff_day 同口径比较，历史纯日期/带时分的值都不会被漏计
        dep_week = one(f"SELECT COUNT(*) FROM deployments WHERE {_DEP_DAY}>=?", cutoff_day)
        # 脑图 / 服务器 / 私档 / 文件
        mm_total = one("SELECT COUNT(*) FROM mindmaps")
        server_total = one("SELECT COUNT(*) FROM servers")
        site_total = one("SELECT COUNT(*) FROM sites")
        file_total = one("SELECT COUNT(*) FROM files")
        vault_total = one("SELECT COUNT(*) FROM files WHERE library_type='vault'")

        # 最近部署
        last_dep = conn.execute(
            f"SELECT title, {_DEP_TIME} AS executed_at FROM deployments "
            f"ORDER BY {_DEP_MINUTE} DESC, rowid DESC LIMIT 1"
        ).fetchone()

        # 近 7 日各日完成待办数（迷你趋势）
        trend = {}
        rows = conn.execute(
            "SELECT substr(completed_at,1,10) d, COUNT(*) c FROM todos "
            "WHERE status='done' AND completed_at>=? GROUP BY d", (cutoff,)
        ).fetchall()
        trend = {r["d"]: r["c"] for r in rows}

        # 总览「接下来要处理的」：最近的未完成带截止日待办，日期正序、同日创建时间倒序
        upcoming = [dict(r) for r in conn.execute(
            "SELECT id, title, due_date, priority FROM todos WHERE status!='done' "
            "AND COALESCE(due_date,'')<>'' "
            "ORDER BY substr(due_date,1,10) ASC, COALESCE(created_at,'') DESC LIMIT 4"
        )]

        return {
            "week_done": week_done,
            "today": today,
            "overdue": overdue,
            "today_done": today_done,
            "upcoming": upcoming,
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
            "sites": {"total": site_total},
            "files": {"total": file_total, "vault": vault_total},
            "trend": trend,
        }
    finally:
        conn.close()


@router.get("/todos/view/{scope}")
def todos_view(scope: str, _=Depends(require_auth)):
    """按 7 日窗口划分 recent / history，均为视图过滤，不物理删除。"""
    cutoff = (datetime.now() - timedelta(days=7)).isoformat(timespec="seconds")
    today = date.today().isoformat()
    conn = connect()
    try:
        # rowid 只用于同秒创建时的稳定兜底，不返回给前端
        rows = conn.execute("SELECT *, rowid AS _rid FROM todos WHERE scope=?", (scope,)).fetchall()
        items = rows_to_dicts(rows)

        def due_of(r):
            # 历史数据可能带时分，统一按日期比较
            return str(r.get("due_date") or "")[:10]

        def created_desc(rows):
            return sorted(
                rows,
                key=lambda r: (str(r.get("created_at") or ""), r.get("_rid") or 0),
                reverse=True,
            )

        def open_order(rows):
            """未完成：逾期(日期正序) → 今天 → 未来(日期正序) → 无截止日。"""
            def bucket(r):
                due = due_of(r)
                if not due:
                    return 3
                return 0 if due < today else (1 if due == today else 2)
            # 稳定排序两次：先按创建时间倒序，再按分桶 + 截止日正序，
            # 同一天内部自然保持创建时间倒序，编辑不再影响位置。
            return sorted(created_desc(rows), key=lambda r: (bucket(r), due_of(r)))

        def done_order(rows):
            """已完成：完成时间倒序，同秒按创建时间倒序。"""
            return sorted(
                rows,
                key=lambda r: (str(r.get("completed_at") or ""),
                               str(r.get("created_at") or ""), r.get("_rid") or 0),
                reverse=True,
            )

        def public(rows):
            return [{k: v for k, v in r.items() if k != "_rid"} for r in rows]

        recent, history, open_items = [], [], []
        for it in items:
            if it["status"] != "done":
                open_items.append(it)
            elif (it["completed_at"] or "") >= cutoff:
                recent.append(it)
            else:
                history.append(it)
        return {
            "open": public(open_order(open_items)),
            "recent": public(done_order(recent)),
            "history": public(done_order(history)),
            # 前端与后端用同一天基准判断超期/今天，避免两端时区不一致差一天
            "today": today,
        }
    finally:
        conn.close()


def _table(name: str):
    if name not in DATA_TABLES and name != "tools":
        raise HTTPException(404, "未知工具")
    return name


def _columns(name: str):
    return list(SCHEMAS[name]["columns"].keys())


def _assert_writable(table: str, method: str):
    if table in _PROTECTED_TABLES:
        raise HTTPException(403, "该数据只能通过专用接口维护")
    if table == "tools" and method != "put":
        raise HTTPException(403, "工具注册表不支持该操作")


def _validate_relations(conn, table: str, clean: dict):
    if table == "deployment_steps" and clean.get("deployment_id"):
        if not conn.execute(
            "SELECT 1 FROM deployments WHERE id=?", (clean["deployment_id"],)
        ).fetchone():
            raise HTTPException(400, "所属部署记录不存在")


# 需要手动排序的表：序号在归属内唯一，正序（越小越靠前）
_SORT_ORDER_TABLES = {"tasks", "sites"}


def _validate_sort_order(conn, table: str, clean: dict, partial: bool, item_id: str = ""):
    """新建必填、编辑仅在该字段出现时校验。

    Tasks 的快捷更新只提交 status/progress，partial 时必须直接放行；
    查重按归属内唯一，避免个人/工作两个视图互相挤占序号。
    """
    if table not in _SORT_ORDER_TABLES:
        return
    if partial and "sort_order" not in clean:
        return
    try:
        order = int(clean.get("sort_order"))
    except (TypeError, ValueError):
        raise HTTPException(400, "排序序号必须是正整数")
    if order <= 0:
        raise HTTPException(400, "排序序号必须是正整数")
    clean["sort_order"] = order
    scope = clean.get("scope") or ""
    if not scope and item_id:
        row = conn.execute(
            f"SELECT {SCOPE_EXPR} AS s FROM {table} WHERE id=?", (item_id,)
        ).fetchone()
        scope = row["s"] if row else "personal"
    dup = conn.execute(
        f"SELECT id FROM {table} WHERE {SCOPE_EXPR}=? "
        f"AND CAST(sort_order AS INTEGER)=? AND id<>? LIMIT 1",
        (scope or "personal", order, item_id or ""),
    ).fetchone()
    if dup:
        raise HTTPException(400, f"排序序号 {order} 已被占用，请换一个")


# 通用列表的业务日期字段。updated_at 会被任何编辑/状态变更强制刷新（见
# update_item），拿它排序等于「改一个字就置顶」，用户无法预期；它已被列为
# 服务端只读列，语义上也不该决定展示顺序。因此统一以创建时间为次级排序，
# updated_at 只保留在记录里供展示。
_TABLE_DATE = {
    "todos": "due_date",
    "servers": "expiry_date",
    "tasks": "due_date",
    "deployments": "executed_at",
}
# 截止日 / 到期日是「紧迫度」：越临近越靠前；deployments 是记录型，最新在前
_ASC_DATE_TABLES = {"todos", "tasks", "servers"}
# 日报 / 周报走专用接口，通用列表维持原有口径，避免影响日报展示
_LEGACY_ORDER_TABLES = {"work_reports", "week_reports"}


def _order_by(table: str) -> str:
    if table == "tools":
        return "ord ASC"
    if table == "deployment_steps":
        return "seq ASC"
    if table in _LEGACY_ORDER_TABLES:
        return "COALESCE(updated_at, '') DESC, COALESCE(created_at, '') DESC, rowid DESC"
    if table in _SORT_ORDER_TABLES:
        # CAST 保证 10 排在 2 之后；无效序号（历史脏数据）沉底，同序号按创建时间倒序兜底
        return ("CASE WHEN CAST(sort_order AS INTEGER) > 0 "
                "THEN CAST(sort_order AS INTEGER) ELSE 999999 END ASC, "
                "COALESCE(created_at, '') DESC, rowid DESC")
    cols = _columns(table)
    parts = []
    # 部署记录常先建后补执行时间：空执行时间用创建时间兜底；同日按执行时分排序，
    # 同分钟再按创建时间倒序（值已统一到 YYYY-MM-DDTHH:mm）
    if table == "deployments" and "created_at" in cols:
        parts.append(f"{_DEP_MINUTE} DESC")
        parts.append("COALESCE(created_at, '') DESC")
        parts.append("rowid DESC")
        return ", ".join(parts)
    date_col = _TABLE_DATE.get(table)
    if date_col and date_col in cols:
        # 空业务日期沉底；有值的按日期（YYYY-MM-DD 字典序即时间序）排序
        parts.append(f"({date_col} IS NULL OR {date_col}='') ASC")
        parts.append(f"substr({date_col}, 1, 10) {'ASC' if table in _ASC_DATE_TABLES else 'DESC'}")
    if "created_at" in cols:
        parts.append("COALESCE(created_at, '') DESC")
    parts.append("rowid DESC")
    return ", ".join(parts)


_SITE_URL_MAX = 2000


def _valid_site_url(url: str) -> bool:
    """与前端 WHATWG URL 解析保持同一套规则。

    urlparse 只做语法切分，不校验端口范围、IPv6 括号、userinfo；这些值后端一旦
    收下，前端 new URL() 却会拒掉，卡片变成「链接不可用」且无法从编辑页保存。
    """
    if not url or len(url) > _SITE_URL_MAX or "\\" in url or re.search(r"\s", url):
        return False
    if not re.match(r"^https?://", url, re.IGNORECASE):
        return False
    try:
        # urlsplit 本身也会对非法 IPv6 字面量抛 ValueError，整段解析一并兜住
        parsed = urlparse(url)
        if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
            return False
        host = parsed.hostname
        _ = parsed.port  # 端口越界 / 非数字会抛 ValueError
        # 带账号信息的链接 host 显示与实际身份不符，前后端都不接受
        return bool(host) and not parsed.username and not parsed.password
    except ValueError:
        return False


_SITE_PATH_MAX = 1000


def _validate_local_path(raw) -> str:
    """本地 HTML 路径只校验格式，不要求文件当下存在（打开时再给友好提示）。

    从聊天/Finder 复制的路径常带中英文引号，这里统一剥离后再入库，
    避免中文用户粘贴后保存被拒、或存进去一条永远打不开的路径。
    """
    s = str(raw or "").strip().strip("\u201c\u201d\u2018\u2019\"'").strip()
    if not s:
        return ""
    if len(s) > _SITE_PATH_MAX:
        raise HTTPException(400, f"本地路径不能超过 {_SITE_PATH_MAX} 个字符")
    if re.search(r"[\x00-\x1f\x7f]", s):
        raise HTTPException(400, "本地路径不能包含控制字符")
    if re.match(r"^[a-z][a-z0-9+.-]*://", s, re.IGNORECASE) and not s.lower().startswith("file://"):
        raise HTTPException(400, "本地路径请填文件/目录的绝对路径，远程站点请填到「站点链接」")
    if not s.startswith(("/", "~", "file://")):
        raise HTTPException(400, "本地路径需以 /、~ 或 file:// 开头")
    return s


def _validate_site(clean: dict, partial: bool):
    """站点簿写入：远程链接 / 本地 HTML 路径至少填一个，远程链接仍走协议白名单。"""
    if "name" in clean:
        clean["name"] = str(clean.get("name") or "").strip()
        if not clean["name"]:
            raise HTTPException(400, "站点名称不能为空")
    elif not partial:
        raise HTTPException(400, "站点名称不能为空")
    if "local_path" in clean:
        clean["local_path"] = _validate_local_path(clean.get("local_path"))

    url_touched = "url" in clean
    url = str(clean.get("url") or "").strip()
    if url_touched and url:
        if not _valid_site_url(url):
            raise HTTPException(400, f"站点链接需是完整的 http/https 地址（不超过 {_SITE_URL_MAX} 字符）")
        clean["url"] = url
    elif url_touched:
        # 允许改成本地站点；url 列是 NOT NULL，显式写空串满足约束
        clean["url"] = ""
    if not partial and "url" not in clean:
        clean["url"] = ""
    if not partial and not clean.get("url") and not clean.get("local_path"):
        raise HTTPException(400, "请填写站点链接或本地 HTML 路径")
    if partial and url_touched and "local_path" in clean \
            and not clean.get("url") and not clean.get("local_path"):
        raise HTTPException(400, "站点链接与本地 HTML 路径不能同时为空")
    if "scope" in clean and clean["scope"] not in ("personal", "work", "", None):
        raise HTTPException(400, "站点归属只能是个人 / 工作")


def _read_body(table: str, payload: dict, partial=False):
    allowed = _columns(table)
    clean = {k: v for k, v in payload.items() if k in allowed and k not in _SERVER_COLUMNS}
    enc = SCHEMAS.get(table, {}).get("encrypted", [])
    for key in enc:
        if key not in clean or not clean[key]:
            continue
        # 用能否解密判断，而非前缀猜测；合法密文保持原样，明文一律加密
        if not is_encrypted(str(clean[key])):
            clean[key] = encrypt(str(clean[key]))
    # 编辑时留空的加密字段默认视为"不修改"；显式带 clear_fields 才能清空，
    # 既保留服务器密码的既有语义，也让站点密码可以被真正删除。
    clear = payload.get("clear_fields")
    clear_keys = clear if isinstance(clear, list) else []
    if partial:
        for key in enc:
            if key in clean and not clean[key]:
                if key in clear_keys:
                    clean[key] = ""
                else:
                    clean.pop(key)
    # 部署时间在服务端统一落库格式（前端控件与直接调 API 都走这里）
    if table == "deployments" and "executed_at" in clean:
        clean["executed_at"] = _normalize_executed_at(clean.get("executed_at"))
    if table == "sites":
        _validate_site(clean, partial)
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
        query_cols = (
            [c.strip() for c in _FILE_PUBLIC_COLS.split(",")] if table == "files" else _columns(table)
        )
        where, values = [], []
        for key, val in params.items():
            # `tag` 是 `tags` 的查询别名，必须在列白名单校验前归一化
            col = "tags" if key == "tag" else key
            if col in query_cols:
                if col == "tags":
                    where.append("tags LIKE ?")
                    values.append(f"%{val}%")
                else:
                    where.append(f"{col}=?")
                    values.append(val)
        clause = " WHERE " + " AND ".join(where) if where else ""
        total = conn.execute(f"SELECT COUNT(*) FROM {table}{clause}", values).fetchone()[0]
        cols = _FILE_PUBLIC_COLS if table == "files" else "*"
        rows = conn.execute(
            f"SELECT {cols} FROM {table}{clause} ORDER BY {order} LIMIT ? OFFSET ?",
            values + [size, (page - 1) * size],
        ).fetchall()
        return {"total": total, "page": page, "items": _decode(table, rows_to_dicts(rows))}
    finally:
        conn.close()


@router.post("/{table}")
def create_item(table: str, payload: dict, _=Depends(require_auth)):
    table = _table(table)
    _assert_writable(table, "post")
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
        if table in _SORT_ORDER_TABLES:
            # 查重与插入串行，避免并发创建占用同一序号
            conn.execute("BEGIN IMMEDIATE")
            _validate_sort_order(conn, table, clean, partial=False)
        _validate_relations(conn, table, clean)
        conn.execute(f"INSERT INTO {table} ({cols}) VALUES ({marks})", list(clean.values()))
        conn.commit()
        row = conn.execute(f"SELECT * FROM {table} WHERE id=?", (clean.get("id"),)).fetchone()
        return _decode(table, [dict(row)])[0] if row else clean
    except sqlite3.IntegrityError as e:
        raise HTTPException(400, f"数据不满足约束：{e}")
    finally:
        conn.close()


@router.put("/tools/order")
def reorder_tools(payload: dict, _=Depends(require_auth)):
    """工具 tab 拖动排序：按提交顺序整体重写 ord=1..N。

    必须提交 tools 表的全部 id（含隐藏项），避免序号空洞或并列；
    单事务完成，避免前端逐条 PUT 产生中间态。
    """
    ids = payload.get("ordered_ids")
    if not isinstance(ids, list) or not ids or not all(isinstance(x, str) and x for x in ids):
        raise HTTPException(400, "排序参数不合法")
    if len(set(ids)) != len(ids):
        raise HTTPException(400, "排序列表含重复项")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        known = [r["id"] for r in conn.execute("SELECT id FROM tools")]
        if len(ids) != len(known) or set(ids) != set(known):
            raise HTTPException(400, "排序列表与工具列表不一致，请刷新后重试")
        for index, tool_id in enumerate(ids, 1):
            conn.execute("UPDATE tools SET ord=? WHERE id=?", (index, tool_id))
        conn.commit()
        return {"ok": True, "moved": len(ids)}
    finally:
        conn.close()


@router.post("/{table}/reorder")
def reorder_items(table: str, payload: dict, _=Depends(require_auth)):
    """卡片拖动排序：只重排指定归属，按提交顺序整体重写 1..N。

    ids 必须是该归属的全部记录（不是搜索/筛选后的可见子集），避免漏掉的行
    与新序号冲突；另一归属的数据完全不动。
    """
    table = _table(table)
    _assert_writable(table, "post")
    if table not in _SORT_ORDER_TABLES:
        raise HTTPException(400, "该数据不支持拖动排序")
    ids = payload.get("ordered_ids")
    scope = payload.get("scope")
    if scope not in ("personal", "work") or not isinstance(ids, list) or not ids:
        raise HTTPException(400, "排序参数不合法")
    if len(set(ids)) != len(ids) or not all(isinstance(x, str) for x in ids):
        raise HTTPException(400, "排序列表含重复或非法项")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        known = [r["id"] for r in conn.execute(
            f"SELECT id FROM {table} WHERE {SCOPE_EXPR}=?", (scope,)
        )]
        if len(ids) != len(known) or set(ids) != set(known):
            raise HTTPException(400, "排序列表与当前归属的数据不一致，请刷新后重试")
        for index, item_id in enumerate(ids, 1):
            conn.execute(f"UPDATE {table} SET sort_order=? WHERE id=?", (index, item_id))
        conn.commit()
        return {"ok": True, "moved": len(ids)}
    finally:
        conn.close()


@router.put("/{table}/{item_id}")
def update_item(table: str, item_id: str, payload: dict, _=Depends(require_auth)):
    table = _table(table)
    _assert_writable(table, "put")
    clean = _read_body(table, payload, partial=True)
    if "updated_at" in _columns(table):
        clean["updated_at"] = now()
    if not clean:
        raise HTTPException(400, "无可更新字段")
    sets = ", ".join(f"{k}=?" for k in clean)
    conn = connect()
    try:
        if table in _SORT_ORDER_TABLES:
            conn.execute("BEGIN IMMEDIATE")
            _validate_sort_order(conn, table, clean, partial=True, item_id=item_id)
        _validate_relations(conn, table, clean)
        cur = conn.execute(f"UPDATE {table} SET {sets} WHERE id=?", list(clean.values()) + [item_id])
        if cur.rowcount == 0:
            raise HTTPException(404, "记录不存在")
        # 只有内容字段真的被改动时才回收图片，减少无关编辑触发全库扫描
        pending = []
        if table in _CONTENT_FIELDS and any(f in clean for f in _CONTENT_FIELDS[table]):
            pending = _cleanup_orphan_images(conn)
        conn.commit()
        _remove_files_after_commit(pending)
        return _decode(table, [dict(conn.execute(f"SELECT * FROM {table} WHERE id=?", (item_id,)).fetchone())])[0]
    except sqlite3.IntegrityError as e:
        raise HTTPException(400, f"数据不满足约束：{e}")
    finally:
        conn.close()


@router.delete("/{table}/{item_id}")
def delete_item(table: str, item_id: str, _=Depends(require_auth)):
    table = _table(table)
    _assert_writable(table, "delete")
    conn = connect()
    try:
        cur = conn.execute(f"DELETE FROM {table} WHERE id=?", (item_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "记录不存在")
        # 按声明式 CASCADE 配置清理关联子表
        for child, fk in CASCADE.get(table, []):
            conn.execute(f"DELETE FROM {child} WHERE {fk}=?", (item_id,))
        # 内容字段可能含图片：清理不再被引用的内嵌图片，避免文件残留
        pending = _cleanup_orphan_images(conn) if table in _CONTENT_FIELDS else []
        conn.commit()
        _remove_files_after_commit(pending)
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
            cur = conn.execute(
                "UPDATE todos SET status=?, completed_at=?, updated_at=? WHERE id=?",
                (status, now(), now(), item_id),
            )
        else:
            cur = conn.execute(
                "UPDATE todos SET status=?, completed_at=NULL, updated_at=? WHERE id=?",
                (status, now(), item_id),
            )
        if cur.rowcount == 0:
            raise HTTPException(404, "记录不存在")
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
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(work_date)):
        raise HTTPException(400, "work_date 格式应为 YYYY-MM-DD")
    conn = connect()
    try:
        t = now()
        # 单条 upsert 依赖 ux_work_reports_date 唯一索引，避免并发「先查后插」产生重复日报
        conn.execute(
            "INSERT INTO work_reports (id, work_date, content, created_at, updated_at) VALUES (?,?,?,?,?) "
            "ON CONFLICT(work_date) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at",
            (uuid.uuid4().hex, work_date, content, t, t),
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
            "SELECT * FROM week_reports ORDER BY COALESCE(NULLIF(week_start,''), created_at, '') DESC, rowid DESC"
        ).fetchall()
        return rows_to_dicts(rows)
    finally:
        conn.close()


@router.post("/reports/weekly")
def save_weekly_report(payload: dict, _=Depends(require_auth)):
    content = payload.get("content", "")
    week_label = payload.get("week_label", "")
    week_start = payload.get("week_start", "")
    if week_start and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(week_start)):
        raise HTTPException(400, "week_start 格式应为 YYYY-MM-DD")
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


