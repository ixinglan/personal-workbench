"""FastAPI 主入口。"""
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import (agent, agent_api, auth, background, backup, crud, demo, drafts, export,
               files, notebook, site_settings, vault, vault_credentials)
from .db import init_db
from .settings import WEB_DIST

# 同源部署（生产由本服务托管前端，开发走 Vite proxy），无需 CORS，
# 避免 allow_origins=* + credentials 组合带来的跨站凭证风险。
app = FastAPI(title="个人工具工作台", version="1.0.0")

# demo 部署才挂守卫：本地与正式部署不注册中间件，零额外开销
demo.install(app)
# Agent 通道：fail-closed 鉴权 + 限流 + 审计 + 统一错误包装
agent.install(app)

init_db()
# 预置初始口令（若设置了 WORKBENCH_INITIAL_PASSWORD）：在服务监听前锁定，消除首次部署的无口令窗口
auth.seed_initial_password()
auth.seed_agent_client()

app.include_router(agent.router)
app.include_router(agent_api.router)
app.include_router(auth.router)
# /api/settings 独立于 /api/data，先注册以免与 crud 的 /{table}/{item_id} 通配路由混淆
app.include_router(site_settings.router)
# /api/bg 独立于 /api/data，放在通配 CRUD 之前注册
app.include_router(background.router)
# 草稿转正 / 密码本都独立于 /api/data，同样先于通配 CRUD 注册
app.include_router(drafts.router)
app.include_router(vault_credentials.router)
# 笔记本目录 / 笔记 / 图片检索独立于 /api/data，同样先于通配 CRUD 注册
app.include_router(notebook.router)
app.include_router(crud.router)
app.include_router(files.router)
app.include_router(backup.router)
app.include_router(export.router)
app.include_router(vault.router)


@app.get("/api/health")
def health():
    return {"ok": True, "version": "1.0.0"}


# 站点图标在 dist 根目录，必须显式放行：否则会落进下面的 SPA fallback，
# 浏览器请求 /favicon.svg 拿到的却是 index.html。
_ICON_TYPES = {
    "favicon.svg": "image/svg+xml",
    "favicon-32.png": "image/png",
    "favicon.ico": "image/x-icon",
    "apple-touch-icon.png": "image/png",
}


def _serve_icon(name: str):
    path = WEB_DIST / name
    if not path.is_file():
        # 前端尚未构建时静默，避免 SPA fallback 把 HTML 当成图标返回
        return Response(status_code=204)
    return FileResponse(path, media_type=_ICON_TYPES[name],
                        headers={"Cache-Control": "public, max-age=86400"})


@app.get("/favicon.svg", include_in_schema=False)
def icon_svg():
    return _serve_icon("favicon.svg")


@app.get("/favicon-32.png", include_in_schema=False)
def icon_png():
    return _serve_icon("favicon-32.png")


@app.get("/favicon.ico", include_in_schema=False)
def icon_ico():
    return _serve_icon("favicon.ico")


@app.get("/apple-touch-icon.png", include_in_schema=False)
def icon_touch():
    return _serve_icon("apple-touch-icon.png")


@app.exception_handler(404)
async def not_found(request, exc):
    if request.url.path.startswith("/api/"):
        # 业务端点主动抛的 404 带具体原因（如「本地 HTML 文件不存在」），必须保留，
        # 否则统一显示「接口不存在」会让用户无法判断是路径写错还是接口真的不存在。
        detail = getattr(exc, "detail", None)
        if isinstance(detail, str) and detail and detail != "Not Found":
            return JSONResponse({"detail": detail}, status_code=404)
        return JSONResponse({"detail": "接口不存在"}, status_code=404)
    if WEB_DIST.exists() and (WEB_DIST / "index.html").exists():
        return FileResponse(WEB_DIST / "index.html")
    return JSONResponse({"detail": "前端未构建"}, status_code=404)


# 静态资源挂载必须最后，且仅挂 assets 目录，避免吞掉 /api 路由
if (WEB_DIST / "assets").exists():
    app.mount("/assets", StaticFiles(directory=WEB_DIST / "assets"), name="assets")


@app.get("/")
def index():
    if (WEB_DIST / "index.html").exists():
        return FileResponse(WEB_DIST / "index.html")
    return JSONResponse({"message": "前端尚未构建，开发模式请访问 Vite 端口"})
