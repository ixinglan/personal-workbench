"""Agent v1 接口：面向 agent 的稳定语义契约，业务逻辑一律复用 crud / recurrence。

不做第二套 SQL 业务：创建、编辑、完成（含完成向导与下一期生成）、日报 upsert、周报
全部委托给页面同源的函数，避免页面加功能后 agent 通道悄悄落后一个版本。
"""
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request

from . import agent, crud, recurrence
from .auth import require_agent
from .db import connect, rows_to_dicts

router = APIRouter(
    prefix=agent.AGENT_API_PREFIX, tags=["agent-v1"],
    route_class=agent.AgentRoute, dependencies=[Depends(require_agent)],
)

_TODO_FIELDS = ("title", "description", "priority", "due_date", "scope",
                "tags", "subtasks", "recurrence")
_REPORT_FIELDS = ("content", "week_label", "week_start")


def _iso(value: str, label: str) -> str:
    if not recurrence.valid_date(value):
        raise HTTPException(400, f"{label} 格式应为 YYYY-MM-DD")
    return str(value)[:10]


def _monday(day: date) -> date:
    return day - timedelta(days=day.weekday())


def _page(params: dict):
    try:
        page = max(1, int(params.get("page") or 1))
        size = min(max(1, int(params.get("size") or 20)), 200)
    except (TypeError, ValueError):
        raise HTTPException(400, "page/size 必须为正整数")
    return page, size


def _range(params: dict, default_from: str, default_to: str):
    frm = str(params.get("from") or default_from)
    to = str(params.get("to") or default_to)
    _iso(frm, "from")
    _iso(to, "to")
    if frm > to:
        raise HTTPException(400, "from 不能晚于 to")
    return frm, to


def _todo_payload(payload: dict, partial=False) -> dict:
    """语义字段 → 通用 CRUD 的字段口径（重复规则、子任务由 crud._read_body 归一化）。"""
    if not isinstance(payload, dict):
        raise HTTPException(422, "请求体应为 JSON 对象")
    unknown = set(payload) - set(_TODO_FIELDS)
    if unknown:
        hint = "；状态请用 /todos/{id}/complete" if "status" in unknown else ""
        raise HTTPException(422, f"不支持的字段：{', '.join(sorted(unknown))}{hint}")
    clean = {k: v for k, v in payload.items() if k in _TODO_FIELDS}
    if not partial and not str(clean.get("title") or "").strip():
        raise HTTPException(400, "缺少 title")
    if "title" in clean:
        clean["title"] = str(clean["title"] or "").strip()
        if not clean["title"]:
            raise HTTPException(400, "title 不能为空")
    if "priority" in clean:
        if clean["priority"] not in ("高", "中", "低"):
            raise HTTPException(400, "priority 只能是 高 / 中 / 低")
    elif not partial:
        clean["priority"] = "中"
    if "due_date" in clean:
        raw = str(clean["due_date"] or "").strip()
        clean["due_date"] = _iso(raw, "due_date") if raw else ""
    if "scope" in clean:
        scope = str(clean["scope"] or "").strip() or "personal"
        if scope not in ("personal", "work"):
            raise HTTPException(400, "scope 只能是 personal / work")
        clean["scope"] = scope
    elif not partial:
        clean["scope"] = "personal"
    if "tags" in clean:
        tags = clean["tags"]
        clean["tags"] = ", ".join(str(t).strip() for t in tags if str(t).strip()) \
            if isinstance(tags, list) else str(tags or "")
    if "subtasks" in clean and not isinstance(clean["subtasks"], (list, str)):
        raise HTTPException(400, "subtasks 应为 [{id,title,done}] 数组")
    if "recurrence" in clean:
        rule = clean["recurrence"]
        if rule is None:
            clean["recurrence"] = ""
        elif not isinstance(rule, (dict, str)):
            raise HTTPException(400, "recurrence 应为规则对象或 JSON 字符串")
    if not partial:
        clean["status"] = "todo"
    return clean


def _query_todos(params: dict) -> dict:
    """统一待办查询：status 默认 all（含已完成），from/to 同时覆盖完成日与截止日。"""
    status = str(params.get("status") or "all")
    if status not in ("all", "open", "done"):
        raise HTTPException(400, "status 只能是 all / open / done")
    scope = str(params.get("scope") or "")
    if scope and scope not in ("personal", "work"):
        raise HTTPException(400, "scope 只能是 personal / work")
    page, size = _page(params)
    # 只把筛选白名单参数下推给通用过滤器；from/to/status 由本层语义化处理
    where, values = crud.build_list_filter("todos", {
        "q": params.get("q", ""), "tag": params.get("tag", ""), "scope": scope,
    })
    clauses = [where[7:]] if where else []
    if status == "open":
        clauses.append("status!='done'")
    elif status == "done":
        clauses.append("status='done'")
    frm, to = str(params.get("from") or ""), str(params.get("to") or "")
    if frm:
        _iso(frm, "from")
    if to:
        _iso(to, "to")
    if frm and to and frm > to:
        raise HTTPException(400, "from 不能晚于 to")
    if frm or to:
        lo, hi = frm or "0000-01-01", to or "9999-12-31"
        clauses.append(
            "(substr(COALESCE(completed_at,''),1,10) BETWEEN ? AND ? "
            "OR substr(COALESCE(due_date,''),1,10) BETWEEN ? AND ?)"
        )
        values += [lo, hi, lo, hi]
    clause = " WHERE " + " AND ".join(clauses) if clauses else ""
    order = ("COALESCE(completed_at,'') DESC, COALESCE(created_at,'') DESC, rowid DESC"
             if status == "done" else crud.list_order_by("todos"))
    conn = connect()
    try:
        total = conn.execute(f"SELECT COUNT(*) FROM todos{clause}", values).fetchone()[0]
        rows = conn.execute(
            f"SELECT * FROM todos{clause} ORDER BY {order} LIMIT ? OFFSET ?",
            values + [size, (page - 1) * size],
        ).fetchall()
        return {"items": rows_to_dicts(rows), "total": total, "page": page, "size": size}
    finally:
        conn.close()


def _todo_row(item_id: str) -> dict:
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM todos WHERE id=?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "待办不存在")
        return dict(row)
    finally:
        conn.close()


# ---------------- 待办：静态路径先于 /{item_id} 注册 ----------------
@router.post("/todos/recurrence-preview")
def recurrence_preview(payload: dict):
    """下一期日期推算与页面共用一份算法（月末裁剪、逾期跳过）。"""
    return agent.ok(crud.preview_recurrence(payload))


@router.get("/todos")
def list_todos(request: Request):
    return agent.ok(_query_todos(dict(request.query_params)))


@router.post("/todos")
def create_todo(payload: dict):
    return agent.ok(crud.create_item("todos", _todo_payload(payload)))


@router.get("/todos/{item_id}")
def get_todo(item_id: str):
    return agent.ok(_todo_row(item_id))


@router.patch("/todos/{item_id}")
def update_todo(item_id: str, payload: dict):
    return agent.ok(crud.update_item("todos", item_id, _todo_payload(payload, partial=True)))


@router.delete("/todos/{item_id}")
def delete_todo(item_id: str):
    return agent.ok(crud.delete_item("todos", item_id))


@router.post("/todos/{item_id}/complete")
def complete_todo(item_id: str, payload: dict | None = None):
    """完成 / 恢复 + 完成向导（completion / next），与页面「直接完成 / 下一步」同源。"""
    return agent.ok(crud.complete_todo(item_id, payload or {}))


@router.patch("/todos/{item_id}/subtasks/{sub_id}")
def toggle_subtask(item_id: str, sub_id: str, payload: dict):
    return agent.ok(crud.toggle_subtask(item_id, sub_id, payload))


# ---------------- 日报：按 work_date upsert，写改合一 ----------------
@router.get("/reports/daily")
def daily_list(request: Request):
    frm, to = _range(dict(request.query_params), "0000-01-01", "9999-12-31")
    items = [r for r in crud.daily_reports() if frm <= r["work_date"] <= to]
    return agent.ok({"items": items, "total": len(items)})


@router.get("/reports/daily/{work_date}")
def daily_one(work_date: str):
    _iso(work_date, "work_date")
    for row in crud.daily_reports():
        if row["work_date"] == work_date:
            return agent.ok(row)
    raise HTTPException(404, "该日期还没有日报")


@router.put("/reports/daily/{work_date}")
def daily_save(work_date: str, payload: dict):
    _iso(work_date, "work_date")
    if not isinstance(payload, dict) or set(payload) - {"content"}:
        raise HTTPException(422, "请求体只支持 content")
    return agent.ok(crud.save_daily_report({
        "work_date": work_date, "content": str(payload.get("content") or ""),
    }))


@router.delete("/reports/daily/{work_date}")
def daily_delete(work_date: str):
    _iso(work_date, "work_date")
    row = next((r for r in crud.daily_reports() if r["work_date"] == work_date), None)
    if not row:
        raise HTTPException(404, "该日期还没有日报")
    return agent.ok(crud.delete_item("work_reports", row["id"]))


# ---------------- 周报：POST 新增、PUT 修改（页面同一口径） ----------------
def _weekly_payload(payload: dict, partial=False) -> dict:
    if not isinstance(payload, dict):
        raise HTTPException(422, "请求体应为 JSON 对象")
    unknown = set(payload) - set(_REPORT_FIELDS)
    if unknown:
        raise HTTPException(422, f"不支持的字段：{', '.join(sorted(unknown))}")
    clean = {k: v for k, v in payload.items() if k in _REPORT_FIELDS}
    if "week_start" in clean:
        raw = str(clean["week_start"] or "").strip()
        clean["week_start"] = _iso(raw, "week_start") if raw else ""
    if "content" in clean:
        clean["content"] = str(clean["content"] or "")
    if "week_label" in clean:
        clean["week_label"] = str(clean["week_label"] or "")
    return clean


@router.get("/reports/weekly")
def weekly_list():
    items = crud.weekly_reports()
    return agent.ok({"items": items, "total": len(items)})


@router.post("/reports/weekly")
def weekly_create(payload: dict):
    clean = _weekly_payload(payload)
    start = clean.get("week_start") or _monday(date.today()).isoformat()
    label = clean.get("week_label") or f"{start} ~ {(date.fromisoformat(start) + timedelta(days=6)).isoformat()}"
    rid = crud.save_weekly_report({
        "content": clean.get("content", ""), "week_label": label, "week_start": start,
    })["id"]
    row = next(r for r in crud.weekly_reports() if r["id"] == rid)
    return agent.ok(row)


@router.put("/reports/weekly/{item_id}")
def weekly_update(item_id: str, payload: dict):
    return agent.ok(crud.update_item("week_reports", item_id, _weekly_payload(payload, partial=True)))


@router.delete("/reports/weekly/{item_id}")
def weekly_delete(item_id: str):
    return agent.ok(crud.delete_item("week_reports", item_id))


# ---------------- 汇总素材：一次拿全，供 agent 写日报 / 周报 ----------------
@router.get("/context")
def context(request: Request):
    """默认本周一至今天；返回区间内已完成 / 未完成待办、日报、周报与总览统计。"""
    today = date.today().isoformat()
    frm, to = _range(dict(request.query_params), _monday(date.today()).isoformat(), today)
    done = _query_todos({"status": "done", "from": frm, "to": to, "size": 200})
    opened = _query_todos({"status": "open", "size": 200})
    reports = [r for r in crud.daily_reports() if frm <= r["work_date"] <= to]
    weekly = [r for r in crud.weekly_reports() if frm <= (r["week_start"] or "")[:10] <= to]
    return agent.ok({
        "range": {"from": frm, "to": to},
        "todos_done": done["items"], "todos_done_total": done["total"],
        "todos_open": opened["items"], "todos_open_total": opened["total"],
        "daily_reports": reports, "weekly_reports": weekly,
        "truncated": done["total"] > len(done["items"]) or opened["total"] > len(opened["items"]),
        "overview": crud.overview(request),
    })
