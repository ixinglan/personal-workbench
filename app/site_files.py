"""站点簿：本地 HTML 静态站点的只读代理。

浏览器不允许从 http(s) 页面直接打开 file://，因此把登记的本地 HTML 文件
（或含 index.html 的目录）经本端点读出，并代理其相对资源。

安全边界：
- 只服务登记路径所在目录内的普通文件，resolve() 后做 is_relative_to 校验；
- 主文档只允许 .html/.htm，子资源只允许静态扩展名白名单，且有大小上限；
- 注入 <base> 让相对资源回到代理路径，并改写根相对 /css/x.css；
- 响应 CSP 禁用一切脚本与网络连接（本地 HTML 与工作台同源，脚本若执行
  就能借助会话 cookie 调用 /api 写接口），只保留样式、图片、字体等静态渲染。
"""
import html
import mimetypes
import os
import re
from pathlib import Path
from urllib.parse import quote, unquote, urlparse

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response

from .auth import require_auth
from .db import connect

router = APIRouter(prefix="/api/sites", tags=["site-files"])

_MAX_BYTES = 10 * 1024 * 1024
_HTML_EXTS = {".html", ".htm"}
_ASSET_EXTS = {
    ".html", ".htm", ".css", ".js", ".mjs", ".json", ".map", ".txt", ".md",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp", ".avif",
    ".woff", ".woff2", ".ttf", ".eot", ".otf", ".pdf",
    ".mp3", ".mp4", ".wav", ".webm",
}
_BASE_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": (
        "default-src 'none'; "
        "style-src 'self' 'unsafe-inline' data: blob:; "
        "img-src 'self' data: blob:; "
        "font-src 'self' data: blob:; "
        "media-src 'self' data: blob:; "
        "script-src 'none'; connect-src 'none'; form-action 'none'; "
        "object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
    ),
}


def _site_path(site_id: str) -> str:
    conn = connect()
    try:
        row = conn.execute("SELECT local_path FROM sites WHERE id=?", (site_id,)).fetchone()
    finally:
        conn.close()
    raw = str(row["local_path"] or "").strip() if row else ""
    if not raw:
        raise HTTPException(404, f"该站点未配置本地 HTML 路径（站点 {site_id}）")
    return raw


def _resolve_local(raw: str) -> Path:
    """把登记的路径解析成服务端真正能读到的磁盘路径。

    兼容三类输入：Finder/聊天里复制的绝对路径（可带中英文引号）、浏览器地址栏
    复制的 URL（file://、百分号编码中文、#hash、?query），以及 Docker 部署下
    登记的宿主机绝对路径（映射到容器内只读挂载点）。
    """
    s = raw.strip().strip('“”‘’"\'').strip()
    # #hash（SPA 路由）与 ?query 是 URL 语义，不属于文件名
    s = s.split("#", 1)[0].split("?", 1)[0]
    if s.lower().startswith("file://"):
        parsed = urlparse(s)
        if parsed.netloc not in ("", "localhost"):
            raise HTTPException(400, "不支持远程 file:// 主机")
        s = parsed.path
    # 百分号编码不只出现在 file:// 里：~/xxx 或 /xxx 也可能是从地址栏复制的
    s = unquote(s).strip()
    if not s:
        raise HTTPException(400, "本地 HTML 路径为空")

    host_root = os.environ.get("WORKBENCH_HOST_ROOT", "").strip().rstrip("/")
    container_root = os.environ.get("WORKBENCH_CONTAINER_ROOT", "").strip().rstrip("/")
    # 容器里的 HOME 是 /root，不能用来展开宿主机的 ~
    if s == "~" or s.startswith("~/"):
        s = (host_root or str(Path.home())) + s[1:]
    path = Path(s)
    if not path.is_absolute():
        raise HTTPException(400, f"本地路径必须是绝对路径或 ~ 开头：{s}")
    try:
        resolved = path.resolve()
    except OSError:
        raise HTTPException(404, f"本地路径无法解析：{s}")
    # Docker：宿主机绝对路径 → 容器内只读挂载点。本机运行未配置时原样返回；
    # 映射目标不存在也保留原路径，让错误文案显示用户实际登记的那条路径。
    if host_root and container_root:
        try:
            # 两边都 resolve：macOS 的 /tmp 等符号链接不会被误判成「不在映射范围」
            rel = resolved.relative_to(Path(host_root).resolve())
        except ValueError:
            rel = None
        if rel is not None:
            mapped = Path(container_root) / rel
            if mapped.exists():
                return mapped
    return resolved


def _html_target(path: Path) -> tuple[Path, Path]:
    """返回 (资源根目录, 主文档)；目录时找 index.html 或唯一一个 HTML（兼容中文命名）。"""
    if path.is_dir():
        root = path.resolve()
        for name in ("index.html", "index.htm", "default.html", "首页.html"):
            candidate = root / name
            if candidate.is_file() and candidate.resolve().is_relative_to(root):
                return root, candidate
        try:
            candidates = sorted(
                p for p in root.iterdir()
                if p.is_file() and p.suffix.lower() in _HTML_EXTS
            )
        except OSError:
            candidates = []
        # 中文静态页常把首页命名为「报告.html」「首页.html」：目录里只有一个 HTML 时直接用它
        single = [p for p in candidates if p.resolve().is_relative_to(root)]
        if len(single) == 1:
            return root, single[0]
        names = "、".join(p.name for p in candidates[:5]) or "无"
        raise HTTPException(
            404,
            f"目录中没有 index.html（可用 HTML：{names}）；请改填具体的 .html 文件路径。目录：{root}",
        )
    if not path.is_file():
        raise HTTPException(404, f"本地 HTML 文件不存在：{path}")
    if path.suffix.lower() not in _HTML_EXTS:
        raise HTTPException(400, f"本地路径需指向 .html / .htm 文件或含 index.html 的目录：{path}")
    return path.parent.resolve(), path


def _decode_html(raw: bytes) -> str:
    """按 HTML 声明的编码解码，再统一以 utf-8 输出（兼容 GBK 老页面）。"""
    head = raw[:2048].decode("ascii", "ignore")
    match = re.search(r"charset\s*=\s*[\"']?([\w-]+)", head, re.IGNORECASE)
    try:
        text = raw.decode(match.group(1) if match else "utf-8")
    except (LookupError, UnicodeDecodeError):
        for fallback in ("utf-8", "gb18030", "latin-1"):
            try:
                text = raw.decode(fallback)
                break
            except UnicodeDecodeError:
                continue
        else:
            text = raw.decode("utf-8", "replace")
    # 响应固定 utf-8，原 meta charset 不改会让浏览器误解码
    return re.sub(r"(charset\s*=\s*[\"']?)([\w-]+)", r"\g<1>utf-8", text,
                  count=1, flags=re.IGNORECASE)


def _rewrite_html(text: str, base: str) -> str:
    # 先改写根相对资源（/css/x.css），协议相对 //cdn 保持不动；
    # 再注入 <base>，否则 <base href="..."> 自己也会被上一步改写
    text = re.sub(
        r"(\b(?:src|href)\s*=\s*)([\"'])/(?!/)",
        lambda m: f"{m.group(1)}{m.group(2)}{base}",
        text, flags=re.IGNORECASE,
    )
    tag = f'<base href="{html.escape(base, quote=True)}">'
    if re.search(r"<head\b[^>]*>", text, re.IGNORECASE):
        return re.sub(r"(<head\b[^>]*>)", lambda m: m.group(1) + tag, text,
                      count=1, flags=re.IGNORECASE)
    return tag + text


def _read_limited(path: Path) -> bytes:
    if path.stat().st_size > _MAX_BYTES:
        raise HTTPException(413, "文件超过 10MB，无法预览")
    return path.read_bytes()


@router.get("/{site_id}/local")
def local_site(site_id: str, _=Depends(require_auth)):
    """在新标签页打开登记的单文件 HTML 或目录里的 index.html。"""
    _, file = _html_target(_resolve_local(_site_path(site_id)))
    base = f"/api/sites/{quote(site_id, safe='')}/local/"
    text = _rewrite_html(_decode_html(_read_limited(file)), base)
    return Response(text, media_type="text/html; charset=utf-8", headers=_BASE_HEADERS)


@router.get("/{site_id}/local/{asset_path:path}")
def local_asset(site_id: str, asset_path: str, _=Depends(require_auth)):
    """代理 HTML 引用的相对资源，限定在 index.html 所在目录内。"""
    root, _ = _html_target(_resolve_local(_site_path(site_id)))
    if not asset_path or "\x00" in asset_path:
        raise HTTPException(404, f"资源路径不合法：{asset_path[:120]}")
    try:
        target = (root / asset_path).resolve()
    except OSError:
        raise HTTPException(404, "资源不存在")
    if not target.is_relative_to(root) or not target.is_file():
        raise HTTPException(404, f"资源不存在或超出站点目录：{asset_path[:120]}")
    if target.suffix.lower() not in _ASSET_EXTS:
        raise HTTPException(403, "该资源类型不支持预览")
    mime, _ = mimetypes.guess_type(target.name)
    return Response(_read_limited(target), media_type=mime or "application/octet-stream",
                    headers=_BASE_HEADERS)
