# daily-tools-web

个人工作台。待办、灵感、任务、服务器、部署记录、站点簿、资料库、脑图等放在一个页面里，数据存本地 SQLite，访问需要口令。

## 技术栈

- 后端：Python 3.11+ / FastAPI / SQLite / uvicorn
- 前端：React 18 / TypeScript / Vite 6 / MindElixir
- 部署：Docker Compose，前后端同源，由后端托管 `web/dist`

## 本地开发

```bash
./local.sh          # API :8000 + Vite :5173
./local.sh api      # 只启后端
./local.sh web      # 只启前端
```

打开 `http://127.0.0.1:5173`，首次访问设置一个至少 6 位的口令。需要装好 `uv` 和 Node.js，Vite 已把 `/api` 代理到 `127.0.0.1:8000`。

只跑构建产物时，先 `cd web && npm ci && npm run build`，再在根目录执行 `uv run --extra pdf uvicorn app.main:app --port 8000`，访问 `http://127.0.0.1:8000`。

## Docker 部署

```bash
./start.sh up        # 构建并启动，http://localhost:18089
./start.sh restart   # 改代码后重建（会先备份数据）
./start.sh down
./start.sh status
./start.sh logs
```

数据卷是 `./data`，容器里跑单进程 uvicorn。镜像装了 pango/cairo 和中文字体，用于部署记录的 PDF 导出；本地缺这些库时，点 PDF 会打开浏览器打印窗口，选「另存为 PDF」即可。

## 页面

共 11 个：总览、服务器、待办、灵感、随记、任务、部署记录、脑图、私档、日报、站点簿。随记下有未整理、已整理、资料库、工作资料库四个子标签，私档用独立存储目录。资料库支持分组拖拽排序、批量改组、当前页预览；未整理 / 已整理随记可按当前筛选结果或单条导出 MD / PDF（PDF 缺渲染组件时走浏览器打印）；脑图可导出 MD/PNG/SVG；部署记录可导出 MD/PDF 并支持 Markdown / PDF 版式预览。站点簿按个人 / 工作与自定义标签整理常用入口，远程链接点击卡片在新标签页打开；本地静态地址（HTML 文件或目录）不在站内预览，卡片提供「复制地址」按钮，由你手动打开。账号密码加密存储、按需查看。tab 的名称、显示与拖动排序统一在「工具管理」中维护。

## 数据与备份

`data/` 下有 `work.db`、`uploads/`、`vault/`、`backups/`、`secret.key`（服务器与站点密码的加密密钥）。该目录已写进 `.gitignore`，不要提交。

```bash
./start.sh backup
./start.sh backups
./start.sh restore data/backups/backup-xxxx.zip
```

恢复会覆盖当前数据，执行前会自动生成一份完整快照，完成后需要 `./start.sh restart`。

## 环境变量

- `DATA_DIR`：数据目录，默认 `./data`。
- `WORKBENCH_TRUSTED_ORIGINS`：反向代理场景额外放行的主机名，逗号分隔。
- `WORKBENCH_HOST_ROOT` / `WORKBENCH_CONTAINER_ROOT`：Docker 部署时站点簿「本地 HTML 路径」填的是**宿主机**绝对路径，容器内看不到。Compose 默认把 `${HOME}` 只读挂到容器 `/host-home`，服务端把 `WORKBENCH_HOST_ROOT` 前缀自动映射到 `WORKBENCH_CONTAINER_ROOT`。想缩小暴露范围，把 `docker-compose.yml` 里的 `${HOME}` 与两个变量一起改成同一个子目录，然后 `./start.sh up` 重建容器；本机运行不设置即可，直接用原路径。

站点簿的本地 HTML 路径支持绝对路径、`~` 开头，以及从浏览器地址栏复制的 `file://`、百分号编码中文、`#hash` / `?query` 形式（后两者会按 URL 语义剥掉）。

口令没有找回入口。忘记时停服，清掉 `work.db` 里 `settings` 表的 `password_hash` 和 `sessions` 表记录，重启后重新设置。
