"""口令鉴权：首次设置口令、登录、会话 cookie（会话落 SQLite，重启不失效）。"""
import hashlib
import hmac
import secrets
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel

from .db import connect, now

router = APIRouter(prefix="/api/auth", tags=["auth"])
SESSION_COOKIE = "workbench_session"
SESSION_TTL_DAYS = 30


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


def require_auth(request: Request):
    if not _session_valid(request.cookies.get(SESSION_COOKIE)):
        raise HTTPException(401, "未登录")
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
def setup(body: PasswordIn, response: Response):
    if _get_setting("password_hash"):
        raise HTTPException(400, "口令已设置，请不要重复初始化")
    if len(body.password) < 6:
        raise HTTPException(400, "口令至少 6 位")
    salt, digest = _hash(body.password)
    _set_setting("password_hash", f"{salt}:{digest}")
    token = _add_session()
    response.set_cookie(SESSION_COOKIE, token, httponly=True, samesite="lax", max_age=30 * 86400)
    return {"ok": True}


@router.post("/login")
def login(body: PasswordIn, response: Response):
    stored = _get_setting("password_hash")
    if not stored:
        raise HTTPException(400, "尚未设置口令")
    if not _verify(body.password, stored):
        raise HTTPException(401, "口令错误")
    token = _add_session()
    response.set_cookie(SESSION_COOKIE, token, httponly=True, samesite="lax", max_age=30 * 86400)
    return {"ok": True}


@router.post("/logout")
def logout(request: Request, response: Response):
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        conn = connect()
        try:
            conn.execute("DELETE FROM sessions WHERE token=?", (token,))
            conn.commit()
        finally:
            conn.close()
    response.delete_cookie(SESSION_COOKIE)
    return {"ok": True}


@router.get("/me")
def me(_=Depends(require_auth)):
    return {"ok": True}
