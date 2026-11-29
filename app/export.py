"""导出与预览：部署记录 / 脑图 / 随记 的 MD 与 PDF。"""
import base64
import html
import logging
import mimetypes
import re
from datetime import datetime
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response

from .auth import require_auth
from .crud import build_list_filter, list_order_by
from .db import connect

router = APIRouter(prefix="/api/export", tags=["export"])
logger = logging.getLogger(__name__)

# 内嵌图片在导出的文档里统一转成 data URI：原引用 /api/files/{id}/preview 是工作台
# 内部的根相对路径，MD 下载到本机后任何 Markdown 查看器都解析不到。
_IMAGE_INLINE_MAX = 8 * 1024 * 1024
_IMG_MD_RE = re.compile(r"!\[(.*?)\]\((/api/files/([0-9a-f]{32})/preview)\)")


def _sniff_image_mime(head: bytes) -> str | None:
    """上传时的 mime 来自客户端 Content-Type，可能写成 octet-stream；按文件头兜底。"""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return "image/webp"
    if head.startswith(b"BM"):
        return "image/bmp"
    return None


def _inline_md_images(text: str) -> str:
    """把工作台内嵌图片替换成 data URI，导出后的 MD 在本地查看器里也能显示。"""
    def repl(match):
        uri = _image_data_uri(match.group(3))
        return f"![{match.group(1)}]({uri})" if uri else match.group(0)
    return _IMG_MD_RE.sub(repl, text or "")


def _safe_name(title: str) -> str:
    """导出文件名：清洗非法字符，避免路径/协议歧义。"""
    name = re.sub(r'[\\/:*?"<>|\r\n\t]+', "-", (title or "").strip())
    name = re.sub(r"\s+", "-", name).strip("-")
    return name or "export"


def _attachment(name: str, ext: str) -> str:
    """HTTP 响应头只接受 latin-1：中文名走 RFC 5987 filename*，并保留 ASCII 回退名。"""
    # ext 来自 URL，必须先清洗，避免注入额外的 Content-Disposition 参数
    ext = re.sub(r"[^A-Za-z0-9]", "", ext)[:8] or "bin"
    ascii_name = re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-") or "export"
    encoded = quote(f"{name}.{ext}", safe="")
    return f'attachment; filename="{ascii_name}.{ext}"; filename*=UTF-8\'\'{encoded}'


def _load_deployment(did):
    conn = connect()
    try:
        dep_row = conn.execute("SELECT * FROM deployments WHERE id=?", (did,)).fetchone()
        if not dep_row:
            raise HTTPException(404, "部署记录不存在")
        dep = dict(dep_row)
        steps = conn.execute(
            "SELECT * FROM deployment_steps WHERE deployment_id=? ORDER BY seq", (did,)
        ).fetchall()
        # 关联服务器名
        server_name = ""
        if dep.get("server_id"):
            row = conn.execute(
                "SELECT ip, username FROM servers WHERE id=?", (dep["server_id"],)
            ).fetchone()
            if row:
                server_name = row["ip"] or ""
                if row["username"]:
                    server_name += f"（{row['username']}）"
        return dep, [dict(s) for s in steps], server_name
    finally:
        conn.close()


def _fmt_meta(dep, server_name):
    return [
        ("环境", dep.get("env_type")),
        ("关联服务器", server_name or dep.get("server_id")),
        ("部署对象", dep.get("target")),
        ("版本", dep.get("version")),
        ("执行时间", dep.get("executed_at")),
        ("执行人", dep.get("executor")),
        ("结果", dep.get("result")),
    ]


def deployment_md(dep, steps, server_name=""):
    lines = [f"# {dep['title']}", ""]
    meta = _fmt_meta(dep, server_name)
    lines += ["| 项 | 内容 |", "|---|---|"]
    lines += [f"| {k} | {v or '—'} |" for k, v in meta]
    lines += ["", "## 部署步骤", ""]
    for i, s in enumerate(steps, 1):
        lines.append(f"### {i}. {s.get('step_title') or '步骤'}")
        if s.get("command"):
            kind = (s.get("step_kind") or "文档").strip()
            if kind == "文档":
                lines += ["", s["command"]]
            else:
                lines += ["", f"```{kind.lower()}", s["command"], "```"]
        if s.get("expected"):
            lines += ["", f"- **预期**：{s['expected']}"]
        if s.get("actual"):
            lines.append(f"- **实际**：{s['actual']}")
        if s.get("note"):
            lines += ["", f"> 备注：{s['note']}"]
        lines.append("")
    if dep.get("note"):
        lines += ["---", "## 总备注", "", dep["note"]]
    return _inline_md_images("\n".join(lines))


def deployment_html(dep, steps, server_name=""):
    rows = "".join(
        f"<tr><th>{k}</th><td>{html.escape(str(v or '—'))}</td></tr>"
        for k, v in _fmt_meta(dep, server_name)
    )
    step_blocks = []
    for i, s in enumerate(steps, 1):
        kind = (s.get("step_kind") or "文档").strip()
        cmd = ""
        if s.get("command"):
            label = f"<span class='kind'>{html.escape(kind)}</span>" if kind != "文档" else ""
            cmd = f"<pre data-kind='{html.escape(kind)}'>{label}{html.escape(s['command'])}</pre>"
        extras = []
        for k, v in [("预期", "expected"), ("实际", "actual")]:
            if s.get(v):
                extras.append(f"<p class='kv'><b>{k}：</b>{html.escape(str(s.get(v) or ''))}</p>")
        if s.get("note"):
            extras.append(f"<blockquote>{html.escape(str(s.get('note') or ''))}</blockquote>")
        step_blocks.append(
            f"<section><h3>{i}. {html.escape(s.get('step_title') or '步骤')}</h3>"
            f"{cmd}{''.join(extras)}</section>"
        )
    note_block = ""
    if dep.get("note"):
        note_block = f"<h2>总备注</h2><div class='note'>{html.escape(dep['note'])}</div>"
    return (
        "<!doctype html><html><head><meta charset='utf-8'><style>"
        "@page{size:A4;margin:20mm}body{font-family:'Noto Sans CJK SC','PingFang SC',sans-serif;"
        "color:#1F1E1B;line-height:1.6;font-size:10.5pt}h1{color:#C7452B;font-size:22pt;"
        "border-bottom:2px solid #C7452B;padding-bottom:6pt}table{border-collapse:collapse;"
        "width:100%;margin:12pt 0}th,td{border:1px solid #D6D1C4;padding:6pt 8pt;text-align:left;"
        "vertical-align:top}th{background:#F5F2EA;width:88pt;font-weight:600}h2{color:#712B13;"
        "font-size:14pt;margin-top:18pt;border-left:3px solid #C7452B;padding-left:8pt}"
        "pre{background:#F5F2EA;padding:10pt;white-space:pre-wrap;word-break:break-all;"
        "font-family:ui-monospace,Menlo,monospace;font-size:9pt;border:1px solid #E4DFD3}"
        "section{margin:14pt 0;padding:10pt 0;border-bottom:1px solid #EDE9DF}"
        "section h3{font-size:12pt;color:#712B13;margin:0 0 6pt}.kv{margin:2pt 0}"
        "blockquote{margin:6pt 0 0;padding:6pt 10pt;background:#F8F5ED;border-left:3px solid #C9B98A;color:#555}"
        ".note{background:#F5F2EA;border:1px solid #E4DFD3;padding:10pt 12pt;border-radius:3pt;white-space:pre-wrap}"
        "</style></head><body>"
        + f"<h1>{html.escape(dep['title'])}</h1><table>{rows}</table>"
        + "<h2>部署步骤</h2>" + "".join(step_blocks) + note_block + "</body></html>"
    )


def _fallback_response(doc: str) -> Response:
    """统一的「浏览器打印另存 PDF」降级响应。"""
    return Response(
        doc, media_type="text/html; charset=utf-8",
        headers={"X-Export-Fallback": "print", "Content-Disposition": "inline"},
    )


def _print_fallback(dep, steps, server_name, reason=""):
    """无 PDF 渲染能力时返回可直接打印的排版 HTML，由浏览器另存为 PDF。

    weasyprint 依赖 pango/cairo 等系统库，macOS / Windows 本地开发常缺失；
    此时不再抛 500/503，而是让前端打开打印窗口（中文由浏览器系统字体渲染）。
    """
    if reason:
        logger.warning("部署 PDF 导出降级为浏览器打印：%s", reason)
    return _fallback_response(deployment_html(dep, steps, server_name))


@router.get("/deployment/{did}/{fmt}")
def export_deployment(did: str, fmt: str, _=Depends(require_auth)):
    if fmt not in ("md", "pdf"):
        raise HTTPException(400, "仅支持 md / pdf")
    dep, steps, server_name = _load_deployment(did)
    fname = _safe_name(dep.get("title"))
    disposition = _attachment(fname, fmt)
    if fmt == "md":
        return Response(
            deployment_md(dep, steps, server_name), media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": disposition},
        )
    if fmt == "pdf":
        try:
            # 缺 pango/cairo 时 weasyprint 在 import 阶段抛 OSError（并非 ImportError）
            from weasyprint import HTML
        except Exception as e:
            return _print_fallback(dep, steps, server_name, f"PDF 渲染组件不可用：{e}")
        try:
            pdf = HTML(string=deployment_html(dep, steps, server_name)).write_pdf()
        except Exception as e:
            return _print_fallback(dep, steps, server_name, f"PDF 渲染失败：{e}")
        return Response(
            pdf, media_type="application/pdf",
            headers={"Content-Disposition": disposition},
        )


# ---- 部署预览：只复用上面的内容生成函数，输出 inline 响应；导出端点保持原样 ----
_PREVIEW_HEADERS = {
    "Content-Disposition": "inline",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
}
# 无 PDF 渲染能力时，给导出 HTML 套一张 A4 纸，让「PDF 版式」在屏幕上看得出纸张效果
_PAPER_CSS = (
    "<style>"
    "html,body{background:#E9E7E1}body{margin:0;padding:24px}"
    ".wb-paper{box-sizing:border-box;width:794px;min-height:1123px;margin:0 auto;"
    "padding:56px 60px;background:#fff;box-shadow:0 6px 24px rgba(31,30,27,.16)}"
    "@media(max-width:860px){body{padding:12px}.wb-paper{width:100%;min-height:0;padding:28px 24px}}"
    "</style>"
)


def _paper_preview_html(doc: str) -> str:
    """把导出用的排版 HTML 包进纸张容器（deployment_html 结构固定，只做三处替换）。"""
    return (
        doc.replace("</head>", _PAPER_CSS + "</head>", 1)
        .replace("<body>", '<body><div class="wb-paper">', 1)
        .replace("</body>", "</div></body>", 1)
    )


@router.get("/deployment/{did}/preview/md")
def preview_deployment_md(did: str, _=Depends(require_auth)):
    """MD 预览：与导出 MD 完全同源的原文，前端自行排版 / 查看源码。"""
    dep, steps, server_name = _load_deployment(did)
    return Response(
        deployment_md(dep, steps, server_name),
        media_type="text/plain; charset=utf-8",
        headers={**_PREVIEW_HEADERS},
    )


@router.get("/deployment/{did}/preview/pdf")
def preview_deployment_pdf(did: str, _=Depends(require_auth)):
    """PDF 预览：优先给真实 PDF；本地缺 pango/cairo 时回退成 A4 版式 HTML。"""
    dep, steps, server_name = _load_deployment(did)
    doc = deployment_html(dep, steps, server_name)
    try:
        from weasyprint import HTML
        pdf = HTML(string=doc).write_pdf()
    except Exception as e:
        # 与导出降级同一份 HTML，预览侧只多一层纸张外观，不改动导出内容
        logger.warning("部署 PDF 预览降级为 A4 版式：%s", e)
        return Response(
            _paper_preview_html(doc), media_type="text/html; charset=utf-8",
            headers={**_PREVIEW_HEADERS, "X-Preview-Fallback": "html",
                     "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox"},
        )
    return Response(pdf, media_type="application/pdf", headers={**_PREVIEW_HEADERS})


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

    content = _inline_md_images(f"# {row['title']}\n\n" + walk(data))
    return Response(
        content, media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": _attachment(_safe_name(row["title"] or ""), "md")},
    )


# ---- 随记（未整理 / 已整理）：按前端当前筛选出的 id 顺序批量导出 ----
_NOTES_CSS = (
    "@page{size:A4;margin:18mm}"
    "body{font-family:'Noto Sans CJK SC','PingFang SC',sans-serif;color:#1F1E1B;"
    "line-height:1.65;font-size:10.5pt}"
    "h1{color:#C7452B;font-size:21pt;border-bottom:2px solid #C7452B;padding-bottom:6pt;margin:0 0 10pt}"
    "h2{font-size:14pt;margin:18pt 0 6pt;padding-bottom:4pt;border-bottom:1px solid #E4DFD3}"
    ".lead{color:#6B675E;font-size:9.5pt;margin:0 0 14pt}"
    "table{border-collapse:collapse;width:100%;margin:0 0 10pt}"
    "td{border:1px solid #E4DFD3;padding:4pt 8pt;font-size:9.5pt;vertical-align:top}"
    "td.k{width:72pt;background:#F5F2EA;color:#6B675E}"
    ".note{background:#FBF9F4;border:1px solid #E4DFD3;border-radius:3pt;"
    "padding:10pt 12pt;white-space:pre-wrap;word-break:break-word}"
    ".note img{display:block;max-width:100%;height:auto;margin:8pt 0}"
    "hr{border:0;border-top:1px solid #E4DFD3;margin:18pt 0}"
)


def _note_label(tab: str) -> str:
    return "已整理" if tab == "arranged" else "未整理"


def _note_meta(item: dict) -> list[tuple[str, str]]:
    scopes = str(item.get("tags") or "").replace(",", "、")
    scopes = scopes.replace("personal", "个人").replace("work", "工作")
    return [
        ("状态", "已整理" if str(item.get("done_flag") or "0") == "1" else "未整理"),
        ("来源", str(item.get("source") or "—")),
        ("标签", scopes or "—"),
        ("创建", str(item.get("created_at") or "—")),
    ]


def notes_md(items: list[dict], label: str) -> str:
    """MD 保留 content 原文（本身可能含 Markdown / 图片引用）。"""
    lines = [f"# 随记 · {label}", "",
             f"> 导出时间：{datetime.now().isoformat(timespec='seconds')} · 共 {len(items)} 条", ""]
    for idx, item in enumerate(items, 1):
        lines.append(f"## {idx}. {item.get('title') or '未命名摘录'}")
        lines.append("")
        lines.extend(f"- {k}：{v}" for k, v in _note_meta(item))
        lines.extend(["", str(item.get("content") or "").strip(), "", "---", ""])
    return _inline_md_images("\n".join(lines))


def _image_data_uri(file_id: str) -> str | None:
    """把已上传的图片内联成 data URI：导出的 MD / 打印窗口 / weasyprint 都无需会话。"""
    from .files import _safe_stored_path  # 延迟导入，避免与 files 模块的加载顺序耦合
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM files WHERE id=?", (file_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        return None
    # 私档不进入其它工具的导出/预览：内容字段里手工写入 vault 图片 id 也不外带
    if row["library_type"] == "vault":
        return None
    path = _safe_stored_path(dict(row))
    if not path or not path.is_file():
        return None
    try:
        if path.stat().st_size > _IMAGE_INLINE_MAX:
            return None
        raw = path.read_bytes()
        mime = str(row["mime"] or "").split(";")[0].strip().lower()
        if not mime.startswith("image/"):
            mime = (mimetypes.guess_type(path.name)[0] or "").lower()
        if not mime.startswith("image/"):
            mime = _sniff_image_mime(raw[:16]) or ""
        if not mime.startswith("image/"):
            return None
        return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"
    except OSError:
        return None


def _note_body_html(raw: str, origin: str) -> str:
    """图片转成 <img>，其余内容转义后按原格式保留（与部署导出的 .note 一致）。"""
    parts, last = [], 0
    for match in _IMG_MD_RE.finditer(raw or ""):
        parts.append(html.escape((raw or "")[last:match.start()]))
        src = _image_data_uri(match.group(3)) or f"{origin}{match.group(2)}"
        parts.append(f'<img src="{html.escape(src, quote=True)}" '
                     f'alt="{html.escape(match.group(1), quote=True)}">')
        last = match.end()
    parts.append(html.escape((raw or "")[last:]))
    return "".join(parts)


def notes_html(items: list[dict], label: str, origin: str) -> str:
    blocks = []
    for idx, item in enumerate(items, 1):
        rows = "".join(
            f"<tr><td class='k'>{html.escape(k)}</td><td>{html.escape(v)}</td></tr>"
            for k, v in _note_meta(item)
        )
        blocks.append(
            f"<h2>{idx}. {html.escape(str(item.get('title') or '未命名摘录'))}</h2>"
            f"<table>{rows}</table>"
            f"<div class='note'>{_note_body_html(str(item.get('content') or ''), origin)}</div>"
        )
    return (
        "<!doctype html><html><head><meta charset='utf-8'>"
        f"<style>{_NOTES_CSS}</style></head><body>"
        f"<h1>随记 · {html.escape(label)}</h1>"
        f"<p class='lead'>导出时间：{html.escape(datetime.now().isoformat(timespec='seconds'))}"
        f" · 共 {len(items)} 条</p>"
        + "<hr>".join(blocks) + "</body></html>"
    )


@router.post("/notes/{fmt}")
def export_notes(fmt: str, payload: dict, request: Request, _=Depends(require_auth)):
    """导出当前「未整理 / 已整理」筛选结果（或单条）的 MD / PDF。

    内容一律从数据库重读，不接受前端传来的正文。列表已改为服务端分页，
    因此批量导出改用与列表相同的筛选条件在服务端取全量，不再受分页或 ids 上限影响；
    单条导出仍走 ids，保持「按提交顺序所见即所得」。
    """
    if fmt not in ("md", "pdf"):
        raise HTTPException(400, "仅支持 md / pdf")
    tab = payload.get("tab")
    if tab not in ("excerpt", "arranged"):
        raise HTTPException(400, "未知的随记分类")
    conn = connect()
    try:
        filters = payload.get("filters")
        if isinstance(filters, dict):
            clause, values = build_list_filter("notes", dict(filters))
            rows = conn.execute(
                f"SELECT * FROM notes{clause} ORDER BY {list_order_by('notes')}", values
            ).fetchall()
            items = [dict(r) for r in rows]
        else:
            ids = payload.get("ids")
            if not isinstance(ids, list) or not ids or len(ids) > 1000:
                raise HTTPException(400, "导出列表不合法")
            ids = list(dict.fromkeys(str(x) for x in ids if isinstance(x, str) and x))
            if not ids:
                raise HTTPException(400, "导出列表不合法")
            marks = ",".join("?" for _ in ids)
            rows = conn.execute(f"SELECT * FROM notes WHERE id IN ({marks})", ids).fetchall()
            by_id = {r["id"]: dict(r) for r in rows}
            items = [by_id[i] for i in ids if i in by_id]
    finally:
        conn.close()
    if not items:
        raise HTTPException(400, "没有可导出的随记")

    label = _note_label(tab)
    stamp = datetime.now().strftime("%Y%m%d")
    if len(items) == 1 and items[0].get("title"):
        fname = _safe_name(f"随记-{items[0]['title']}")
    else:
        fname = _safe_name(f"随记-{label}-{stamp}")
    disposition = _attachment(fname, fmt)
    if fmt == "md":
        return Response(
            notes_md(items, label), media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": disposition},
        )

    origin = str(request.base_url).rstrip("/")
    doc = notes_html(items, label, origin)
    try:
        from weasyprint import HTML
    except Exception as e:
        logger.warning("随记 PDF 导出降级为浏览器打印：%s", e)
        return _fallback_response(doc)
    try:
        pdf = HTML(string=doc, base_url=origin + "/").write_pdf()
    except Exception as e:
        logger.warning("随记 PDF 渲染失败，降级为浏览器打印：%s", e)
        return _fallback_response(doc)
    return Response(pdf, media_type="application/pdf", headers={"Content-Disposition": disposition})
