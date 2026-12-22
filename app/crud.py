"""通用 CRUD：tools 注册表驱动，按 schema 白名单过滤字段。"""
import json
import os
import re
import sqlite3
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, Request

from . import recurrence, vault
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
    # 笔记本正文里的内嵌图片同样受引用保护，避免被孤儿回收误删
    "notebook_notes": ["content"],
}

# 服务端生成/只读列：客户端提交的整条记录快照不能覆盖它们，否则可伪造时间、
# 篡改完成统计，甚至把 files.path 指向任意文件。
# sort_order 不在此列：groups 由 /api/files 专用接口维护（_PROTECTED_TABLES 已拦截通用写入），
# tasks / sites 的序号需要由客户端表单提交。
_SERVER_COLUMNS = {
    "id", "created_at", "updated_at", "uploaded_at", "completed_at",
    "path", "stored_name", "size",
    # 子任务完成度只能由服务端按清单重算，客户端整条快照不能伪造成 100%
    "subtask_progress",
    # 重复系列由服务端在「完成」时维护，客户端整条快照不能伪造关联与期号
    "series_id", "series_seq", "next_id", "generated",
}
# 文件/分组只能通过 app/files.py 的专用接口维护（含归属校验与磁盘清理）；
# 密码本只能通过 app/vault_credentials.py，且已不在 DATA_TABLES 中（这里是纵深防御）
_PROTECTED_TABLES = {"files", "groups", "settings", "sessions", "vault_sessions",
                     "vault_credentials", "notebook_folders", "notebook_notes"}
_FILE_PUBLIC_COLS = "id, original_name, mime, size, group_id, library_type, note, uploaded_at"
# 刚粘贴上传、尚未点保存的图片在宽限期内绝不回收
_IMG_GRACE_HOURS = 24
# 部署业务时间：空执行时间回退创建时间，overview / 列表共用同一口径。
# 历史库里有「空格分隔 / 带秒 / 纯日期」，写入时才归一化为 T 分隔；比较前统一把
# 空格替换成 T，否则同一天 'T'(0x54) 恒大于 ' '(0x20)，时分再大也排在旧记录前面。
_DEP_TIME = "COALESCE(NULLIF(executed_at,''), created_at, '')"
_DEP_NORM = f"replace({_DEP_TIME}, ' ', 'T')"
_DEP_DAY = f"substr({_DEP_NORM}, 1, 10)"
_DEP_MINUTE = f"substr({_DEP_NORM}, 1, 16)"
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
def overview(request: Request, _=Depends(require_auth)):
    conn = connect()
    try:
        cutoff = (datetime.now() - timedelta(days=7)).isoformat(timespec="seconds")
        cutoff_day = (datetime.now() - timedelta(days=7)).strftime("%Y-%m-%d")
        today = datetime.now().strftime("%Y-%m-%d")

        def one(sql, *args):
            return conn.execute(sql, args).fetchone()[0]

        # 待办
        week_done = one("SELECT COUNT(*) FROM todos WHERE status='done' AND completed_at>=?", cutoff)
        # 历史 due_date 可能带时分，与超期 / 待办页一样统一按前 10 位比较
        today_due = one(
            "SELECT COUNT(*) FROM todos WHERE status!='done' "
            "AND substr(COALESCE(due_date,''),1,10)=?", today
        )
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
        report_total = one("SELECT COUNT(*) FROM work_reports")
        report_today = one("SELECT COUNT(*) FROM work_reports WHERE work_date=?", today)
        # 私档锁定时连文件数量都不外露；其它工具的数据与统计完全不受影响
        unlocked = vault.is_unlocked(request)
        file_where = "" if unlocked else " WHERE COALESCE(library_type,'')<>'vault'"
        file_total = one(f"SELECT COUNT(*) FROM files{file_where}")
        vault_total = one("SELECT COUNT(*) FROM files WHERE library_type='vault'") if unlocked else 0

        # 番茄钟：只统计完成的专注段，跳过的阶段不写记录
        pomo_done = "COALESCE(completed,'')<>'0'"
        pomo_today = one(f"SELECT COUNT(*) FROM pomodoro_sessions WHERE day=? AND {pomo_done}", today)
        pomo_total = one(f"SELECT COUNT(*) FROM pomodoro_sessions WHERE {pomo_done}")
        pomo_minutes = one(
            f"SELECT COALESCE(SUM(CAST(minutes AS INTEGER)),0) FROM pomodoro_sessions "
            f"WHERE day=? AND {pomo_done}", today
        )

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
        # 带上归属，总览点击后能切到对应归属的待办页（否则个人/工作混排时点过去看不到目标）
        upcoming = [dict(r) for r in conn.execute(
            f"SELECT id, title, due_date, priority, {SCOPE_EXPR} AS item_scope "
            "FROM todos WHERE status!='done' AND COALESCE(due_date,'')<>'' "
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
            "reports": {"total": report_total, "today": report_today},
            "files": {"total": file_total, "vault": vault_total},
            "pomodoro": {"today": pomo_today, "total": pomo_total, "minutes": pomo_minutes},
            "trend": trend,
        }
    finally:
        conn.close()


@router.post("/todos/recurrence-preview")
def preview_recurrence(payload: dict, _=Depends(require_auth)):
    """表单与完成确认弹窗的下一期预览：日期计算只在服务端做一份。

    前端只负责编辑规则，不实现「加 N 月」，避免两端在月末 / 闰日上口径不一致。
    """
    try:
        rule = recurrence.validate_rule(payload.get("rule"))
    except ValueError as e:
        raise HTTPException(400, f"重复规则不合法：{e}")
    if not rule:
        return {"next": None, "seq": None, "ended": True}
    try:
        return recurrence.preview(
            rule,
            seq=int(payload.get("seq") or 1),
            completed_on=payload.get("completed_on") or date.today().isoformat(),
            override=str(payload.get("next_due") or ""),
        )
    except (ValueError, TypeError) as e:
        raise HTTPException(400, f"预览参数不合法：{e}")


@router.get("/todos/view/{scope}")
def todos_view(scope: str, request: Request, _=Depends(require_auth)):
    """按 7 日窗口划分 recent / history，并按当前 tab + 标签在服务端分页。

    排序口径与改造前的本地分桶一致：未完成按逾期 → 今天 → 未来 → 无截止日，
    桶内截止日正序、同日创建时间倒序；已完成按完成时间倒序。
    标签按 token 精确匹配；各维度计数都排除自身筛选：tab 计数带 q / tag，
    标签计数带 tab 但不带 q / tag（与其它工具 meta 的口径一致）。
    """
    if scope not in ("personal", "work"):
        raise HTTPException(400, "归属不合法")
    params = dict(request.query_params)
    try:
        page = max(1, int(params.pop("page", "1")))
        size = min(max(1, int(params.pop("size", "20"))), 200)
    except (TypeError, ValueError):
        raise HTTPException(400, "page/size 必须为正整数")
    tab = params.pop("tab", "open")
    if tab not in ("open", "recent", "history"):
        raise HTTPException(400, "未知的待办分类")
    q = str(params.pop("q", "") or "").strip()
    tag = str(params.pop("tag", "") or "").strip()
    cutoff = (datetime.now() - timedelta(days=7)).isoformat(timespec="seconds")
    today = date.today().isoformat()
    # cutoff / today 由服务端按固定格式生成，写进 SQL 字面量没有注入风险
    scope_where, scope_values = [f"{SCOPE_EXPR}=?"], [scope]
    # tab 计数口径：归属 + 搜索词 + 选中标签，唯独不含 tab 自身
    dim_where, dim_values = list(scope_where), list(scope_values)
    if q:
        needle = f"%{_like_escape(q.lower())}%"
        dim_where.append(
            "(LOWER(COALESCE(title,'')) LIKE ? ESCAPE '\\' "
            "OR LOWER(COALESCE(tags,'')) LIKE ? ESCAPE '\\')"
        )
        dim_values.extend([needle, needle])
    if tag:
        dim_where.append(f"{_TAG_TOKEN_EXPR} LIKE ? ESCAPE '\\'")
        dim_values.append(f"%,{_like_escape(tag)},%")

    if tab == "open":
        tab_where, tab_values = ["status!='done'"], []
        order = (
            f"CASE WHEN COALESCE(due_date,'')='' THEN 3 "
            f"WHEN substr(due_date,1,10)<'{today}' THEN 0 "
            f"WHEN substr(due_date,1,10)='{today}' THEN 1 ELSE 2 END ASC, "
            "substr(COALESCE(due_date,''),1,10) ASC, "
            "COALESCE(created_at,'') DESC, rowid DESC"
        )
    else:
        cmp = ">=" if tab == "recent" else "<"
        tab_where = [f"status='done' AND COALESCE(completed_at,''){cmp}?"]
        tab_values = [cutoff]
        order = "COALESCE(completed_at,'') DESC, COALESCE(created_at,'') DESC, rowid DESC"

    list_where, list_values = dim_where + tab_where, dim_values + tab_values
    clause = " WHERE " + " AND ".join(list_where)
    dim_clause = " WHERE " + " AND ".join(dim_where)
    # 标签栏维度：归属 + 当前 tab；不受搜索词与选中标签影响，选中标签后仍能看清其它标签
    facet_where, facet_values = scope_where + tab_where, scope_values + tab_values
    facet_clause = " WHERE " + " AND ".join(facet_where)
    scope_clause = " WHERE " + " AND ".join(scope_where)

    def tag_tokens(raw):
        return {t for t in re.split(r"[,，\s]+", raw or "") if t}

    conn = connect()
    try:
        counts = conn.execute(
            "SELECT "
            "SUM(CASE WHEN status!='done' THEN 1 ELSE 0 END) AS open, "
            f"SUM(CASE WHEN status='done' AND COALESCE(completed_at,'')>='{cutoff}' "
            "THEN 1 ELSE 0 END) AS recent, "
            f"SUM(CASE WHEN status='done' AND COALESCE(completed_at,'')<'{cutoff}' "
            f"THEN 1 ELSE 0 END) AS history FROM todos{dim_clause}",
            dim_values,
        ).fetchone()
        total = conn.execute(f"SELECT COUNT(*) FROM todos{clause}", list_values).fetchone()[0]
        rows = conn.execute(
            f"SELECT * FROM todos{clause} ORDER BY {order} LIMIT ? OFFSET ?",
            list_values + [size, (page - 1) * size],
        ).fetchall()
        # 标签计数随 tab 动态变化；候选库按归属维护（个人 / 工作互不串标签）
        facet_rows = conn.execute(
            f"SELECT COALESCE(tags,'') AS t FROM todos{facet_clause}", facet_values
        ).fetchall()
        tags = {}
        for r in facet_rows:
            for t in tag_tokens(r["t"]):
                tags[t] = tags.get(t, 0) + 1
        all_tags = set()
        for r in conn.execute(
            f"SELECT COALESCE(tags,'') AS t FROM todos{scope_clause}", scope_values
        ):
            all_tags |= tag_tokens(r["t"])
        return {
            "items": rows_to_dicts(rows),
            "total": total,
            "page": page,
            "size": size,
            # 前端与后端用同一天基准判断超期/今天，避免两端时区不一致差一天
            "today": today,
            "counts": {
                "open": int(counts["open"] or 0),
                "recent": int(counts["recent"] or 0),
                "history": int(counts["history"] or 0),
            },
            "tags": tags,
            "all_tags": sorted(all_tags),
            # 标签栏「全部」的计数：当前 tab 下的总条数（不含搜索词 / 标签）
            "tag_total": len(facet_rows),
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


def _next_sort_order(conn, table: str, scope: str) -> int:
    """归属内下一个可用序号；调用方需已持有写事务，避免并发抢占。"""
    row = conn.execute(
        f"SELECT COALESCE(MAX(CAST(sort_order AS INTEGER)), 0) AS m FROM {table} "
        f"WHERE {SCOPE_EXPR}=?", (scope,)
    ).fetchone()
    return int(row["m"] or 0) + 1


def _validate_sort_order(conn, table: str, clean: dict, partial: bool, item_id: str = ""):
    """新建必填、编辑仅在该字段出现时校验。

    Tasks 的快捷更新只提交 status/progress，partial 时必须直接放行；
    查重按归属内唯一，避免个人/工作两个视图互相挤占序号。
    跨归属移动时前端带来的旧序号在新归属里几乎必然冲突，此时自动顺延到下一个
    可用序号，既不误拦「只改归属」，也不让「只改 scope」绕过唯一性校验。
    """
    if table not in _SORT_ORDER_TABLES:
        return
    row = None
    if item_id:
        row = conn.execute(
            f"SELECT {SCOPE_EXPR} AS s, CAST(sort_order AS INTEGER) AS o "
            f"FROM {table} WHERE id=?", (item_id,)
        ).fetchone()
    old_scope = (row["s"] if row else None) or "personal"
    new_scope = str(clean.get("scope") or "").strip() or "personal"
    scope_changed = bool(row) and "scope" in clean and new_scope != old_scope

    if partial and "sort_order" not in clean:
        if scope_changed:
            # 只提交 scope 也要占住新归属内的唯一位置，否则会写出重复序号
            clean["sort_order"] = _next_sort_order(conn, table, new_scope)
        return
    try:
        order = int(clean.get("sort_order"))
    except (TypeError, ValueError):
        raise HTTPException(400, "排序序号必须是正整数")
    if order <= 0:
        raise HTTPException(400, "排序序号必须是正整数")
    clean["sort_order"] = order
    scope = new_scope if "scope" in clean else old_scope
    dup = conn.execute(
        f"SELECT id FROM {table} WHERE {SCOPE_EXPR}=? "
        f"AND CAST(sort_order AS INTEGER)=? AND id<>? LIMIT 1",
        (scope, order, item_id or ""),
    ).fetchone()
    if dup:
        if scope_changed:
            clean["sort_order"] = _next_sort_order(conn, table, new_scope)
        else:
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
    """本地静态地址只校验格式，不要求文件当下存在，也不在服务端读取。

    从聊天/Finder 复制的路径常带中英文引号，这里统一剥离后再入库，
    避免中文用户粘贴后保存被拒、或存进去一条带引号的脏地址。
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


# 子任务清单：结构与长度都由服务端收敛，避免脏数据把完成度算歪或撑大记录
_SUBTASK_MAX = 50
_SUBTASK_TITLE_MAX = 200
_SUBTASK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _parse_subtasks(raw):
    """把客户端数组 / 库内 JSON 字符串统一成规范清单；脏数据按空清单处理。"""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "[]")
        except (ValueError, TypeError):
            return []
    if not isinstance(raw, list):
        return []
    items = []
    for raw_item in raw[:_SUBTASK_MAX]:
        if not isinstance(raw_item, dict):
            continue
        title = str(raw_item.get("title") or "").strip()[:_SUBTASK_TITLE_MAX]
        if not title:
            continue
        sid = str(raw_item.get("id") or "")
        if not _SUBTASK_ID_RE.fullmatch(sid):
            sid = uuid.uuid4().hex
        done = raw_item.get("done") in (1, True, "1", "true")
        items.append({"id": sid, "title": title, "done": 1 if done else 0})
    return items


def _pack_subtasks(raw):
    """归一化清单并返回 (JSON 文本, 完成度百分比)；完成度一律由服务端计算。"""
    items = _parse_subtasks(raw)
    total = len(items)
    done = sum(item["done"] for item in items)
    # half-up 取整，与前端 Math.round(done * 100 / total) 同口径；
    # Python 的 round 对 .5 用银行家舍入，会在 1/8 这类比例上差 1 个百分点
    progress = (done * 200 + total) // (2 * total) if total else 0
    return json.dumps(items, ensure_ascii=False, separators=(",", ":")), progress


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
    # 待办子任务：新建一定写入空清单，编辑只在表单确实提交了该字段时整体替换；
    # 完成度随清单重算，客户端提交的 subtask_progress 已被服务端只读列过滤
    if table == "todos" and (not partial or "subtasks" in clean):
        clean["subtasks"], clean["subtask_progress"] = _pack_subtasks(clean.get("subtasks"))
    # 重复规则统一由服务端校验并序列化：空串 = 不重复；非法规则直接 400，
    # 不让它落库后污染「完成」链路。anchor 未带时用截止日兜底。
    if table == "todos" and "recurrence" in clean:
        try:
            rule = recurrence.validate_rule(clean.get("recurrence"), clean.get("due_date") or "")
        except ValueError as e:
            raise HTTPException(400, f"重复规则不合法：{e}")
        clean["recurrence"] = recurrence.dump_rule(rule)
    return clean


def _decode(table: str, rows: list[dict]):
    enc = SCHEMAS.get(table, {}).get("encrypted", [])
    for r in rows:
        for key in enc:
            if key in r:
                r[key] = decrypt(r.get(key) or "")
    return rows


# 搜索字段与改造前各页面的本地搜索范围一致，避免筛选下推后行为变化；
# 密码、图片引用、data_json 等不在白名单的列一律不参与模糊搜索。
_SEARCH_COLS = {
    "ideas": ("content", "tags"),
    "servers": ("ip", "port", "username", "purpose", "note", "tags"),
    "notes": ("title", "content"),
    "note_drafts": ("title", "content"),
    "sites": ("name", "url", "local_path", "username", "tags", "note"),
    "deployments": ("title", "target", "version", "tags"),
    "tasks": ("title",),
    "todos": ("title", "tags"),
    "mindmaps": ("title",),
}
# 与前端 parseTags 一致：中英文逗号 / 空白都是分隔符，按 token 精确匹配而非子串
_TAG_TOKEN_EXPR = (
    "(',' || replace(replace(replace(replace(replace(COALESCE(tags,''), "
    "'，', ','), ' ', ','), char(9), ','), char(10), ','), char(13), ',') || ',')"
)


def _like_escape(s: str) -> str:
    """转义 LIKE 通配符，用户输入里的 % / _ 不能被当成模式。"""
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def build_list_filter(table: str, params: dict, *, include_q=True, include_tag=True):
    """列表 / 元数据 / 导出共用的 WHERE 子句（列白名单 + 全参数化）。

    未知 query 参数静默忽略；元数据接口可关闭 q / tag，只保留维度筛选，
    这样标签计数不会因为搜索词或当前选中标签而收缩。
    """
    cols = (
        [c.strip() for c in _FILE_PUBLIC_COLS.split(",")] if table == "files" else _columns(table)
    )
    where, values = [], []
    q = str(params.get("q") or "").strip()
    if include_q and q and table in _SEARCH_COLS:
        usable = [c for c in _SEARCH_COLS[table] if c in cols]
        if usable:
            needle = f"%{_like_escape(q.lower())}%"
            where.append(
                "(" + " OR ".join(
                    f"LOWER(COALESCE({c}, '')) LIKE ? ESCAPE '\\'" for c in usable
                ) + ")"
            )
            values.extend([needle] * len(usable))
    tag = str(params.get("tag") or params.get("tags") or "").strip()
    if include_tag and tag and "tags" in cols:
        where.append(f"{_TAG_TOKEN_EXPR} LIKE ? ESCAPE '\\'")
        values.append(f"%,{_like_escape(tag)},%")
    scope = str(params.get("scope") or "").strip()
    if scope in ("personal", "work"):
        if "scope" in cols:
            where.append(f"{SCOPE_EXPR}=?")
            values.append(scope)
        elif "tags" in cols:
            # notes 没有 scope 列，归属由 personal / work 标签承载
            where.append(f"{_TAG_TOKEN_EXPR} LIKE ? ESCAPE '\\'")
            values.append(f"%,{scope},%")
    if str(params.get("hide_done") or "") == "1" and "done_flag" in cols:
        where.append("COALESCE(done_flag,'')<>'1'")
    skip = {"q", "tag", "tags", "scope", "hide_done", "page", "size"}
    for key, val in params.items():
        if key in skip or key not in cols or val is None or val == "":
            continue
        where.append(f"{key}=?")
        values.append(val)
    return (" WHERE " + " AND ".join(where) if where else ""), values


def list_order_by(table: str) -> str:
    """列表排序表达式：导出等链路复用，保证与页面顺序一致。"""
    return _order_by(table)


@router.get("/{table}")
def list_items(table: str, request: Request, _=Depends(require_auth)):
    """真分页：筛选条件下推到 SQL，只取当前页，total 为筛选后的总数。"""
    table = _table(table)
    params = dict(request.query_params)
    try:
        page = max(1, int(params.pop("page", "1")))
        # size 只是防异常大请求的护栏；列表按 page + size 取数，不再靠一次拉满全量
        size = min(max(1, int(params.pop("size", "20"))), 200)
    except (TypeError, ValueError):
        raise HTTPException(400, "page/size 必须为正整数")
    clause, values = build_list_filter(table, params)
    # 通用 /api/data/files 不能成为私档锁的旁路：锁定态连文件名与数量都不下发
    if table == "files" and not vault.is_unlocked(request):
        clause = (clause + " AND " if clause else " WHERE ") + "COALESCE(library_type,'')<>'vault'"
    conn = connect()
    try:
        total = conn.execute(f"SELECT COUNT(*) FROM {table}{clause}", values).fetchone()[0]
        cols = _FILE_PUBLIC_COLS if table == "files" else "*"
        rows = conn.execute(
            f"SELECT {cols} FROM {table}{clause} ORDER BY {list_order_by(table)} LIMIT ? OFFSET ?",
            values + [size, (page - 1) * size],
        ).fetchall()
        return {
            "total": total, "page": page, "size": size,
            "items": _decode(table, rows_to_dicts(rows)),
        }
    finally:
        conn.close()


@router.get("/{table}/meta")
def list_meta(table: str, request: Request, _=Depends(require_auth)):
    """列表侧栏 / 标签栏的轻量聚合：只扫描必要列，不返回正文或 data_json。

    主列表已按页取数，页面不能再靠全量 items 统计标签、状态、归属与最大序号。
    tags 为当前维度筛选下的计数，all_tags 是全表候选，供表单快填；
    notes / sites 额外按归属分组返回 tags_by_scope，让个人 / 工作各自维护标签库。
    """
    table = _table(table)
    qp = dict(request.query_params)
    clause, values = build_list_filter(table, qp, include_q=False, include_tag=False)
    # 通用 /api/data/files 在锁定态不能泄露私档的存在与数量
    vault_where = ""
    if table == "files" and not vault.is_unlocked(request):
        vault_where = " WHERE COALESCE(library_type,'')<>'vault'"
        clause = (clause + " AND " if clause else " WHERE ") + "COALESCE(library_type,'')<>'vault'"
    # 状态 / 环境 / 完成数按「归属维度」统计，但不跟随 hide_done 这类显示开关，
    # 否则隐藏已成文时侧栏「已成文」也会变成 0。
    scope_only = {"scope": qp["scope"]} if qp.get("scope") in ("personal", "work") else {}
    scope_clause, scope_values = build_list_filter(
        table, scope_only, include_q=False, include_tag=False
    )
    cols = (
        [c.strip() for c in _FILE_PUBLIC_COLS.split(",")] if table == "files" else _columns(table)
    )
    conn = connect()
    try:
        total_all = conn.execute(f"SELECT COUNT(*) FROM {table}{vault_where}").fetchone()[0]
        total = conn.execute(f"SELECT COUNT(*) FROM {table}{clause}", values).fetchone()[0]

        def tokenize(raw):
            return {t for t in re.split(r"[,，\s]+", raw or "") if t}

        tags, all_tags, scopes = {}, set(), {}
        # notes 把归属写在 tags 里，sites 用独立 scope 列；两者的标签库都按归属分开维护
        by_scope = {"personal": set(), "work": set()}
        scope_expr = f", {SCOPE_EXPR} AS _scope" if table == "sites" else ""
        if "tags" in cols:
            for r in conn.execute(f"SELECT COALESCE(tags,'') AS t FROM {table}{clause}", values):
                for t in tokenize(r["t"]):
                    tags[t] = tags.get(t, 0) + 1
                    if t in ("personal", "work"):
                        scopes[t] = scopes.get(t, 0) + 1
            # 复用全表扫描：按归属汇总自由标签，不受分类 / 搜索 / 选中标签影响
            for r in conn.execute(f"SELECT COALESCE(tags,'') AS t{scope_expr} FROM {table}{vault_where}"):
                tokens = tokenize(r["t"])
                all_tags |= tokens
                if table == "notes":
                    owner = "work" if "work" in tokens else "personal"
                elif table == "sites":
                    owner = r["_scope"] if r["_scope"] in ("personal", "work") else "personal"
                else:
                    continue
                by_scope[owner].update(t for t in tokens if t not in ("personal", "work"))
        if "scope" in cols:
            scopes = {
                r["k"]: r["n"] for r in conn.execute(
                    f"SELECT {SCOPE_EXPR} AS k, COUNT(*) AS n FROM {table} GROUP BY k"
                )
            }

        def group_counts(col):
            if col not in cols:
                return {}
            return {
                str(r["k"] or ""): r["n"] for r in conn.execute(
                    f"SELECT COALESCE({col},'') AS k, COUNT(*) AS n "
                    f"FROM {table}{scope_clause} GROUP BY k", scope_values
                )
            }

        max_order, sort_orders = {}, {}
        if table in _SORT_ORDER_TABLES:
            max_order = {
                r["k"]: int(r["m"] or 0) for r in conn.execute(
                    f"SELECT {SCOPE_EXPR} AS k, MAX(CAST(sort_order AS INTEGER)) AS m "
                    f"FROM {table} GROUP BY k"
                )
            }
            # 归属内已占用的序号 -> 记录名：分页后前端仍能即时提示「序号被谁占用」
            name_col = "name" if "name" in cols else "title"
            sort_orders = {
                str(r["o"]): (r["n"] or "其它记录") for r in conn.execute(
                    f"SELECT CAST(sort_order AS INTEGER) AS o, {name_col} AS n "
                    f"FROM {table}{scope_clause}", scope_values
                ) if r["o"] and r["o"] > 0
            }
        return {
            "total": total,
            "total_all": total_all,
            "tags": tags,
            "all_tags": sorted(all_tags),
            "tags_by_scope": {k: sorted(v) for k, v in by_scope.items()},
            "scopes": scopes,
            "done": group_counts("done_flag"),
            "statuses": group_counts("status"),
            "envs": group_counts("env"),
            "max_sort_order": max_order,
            "sort_orders": sort_orders,
        }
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
    if table == "todos":
        # 首期就是系列起点；后续期次由 complete_todo 复制规则生成，客户端不能指定关联
        repeating = bool(clean.get("recurrence"))
        clean["series_id"] = clean.get("id", "") if repeating else ""
        clean["series_seq"] = 1 if repeating else 0
        clean["next_id"] = ""
    conn = connect()
    try:
        if table in _SORT_ORDER_TABLES:
            # 查重与插入串行，避免并发创建占用同一序号
            conn.execute("BEGIN IMMEDIATE")
            _validate_sort_order(conn, table, clean, partial=False)
        _validate_relations(conn, table, clean)
        cols = ", ".join(clean)
        marks = ", ".join("?" for _ in clean)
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
    """卡片拖动排序：只重排指定归属，按最终顺序整体重写 1..N。

    列表已改为服务端分页，前端不可能再拿到「归属内全量 id」，因此主用局部移动：
    只提交 moved_id / target_id，后端按当前顺序取出该归属全部 id 后重排。
    仍兼容旧的 ordered_ids 全量模式，避免已有调用方失效。
    """
    table = _table(table)
    _assert_writable(table, "post")
    if table not in _SORT_ORDER_TABLES:
        raise HTTPException(400, "该数据不支持拖动排序")
    scope = payload.get("scope")
    if scope not in ("personal", "work"):
        raise HTTPException(400, "排序参数不合法")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        known = [r["id"] for r in conn.execute(
            f"SELECT id FROM {table} WHERE {SCOPE_EXPR}=? ORDER BY {list_order_by(table)}",
            (scope,),
        )]
        ordered = payload.get("ordered_ids")
        if isinstance(ordered, list):
            ids = ordered
            if not ids or len(set(ids)) != len(ids) or not all(isinstance(x, str) for x in ids):
                raise HTTPException(400, "排序列表含重复或非法项")
            if len(ids) != len(known) or set(ids) != set(known):
                raise HTTPException(400, "排序列表与当前归属的数据不一致，请刷新后重试")
        else:
            moved, target = payload.get("moved_id"), payload.get("target_id")
            if moved not in known or target not in known or moved == target:
                raise HTTPException(400, "排序目标不存在，请刷新后重试")
            ids = list(known)
            from_idx, to_idx = ids.index(moved), ids.index(target)
            # 与前端落点一致：被拖项插入到目标原来的位置
            ids.insert(to_idx, ids.pop(from_idx))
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
    if table == "todos":
        # 人工编辑过的自动期次不再允许「撤销完成」时静默删除，哪怕编辑发生在同一秒
        clean["generated"] = 0
    if not clean:
        raise HTTPException(400, "无可更新字段")
    conn = connect()
    try:
        if table in _SORT_ORDER_TABLES:
            conn.execute("BEGIN IMMEDIATE")
            _validate_sort_order(conn, table, clean, partial=True, item_id=item_id)
        if table == "todos" and clean.get("recurrence"):
            # 「不重复」中途改成重复时补齐首期元数据：series_id / series_seq 是只读列，
            # 不补的话 /complete 会把本期当第 0 期、下一期算成第 2 期，系列语义错乱。
            series = conn.execute("SELECT series_id, series_seq FROM todos WHERE id=?", (item_id,)).fetchone()
            if series and not (series["series_id"] and (series["series_seq"] or 0) > 0):
                clean["series_id"] = item_id
                clean["series_seq"] = 1
        _validate_relations(conn, table, clean)
        # 跨归属移动时序号校验会补写 sort_order，SQL 片段必须在校验之后生成
        sets = ", ".join(f"{k}=?" for k in clean)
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
    """完成 / 恢复待办；完成向导在同一事务内写入「本期补充」与「下一期」。

    两组数据严格分离：completion 只改本期归档记录，next.fields 只改新生成的
    待办，下一期字段以「本期完成前」的行快照打底，因此完成备注不会串到下一期，
    改标题也只影响新待办。

    幂等：next_id 已指向一条仍存在的待办时不再生成，防双击与请求重试。
    撤销：恢复为待办时，只有「自动生成且从未被人工编辑」的下一期会被删除；
    用户改过的下一期保留关联，避免再次完成时又多出一条。
    """
    payload = payload or {}
    status = payload.get("status", "done")
    if status not in ("done", "todo"):
        raise HTTPException(400, "状态不合法")

    # 本期补充内容只开放内容字段；状态、时间、系列关联一律不接受客户端写入
    done_fields = ("title", "description", "priority", "tags", "subtasks")
    completion = payload.get("completion")
    if completion is not None and not isinstance(completion, dict):
        raise HTTPException(400, "完成内容格式不合法")
    spec = payload.get("next")
    if spec is not None and not isinstance(spec, dict):
        raise HTTPException(400, "下一期设置格式不合法")
    next_fields = (spec or {}).get("fields")
    if next_fields is not None and not isinstance(next_fields, dict):
        raise HTTPException(400, "下一期内容格式不合法")
    spec_mode = (spec or {}).get("mode", "auto")
    if spec_mode not in ("auto", "create", "skip"):
        raise HTTPException(400, "下一期模式不合法")
    spec_due = str((spec or {}).get("due_date") or "").strip()[:10]
    if spec_due and not recurrence.valid_date(spec_due):
        raise HTTPException(400, "下一期日期不合法")

    # 旧参数兼容：没有新格式时把 next_due / skip_next 折成等价的 next 设置
    legacy_override = str(payload.get("next_due") or "").strip()
    if legacy_override and not recurrence.valid_date(legacy_override):
        raise HTTPException(400, "下一期日期不合法")
    if spec is None and (payload.get("skip_next") or legacy_override):
        spec = {"mode": "skip"} if payload.get("skip_next") else {
            "mode": "create", "due_date": legacy_override,
        }
        spec_mode = spec["mode"]
        spec_due = legacy_override if spec_mode == "create" else ""
    spec_rule_raw = (spec or {}).get("recurrence")

    conn = connect()
    pending_files: list[str] = []
    # 两处 description 都可能改掉内嵌图片引用，全部写完后统一回收一次孤儿图片
    needs_image_cleanup = False
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM todos WHERE id=?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "记录不存在")
        todo = dict(row)
        stamp = now()
        result: dict = {"ok": True}

        def finish(payload_out: dict):
            # 事务内统一回收：此时本期与下一期都已写入，引用扫描不会误判
            if needs_image_cleanup:
                pending_files.extend(_cleanup_orphan_images(conn))
            conn.commit()
            _remove_files_after_commit(pending_files)
            return payload_out

        if status == "todo":
            keep_next = ""
            next_id = todo.get("next_id") or ""
            if next_id:
                child = conn.execute("SELECT * FROM todos WHERE id=?", (next_id,)).fetchone()
                if child and child["status"] != "done" and child["generated"] == 1:
                    conn.execute("DELETE FROM todos WHERE id=?", (next_id,))
                    # 下一期可能复制了带内嵌图片的描述，删除后顺带回收孤儿图片
                    pending_files = _cleanup_orphan_images(conn)
                    result["rolled_back"] = True
                elif child:
                    # 已被人工编辑 / 已完成：保留关联，防止重新完成时重复生成
                    keep_next = next_id
            conn.execute(
                "UPDATE todos SET status='todo', completed_at=NULL, next_id=?, updated_at=? WHERE id=?",
                (keep_next, stamp, item_id),
            )
            result.setdefault("rolled_back", False)
            return finish(result)

        if todo["status"] == "done":
            # 双击 / 重试时返回已生成的那一期，保持幂等响应与首次完成一致
            child_id = todo.get("next_id") or ""
            if child_id:
                child = conn.execute("SELECT id, due_date, status FROM todos WHERE id=?", (child_id,)).fetchone()
                if child:
                    result["next"] = {"id": child["id"], "due_date": child["due_date"], "status": child["status"]}
            return finish(result)

        # 1) 完成补充只写本期。todo 是完成前读到的行快照，全程不改，
        #    后面生成下一期时用它打底，两组数据天然隔离。
        if completion:
            done_clean = _read_body(
                "todos", {k: v for k, v in completion.items() if k in done_fields}, partial=True)
            if done_clean:
                done_clean["updated_at"] = stamp
                # 补充过完成内容 = 人工编辑，父级撤销完成时不应把这条静默删掉
                done_clean["generated"] = 0
                sets = ", ".join(f"{k}=?" for k in done_clean)
                conn.execute(f"UPDATE todos SET {sets} WHERE id=?", list(done_clean.values()) + [item_id])
                if "description" in done_clean:
                    needs_image_cleanup = True
                result["completion_applied"] = True

        conn.execute(
            "UPDATE todos SET status='done', completed_at=?, updated_at=? WHERE id=?",
            (stamp, stamp, item_id),
        )

        # 2) 幂等：已有下一期就直接返回，不能重复生成 / 丢弃手工改过的记录
        existing = todo.get("next_id") or ""
        if existing:
            child = conn.execute("SELECT id, due_date, status FROM todos WHERE id=?", (existing,)).fetchone()
            if child:
                result["next"] = {"id": child["id"], "due_date": child["due_date"], "status": child["status"]}
                return finish(result)
            # 下一期已被用户删除：清掉悬空引用，本次重新生成
            conn.execute("UPDATE todos SET next_id='' WHERE id=?", (item_id,))

        if spec_mode == "skip":
            # 到此结束：规则、期号与历史都保留，恢复为待办后重新完成仍会继续
            result["next"] = None
            result["stopped"] = True
            return finish(result)

        rule = recurrence.parse_rule(todo.get("recurrence"))
        current_seq = int(todo.get("series_seq") or 1)
        # auto = 保持「直接完成」的默认行为：本期不重复就不生成
        if spec_mode == "auto" and not rule:
            return finish(result)

        # 3) 下一期日期：只在用户手动改过时下推 override，否则按本期规则推算，
        #    避免每次完成都把 anchor 重置成下一期日期（月末 / 闰日会逐期漂移）。
        due = ""
        next_seq = current_seq + 1
        inferred_rule = rule
        if rule:
            try:
                occ = recurrence.next_occurrence(
                    rule, current_seq=current_seq, completed_on=date.today(),
                    override=spec_due or legacy_override,
                )
            except ValueError as e:
                raise HTTPException(400, str(e))
            if not occ:
                result["next"] = None
                result["skipped"] = True
                return finish(result)
            due, next_seq, inferred_rule = occ["due"], occ["seq"], occ["rule"]
        elif spec_due or legacy_override:
            due = spec_due or legacy_override
        else:
            raise HTTPException(400, "请先设置下一期日期")

        # 4) 下一期字段：本期原始快照打底 + 向导里设置的值覆盖
        base = {k: todo.get(k) for k in ("title", "description", "priority", "scope", "tags", "subtasks")}
        if next_fields:
            clean_fields = _read_body("todos", next_fields, partial=True)
            clean_fields.pop("due_date", None)     # 日期由上面的周期推算决定
            clean_fields.pop("recurrence", None)   # 规则单独处理
            base.update(clean_fields)
            if "description" in clean_fields:
                needs_image_cleanup = True
        if not str(base.get("title") or "").strip():
            raise HTTPException(400, "下一期事项不能为空")

        # 向导显式给的规则优先；没给就沿用推算结果。空串 = 下一期不再重复
        if spec_rule_raw is None:
            next_rule = inferred_rule
        else:
            try:
                next_rule = recurrence.validate_rule(spec_rule_raw, due)
            except ValueError as e:
                raise HTTPException(400, f"重复规则不合法：{e}")

        # 子任务只复制骨架：勾选状态与完成度归零，否则下一期一出生就是已完成
        subs = _parse_subtasks(base.get("subtasks"))
        for sub in subs:
            sub["done"] = 0
        packed, progress = _pack_subtasks(subs)

        # 中途从「不重复」改成重复：本期即系列首期，补齐系列元数据
        series_id = todo.get("series_id") or ""
        if spec_mode == "create" and not (series_id and current_seq > 0):
            series_id = item_id
            conn.execute("UPDATE todos SET series_id=?, series_seq=1 WHERE id=?", (item_id, item_id))
        elif not series_id:
            series_id = item_id

        new_id = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO todos (id, title, description, priority, due_date, scope, status, tags, "
            "subtasks, subtask_progress, completed_at, created_at, updated_at, "
            "recurrence, series_id, series_seq, next_id, generated) "
            "VALUES (?, ?, ?, ?, ?, ?, 'todo', ?, ?, ?, NULL, ?, ?, ?, ?, ?, '', 1)",
            (
                new_id, base.get("title"), base.get("description"), base.get("priority"),
                due, base.get("scope"), base.get("tags"), packed, progress,
                stamp, stamp, recurrence.dump_rule(next_rule), series_id, next_seq,
            ),
        )
        conn.execute("UPDATE todos SET next_id=? WHERE id=?", (new_id, item_id))
        result["next"] = {
            "id": new_id, "due_date": due, "status": "todo", "seq": next_seq,
            "title": base.get("title"),
        }
        return finish(result)
    finally:
        conn.close()


@router.patch("/todos/{item_id}/subtasks/{sub_id}")
def toggle_subtask(item_id: str, sub_id: str, payload: dict, _=Depends(require_auth)):
    """勾选单条子任务：事务内读改写，避免整条 PUT 覆盖同时进行的编辑。

    子任务全部勾完只代表清单完成，待办自身状态仍由 /complete 决定。
    返回更新后的整条记录，前端可就地替换列表行与详情，不必刷新整页。
    """
    if not _SUBTASK_ID_RE.fullmatch(sub_id):
        raise HTTPException(400, "子任务编号不合法")
    done = 1 if payload.get("done") in (1, True, "1", "true") else 0
    conn = connect()
    try:
        # 同一待办的连续勾选串行化：先取写锁再读清单，避免两个请求各自覆盖对方的 done
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT subtasks FROM todos WHERE id=?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "待办不存在")
        items = _parse_subtasks(row["subtasks"])
        target = next((s for s in items if s["id"] == sub_id), None)
        if not target:
            raise HTTPException(404, "子任务不存在")
        target["done"] = done
        packed, progress = _pack_subtasks(items)
        conn.execute(
            "UPDATE todos SET subtasks=?, subtask_progress=?, generated=0, updated_at=? WHERE id=?",
            (packed, progress, now(), item_id),
        )
        updated = conn.execute("SELECT * FROM todos WHERE id=?", (item_id,)).fetchone()
        conn.commit()
        return dict(updated)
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


