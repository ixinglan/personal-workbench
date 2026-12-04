"""Office 文档预览：LibreOffice headless 转 PDF（缓存、并发闸门、超时保护）。

浏览器无法内联渲染 OOXML，因此 Word/Excel/PPT 走独立的 /preview/rendered 接口：
原文件只读，派生 PDF 只写 PREVIEW_DIR；缓存按源文件 mtime + size 自动失效，
删除原文件时同步清理。绝不让原始 Office 文件经过 /preview 内联返回。
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
from pathlib import Path

from .settings import OFFICE_EXTS, OFFICE_MIME_EXTS, PREVIEW_DIR, ensure_dirs

SOFFICE = os.environ.get("WORKBENCH_SOFFICE", "soffice")
CONVERT_TIMEOUT = max(10.0, float(os.environ.get("WORKBENCH_OFFICE_TIMEOUT", "60")))
QUEUE_TIMEOUT = max(1.0, float(os.environ.get("WORKBENCH_OFFICE_QUEUE_TIMEOUT", "30")))
MAX_CONCURRENT = max(1, int(os.environ.get("WORKBENCH_OFFICE_CONCURRENCY", "2")))
CACHE_MAX_FILES = max(1, int(os.environ.get("WORKBENCH_OFFICE_CACHE_MAX", "200")))

_ID_RE = re.compile(r"^[0-9a-f]{32}$")
# LibreOffice 启动开销大且多实例并发易抢 profile：全局限流 + 同文件串行去重
_slots = threading.BoundedSemaphore(MAX_CONCURRENT)
_file_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()
_cache_guard = threading.Lock()


class OfficePreviewUnavailable(Exception):
    """运行环境没有 LibreOffice 命令（本地开发机常见）。"""


class OfficePreviewBusy(Exception):
    """转换队列已满。"""


class OfficePreviewFailed(Exception):
    """文档无法转换、超时或产物无效。"""


def _norm_mime(raw) -> str:
    return str(raw or "").split(";")[0].strip().lower()


def office_extension(item: dict) -> str | None:
    """返回交给 LibreOffice 的白名单扩展名；识别不了就拒绝转换。

    上传时扩展名由 Content-Type 推导，OOXML 常常拿不到扩展名；按
    MIME → 显示名 → 存储名的顺序兜底，重命名也不会让已有文件失去预览。
    """
    by_mime = OFFICE_MIME_EXTS.get(_norm_mime(item.get("mime")))
    if by_mime:
        return by_mime
    for key in ("original_name", "stored_name"):
        ext = Path(str(item.get(key) or "")).suffix.lower()
        if ext in OFFICE_EXTS:
            return ext
    return None


def _cache_path(file_id: str, source: Path) -> Path:
    st = source.stat()
    digest = hashlib.sha256(f"{file_id}:{st.st_mtime_ns}:{st.st_size}".encode()).hexdigest()[:20]
    return PREVIEW_DIR / f"{file_id}-{digest}.pdf"


def _kill_group(proc: subprocess.Popen) -> None:
    """soffice 会派生 soffice.bin，超时必须连进程组一起杀，避免僵尸进程占住槽位。"""
    try:
        if hasattr(os, "killpg"):
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        else:
            proc.kill()
        proc.communicate(timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        proc.kill()


def _convert(source: Path, ext: str, cache: Path) -> None:
    if not shutil.which(SOFFICE):
        raise OfficePreviewUnavailable()
    with tempfile.TemporaryDirectory(prefix="wb-office-") as tmp:
        tmpdir = Path(tmp)
        outdir = tmpdir / "out"
        outdir.mkdir()
        # 存储文件常无扩展名：用白名单扩展名的软链接指向原件，避免复制 100MB 文件
        link = tmpdir / f"input{ext}"
        try:
            link.symlink_to(source)
        except OSError:
            shutil.copyfile(source, link)
        cmd = [
            SOFFICE, "--headless", "--norestore", "--nodefault", "--nofirststartwizard",
            f"-env:UserInstallation=file://{tmpdir / 'profile'}",
            "--convert-to", "pdf", "--outdir", str(outdir), str(link),
        ]
        proc = subprocess.Popen(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, start_new_session=True,
            env={**os.environ, "HOME": str(tmpdir)},
        )
        try:
            proc.communicate(timeout=CONVERT_TIMEOUT)
        except subprocess.TimeoutExpired:
            _kill_group(proc)
            raise OfficePreviewFailed("文档转换超时，请下载原文件查看")
        if proc.returncode != 0:
            raise OfficePreviewFailed("文档转换失败，请下载原文件查看")
        produced = outdir / "input.pdf"
        if not produced.is_file() or produced.stat().st_size == 0:
            raise OfficePreviewFailed("文档转换未生成 PDF，请下载原文件查看")
        ensure_dirs()
        part = cache.with_name(cache.name + ".part")
        try:
            shutil.copyfile(produced, part)
            os.replace(part, cache)  # 原子落盘：并发读不会看到半截 PDF
        finally:
            part.unlink(missing_ok=True)


def _prune_cache() -> None:
    """只保留最近生成的 N 份预览，避免缓存目录随上传量无限增长。"""
    with _cache_guard:
        files = sorted(
            (p for p in PREVIEW_DIR.glob("*.pdf") if p.is_file()),
            key=lambda p: p.stat().st_mtime, reverse=True,
        )
        for old in files[CACHE_MAX_FILES:]:
            old.unlink(missing_ok=True)


def render_pdf(file_id: str, source: Path, ext: str) -> Path:
    """命中缓存直接返回；否则限流、按文件串行转换并写入缓存。"""
    if not _ID_RE.fullmatch(file_id):
        raise OfficePreviewFailed("文件标识不合法")
    if ext not in OFFICE_EXTS:
        raise OfficePreviewFailed("不支持的文档格式")
    cache = _cache_path(file_id, source)
    if cache.is_file() and cache.stat().st_size:
        return cache
    with _locks_guard:
        # 长跑服务里别让锁字典无限膨胀：已取得的锁对象由调用栈持有，清空不影响在途转换
        if len(_file_locks) > 512:
            _file_locks.clear()
        lock = _file_locks.setdefault(file_id, threading.Lock())
    with lock:
        if cache.is_file() and cache.stat().st_size:
            return cache
        if not _slots.acquire(timeout=QUEUE_TIMEOUT):
            raise OfficePreviewBusy()
        try:
            _convert(source, ext, cache)
        finally:
            _slots.release()
        _prune_cache()
        return cache


def drop_cache(file_id: str) -> None:
    """删除源文件时清掉它所有的预览产物（含中断残留的 .part）。"""
    if not _ID_RE.fullmatch(file_id):
        return
    try:
        for pattern in (f"{file_id}-*.pdf", f"{file_id}-*.pdf.part"):
            for p in PREVIEW_DIR.glob(pattern):
                p.unlink(missing_ok=True)
    except OSError:
        pass
