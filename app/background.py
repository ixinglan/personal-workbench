"""背景壁纸：同源转发到与 blog-site 相同的壁纸接口。

上游 `https://ixinglan.com/api/bg/image?v=2` 只放行 `https://ixinglan.com` 来源，
浏览器从本地 / 其它域名直连会拿到 403 `origin not allowed`。这里做一层同源代理：
浏览器只请求本站 `/api/bg/image`，由服务端带上允许的 Origin 转发到同一个上游接口，
`v=2` 与 `seed` 参数原样保留，开发（Vite proxy）与生产（本服务托管前端）都可用。
"""
import re
import urllib.error
import urllib.parse
import urllib.request

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response

UPSTREAM = "https://ixinglan.com/api/bg/image?v=2"
ALLOWED_ORIGIN = "https://ixinglan.com"
_SEED = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_MAX_BYTES = 12 * 1024 * 1024

router = APIRouter(prefix="/api/bg", tags=["background"])


@router.get("/image")
def wallpaper(seed: str = Query(default="", max_length=64)) -> Response:
    if seed and not _SEED.fullmatch(seed):
        raise HTTPException(400, "seed 只能包含字母、数字、- 或 _")
    url = UPSTREAM + ("&seed=" + urllib.parse.quote(seed) if seed else "")
    req = urllib.request.Request(
        url,
        headers={
            "Origin": ALLOWED_ORIGIN,
            "User-Agent": "Mozilla/5.0 (compatible; WorkbenchWallpaper/1.0)",
            "Accept": "image/avif,image/webp,image/jpeg,image/png,*/*",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            data = res.read(_MAX_BYTES)
            content_type = res.headers.get("Content-Type") or "image/jpeg"
            cache = res.headers.get("Cache-Control") or "public, max-age=86400"
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise HTTPException(502, "壁纸服务暂不可用") from e
    if not content_type.startswith("image/"):
        raise HTTPException(502, "壁纸服务返回了非图片内容")
    return Response(content=data, media_type=content_type,
                    headers={"Cache-Control": cache})
