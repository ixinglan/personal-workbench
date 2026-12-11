#!/usr/bin/env python3
"""工作台 Agent CLI：唯一入口，只从环境变量读取配置与凭据。

WORKBENCH_BASE_URL / WORKBENCH_CLIENT_ID / WORKBENCH_CLIENT_SECRET
均由用户配置在 agent 的运行环境里；本脚本不接受凭据参数，也不打印密钥。
"""
import argparse
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

API = "/api/agent/v1"
LIST_FIELDS = ("id", "title", "status", "priority", "due_date", "scope", "tags", "completed_at")
CONFIG_HINT = ("请配置环境变量 WORKBENCH_BASE_URL / WORKBENCH_CLIENT_ID / "
               "WORKBENCH_CLIENT_SECRET；凭据在工作台「管理 → Agent 访问」里签发。")


def die(message):
    print(message, file=sys.stderr)
    sys.exit(1)


def env():
    return (os.environ.get("WORKBENCH_BASE_URL", "").strip().rstrip("/"),
            os.environ.get("WORKBENCH_CLIENT_ID", "").strip(),
            os.environ.get("WORKBENCH_CLIENT_SECRET", ""))


def read_arg(value):
    """支持 @文件路径，便于长正文 / 复杂 JSON 不落在命令行里。"""
    if value is None:
        return None
    if value.startswith("@"):
        try:
            with open(value[1:], encoding="utf-8") as f:
                return f.read()
        except OSError as e:
            die(f"读取文件失败：{e}")
    return value


def json_arg(value):
    raw = read_arg(value)
    if raw is None:
        return None
    try:
        data = json.loads(raw)
    except ValueError as e:
        die(f"--data 不是合法 JSON：{e}")
    if not isinstance(data, dict):
        die("--data 应为 JSON 对象")
    return data


def merge(body, extra):
    if extra:
        body.update(extra)
    return body


def common(parser):
    parser.add_argument("--dry-run", action="store_true", help="只打印请求，不发送")
    parser.add_argument("--json", action="store_true", help="输出完整数据，不做精简裁剪")
    parser.add_argument("--fields", help="逗号分隔，只保留列表项的这些字段")
    parser.add_argument("--fresh", action="store_true", help="写请求使用新的幂等键（允许重复创建相同内容）")


def build_parser():
    p = argparse.ArgumentParser(description="工作台 Agent CLI（待办 / 日报 / 周报）")
    root = p.add_subparsers(dest="group", required=True)

    cfg = root.add_parser("config", help="检查环境变量是否齐全（不显示密钥）")
    common(cfg)

    todos = root.add_parser("todos", help="待办")
    ts = todos.add_subparsers(dest="cmd", required=True)
    q = ts.add_parser("list", help="查询待办，默认含已完成")
    q.add_argument("--status", choices=("all", "open", "done"), default="all")
    q.add_argument("--scope", choices=("personal", "work"))
    for flag, dest in (("--from", "from_"), ("--to", "to")):
        q.add_argument(flag, dest=dest)
    q.add_argument("--q", dest="q")
    q.add_argument("--tag")
    q.add_argument("--page", type=int)
    q.add_argument("--size", type=int)
    common(q)

    g = ts.add_parser("get", help="待办详情")
    g.add_argument("id")
    common(g)

    a = ts.add_parser("add", help="创建待办")
    a.add_argument("--title")
    a.add_argument("--description")
    a.add_argument("--priority", choices=("高", "中", "低"))
    a.add_argument("--due-date", dest="due_date")
    a.add_argument("--scope", choices=("personal", "work"))
    a.add_argument("--tags")
    a.add_argument("--data", help="语义字段 JSON 对象或 @文件；覆盖同名命令行参数")
    common(a)

    e = ts.add_parser("edit", help="修改待办（不支持改 status）")
    e.add_argument("id")
    e.add_argument("--title")
    e.add_argument("--description")
    e.add_argument("--priority", choices=("高", "中", "低"))
    e.add_argument("--due-date", dest="due_date")
    e.add_argument("--scope", choices=("personal", "work"))
    e.add_argument("--tags")
    e.add_argument("--data", help="语义字段 JSON 对象或 @文件；支持 subtasks / recurrence")
    common(e)

    c = ts.add_parser("complete", help="完成 / 恢复待办（支持完成向导与下一期）")
    c.add_argument("id")
    c.add_argument("--status", choices=("done", "todo"), default="done")
    c.add_argument("--data", help='如 {"completion":{...},"next":{"mode":"auto|create|skip",...}}')
    common(c)

    s = ts.add_parser("subtask", help="勾选子任务")
    s.add_argument("id")
    s.add_argument("sub_id")
    s.add_argument("--done", choices=("true", "false"), required=True)
    common(s)

    d = ts.add_parser("delete", help="删除待办")
    d.add_argument("id")
    common(d)

    rp = ts.add_parser("recurrence-preview", help="下一期日期预览")
    rp.add_argument("--data", required=True, help='如 {"rule":{...},"seq":1,"completed_on":"YYYY-MM-DD"}')
    common(rp)

    reports = root.add_parser("reports", help="日报 / 周报")
    rs = reports.add_subparsers(dest="kind", required=True)
    daily = rs.add_parser("daily")
    ds = daily.add_subparsers(dest="cmd", required=True)
    dl = ds.add_parser("list")
    dl.add_argument("--from", dest="from_")
    dl.add_argument("--to", dest="to")
    common(dl)
    dg = ds.add_parser("get")
    dg.add_argument("date")
    common(dg)
    dp = ds.add_parser("put", help="写 / 改日报（按日期覆盖）")
    dp.add_argument("date")
    dp.add_argument("--content", help="正文，或 @文件路径")
    common(dp)
    dd = ds.add_parser("delete")
    dd.add_argument("date")
    common(dd)

    weekly = rs.add_parser("weekly")
    ws = weekly.add_subparsers(dest="cmd", required=True)
    wl = ws.add_parser("list")
    common(wl)
    wc = ws.add_parser("create", help="创建周报（每次调用新增一条）")
    wc.add_argument("--content")
    wc.add_argument("--week-start", dest="week_start")
    wc.add_argument("--week-label", dest="week_label")
    wc.add_argument("--data", help="语义字段 JSON 对象或 @文件")
    common(wc)
    wu = ws.add_parser("update", help="修改已有周报")
    wu.add_argument("id")
    wu.add_argument("--content")
    wu.add_argument("--data", help="语义字段 JSON 对象或 @文件")
    common(wu)
    wd = ws.add_parser("delete")
    wd.add_argument("id")
    common(wd)

    ctx = root.add_parser("context", help="汇总素材：待办 / 日报 / 周报 / 总览统计")
    ctx.add_argument("--from", dest="from_")
    ctx.add_argument("--to", dest="to")
    common(ctx)
    return p


def query_of(args, mapping):
    return {key: getattr(args, attr) for attr, key in mapping.items()
            if getattr(args, attr, None) not in (None, "")}


def resolve(args):
    """返回 (method, path, query, body, 是否幂等写请求, 是否精简列表输出)。"""
    g, c = args.group, getattr(args, "cmd", None)
    if g == "todos":
        if c == "list":
            return "GET", "/todos", query_of(args, {
                "status": "status", "scope": "scope", "from_": "from", "to": "to",
                "q": "q", "tag": "tag", "page": "page", "size": "size",
            }), None, False, True
        if c == "get":
            return "GET", f"/todos/{args.id}", None, None, False, False
        if c == "add":
            body = {k: v for k, v in {
                "title": args.title, "description": args.description,
                "priority": args.priority, "due_date": args.due_date,
                "scope": args.scope, "tags": args.tags,
            }.items() if v is not None}
            return "POST", "/todos", None, merge(body, json_arg(args.data)), True, False
        if c == "edit":
            body = {k: v for k, v in {
                "title": args.title, "description": args.description,
                "priority": args.priority, "due_date": args.due_date,
                "scope": args.scope, "tags": args.tags,
            }.items() if v is not None}
            return "PATCH", f"/todos/{args.id}", None, merge(body, json_arg(args.data)), True, False
        if c == "complete":
            return "POST", f"/todos/{args.id}/complete", None, merge({"status": args.status}, json_arg(args.data)), True, False
        if c == "subtask":
            return "PATCH", f"/todos/{args.id}/subtasks/{args.sub_id}", None, {"done": args.done == "true"}, True, False
        if c == "delete":
            return "DELETE", f"/todos/{args.id}", None, None, True, False
        if c == "recurrence-preview":
            return "POST", "/todos/recurrence-preview", None, json_arg(args.data), False, False
    if g == "reports" and args.kind == "daily":
        if c == "list":
            return "GET", "/reports/daily", query_of(args, {"from_": "from", "to": "to"}), None, False, False
        if c == "get":
            return "GET", f"/reports/daily/{args.date}", None, None, False, False
        if c == "put":
            content = read_arg(args.content)
            if content is None:
                die("请用 --content 或 --content @文件 提供日报正文")
            return "PUT", f"/reports/daily/{args.date}", None, {"content": content}, True, False
        if c == "delete":
            return "DELETE", f"/reports/daily/{args.date}", None, None, True, False
    if g == "reports" and args.kind == "weekly":
        if c == "list":
            return "GET", "/reports/weekly", None, None, False, False
        if c == "create":
            body = {k: v for k, v in {
                "content": read_arg(args.content), "week_start": args.week_start,
                "week_label": args.week_label,
            }.items() if v is not None}
            return "POST", "/reports/weekly", None, merge(body, json_arg(args.data)), True, False
        if c == "update":
            body = {} if read_arg(args.content) is None else {"content": read_arg(args.content)}
            return "PUT", f"/reports/weekly/{args.id}", None, merge(body, json_arg(args.data)), True, False
        if c == "delete":
            return "DELETE", f"/reports/weekly/{args.id}", None, None, True, False
    if g == "context":
        return "GET", "/context", query_of(args, {"from_": "from", "to": "to"}), None, False, False
    die("无法识别的命令")


def idempotency_key(args, method, path, query, body):
    if args.fresh:
        return uuid.uuid4().hex
    material = "|".join((method, path, urllib.parse.urlencode(query or {}),
                         json.dumps(body or {}, sort_keys=True, ensure_ascii=False)))
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:40]


def request(method, path, query, body, idempotent, args):
    base, cid, secret = env()
    if not (base and cid and secret):
        die("环境变量未配置齐全。\n" + CONFIG_HINT)
    url = base + API + path
    if query:
        url += "?" + urllib.parse.urlencode(query)
    headers = {
        "X-Client-Id": cid, "X-Client-Secret": secret,
        "Content-Type": "application/json", "Accept": "application/json",
    }
    if idempotent:
        headers["Idempotency-Key"] = idempotency_key(args, method, path, query, body)
    if args.dry_run:
        print(json.dumps({
            "method": method, "url": url, "body": body,
            "headers": "X-Client-Id / X-Client-Secret / Idempotency-Key（值已隐藏）",
        }, ensure_ascii=False, indent=2))
        return None
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    for attempt in range(3):
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                raw = res.read().decode("utf-8")
                parsed = json.loads(raw) if raw else {}
                return parsed.get("data", parsed)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            try:
                err = json.loads(raw).get("error") or {}
            except (ValueError, AttributeError):
                err = {}
            message = err.get("message") or raw[:300]
            if e.code == 429 and attempt < 2:
                time.sleep(min(float(e.headers.get("Retry-After") or 2 ** attempt), 10))
                continue
            hint = ("\n检查 WORKBENCH_CLIENT_ID / WORKBENCH_CLIENT_SECRET，"
                    "凭据可能已被删除或环境变量未生效。") if e.code == 401 else ""
            die(f"HTTP {e.code} [{err.get('code', '')}]: {message}{hint}")
        except urllib.error.URLError as e:
            die(f"连接失败：{e.reason}（检查 WORKBENCH_BASE_URL 与服务是否运行）")
        except ValueError:
            die("服务端返回了非 JSON 内容（检查部署地址是否指向工作台）")


def emit(result, args, compact_list):
    if result is None:
        return
    fields = [f.strip() for f in (args.fields or "").split(",") if f.strip()]
    if not fields and compact_list and not args.json:
        fields = list(LIST_FIELDS)
    if fields and isinstance(result, dict):
        for key, value in list(result.items()):
            if isinstance(value, list):
                result[key] = [{k: item.get(k) for k in fields} if isinstance(item, dict) else item
                               for item in value]
    print(json.dumps(result, ensure_ascii=False, indent=2))


def main():
    args = build_parser().parse_args()
    if args.group == "config":
        base, cid, secret = env()
        print(json.dumps({
            "base_url": base or "(未配置)", "client_id": cid or "(未配置)",
            "client_secret": "已配置" if secret else "(未配置)",
            "ready": bool(base and cid and secret),
        }, ensure_ascii=False, indent=2))
        if not (base and cid and secret):
            die(CONFIG_HINT)
        return
    method, path, query, body, idempotent, compact_list = resolve(args)
    emit(request(method, path, query, body, idempotent, args), args, compact_list)


if __name__ == "__main__":
    main()
