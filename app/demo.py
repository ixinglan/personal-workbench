"""Demo 模式守卫：应用层限流 + 配额，防止公开演示环境被脚本刷爆。

只在 WORKBENCH_DEMO=1 时注册（本地默认零开销）。前端不是安全边界，
已登录的写请求同样受限；网关做不到的「累计条数 / 累计存储」在这里统一收口。

用纯 ASGI 中间件而不是 BaseHTTPMiddleware：不触碰请求体与响应流，
避免影响 100MB 上传、文件下载和静态资源。
"""
from __future__ import annotations

import sqlite3
import threading
import time

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

from .db import SCHEMAS, connect
from .settings import (
    DATA_DIR, DEMO_CPU_RPM, DEMO_MAX_FILE_MB, DEMO_MAX_ROWS, DEMO_MAX_STORAGE_MB,
    DEMO_MODE, DEMO_TRUST_PROXY, DEMO_UPLOAD_RPM, DEMO_WRITE_RPM,
)

_WRITE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
# 登录 / 状态类接口不产生内容：放行，避免正常访问被配额误伤（登录本身已有独立失败限流）
_ALLOWLIST = {
    "/api/auth/status", "/api/auth/login", "/api/auth/logout", "/api/auth/me",
    "/api/auth/setup", "/api/health",
}
# 备份恢复能一次性替换整库、新建备份会占磁盘：demo 下直接关闭，配额管不住它们
_FORBIDDEN_WRITES = {"/api/system/restore", "/api/system/backup"}
# 会往磁盘写文件的上传入口：除了单文件限流，还要按 Content-Length 早拒绝
_UPLOAD_PATHS = {"/api/files/upload", "/api/notebook/import"}
# 除会话 / 配置 / 预置工具外都算「内容」，含 files、groups、笔记本、密码本
_COUNT_TABLES = [t for t in SCHEMAS
                 if t not in ("tools", "settings", "sessions", "vault_sessions")]

_LOCK = threading.Lock()
_HITS: dict[tuple[str, str], tuple[float, int]] = {}


def _deny(status: int, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail}, status_code=status)


def _allow(key: tuple[str, str], limit: int) -> bool:
    """按客户端 IP + 类别的固定 60s 窗口计数；单 worker 下进程内即可。"""
    now = time.monotonic()
    with _LOCK:
        start, count = _HITS.get(key, (now, 0))
        if now - start >= 60.0:
            start, count = now, 0
        count += 1
        _HITS[key] = (start, count)
        if len(_HITS) > 4096:
            for k, (s, _) in list(_HITS.items()):
                if now - s >= 60.0:
                    _HITS.pop(k, None)
        return count <= limit


def _client_ip(request: Request) -> str:
    """反代后取真实来源 IP；无反代时默认仍用直连地址。

    优先 X-Real-IP（Nginx 以 $remote_addr 覆盖，客户端伪造不了），
    再取 X-Forwarded-For 的最后一跳（$proxy_add_x_forwarded_for 追加的真实 IP），
    不把客户端自己塞在最前面的伪造值当身份。开关默认关闭，仅在确认只经过
    自己的反向代理时开启，否则直连请求可伪造这些头绕过限流。
    """
    if DEMO_TRUST_PROXY:
        real = (request.headers.get("x-real-ip") or "").strip()
        if real:
            return real.split(",")[0].strip()
        forwarded = (request.headers.get("x-forwarded-for") or "").strip()
        if forwarded:
            return forwarded.split(",")[-1].strip()
    return request.client.host if request.client else "unknown"


def _is_cpu_path(path: str) -> bool:
    """PDF 导出与 Office 转换是 CPU 密集接口，单独给更严的速率限制。"""
    return (
        path.endswith("/preview/rendered")
        or path.startswith("/api/export/notes/")
        or (path.startswith("/api/export/deployment/") and path.endswith("/pdf"))
        or (path.startswith("/api/export/notebook/") and path.endswith("/pdf"))
    )


def _row_count() -> int:
    """每次新增都精确统计，避免突发写入时缓存滞后把配额打穿。

    POST 已被 WRITE_RPM 限流，逐表 COUNT 在 demo 数据量下开销可忽略。
    """
    total = 0
    conn = connect()
    try:
        for table in _COUNT_TABLES:
            try:
                total += conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            except sqlite3.Error:
                pass  # 老库缺表不阻断请求，其余表仍计入
    finally:
        conn.close()
    return total


def _storage_bytes() -> int:
    """统计整个数据目录（含 db、上传、私档、预览缓存），派生文件也算占用。"""
    total = 0
    for p in DATA_DIR.rglob("*"):
        try:
            if p.is_file():
                total += p.stat().st_size
        except OSError:
            pass
    return total


def check_upload(size: int) -> None:
    """由上传端点在写盘前调用：精确到字节的单文件与累计存储配额。"""
    if not DEMO_MODE:
        return
    if size > DEMO_MAX_FILE_MB * 1024 * 1024:
        raise HTTPException(429, f"演示环境单文件上限 {DEMO_MAX_FILE_MB}MB，请换小文件")
    if _storage_bytes() + size > DEMO_MAX_STORAGE_MB * 1024 * 1024:
        raise HTTPException(429, "演示环境存储已达上限，演示数据会定时重置，请删除部分资料后再试")


def check_batch(rows: int) -> None:
    """批量导入一次会新增多行：写库前把整批算进内容条数，避免单次请求打穿配额。"""
    if not DEMO_MODE or rows <= 0:
        return
    if _row_count() + rows > DEMO_MAX_ROWS:
        raise HTTPException(429, "演示环境内容数量已达上限，演示数据会定时重置，请删除部分内容后再试")


class DemoGuard:
    """拦截 /api/ 下的写请求与 CPU 密集请求；静态资源与 GET 列表不受影响。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        request = Request(scope, receive=receive)
        response = self._check(request)
        if response is not None:
            await response(scope, receive, send)
            return
        await self.app(scope, receive, send)

    def _check(self, request: Request) -> JSONResponse | None:
        path = request.url.path
        if not path.startswith("/api/"):
            return None
        method = request.method.upper()
        ip = _client_ip(request)
        if method in _WRITE_METHODS and path in _FORBIDDEN_WRITES:
            return _deny(403, "演示环境已禁用备份恢复与新建备份")
        if path in _ALLOWLIST:
            return None
        if _is_cpu_path(path) and not _allow((ip, "cpu"), DEMO_CPU_RPM):
            return _deny(429, "演示环境预览/导出过于频繁，请稍后再试")
        if method not in _WRITE_METHODS:
            return None
        if not _allow((ip, "write"), DEMO_WRITE_RPM):
            return _deny(429, "演示环境写入过于频繁，请稍后再试")
        if path in _UPLOAD_PATHS:
            if not _allow((ip, "upload"), DEMO_UPLOAD_RPM):
                return _deny(429, "演示环境上传过于频繁，请稍后再试")
            # multipart 有边界开销，留 64KB 余量做早拒绝；精确大小由 check_upload 校验
            raw = request.headers.get("content-length", "")
            if raw.isdigit() and int(raw) > DEMO_MAX_FILE_MB * 1024 * 1024 + 64 * 1024:
                return _deny(413, f"演示环境单文件上限 {DEMO_MAX_FILE_MB}MB")
        # 只卡 POST（新增）；PUT/PATCH/DELETE 始终放行，用户永远能自行删到上限以内
        if method == "POST" and _row_count() >= DEMO_MAX_ROWS:
            return _deny(429, "演示环境内容数量已达上限，演示数据会定时重置，请删除部分内容后再试")
        return None


def install(app) -> None:
    """本地默认不注册任何中间件，demo 环境才挂上守卫。"""
    if DEMO_MODE:
        app.add_middleware(DemoGuard)
