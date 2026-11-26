FROM node:22-alpine AS web-build
WORKDIR /web
# 使用阿里 npm 镜像，避免 registry.npmjs.org 拉取超时
RUN npm config set registry https://registry.npmmirror.com
COPY web/package.json web/package-lock.json* ./
RUN npm ci 2>/dev/null || npm install
COPY web/ ./
RUN npm run build

FROM python:3.12-slim AS runtime
ENV PYTHONUNBUFFERED=1 DATA_DIR=/app/data
# 切换 Debian 源到阿里云，避免 deb.debian.org 超时
RUN sed -i 's|http://deb.debian.org|https://mirrors.aliyun.com|g; s|http://security.debian.org|https://mirrors.aliyun.com|g' /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null || true
RUN apt-get update && apt-get install -y --no-install-recommends \
    fonts-noto-cjk libpango-1.0-0 libpangoft2-1.0-0 libcairo2 libgdk-pixbuf-2.0-0 && \
    rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir uv
WORKDIR /app
COPY pyproject.toml uv.lock* ./
# pdf extra 提供 weasyprint，配合系统层 pango/cairo/字体实现部署记录 PDF 导出
RUN uv sync --frozen --extra pdf 2>/dev/null || uv sync --extra pdf
COPY app/ ./app/
COPY --from=web-build /web/dist/ ./web/dist/
RUN mkdir -p /app/data
EXPOSE 8000
CMD [".venv/bin/python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
