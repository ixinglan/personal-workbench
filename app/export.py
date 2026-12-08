"""导出与预览：部署记录 / 脑图 / 随记 / 笔记本 的 MD 与 PDF。"""
import base64
import html
import io
import json
import logging
import mimetypes
import posixpath
import re
import zipfile
from datetime import datetime
from pathlib import Path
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


# ---- 笔记本导入 / 导出共用：正文里的附件引用 ----------------------------------
# 正文引用固定为 ![名](/api/files/{32hex}/preview)，链接也可能指向 /download。
# 导入与导出必须按同一套语法改写，否则一进一出就会丢引用。
NB_ASSET_GROUP = "笔记资料"
_NB_ASSET_SCAN_RE = re.compile(r"/api/files/([0-9a-f]{32})/(?:preview|download)")
_NB_ASSET_URL_RE = re.compile(r"^/api/files/([0-9a-f]{32})/(?:preview|download)(?:[?#].*)?$")
# Markdown 图片 / 链接：支持 <带空格的路径> 与可选的 "标题"，标题在改写时要保留
_NB_MD_LINK_RE = re.compile(
    r"(!?\[[^\]]*\])\(\s*(<[^>]*>|[^)\s]+)(\s+(?:\"[^\"]*\"|'[^']*'))?\s*\)")
# 裸 HTML 里的 <img src> / <a href>
_NB_HTML_ATTR_RE = re.compile(r"\b(src|href)\s*=\s*([\"'])([^\"']+)\2", re.IGNORECASE)
# 导入只接受的附件类型：图片 + PDF / Word / Excel / HTML / PPT（Markdown 另算）
NB_ASSET_MIMES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
    ".svg": "image/svg+xml", ".avif": "image/avif", ".tif": "image/tiff",
    ".tiff": "image/tiff", ".ico": "image/x-icon",
    ".pdf": "application/pdf",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".html": "text/html", ".htm": "text/html",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}
NB_MD_EXTS = (".md", ".markdown")


def nb_asset_id(url: str) -> str | None:
    m = _NB_ASSET_URL_RE.match((url or "").strip())
    return m.group(1) if m else None


def nb_external_url(url: str) -> bool:
    """外链 / 页内锚点 / 自包含 data URI 一律原样保留，不当成附件处理。"""
    u = (url or "").strip()
    return (not u or u.startswith(
        ("http://", "https://", "//", "data:", "mailto:", "tel:", "#")))


def nb_rewrite_refs(text: str, resolve) -> str:
    """统一改写 Markdown 链接 / 图片与 HTML src / href；resolve 返回 None 表示不改。"""
    def unwrap(raw: str) -> str:
        return raw[1:-1] if len(raw) >= 2 and raw.startswith("<") and raw.endswith(">") else raw

    def md_repl(m):
        url = unwrap(m.group(2))
        new = resolve(url)
        if not new or new == url:
            return m.group(0)
        target = f"<{new}>" if re.search(r"\s", new) else new
        return f"{m.group(1)}({target}{m.group(3) or ''})"

    out = _NB_MD_LINK_RE.sub(md_repl, text or "")

    def attr_repl(m):
        new = resolve(m.group(3))
        if not new or new == m.group(3):
            return m.group(0)
        return f"{m.group(1)}={m.group(2)}{html.escape(new, quote=True)}{m.group(2)}"

    return _NB_HTML_ATTR_RE.sub(attr_repl, out)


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


# ---- 笔记本：单篇 / 批量 / 整目录 的 Markdown 与 PDF 导出 --------------------
# 导出包是「一个 zip = 笔记 + assets 附件 + manifest」：浏览器不能下载文件夹，
# zip 解压后目录结构完整、相对引用可直接打开，manifest 又能让导入无损还原目录与标题。
_NB_NOTES_MAX = 1000
_NB_PDF_NOTES_MAX = 100
_NB_ASSET_MAX = 20 * 1024 * 1024
_NB_EXPORT_MAX = 200 * 1024 * 1024

_NB_CSS = (
    "@page{size:A4;margin:18mm 16mm;@bottom-center{content:counter(page);font-size:9pt;color:#9b968c}}"
    "body{font-family:'Noto Sans CJK SC','PingFang SC','Microsoft YaHei',sans-serif;"
    "color:#22201c;line-height:1.72;font-size:10.5pt;margin:0}"
    ".nb-doc+.nb-doc{page-break-before:always}"
    "h1.nb-title{font-size:22pt;margin:0 0 4pt;padding-bottom:8pt;border-bottom:2px solid #c7452b}"
    ".nb-meta{color:#8b8579;font-size:9pt;margin:0 0 18pt}"
    "h2{font-size:15pt;margin:20pt 0 8pt;padding-bottom:4pt;border-bottom:1px solid #e6e1d6}"
    "h3{font-size:12.5pt;margin:16pt 0 6pt}h4,h5,h6{font-size:11pt;margin:12pt 0 5pt}"
    "p{margin:0 0 9pt;word-wrap:break-word}"
    "ul,ol{margin:0 0 10pt;padding-left:20pt}li{margin:2pt 0}"
    "blockquote{margin:10pt 0;padding:6pt 12pt;border-left:3px solid #c7452b;background:#faf7f1;color:#55514a}"
    "code{font-family:'IBM Plex Mono','SFMono-Regular',Consolas,monospace;font-size:9pt;"
    "background:#f2efe8;padding:1pt 3pt;border-radius:3pt}"
    "pre{background:#f7f5ef;border:1px solid #e6e1d6;border-radius:5pt;padding:9pt 11pt;"
    "white-space:pre-wrap;overflow-wrap:anywhere;margin:0 0 12pt}"
    "pre code{background:none;padding:0}"
    "img{display:block;max-width:100%;height:auto;margin:9pt 0}"
    "a{color:#b3452c;text-decoration:none;border-bottom:1px solid #e2b4a8}"
    ".att{border-bottom:1px dashed #b9b2a4}.att em{font-style:normal;color:#8b8579;font-size:8.5pt;margin-left:5pt}"
    "table{border-collapse:collapse;width:100%;margin:0 0 12pt;font-size:9.5pt}"
    "th,td{border:1px solid #e6e1d6;padding:4pt 7pt;text-align:left;vertical-align:top}th{background:#f5f2ea}"
    "hr{border:0;border-top:1px solid #e6e1d6;margin:16pt 0}"
    ".nb-attach{margin-top:18pt;padding:9pt 12pt;background:#faf7f1;border:1px solid #e6e1d6;border-radius:5pt}"
    ".nb-attach h3{margin:0 0 4pt;font-size:10.5pt}"
    ".nb-attach p{margin:0 0 5pt;color:#8b8579;font-size:9pt}"
    ".nb-attach ul{margin:0;padding-left:16pt}.nb-attach li{font-size:9pt}"
)


def _nb_asset_bytes(fid: str):
    """读取一条站内附件：私档、越界路径、超大文件都不带出工作台。"""
    from .files import _safe_stored_path  # 延迟导入，避免与 files 模块加载顺序耦合
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM files WHERE id=?", (fid,)).fetchone()
    finally:
        conn.close()
    if not row or row["library_type"] == "vault":
        return None
    path = _safe_stored_path(dict(row))
    if not path or not path.is_file():
        return None
    try:
        if path.stat().st_size > _NB_ASSET_MAX:
            return None
        raw = path.read_bytes()
    except OSError:
        return None
    mime = str(row["mime"] or "").split(";")[0].strip().lower()
    if not mime.startswith("image/"):
        mime = (mimetypes.guess_type(str(row["original_name"] or ""))[0] or "").lower()
    if not mime.startswith("image/"):
        mime = _sniff_image_mime(raw[:16]) or mime
    raw_name = str(row["original_name"] or "").strip() or f"附件-{fid[:8]}"
    name = _safe_name(Path(raw_name).name)[:120] or f"附件-{fid[:8]}"
    if Path(name).suffix.lower() not in NB_ASSET_MIMES:
        guess = mimetypes.guess_extension(mime) or ""
        if guess.lower() == ".jpe":
            guess = ".jpg"
        if guess.lower() in NB_ASSET_MIMES:
            name += guess
    return {"id": fid, "name": name, "mime": mime, "raw": raw,
            "file": f"assets/{fid[:8]}-{name}"}


def _nb_data_uri(info) -> str | None:
    if not info or not info["mime"].startswith("image/") or len(info["raw"]) > _IMAGE_INLINE_MAX:
        return None
    return f"data:{info['mime']};base64,{base64.b64encode(info['raw']).decode('ascii')}"


def _nb_ref_index(assets: dict) -> dict:
    idx = {}
    for info in assets.values():
        idx[f"/api/files/{info['id']}/preview"] = info
        idx[f"/api/files/{info['id']}/download"] = info
    return idx


def _nb_inline_text(raw: str) -> str:
    """行内格式：先摘出代码，再处理强调，避免代码里的 * 被当成斜体。"""
    codes = []

    def hold(m):
        codes.append(f"<code>{m.group(1)}</code>")
        return f"\x00{len(codes) - 1}\x00"

    s = re.sub(r"`([^`]+)`", hold, html.escape(raw or ""))
    s = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", s)
    s = re.sub(r"(?<!\*)\*(?!\*)([^*\n]+?)(?<!\*)\*(?!\*)", r"<em>\1</em>", s)
    s = re.sub(r"~~(.+?)~~", r"<del>\1</del>", s)
    return re.sub(r"\x00(\d+)\x00", lambda m: codes[int(m.group(1))], s)


def _nb_safe_url(url: str, origin: str) -> str | None:
    """打印 / PDF 里只放行 http(s)、data:image 与站内根相对路径，其余按纯文本处理。"""
    u = (url or "").strip()
    if u.startswith(("http://", "https://", "mailto:", "data:image/")):
        return u
    if u.startswith("/") and not u.startswith("//"):
        return origin + u
    return None


def _nb_inline(raw: str, ref_index: dict, origin: str, attachments: list) -> str:
    out, last = [], 0
    for m in _NB_MD_LINK_RE.finditer(raw):
        out.append(_nb_inline_text(raw[last:m.start()]))
        label = m.group(1)
        is_img = label.startswith("!")
        text = label[2:-1] if is_img else label[1:-1]
        url = m.group(2)
        if url.startswith("<") and url.endswith(">"):
            url = url[1:-1]
        info = ref_index.get(url)
        if is_img:
            uri = _nb_data_uri(info) if info else None
            if uri:
                out.append(f'<img src="{uri}" alt="{html.escape(text, quote=True)}">')
            elif info:
                attachments.append(info)
                out.append(f'<span class="att">{_nb_inline_text(text or info["name"])}'
                           f'<em>图片附件 · {html.escape(info["name"])}</em></span>')
            else:
                src = _nb_safe_url(url, origin)
                if src:
                    out.append(f'<img src="{html.escape(src, quote=True)}" '
                               f'alt="{html.escape(text, quote=True)}">')
                else:
                    out.append(_nb_inline_text(text or url))
        elif info:
            attachments.append(info)
            out.append(f'<span class="att">{_nb_inline_text(text or info["name"])}'
                       f'<em>附件 · {html.escape(info["name"])}</em></span>')
        else:
            href = _nb_safe_url(url, origin)
            out.append(f'<a href="{html.escape(href, quote=True)}">{_nb_inline_text(text)}</a>'
                       if href else _nb_inline_text(text or url))
        last = m.end()
    out.append(_nb_inline_text(raw[last:]))
    return "".join(out)


def _nb_markdown_html(src: str, ref_index: dict, origin: str, attachments: list) -> str:
    """轻量 Markdown → HTML：标题、列表、引用、代码、表格、图片、链接。

    后端不引第三方 Markdown 库，PDF 排版只需覆盖笔记的常见语法；所有文本先转义，
    图片只接受 data URI / http(s) / 站内地址，不会把正文里的裸 HTML 当脚本执行。
    """
    lines = str(src or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    out, para = [], []

    def flush():
        if para:
            out.append("<p>" + "<br>".join(
                _nb_inline(x, ref_index, origin, attachments) for x in para) + "</p>")
            para.clear()

    def cells(row):
        return [c.strip() for c in row.strip().strip("|").split("|")]

    i = 0
    while i < len(lines):
        line, s = lines[i], lines[i].strip()
        if s.startswith("```") or s.startswith("~~~"):
            flush()
            fence, lang = s[:3], re.sub(r"[^A-Za-z0-9+#_-]", "", s[3:].strip())[:20]
            i += 1
            buf = []
            while i < len(lines) and not lines[i].strip().startswith(fence):
                buf.append(lines[i])
                i += 1
            i += 1
            cls = f' class="language-{lang}"' if lang else ""
            out.append(f"<pre><code{cls}>{html.escape(chr(10).join(buf))}</code></pre>")
            continue
        if not s:
            flush()
            i += 1
            continue
        if re.fullmatch(r"(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}", s):
            flush()
            out.append("<hr>")
            i += 1
            continue
        h = re.match(r"^(#{1,6})\s+(.*)$", s)
        if h:
            flush()
            level = min(len(h.group(1)) + 1, 6)  # h1 留给笔记标题
            out.append(f"<h{level}>{_nb_inline(h.group(2), ref_index, origin, attachments)}</h{level}>")
            i += 1
            continue
        if s.startswith(">"):
            flush()
            quote = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                quote.append(re.sub(r"^\s*>\s?", "", lines[i]))
                i += 1
            out.append("<blockquote>" + "<br>".join(
                _nb_inline(x, ref_index, origin, attachments) for x in quote) + "</blockquote>")
            continue
        if re.match(r"^\s*(?:[-*+]|\d+[.)])\s+", line):
            flush()
            ordered = bool(re.match(r"^\s*\d+[.)]\s+", line))
            items = []
            while i < len(lines) and re.match(r"^\s*(?:[-*+]|\d+[.)])\s+", lines[i]):
                items.append(re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+", "", lines[i]))
                i += 1
            tag = "ol" if ordered else "ul"
            out.append(f"<{tag}>" + "".join(
                f"<li>{_nb_inline(x, ref_index, origin, attachments)}</li>" for x in items
            ) + f"</{tag}>")
            continue
        if "|" in line and i + 1 < len(lines) and re.match(r"^\s*\|?\s*:?-{2,}", lines[i + 1]):
            flush()
            header = cells(line)
            i += 2
            rows = []
            while i < len(lines) and lines[i].strip() and "|" in lines[i]:
                rows.append(cells(lines[i]))
                i += 1
            th = "".join(f"<th>{_nb_inline(c, ref_index, origin, attachments)}</th>" for c in header)
            tb = "".join("<tr>" + "".join(
                f"<td>{_nb_inline(c, ref_index, origin, attachments)}</td>" for c in r
            ) + "</tr>" for r in rows)
            out.append(f"<table><thead><tr>{th}</tr></thead><tbody>{tb}</tbody></table>")
            continue
        if re.match(r"^\s*<img\s", s, re.IGNORECASE):
            flush()
            src_m = re.search(r"\bsrc\s*=\s*([\"'])([^\"']+)\1", s, re.IGNORECASE)
            url = src_m.group(2) if src_m else ""
            info = ref_index.get(url)
            uri = _nb_data_uri(info) if info else (
                url if url.startswith(("http://", "https://", "data:image/")) else "")
            if uri:
                alt_m = re.search(r"\balt\s*=\s*([\"'])([^\"']*)\1", s, re.IGNORECASE)
                alt = html.escape(alt_m.group(2) if alt_m else "", quote=True)
                out.append(f'<img src="{html.escape(uri, quote=True)}" alt="{alt}">')
            i += 1
            continue
        para.append(s)
        i += 1
    flush()
    return "".join(out)


def _nb_pdf_doc(plan: list, assets: dict, origin: str, label: str) -> str:
    ref_index = _nb_ref_index(assets)
    sections = []
    for p in plan:
        attachments: list = []
        # 先把站内图片换成 data URI（含裸 HTML <img>），PDF 与打印窗口都无需会话
        prepared = nb_rewrite_refs(
            p["content"],
            lambda u: (_nb_data_uri(ref_index[u]) if ref_index.get(u) else None),
        )
        body = _nb_markdown_html(prepared, ref_index, origin, attachments)
        attach = ""
        if attachments:
            seen, rows = set(), []
            for info in attachments:
                if info["id"] in seen:
                    continue
                seen.add(info["id"])
                rows.append(f"<li>{html.escape(info['name'])} "
                            f"<code>{html.escape(info['file'])}</code></li>")
            attach = ('<section class="nb-attach"><h3>附件</h3>'
                      '<p>随导出包 assets 目录一起保存</p><ul>' + "".join(rows) + "</ul></section>")
        meta = " · ".join(x for x in (p["folder_label"], f"更新 {p['updated_at']}") if x)
        sections.append(
            '<section class="nb-doc">'
            f'<h1 class="nb-title">{html.escape(p["title"])}</h1>'
            f'<p class="nb-meta">{html.escape(meta)}</p>{body}{attach}</section>')
    return ("<!doctype html><html><head><meta charset='utf-8'>"
            f"<title>{html.escape(label)}</title><style>{_NB_CSS}</style></head><body>"
            + "".join(sections) + "</body></html>")


def _nb_render_pdf(doc: str, origin: str):
    try:
        from weasyprint import HTML
    except Exception as e:
        logger.warning("笔记本 PDF 导出降级为浏览器打印：%s", e)
        return None
    try:
        return HTML(string=doc, base_url=origin + "/").write_pdf()
    except Exception as e:
        logger.warning("笔记本 PDF 渲染失败，降级为浏览器打印：%s", e)
        return None


def _nb_zip(root: str, entries: dict) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for name, data in entries.items():
            zf.writestr(f"{root}/{name}",
                        data.encode("utf-8") if isinstance(data, str) else data)
    return buf.getvalue()


@router.post("/notebook/{fmt}")
def export_notebook(fmt: str, payload: dict, request: Request, _=Depends(require_auth)):
    """笔记本导出：scope=notes(ids) / folder(含子目录) / all，fmt=md / pdf。

    单篇且无附件时直接给 .md / .pdf；批量或带附件时给一个 zip：
    笔记按原目录摆放，附件统一放 assets/，正文引用改成相对路径，
    manifest.json 记录目录、标题、时间戳，导入时可无损还原。
    """
    if fmt not in ("md", "pdf"):
        raise HTTPException(400, "仅支持 md / pdf")
    scope = payload.get("scope")
    if scope not in ("notes", "folder", "all"):
        raise HTTPException(400, "未知的导出范围")
    conn = connect()
    try:
        folders = [dict(r) for r in conn.execute(
            "SELECT id, name, COALESCE(parent_id,'') AS parent_id, sort_order "
            "FROM notebook_folders ORDER BY COALESCE(parent_id,''), sort_order, rowid")]
        if scope == "folder":
            fid = str(payload.get("folder_id") or "").strip()[:64]
            if not fid or not any(f["id"] == fid for f in folders):
                raise HTTPException(404, "目录不存在")
            scope_ids = [fid] + [f["id"] for f in folders if f["parent_id"] == fid]
            marks = ",".join("?" for _ in scope_ids)
            rows = conn.execute(
                f"SELECT * FROM notebook_notes WHERE folder_id IN ({marks}) "
                "ORDER BY COALESCE(folder_id,''), sort_order, rowid LIMIT ?",
                scope_ids + [_NB_NOTES_MAX],
            ).fetchall()
            label = next((f["name"] for f in folders if f["id"] == fid), "目录")
        elif scope == "notes":
            raw_ids = payload.get("ids")
            if (not isinstance(raw_ids, list) or not raw_ids
                    or len(raw_ids) > _NB_NOTES_MAX
                    or not all(isinstance(x, str) for x in raw_ids)):
                raise HTTPException(400, "导出列表不合法")
            ids = list(dict.fromkeys(x for x in raw_ids if x))
            marks = ",".join("?" for _ in ids)
            by_id = {r["id"]: r for r in conn.execute(
                f"SELECT * FROM notebook_notes WHERE id IN ({marks})", ids)}
            rows = [by_id[i] for i in ids if i in by_id]
            label = "所选笔记"
        else:
            rows = conn.execute(
                "SELECT * FROM notebook_notes ORDER BY COALESCE(folder_id,''), "
                "sort_order, rowid LIMIT ?", (_NB_NOTES_MAX,),
            ).fetchall()
            label = "全部笔记"
        items = [dict(r) for r in rows]
    finally:
        conn.close()
    if not items:
        raise HTTPException(400, "没有可导出的笔记")
    if fmt == "pdf" and len(items) > _NB_PDF_NOTES_MAX:
        raise HTTPException(400, f"PDF 一次最多导出 {_NB_PDF_NOTES_MAX} 篇，请缩小范围")

    by_folder = {f["id"]: f for f in folders}

    def folder_path(fid):
        f = by_folder.get(fid)
        if not f:
            return ["未分类"]
        if f["parent_id"] and f["parent_id"] in by_folder:
            return [by_folder[f["parent_id"]]["name"], f["name"]]
        return [f["name"]]

    # 正文里引用的资料库文件统一抽到 assets/；私档、超大与失效引用只改成完整地址
    assets: dict = {}
    total = 0
    for item in items:
        for m in _NB_ASSET_SCAN_RE.finditer(str(item["content"] or "")):
            fid = m.group(1)
            if fid in assets:
                continue
            info = _nb_asset_bytes(fid)
            if not info or total + len(info["raw"]) > _NB_EXPORT_MAX:
                continue
            assets[fid] = info
            total += len(info["raw"])

    origin = str(request.base_url).rstrip("/")
    stamp = datetime.now().strftime("%Y%m%d-%H%M")
    root = _safe_name(f"笔记本-{label}")
    used, plan = set(), []
    for idx, item in enumerate(items, 1):
        title = str(item["title"] or "").strip() or "无标题笔记"
        parts = folder_path(item["folder_id"] or "")
        dir_name = "/".join(_safe_name(p) or "未分类" for p in parts)
        base = f"{idx:02d}-{_safe_name(title)[:80] or '笔记'}"
        rel = f"{dir_name}/{base}.md"
        suffix = 2
        while rel in used:
            rel = f"{dir_name}/{base}-{suffix}.md"
            suffix += 1
        used.add(rel)
        def md_resolve(url, note_rel=rel):
            fid = nb_asset_id(url)
            if not fid:
                return None
            info = assets.get(fid)
            if not info:
                # 私档 / 失效 / 超大引用带不出文件，至少给一个可登录访问的完整地址
                return f"{origin}{url}"
            from_dir = posixpath.dirname(posixpath.join(root, note_rel))
            return quote(posixpath.relpath(posixpath.join(root, info["file"]), from_dir), safe="/")
        plan.append({
            "id": item["id"], "title": title, "folder_id": item["folder_id"] or "",
            "folder_path": parts, "folder_label": " / ".join(parts),
            "created_at": item["created_at"] or "", "updated_at": item["updated_at"] or "",
            "sort_order": item["sort_order"], "md_rel": rel,
            "pdf_rel": rel[:-3] + ".pdf",
            "content": str(item["content"] or ""),
            "md_text": f"# {title}\n\n" + nb_rewrite_refs(str(item["content"] or ""), md_resolve),
        })

    if len(items) == 1:
        base_name = _safe_name(f"笔记-{plan[0]['title']}")
    else:
        base_name = _safe_name(f"笔记本-{label}-{len(items)}篇-{stamp}")

    if fmt == "md" and len(items) == 1 and not assets:
        return Response(
            plan[0]["md_text"], media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": _attachment(f"{base_name}-Markdown", "md")},
        )

    pdf_bytes: dict = {}
    fallback_doc = ""
    if fmt == "pdf":
        for p in plan:
            doc = _nb_pdf_doc([p], assets, origin, p["title"])
            data = _nb_render_pdf(doc, origin)
            if data is None:
                # 本地缺 pango/cairo：全部笔记合成一份可打印 HTML，交给浏览器另存 PDF
                fallback_doc = _nb_pdf_doc(plan, assets, origin, f"笔记本 · {label}")
                break
            pdf_bytes[p["id"]] = data
        if fallback_doc:
            return _fallback_response(fallback_doc)

    entries = {p["md_rel"]: p["md_text"] for p in plan}
    for p in plan:
        if fmt == "pdf":
            entries[p["pdf_rel"]] = pdf_bytes[p["id"]]
    for info in assets.values():
        entries[info["file"]] = info["raw"]
    manifest = {
        "version": 1, "app": "daily-tools-web/notebook", "format": fmt,
        "scope": scope, "exported_at": datetime.now().isoformat(timespec="seconds"),
        "folders": [{"id": f["id"], "name": f["name"], "parent_id": f["parent_id"],
                     "path": folder_path(f["id"])} for f in folders],
        "notes": [{
            "id": p["id"], "title": p["title"], "folder_id": p["folder_id"],
            "folder_path": p["folder_path"], "file": p["md_rel"],
            "pdf_file": p["pdf_rel"] if fmt == "pdf" else None,
            "created_at": p["created_at"], "updated_at": p["updated_at"],
            "sort_order": p["sort_order"],
        } for p in plan],
        "assets": [{"file_id": info["id"], "name": info["name"], "path": info["file"]}
                   for info in assets.values()],
    }
    entries["manifest.json"] = json.dumps(manifest, ensure_ascii=False, indent=2)

    if fmt == "pdf" and len(items) == 1 and not assets:
        return Response(
            pdf_bytes[plan[0]["id"]], media_type="application/pdf",
            headers={"Content-Disposition": _attachment(f"{base_name}-PDF", "pdf")},
        )
    return Response(
        _nb_zip(root, entries), media_type="application/zip",
        headers={"Content-Disposition": _attachment(f"{base_name}-{fmt.upper()}-导出包", "zip")},
    )
