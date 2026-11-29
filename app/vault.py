"""私档独立口令与解锁凭证。

与工作台主口令完全分离：口令哈希复用 auth 的 PBKDF2，凭证是单独一枚 HttpOnly
cookie + 独立的 vault_sessions 表，绝不复用 sessions 表（否则会被当成全局登录凭证）。

解锁状态是浏览器级（一处解锁处处解锁），空闲 5 分钟或手动锁定后失效。
守卫只挂在 library_type='vault' 的资源上，其它工具与接口完全不受影响。
"""
import secrets
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel

from .auth import (
    SESSION_COOKIE, VAULT_COOKIE, _clear_login_fail, _get_setting, _guard_login,
    _hash, _note_login_fail, _set_setting, _verify, require_auth,
)
from .db import connect, now

router = APIRouter(prefix="/api/auth/vault", tags=["vault"])

PWD_KEY = "vault_password_hash"
IDLE_SECONDS = 5 * 60
# 活跃时间节流：预览一张图就会发一次请求，读多写少避免 SQLite 无谓写锁
_TOUCH_THROTTLE = 30
_NAMESPACE = "vault"


def _configured() -> bool:
    return bool(_get_setting(PWD_KEY))


def _validate_new_password(password: str):
    if len(password) < 6:
        raise HTTPException(400, "口令至少 6 位")
    main = _get_setting("password_hash")
    if main and _verify(password, main):
        raise HTTPException(400, "私档口令不能与工作台口令相同")


def _secure(request: Request) -> bool:
    forwarded = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    return request.url.scheme == "https" or forwarded == "https"


def _set_unlock_cookie(response: Response, request: Request, token: str):
    # cookie 本身寿命长一些，真正的有效期由服务端 last_active_at 的空闲判定决定
    response.set_cookie(
        VAULT_COOKIE, token, httponly=True, samesite="lax",
        secure=_secure(request), max_age=30 * 86400,
    )


def _grant(request: Request, response: Response):
    token = secrets.token_urlsafe(32)
    session = request.cookies.get(SESSION_COOKIE) or ""
    conn = connect()
    try:
        # 同一主会话只保留一条解锁记录：新标签解锁会覆盖旧凭证，全浏览器一致
        conn.execute("DELETE FROM vault_sessions WHERE session_token=?", (session,))
        conn.execute(
            "INSERT INTO vault_sessions (token,session_token,created_at,last_active_at) VALUES (?,?,?,?)",
            (token, session, now(), now()),
        )
        conn.commit()
    finally:
        conn.close()
    _set_unlock_cookie(response, request, token)


def _revoke(request: Request, response: Response):
    token = request.cookies.get(VAULT_COOKIE)
    if token:
        conn = connect()
        try:
            conn.execute("DELETE FROM vault_sessions WHERE token=?", (token,))
            conn.commit()
        finally:
            conn.close()
    response.delete_cookie(VAULT_COOKIE)


def is_unlocked(request: Request, touch: bool = False) -> bool:
    """是否已解锁（不抛异常，供状态查询 / 通用列表过滤使用）。

    只有 touch=True（真正访问私档资源）才滑动续期；总览、状态等查询不算活跃，
    否则用户停在别的工具页也会把私档一直续着，空闲锁定形同虚设。
    """
    token = request.cookies.get(VAULT_COOKIE)
    session = request.cookies.get(SESSION_COOKIE)
    if not token or not session:
        return False
    conn = connect()
    try:
        row = conn.execute(
            "SELECT session_token, last_active_at FROM vault_sessions WHERE token=?", (token,)
        ).fetchone()
        if not row or row["session_token"] != session:
            return False
        try:
            idle = (datetime.now() - datetime.fromisoformat(row["last_active_at"])).total_seconds()
        except (TypeError, ValueError):
            idle = IDLE_SECONDS + 1
        if idle > IDLE_SECONDS:
            conn.execute("DELETE FROM vault_sessions WHERE token=?", (token,))
            conn.commit()
            return False
        if touch and idle > _TOUCH_THROTTLE:
            conn.execute("UPDATE vault_sessions SET last_active_at=? WHERE token=?", (now(), token))
            conn.commit()
        return True
    finally:
        conn.close()


def require_unlock(request: Request):
    """确认目标属于私档后调用：校验并把活跃时间滑动续期。"""
    if not is_unlocked(request, touch=True):
        raise HTTPException(423, "私档已锁定，请重新输入口令")


class PasswordIn(BaseModel):
    password: str


class ChangeIn(BaseModel):
    current_password: str
    new_password: str


@router.get("/status")
def vault_status(request: Request, _=Depends(require_auth)):
    return {
        "configured": _configured(),
        "unlocked": is_unlocked(request),
        "idle_seconds": IDLE_SECONDS,
    }


@router.post("/setup")
def vault_setup(body: PasswordIn, request: Request, response: Response, _=Depends(require_auth)):
    _guard_login(request, _NAMESPACE)
    if _configured():
        raise HTTPException(400, "私档口令已设置")
    _validate_new_password(body.password)
    salt, digest = _hash(body.password)
    _set_setting(PWD_KEY, f"{salt}:{digest}")
    _grant(request, response)
    _clear_login_fail(request, _NAMESPACE)
    return {"ok": True, "unlocked": True}


@router.post("/unlock")
def vault_unlock(body: PasswordIn, request: Request, response: Response, _=Depends(require_auth)):
    _guard_login(request, _NAMESPACE)
    stored = _get_setting(PWD_KEY)
    if not stored:
        raise HTTPException(400, "尚未设置私档口令")
    if not _verify(body.password, stored):
        _note_login_fail(request, _NAMESPACE)
        raise HTTPException(401, "口令错误")
    _clear_login_fail(request, _NAMESPACE)
    _grant(request, response)
    return {"ok": True, "unlocked": True}


@router.post("/lock")
def vault_lock(request: Request, response: Response, _=Depends(require_auth)):
    _revoke(request, response)
    return {"ok": True, "unlocked": False}


@router.post("/change")
def vault_change(body: ChangeIn, request: Request, _=Depends(require_auth)):
    require_unlock(request)
    _guard_login(request, _NAMESPACE)
    stored = _get_setting(PWD_KEY)
    if not stored or not _verify(body.current_password, stored):
        _note_login_fail(request, _NAMESPACE)
        raise HTTPException(401, "当前口令不正确")
    _validate_new_password(body.new_password)
    salt, digest = _hash(body.new_password)
    _set_setting(PWD_KEY, f"{salt}:{digest}")
    _clear_login_fail(request, _NAMESPACE)
    return {"ok": True}


@router.post("/reset")
def vault_reset(body: PasswordIn, request: Request, response: Response, _=Depends(require_auth)):
    """忘记私档口令：用工作台主口令重置，立即锁定；只删口令，不删任何文件。"""
    _guard_login(request, _NAMESPACE)
    main = _get_setting("password_hash")
    if not main or not _verify(body.password, main):
        _note_login_fail(request, _NAMESPACE)
        raise HTTPException(401, "工作台口令不正确")
    conn = connect()
    try:
        conn.execute("DELETE FROM settings WHERE key=?", (PWD_KEY,))
        conn.commit()
    finally:
        conn.close()
    _clear_login_fail(request, _NAMESPACE)
    _revoke(request, response)
    return {"ok": True, "unlocked": False, "needs_setup": True}
