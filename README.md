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

## 私档独立口令

私档（私人档案）使用独立于工作台的口令：首次进入时设置，之后锁定查看都需要输入。

- 解锁是浏览器级的：一处解锁，同一浏览器所有标签页都可查看；点「立即锁定」或空闲 5 分钟后自动锁定。切到其它工具不会自动锁定，其它工具在锁定时完全正常使用。
- 服务端按 `files.library_type` 判定归属，拦住私档的列表、预览、下载、改名、改组、删除与通用数据接口；其它工具导出时也不会内联私档图片。
- 口令至少 6 位且**不能与工作台口令相同**；连续输错 5 次临时锁定 5 分钟，计数与工作台口令互相独立。
- 忘记私档口令：在锁定页用工作台主口令重置，只清除口令并立即重新锁定，**不删除任何文件**；也可停服清掉 `work.db` 里 `settings` 表的 `vault_password_hash`。
- 安全边界：这是应用内访问闸门，不是文件加密。`data/vault/` 与备份包里的私档文件都是明文，能读取服务器文件的人不受此锁约束；备份保持全量打包，不受锁定状态影响。

## 环境变量

- `DATA_DIR`：数据目录，默认 `./data`。
- `WORKBENCH_TRUSTED_ORIGINS`：反向代理场景额外放行的主机名，逗号分隔。

站点簿的「本地静态地址」只做记录与复制，服务端不读取、不预览宿主机文件，因此无需额外挂载或路径映射。

口令没有找回入口。忘记时停服，清掉 `work.db` 里 `settings` 表的 `password_hash` 和 `sessions` 表记录，重启后重新设置。
