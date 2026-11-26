"""导出：部署记录 / 脑图 的 MD 与 PDF。"""
import html
import uuid

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response

from .auth import require_auth
from .db import connect

router = APIRouter(prefix="/api/export", tags=["export"])


def _load_deployment(did):
    conn = connect()
    try:
        dep = conn.execute("SELECT * FROM deployments WHERE id=?", (did,)).fetchone()
        if not dep:
            raise HTTPException(404, "部署记录不存在")
        steps = conn.execute(
            "SELECT * FROM deployment_steps WHERE deployment_id=? ORDER BY seq", (did,)
        ).fetchall()
        return dict(dep), [dict(s) for s in steps]
    finally:
        conn.close()


def deployment_md(dep, steps):
    lines = [f"# {dep['title']}", ""]
    meta = [
        ("环境", dep.get("env_type")), ("关联服务器", dep.get("server_id")),
        ("部署对象", dep.get("target")), ("版本", dep.get("version")),
        ("执行时间", dep.get("executed_at")), ("执行人", dep.get("executor")),
        ("结果", dep.get("result")),
    ]
    lines += ["| 项 | 内容 |", "|---|---|"]
    lines += [f"| {k} | {v or '—'} |" for k, v in meta]
    lines += ["", "## 部署步骤", ""]
    for i, s in enumerate(steps, 1):
        lines.append(f"### {i}. {s.get('step_title') or '步骤'}")
        if s.get("command"):
            lines += ["", "```bash", s["command"], "```"]
        if s.get("expected"):
            lines += ["", f"- 预期：{s['expected']}"]
        if s.get("actual"):
            lines.append(f"- 实际：{s['actual']}")
        if s.get("note"):
            lines.append(f"- 备注：{s['note']}")
        lines.append("")
    if dep.get("note"):
        lines += ["## 总备注", "", dep["note"]]
    return "\n".join(lines)


def deployment_html(dep, steps):
    rows = "".join(
        f"<tr><th>{k}</th><td>{html.escape(str(v or '—'))}</td></tr>"
        for k, v in [("环境", dep.get("env_type")), ("关联服务器", dep.get("server_id")),
                     ("部署对象", dep.get("target")), ("版本", dep.get("version")),
                     ("执行时间", dep.get("executed_at")), ("执行人", dep.get("executor")),
                     ("结果", dep.get("result"))]
    )
    step_blocks = []
    for i, s in enumerate(steps, 1):
        cmd = f"<pre>{html.escape(s.get('command') or '')}</pre>" if s.get("command") else ""
        extras = "".join(
            f"<p><b>{k}：</b>{html.escape(str(s.get(v) or ''))}</p>"
            for k, v in [("预期", "expected"), ("实际", "actual"), ("备注", "note")]
            if s.get(v)
        )
        step_blocks.append(f"<section><h3>{i}. {html.escape(s.get('step_title') or '步骤')}</h3>{cmd}{extras}</section>")
    return (
        "<!doctype html><html><head><meta charset='utf-8'><style>"
        "@page{size:A4;margin:20mm}body{font-family:'Noto Sans CJK SC','PingFang SC',sans-serif;"
        "color:#1F1E1B;line-height:1.6}h1{color:#C7452B;font-size:22pt}table{border-collapse:collapse;"
        "width:100%;margin:12pt 0}th,td{border:1px solid #D6D1C4;padding:6pt 8pt;text-align:left}"
        "th{background:#F5F2EA;width:100pt}pre{background:#F5F2EA;padding:10pt;white-space:pre-wrap;"
        "font-family:monospace;font-size:9pt}section{margin:14pt 0}section h3{font-size:12pt;color:#712B13}"
        "</style></head><body>" + f"<h1>{html.escape(dep['title'])}</h1><table>{rows}</table>"
        "<h2>部署步骤</h2>" + "".join(step_blocks) + "</body></html>"
    )


@router.get("/deployment/{did}/{fmt}")
def export_deployment(did: str, fmt: str, _=Depends(require_auth)):
    dep, steps = _load_deployment(did)
    if fmt == "md":
        return Response(
            deployment_md(dep, steps), media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="deploy-{did}.md"'},
        )
    if fmt == "pdf":
        try:
            from weasyprint import HTML
        except ImportError:
            raise HTTPException(503, "PDF 导出需要 weasyprint，请安装 pdf 可选依赖")
        try:
            pdf = HTML(string=deployment_html(dep, steps)).write_pdf()
        except OSError as e:
            raise HTTPException(503, f"PDF 渲染缺少系统依赖（pango/cairo 等）：{e}")
        return Response(
            pdf, media_type="application/pdf",
            headers={"Content-Disposition": f'attachment; filename="deploy-{did}.pdf"'},
        )
    raise HTTPException(400, "仅支持 md / pdf")


@router.get("/mindmap/{mid}/md")
def export_mindmap(mid: str, _=Depends(require_auth)):
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM mindmaps WHERE id=?", (mid,)).fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(404, "脑图不存在")
    import json
    data = json.loads(row["data_json"] or "{}")

    def walk(node, depth=0):
        text = node.get("text", "")
        line = "  " * depth + "- " + text
        children = node.get("children") or []
        return "\n".join([line] + [walk(c, depth + 1) for c in children])

    content = f"# {row['title']}\n\n" + walk(data)
    return Response(
        content, media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="mindmap-{mid}.md"'},
    )
