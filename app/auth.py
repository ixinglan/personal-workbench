"""口令鉴权：首次设置口令、登录、会话 cookie（会话落 SQLite，重启不失效）。"""
import base64
import binascii
import hashlib
import hmac
import os
import secrets
import uuid
import threading
import time
from datetime import datetime, timedelta
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel

from .db import connect, now

router = APIRouter(prefix="/api/auth", tags=["auth"])
SESSION_COOKIE = "workbench_session"
SESSION_TTL_DAYS = 30
# 私档解锁凭证单独一枚 cookie：绝不复用 sessions 表，也不会被当成全局登录凭证
VAULT_COOKIE = "workbench_vault"

# 服务端登录限流（前端的失败计数刷新即清零，不能作为安全边界）
_LOGIN_STATE: dict[str, dict] = {}
_LOGIN_LOCK = threading.Lock()
_FAIL_LIMIT = 5
_FAIL_WINDOW = 15 * 60
_LOCK_SECONDS = 5 * 60


def _client_key(request: Request, namespace: str = "") -> str:
    ip = request.client.host if request.client else "unknown"
    # 私档口令与主口令各用一套计数器，避免互相累加失败次数 / 互相解除封禁
    return f"{namespace}:{ip}" if namespace else ip


def _guard_login(request: Request, namespace: str = ""):
    key = _client_key(request, namespace)
    moment = time.monotonic()
    with _LOGIN_LOCK:
        st = _LOGIN_STATE.get(key)
        if not st:
            return
        if st.get("until", 0) > moment:
            wait = int(st["until"] - moment) // 60 + 1
            raise HTTPException(429, f"尝试次数过多，请 {wait} 分钟后再试")
        if moment - st.get("first", moment) > _FAIL_WINDOW:
            _LOGIN_STATE.pop(key, None)


def _note_login_fail(request: Request, namespace: str = ""):
    key = _client_key(request, namespace)
    moment = time.monotonic()
    with _LOGIN_LOCK:
        st = _LOGIN_STATE.setdefault(key, {"count": 0, "first": moment, "until": 0.0})
        st["count"] += 1
        if st["count"] >= _FAIL_LIMIT:
            st.update(count=0, first=moment, until=moment + _LOCK_SECONDS)


def _clear_login_fail(request: Request, namespace: str = ""):
    with _LOGIN_LOCK:
        _LOGIN_STATE.pop(_client_key(request, namespace), None)


def _set_session_cookie(response: Response, request: Request, token: str):
    forwarded = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    # 本地 http 部署不能强制 Secure（浏览器会拒绝保存 cookie），HTTPS/反代时启用
    secure = request.url.scheme == "https" or forwarded == "https"
    response.set_cookie(
        SESSION_COOKIE, token, httponly=True, samesite="lax",
        secure=secure, max_age=SESSION_TTL_DAYS * 86400,
    )


def _get_setting(key):
    conn = connect()
    try:
        row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return row["value"] if row else None
    finally:
        conn.close()


def _set_setting(key, value):
    conn = connect()
    try:
        conn.execute("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)", (key, value))
        conn.commit()
    finally:
        conn.close()


def _hash(password: str, salt: str | None = None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 200_000)
    return salt, digest.hex()


def _verify(password: str, stored: str):
    if ":" not in stored:
        return False
    salt, expected = stored.split(":", 1)
    _, actual = _hash(password, salt)
    return hmac.compare_digest(actual, expected)


def _add_session() -> str:
    token = secrets.token_urlsafe(32)
    expires = (datetime.now() + timedelta(days=SESSION_TTL_DAYS)).isoformat(timespec="seconds")
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO sessions (token,created_at,expires_at) VALUES (?,?,?)",
            (token, now(), expires),
        )
        conn.commit()
    finally:
        conn.close()
    return token


def _session_valid(token: str | None) -> bool:
    if not token:
        return False
    conn = connect()
    try:
        row = conn.execute("SELECT expires_at FROM sessions WHERE token=?", (token,)).fetchone()
        if not row:
            return False
        if row["expires_at"] <= now():
            conn.execute("DELETE FROM sessions WHERE token=?", (token,))
            conn.commit()
            return False
        return True
    finally:
        conn.close()


def _host_of(raw: str) -> str:
    """从 `http://host:port` 或 `host:port` 取出主机名（忽略端口、小写化）。"""
    try:
        text = raw.strip()
        parsed = urlsplit(text if "://" in text else "//" + text)
        return (parsed.hostname or "").lower()
    except ValueError:
        return ""


def _request_hosts(request: Request) -> set[str]:
    names = set()
    for header in ("host", "x-forwarded-host"):
        for part in (request.headers.get(header) or "").split(","):
            host = _host_of(part)
            if host:
                names.add(host)
    return names


# 反向代理未透传 X-Forwarded-Host 时，可用逗号分隔的主机名显式放行
_TRUSTED_ORIGINS = {
    _host_of(h) for h in os.environ.get("WORKBENCH_TRUSTED_ORIGINS", "").split(",") if h.strip()
}


def client_identity(request: Request) -> str | None:
    """校验 Agent 的 clientId/clientSecret 对，成功返回 clientId。

    只认显式请求头：X-Client-Id + X-Client-Secret，或等价的 Basic Auth
    (clientId:clientSecret)。浏览器不会自动携带这些头，因此不存在 CSRF 面，
    也不需要 cookie 会话；secret 只以 PBKDF2 哈希落库（同主口令口径）。
    """
    cid = (request.headers.get("x-client-id") or "").strip()
    secret = request.headers.get("x-client-secret") or ""
    if not (cid and secret):
        raw = request.headers.get("authorization") or ""
        if raw.lower().startswith("basic "):
            try:
                decoded = base64.b64decode(raw[6:].strip(), validate=True).decode("utf-8")
                cid, secret = decoded.split(":", 1)
            except (ValueError, UnicodeDecodeError, binascii.Error):
                return None
    if not (cid and secret):
        return None
    conn = connect()
    try:
        row = conn.execute(
            "SELECT client_id, secret_hash, last_used_at FROM agent_clients WHERE client_id=?", (cid,)
        ).fetchone()
        if not row or not _verify(secret, row["secret_hash"]):
            return None
        # last_used_at 只做展示，60 秒节流避免每次请求都写库
        stale_before = (datetime.now() - timedelta(seconds=60)).isoformat(timespec="seconds")
        if (row["last_used_at"] or "") < stale_before:
            conn.execute("UPDATE agent_clients SET last_used_at=? WHERE client_id=?", (now(), cid))
            conn.commit()
        return cid
    finally:
        conn.close()


def _check_same_origin(request: Request):
    """SameSite=Lax 不覆盖「同站跨源」（本机其它端口 / 子域 / DNS rebinding），
    写请求再校验来源，作为 CSRF 的第二道防线。cookie 会话专用。"""
    if request.method in ("GET", "HEAD", "OPTIONS"):
        return
    origin = request.headers.get("origin")
    if origin and origin.lower() != "null":
        allowed = _request_hosts(request)
        origin_host = _host_of(origin)
        loopback = {"localhost", "127.0.0.1", "::1"}
        # 本地开发常见：Vite(5173) → 后端(8000) 端口不同，且 localhost/127.0.0.1 会被混用。
        # 只比较主机名（同站即放行端口差异），跨站域名依然拒绝。
        same_site = bool(origin_host) and (
            origin_host in allowed
            or origin_host in _TRUSTED_ORIGINS
            or (origin_host in loopback and bool(allowed & loopback))
        )
        if not same_site:
            raise HTTPException(403, "跨站请求被拒绝")
    elif origin == "null":
        raise HTTPException(403, "无法验证请求来源")
    if request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(403, "跨站请求被拒绝")


def session_valid(request: Request) -> bool:
    """供中间件判断浏览器登录态；与 require_auth 的 cookie 分支同一口径。"""
    return _session_valid(request.cookies.get(SESSION_COOKIE))


def require_agent(request: Request):
    """Agent 接口专用：只接受 clientId/clientSecret 对，不接受浏览器会话。"""
    # middleware 已校验过同一对凭据时复用结果，避免重复 PBKDF2 计算
    if getattr(request.state, "agent_client", ""):
        return True
    if not client_identity(request):
        raise HTTPException(401, "缺少或无效的 clientId/clientSecret")
    return True


def require_session(request: Request):
    """只接受浏览器 cookie 会话：签发 / 吊销 Agent 凭据时不能靠凭据自我授权。"""
    if not _session_valid(request.cookies.get(SESSION_COOKIE)):
        raise HTTPException(401, "未登录")
    _check_same_origin(request)
    return True


def require_auth(request: Request):
    """页面接口：cookie 会话（含写请求同源校验），或已签发的 Agent 凭据。"""
    if not _session_valid(request.cookies.get(SESSION_COOKIE)):
        # 非浏览器调用方没有 cookie，浏览器也不会自动带 client 头，跳过 CSRF 校验
        if client_identity(request):
            return True
        raise HTTPException(401, "未登录")
    _check_same_origin(request)
    return True


class PasswordIn(BaseModel):
    password: str


@router.get("/status")
def auth_status(request: Request):
    configured = bool(_get_setting("password_hash"))
    return {
        "configured": configured,
        "logged_in": _session_valid(request.cookies.get(SESSION_COOKIE)),
        "needs_setup": not configured,
    }


@router.post("/setup")
def setup(body: PasswordIn, request: Request, response: Response):
    # 首次部署前无口令窗口：同样纳入登录限流，防止公网暴露时被暴力抢占
    _guard_login(request)
    if _get_setting("password_hash"):
        raise HTTPException(400, "口令已设置，请不要重复初始化")
    if len(body.password) < 6:
        raise HTTPException(400, "口令至少 6 位")
    salt, digest = _hash(body.password)
    _set_setting("password_hash", f"{salt}:{digest}")
    token = _add_session()
    _set_session_cookie(response, request, token)
    _clear_login_fail(request)
    return {"ok": True}


@router.post("/login")
def login(body: PasswordIn, request: Request, response: Response):
    _guard_login(request)
    stored = _get_setting("password_hash")
    if not stored:
        raise HTTPException(400, "尚未设置口令")
    if not _verify(body.password, stored):
        _note_login_fail(request)
        raise HTTPException(401, "口令错误")
    _clear_login_fail(request)
    token = _add_session()
    _set_session_cookie(response, request, token)
    return {"ok": True}


@router.post("/logout")
def logout(request: Request, response: Response):
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        conn = connect()
        try:
            conn.execute("DELETE FROM sessions WHERE token=?", (token,))
            # 主会话登出时私档必须一起锁定，不能留下仍可解锁的孤儿凭证
            conn.execute("DELETE FROM vault_sessions WHERE session_token=?", (token,))
            conn.commit()
        finally:
            conn.close()
    response.delete_cookie(SESSION_COOKIE)
    response.delete_cookie(VAULT_COOKIE)
    return {"ok": True}


@router.get("/me")
def me(_=Depends(require_auth)):
    return {"ok": True}


def seed_initial_password():
    """启动时若尚未设置口令，且环境变量预置了初始口令，则先行落库。

    这样公网首次部署时无需经过无保护的 /setup 窗口——口令在服务监听前就已锁定。
    """
    raw = os.environ.get("WORKBENCH_INITIAL_PASSWORD", "")
    if not raw:
        return
    if _get_setting("password_hash"):
        return
    if len(raw) < 6:
        # 静默忽略过短口令，交由 /setup 按正常流程处理，避免启动崩溃
        return
    salt, digest = _hash(raw)
    _set_setting("password_hash", f"{salt}:{digest}")


def seed_agent_client():
    """可选：用环境变量预置一对 Agent 凭据，方便无界面部署 / 首次联调。

    只在同 clientId 不存在时插入；页面「管理」里签发的凭据始终优先，重启不会被覆盖。
    """
    cid = os.environ.get("WORKBENCH_AGENT_CLIENT_ID", "").strip()
    secret = os.environ.get("WORKBENCH_AGENT_CLIENT_SECRET", "")
    if not cid or len(secret) < 16:
        return
    conn = connect()
    try:
        if conn.execute("SELECT 1 FROM agent_clients WHERE client_id=?", (cid,)).fetchone():
            return
        salt, digest = _hash(secret)
        conn.execute(
            "INSERT INTO agent_clients (id,name,client_id,secret_hash,created_at,last_used_at) "
            "VALUES (?,?,?,?,?,?)",
            (uuid.uuid4().hex, "环境变量预置", cid, f"{salt}:{digest}", now(), ""),
        )
        conn.commit()
    finally:
        conn.close()
