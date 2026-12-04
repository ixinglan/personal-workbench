FROM node:22-alpine AS web-build
WORKDIR /web
# 使用阿里 npm 镜像，避免 registry.npmjs.org 拉取超时
RUN npm config set registry https://registry.npmmirror.com
COPY web/package.json web/package-lock.json* ./
RUN npm ci 2>/dev/null || npm install
COPY web/ ./
# 部署前缀：默认根路径；demo 部署由 compose build args 传 /workbench/
ARG VITE_APP_BASE=/
ENV VITE_APP_BASE=${VITE_APP_BASE}
RUN npm run build

# Python 依赖只在构建阶段解析：runtime 不带 uv 二进制与下载缓存（约省 42MB）
FROM python:3.12-slim AS py-build
RUN pip install --no-cache-dir uv
WORKDIR /app
COPY pyproject.toml uv.lock* ./
# --no-dev 不装本地测试组；.venv 由 runtime 单独 COPY，缓存目录不会进最终镜像
RUN uv sync --frozen --extra pdf --no-dev 2>/dev/null || uv sync --extra pdf --no-dev

# 字体单独取：PDF 导出 CSS 指定 'Noto Sans CJK SC'，
# 整包 fonts-noto-cjk 里 Serif 两枚共 53MB 用不上，只带走 Sans 常规/粗体
FROM python:3.12-slim AS fonts
RUN sed -i 's|http://deb.debian.org|https://mirrors.aliyun.com|g; s|http://security.debian.org|https://mirrors.aliyun.com|g' /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null || true
RUN apt-get update && apt-get install -y --no-install-recommends fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

FROM python:3.12-slim AS runtime
ENV PYTHONUNBUFFERED=1 DATA_DIR=/app/data
# 切换 Debian 源到阿里云，避免 deb.debian.org 超时
RUN sed -i 's|http://deb.debian.org|https://mirrors.aliyun.com|g; s|http://security.debian.org|https://mirrors.aliyun.com|g' /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null || true
# Office 预览用 nogui 三件套：比 GUI 版少 GTK/Qt/X11 依赖（约省 60MB）
RUN apt-get update && apt-get install -y --no-install-recommends \
    fonts-dejavu-core libpango-1.0-0 libpangoft2-1.0-0 libcairo2 libgdk-pixbuf-2.0-0 fontconfig \
    libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui && \
    apt-get clean && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/*
COPY --from=fonts /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc
COPY --from=fonts /usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc /usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc
RUN fc-cache -f >/dev/null 2>&1 || true
WORKDIR /app
COPY --from=py-build /app/.venv /app/.venv
COPY app/ ./app/
COPY --from=web-build /web/dist/ ./web/dist/
RUN mkdir -p /app/data
EXPOSE 8000
CMD [".venv/bin/python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
