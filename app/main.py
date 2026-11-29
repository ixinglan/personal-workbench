"""FastAPI 主入口。"""
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import auth, backup, crud, export, files, site_files
from .db import init_db
from .settings import WEB_DIST

# 同源部署（生产由本服务托管前端，开发走 Vite proxy），无需 CORS，
# 避免 allow_origins=* + credentials 组合带来的跨站凭证风险。
app = FastAPI(title="个人工具工作台", version="1.0.0")

init_db()
# 预置初始口令（若设置了 WORKBENCH_INITIAL_PASSWORD）：在服务监听前锁定，消除首次部署的无口令窗口
auth.seed_initial_password()

app.include_router(auth.router)
app.include_router(crud.router)
app.include_router(files.router)
app.include_router(backup.router)
app.include_router(export.router)
app.include_router(site_files.router)


@app.get("/api/health")
def health():
    return {"ok": True, "version": "1.0.0"}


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
