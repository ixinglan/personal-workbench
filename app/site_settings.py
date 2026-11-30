"""站点展示设置：总览页座右铭。

settings 表同时存放口令哈希，绝不进入通用 CRUD 白名单；这里用独立路由只暴露
`motto` 这一个 key，避免通用读写泄露或覆盖凭证。
"""
import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from .auth import _get_setting, _set_setting, require_auth

router = APIRouter(prefix="/api/settings", tags=["settings"])

MOTTO_KEY = "motto"
_MAX_LINES = 6
_MAX_CHARS = 240
# 允许换行，其余控制字符一律拒绝
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


class MottoIn(BaseModel):
    value: str = ""


def _clean(value: str) -> str:
    text = value.replace("\r\n", "\n").replace("\r", "\n").replace("\t", " ")
    if _CONTROL.search(text):
        raise HTTPException(400, "座右铭包含不可见控制字符")
    lines = [line.strip() for line in text.split("\n") if line.strip()]
    if len(lines) > _MAX_LINES:
        raise HTTPException(400, f"座右铭最多 {_MAX_LINES} 句")
    text = "\n".join(lines)
    if len(text) > _MAX_CHARS:
        raise HTTPException(400, f"座右铭总长度最多 {_MAX_CHARS} 字")
    return text


@router.get("/motto")
def get_motto(_=Depends(require_auth)):
    """总览与「管理」弹窗共用；未设置时返回空串由前端显示引导语。"""
    return {"value": _get_setting(MOTTO_KEY) or ""}


@router.put("/motto")
def save_motto(body: MottoIn, _=Depends(require_auth)):
    value = _clean(body.value)
    _set_setting(MOTTO_KEY, value)
    return {"value": value}
