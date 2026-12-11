"""Agent 接入层：clientId/clientSecret 凭据管理 + 接口通道的基础设施。

设计要点：
- 凭据由「工作台管理」在已登录的浏览器会话里签发，secret 只存 PBKDF2 哈希，明文仅返回一次；
- /api/agent/v1 由 middleware 统一做 fail-closed 鉴权、限流、审计与错误包装，
  新增路由即使忘记挂依赖也不会变成免登录接口；
- 写请求支持 Idempotency-Key，避免 agent 重试造成重复待办 / 重复周报。
"""
import json
import os
import re
import secrets
import threading
import time
import uuid
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from starlette.concurrency import run_in_threadpool

from .auth import _hash, client_identity, require_session, session_valid
from .db import connect, now

AGENT_API_PREFIX = "/api/agent/v1"
router = APIRouter(prefix="/api/agent", tags=["agent"])

_CID_RE = re.compile(r"^[A-Za-z0-9_-]{4,64}$")
_PUBLIC_FIELDS = "id, name, client_id, created_at, last_used_at"
_ERROR_CODES = {
    400: "invalid_argument", 401: "unauthorized", 403: "forbidden",
    404: "not_found", 409: "conflict", 422: "invalid_argument",
    429: "rate_limited", 500: "internal_error",
}
_WRITE_METHODS = ("POST", "PUT", "PATCH", "DELETE")


# ---------------- 凭据管理（仅浏览器会话可操作） ----------------
@router.get("/clients")
def list_clients(_=Depends(require_session)):
    """列表绝不下发 secret_hash；secret 明文只在签发时返回一次。"""
    conn = connect()
    try:
        rows = conn.execute(
            f"SELECT {_PUBLIC_FIELDS} FROM agent_clients ORDER BY created_at DESC, rowid DESC"
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


@router.post("/clients")
def create_client(payload: dict, _=Depends(require_session)):
    """签发一对凭据：可自定义 clientId / clientSecret，留空则生成高强度随机值。"""
    name = str(payload.get("name") or "").strip()[:60] or "未命名"
    cid = str(payload.get("client_id") or "").strip() or "wb_" + secrets.token_hex(8)
    secret = str(payload.get("client_secret") or "") or secrets.token_urlsafe(32)
    if not _CID_RE.fullmatch(cid):
        raise HTTPException(400, "clientId 只支持 4–64 位字母、数字、_ 或 -")
    if len(secret) < 16:
        raise HTTPException(400, "clientSecret 至少 16 位")
    salt, digest = _hash(secret)
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO agent_clients (id,name,client_id,secret_hash,created_at,last_used_at) "
            "VALUES (?,?,?,?,?,?)",
            (uuid.uuid4().hex, name, cid, f"{salt}:{digest}", now(), ""),
        )
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "client": {
        "name": name, "client_id": cid, "client_secret": secret, "created_at": now(),
    }}


@router.delete("/clients/{item_id}")
def delete_client(item_id: str, _=Depends(require_session)):
    conn = connect()
    try:
        cur = conn.execute("DELETE FROM agent_clients WHERE id=?", (item_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "凭据不存在")
        conn.commit()
        return {"ok": True}
    finally:
        conn.close()


# ---------------- 统一响应与错误 ----------------
def ok(data):
    return {"data": data}


def _error_payload(status: int, message) -> dict:
    return {"data": None, "error": {
        "code": _ERROR_CODES.get(status, "internal_error"), "message": str(message),
    }}


def _error_response(status: int, message, rid: str = "") -> JSONResponse:
    return JSONResponse(
        _error_payload(status, message), status_code=status,
        headers={"X-Request-Id": rid} if rid else None,
    )


def _detail(raw: bytes):
    try:
        parsed = json.loads(raw)
        value = parsed.get("detail", "请求失败") if isinstance(parsed, dict) else "请求失败"
    except (ValueError, TypeError):
        value = "请求失败"
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


# ---------------- 限流 / 审计 / 幂等 ----------------
def _env_int(name: str, default: int) -> int:
    try:
        return max(1, int(os.environ.get(name, "").strip() or default))
    except ValueError:
        return default


_RPM = _env_int("WORKBENCH_AGENT_RPM", 120)
_RATE_STATE: dict[str, list[float]] = {}
_RATE_LOCK = threading.Lock()
_AUDIT_COUNT = 0


def _rate_limited(cid: str) -> bool:
    moment = time.monotonic()
    with _RATE_LOCK:
        hits = [t for t in _RATE_STATE.get(cid, []) if moment - t < 60]
        if len(hits) >= _RPM:
            _RATE_STATE[cid] = hits
            return True
        hits.append(moment)
        _RATE_STATE[cid] = hits
        return False


def _audit(cid: str, request: Request, status: int, elapsed_ms: int, idem: str):
    """审计失败绝不影响业务响应；顺带低频清理 30 天前的历史，避免表无限增长。"""
    global _AUDIT_COUNT
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO agent_requests (id,client_id,method,path,status,duration_ms,idempotency_key,created_at) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (uuid.uuid4().hex, cid, request.method, request.url.path, status,
             elapsed_ms, idem, now()),
        )
        _AUDIT_COUNT += 1
        if _AUDIT_COUNT % 50 == 0:
            cutoff = (datetime.now() - timedelta(days=30)).isoformat(timespec="seconds")
            conn.execute("DELETE FROM agent_requests WHERE created_at<?", (cutoff,))
            conn.execute("DELETE FROM agent_idempotency WHERE created_at<?", (cutoff,))
        conn.commit()
    except Exception:
        pass
    finally:
        conn.close()


def _idempotency_scope(request: Request) -> str:
    key = (request.headers.get("idempotency-key") or "").strip()[:128]
    if not key or request.method not in _WRITE_METHODS:
        return ""
    return "|".join((getattr(request.state, "agent_client", ""), request.method,
                     request.url.path, key))


def _idem_get(scope: str):
    conn = connect()
    try:
        row = conn.execute(
            "SELECT status, body FROM agent_idempotency WHERE scope_key=?", (scope,)
        ).fetchone()
        if not row:
            return None
        try:
            return {"status": row["status"], "body": json.loads(row["body"])}
        except (ValueError, TypeError):
            return None
    finally:
        conn.close()


def _idem_put(scope: str, status: int, body):
    conn = connect()
    try:
        # 单 worker 部署；并发重复提交时后者被忽略，返回先落库的响应
        conn.execute(
            "INSERT OR IGNORE INTO agent_idempotency (scope_key,status,body,created_at) VALUES (?,?,?,?)",
            (scope, status, json.dumps(body, ensure_ascii=False), now()),
        )
        conn.commit()
    finally:
        conn.close()


class AgentRoute(APIRoute):
    """写请求幂等：命中缓存直接回放首次响应，不再执行业务逻辑。"""

    def get_route_handler(self):
        original = super().get_route_handler()

        async def handler(request: Request):
            scope = _idempotency_scope(request)
            if scope:
                cached = await run_in_threadpool(_idem_get, scope)
                if cached:
                    return JSONResponse(
                        cached["body"], status_code=cached["status"],
                        headers={"X-Request-Id": getattr(request.state, "request_id", "")},
                    )
            response = await original(request)
            if scope and 200 <= response.status_code < 300:
                try:
                    body = json.loads(response.body)
                except (ValueError, TypeError):
                    body = {}
                await run_in_threadpool(_idem_put, scope, response.status_code, body)
            return response

        return handler


# ---------------- fail-closed 通道 ----------------
def install(app: FastAPI):
    @app.middleware("http")
    async def agent_guard(request: Request, call_next):
        path = request.url.path
        # FastAPI 自动生成的接口文档默认公开，会泄露 agent 契约；登录后才能看
        if path in ("/docs", "/redoc", "/openapi.json"):
            if not session_valid(request) and not await run_in_threadpool(client_identity, request):
                return JSONResponse({"detail": "请先登录工作台"}, status_code=401)
            return await call_next(request)
        if not (path == AGENT_API_PREFIX or path.startswith(AGENT_API_PREFIX + "/")):
            return await call_next(request)
        rid = uuid.uuid4().hex[:16]
        started = time.monotonic()
        # 前缀内一律先验凭据：路由不存在、忘记挂依赖也不会漏出未鉴权响应
        cid = await run_in_threadpool(client_identity, request)
        if not cid:
            _audit("-", request, 401, int((time.monotonic() - started) * 1000), "")
            return _error_response(401, "缺少或无效的 clientId/clientSecret", rid)
        if _rate_limited(cid):
            _audit(cid, request, 429, int((time.monotonic() - started) * 1000), "")
            return _error_response(429, "调用过于频繁，请稍后重试", rid)
        request.state.agent_client = cid
        request.state.request_id = rid
        response = await call_next(request)
        raw = b"".join([chunk async for chunk in response.body_iterator])
        headers = {k: v for k, v in response.headers.items() if k.lower() != "content-length"}
        headers["X-Request-Id"] = rid
        if response.status_code >= 400:
            raw = json.dumps(
                _error_payload(response.status_code, _detail(raw)), ensure_ascii=False
            ).encode("utf-8")
            headers["content-type"] = "application/json"
        _audit(cid, request, response.status_code,
               int((time.monotonic() - started) * 1000), _idempotency_scope(request))
        return Response(content=raw, status_code=response.status_code, headers=headers)
