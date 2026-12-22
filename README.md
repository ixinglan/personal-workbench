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

数据卷是 `./data`，容器里跑单进程 uvicorn。镜像装了 pango/cairo 和精简后的中文无衬线字体，用于部署记录的 PDF 导出，并内置 LibreOffice headless（nogui 版 Writer/Calc/Impress）把 Word/Excel/PPT 转成 PDF 在线预览；本地开发未装 LibreOffice 时，Office 预览会提示缺少转换组件，其余功能不受影响。本地缺 PDF 渲染组件时，点 PDF 会打开浏览器打印窗口，选「另存为 PDF」即可。

## Demo 部署（服务器试用）

本地 `./local.sh` 和正式部署 `./start.sh up` **完全不受影响**：限制只在 `WORKBENCH_DEMO=1` 时启用，默认关闭，不注册任何中间件。demo 面向独立服务器；同一台机器已运行正式容器（`personal-workbench` 占用 18089）时不要执行 demo 命令，容器名与端口会冲突。

```bash
./start.sh demo          # 构建并启动（自动叠加 docker-compose.demo.yml）
./start.sh demo-reset    # 重建容器，演示数据回到初始空库
```

- 数据写在容器内的 **256MB tmpfs**，不落宿主 `./data`：写满即失败，不会吃服务器磁盘；本机数据也不会被上传或改动。
- 首次启动口令由 `DEMO_PASSWORD` 决定（默认 `demo-2026`），部署时建议改：`DEMO_PASSWORD='你的口令' ./start.sh demo`。
- 定时重置（crontab，每天 4 点）：

  ```bash
  0 4 * * * cd /绝对路径/daily-tools-web && ./start.sh demo-reset >> /tmp/demo-reset.log 2>&1
  ```

- 应用层守卫（`app/demo.py`）拦截 `/api/` 写请求和 CPU 密集接口，超额返回 429 并在界面提示「演示数据会定时重置」：

  | 限制 | 默认值 | 环境变量 |
  | --- | --- | --- |
  | 单文件大小 | 5MB | `WORKBENCH_DEMO_MAX_FILE_MB` |
  | 累计存储（含数据库与派生缓存） | 200MB | `WORKBENCH_DEMO_MAX_STORAGE_MB` |
  | 内容总条数 | 2000 | `WORKBENCH_DEMO_MAX_ROWS` |
  | 写请求 | 30 次/分钟/IP | `WORKBENCH_DEMO_WRITE_RPM` |
  | 上传 | 5 次/分钟/IP | `WORKBENCH_DEMO_UPLOAD_RPM` |
  | PDF 导出 / Office 转换 | 10 次/分钟/IP | `WORKBENCH_DEMO_CPU_RPM` |

  `PUT/PATCH/DELETE` 不受条数上限约束，用户始终可以删到限额以内；备份新建与备份恢复在 demo 下直接禁用（403）。上传限流与单文件上限同时覆盖 `/api/files/upload` 和笔记批量导入 `/api/notebook/import`（导入还在写库前按整批条数校验）；笔记本 PDF 导出与其它 PDF 接口共用 CPU 限流。Office 转换并发、排队时长与缓存份数也一并收紧。

- 公开 demo 的口令是共享的，所有访客共用一个会话：限流按来源 IP、配额按全库累计。请不要在演示环境录入真实口令或资料；私档与密码本同样会在定时重置时清空。反代场景见下节的真实 IP 处理。

### 子路径部署（`https://ixinglan.com/workbench`）

服务器用 Nginx 反代到子路径时，`./start.sh demo` 会自动以 `VITE_APP_BASE=/workbench/` 构建前端：JS/CSS/图标/接口请求全部带 `/workbench/` 前缀；Nginx 剥掉前缀后，后端看到的仍是根路径，后端路由不用改。

```nginx
location = /workbench { return 301 /workbench/; }
location /workbench/ {
    proxy_pass http://127.0.0.1:18089/;   # 末尾斜杠负责剥离前缀
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

- 前缀可用 `VITE_APP_BASE=/别的路径/ ./start.sh demo` 覆盖。不设该变量、或用 `./local.sh` / `./start.sh up` 时一律按根路径 `/` 构建与运行，本地开发完全不变。
- `docker-compose.demo.yml` 已开启 `WORKBENCH_DEMO_TRUST_PROXY=1`：守卫优先读 `X-Real-IP`（Nginx 用 `$remote_addr` 覆盖，客户端伪造不了）区分访客，避免所有人共用一个限流桶；直连容器、不经过自己反代时不要开这个开关。
- 正文里保存的图片引用始终是根路径 `/api/files/{id}/preview`（兼容历史数据），渲染时才补前缀，换部署路径不需要迁移数据。

## 页面

共 13 个：总览、服务器、待办、灵感、随记、任务、部署记录、脑图、私档、日报、站点簿、笔记本、番茄钟。随记下有未整理、已整理、资料库、工作资料库四个子标签，私档用独立存储目录。资料库支持分组拖拽排序、批量改组、当前页预览；未整理 / 已整理随记可按当前筛选结果或单条导出 MD / PDF（PDF 缺渲染组件时走浏览器打印）；脑图可导出 MD/PNG/SVG；部署记录可导出 MD/PDF 并支持 Markdown / PDF 版式预览。站点簿按个人 / 工作与自定义标签整理常用入口，远程链接点击卡片在新标签页打开；本地静态地址（HTML 文件或目录）不在站内预览，卡片提供「复制地址」按钮，由你手动打开。账号密码加密存储、按需查看。tab 的名称、显示与拖动排序统一在「工具管理」中维护。笔记本是目录 / 笔记列表 / 编辑区三栏：目录支持一级子目录与拖动排序，两栏宽度可拖动调节（双击复位）；笔记可按创建时间、更新时间、名称或自定义顺序排列；正文为 Markdown 源码 / 排版双模式，粘贴或拖入截图会自动上传到资料库并写入引用，也可按名称检索插入资料库、工作资料库已有图片（私档不可引用），编辑过程自动保存。目录折叠、筛选、排序、列宽、查看模式与上次选中的笔记都会记住。列表搜索由服务端检索标题与正文全文，返回命中片段、高亮与每篇命中数，可展开全局替换（限定在当前检索结果，需二次确认）；单篇笔记内另有查找栏，支持逐处跳转、替换当前与全部替换。编辑区右侧有按 # ~ ###### 层级生成的目录索引，独立成列不遮挡正文，支持层级折叠、点击跳转、跟随阅读位置高亮与宽度拖动（双击复位）；收起后正文占满，长标题单行省略并保留完整提示。

笔记本的目录切换与导入导出：点击目录默认打开该目录第一篇，重复点当前目录保留已打开的笔记，切到别的目录再回来才重新打开默认笔记。导入支持 `.md` / `.markdown`、工作台导出的 zip 或整个文件夹；选中具体目录时导入该目录，否则进「未分类」。CDN 等外链原样保留，本地图片与 PDF / Word / Excel / HTML / PPT 附件会上传到资料库「笔记资料」分组（没有时自动创建）并改成站内引用，其它类型只提示不入库；导出包里的 `manifest.json` 可还原目录、标题与时间戳。导出可选单篇、当前列表、当前目录（含子目录）或全部，格式为 Markdown / PDF：单篇无附件直接下载 `.md` / `.pdf`，批量或带附件时打包为一个 zip（笔记按原目录摆放，附件统一放 `assets/`，正文改用相对路径，PDF 包同时带 Markdown 原件）。本机缺 PDF 渲染组件时会自动打开浏览器打印窗口另存为 PDF。

目录栏与笔记列表栏可各自收起为 44px 图标条给正文腾空间：鼠标悬停图标条会临时飞出完整栏（移开自动收起、Esc 关闭、点 ⇥ 固定展开），图标按 → 键可用键盘飞出；⌘ / Ctrl + `\` 一键进入 / 退出专注模式（两栏同时收起）。折叠状态、列宽各自记住，拖过的列宽展开后原样恢复；窄屏（≤860px）三栏纵向堆叠时自动按展开布局显示。

## 番茄工作法

默认 25 分钟专注 / 5 分钟短休息，每 4 轮后长休息 15 分钟；时长、轮次、每日目标、自动开始下一段都可在「提醒设置」里改。表盘下方是本轮任务清单，可选一件事作为当前任务，每完成一个番茄会给它累计一次；今日番茄数、专注分钟、连续天数与近 7 日节奏来自 `pomodoro_sessions`，切页 / 刷新都不会丢。快捷键：空格开始或暂停、R 重置、S 跳过、F 全屏专注。

计时引擎独立于页面组件：以绝对结束时间戳存浏览器本地，切到别的工具页、后台标签页被节流或刷新后都能算回真实剩余时间；多个工作台标签页通过 BroadcastChannel 同步，并选出一个标签页负责到点与响铃，被浏览器冻结后其它标签页会接管补提醒。

到点提醒的组合：系统通知（`requireInteraction`，切到别的桌面 / 应用时留在通知中心）、Web Audio 合成的重复铃声、标签标题闪烁与 favicon 红色角标、任意工具页都能看到的到点横幅，以及切回浏览器时补一次提醒；支持「最后 1 分钟」预提醒和「试听一次」自检。计时运行期间由 leader 标签页输出一条 20Hz 的极低音量静音音频流，让 Chrome 把后台标签页视为「正在播放音频」而不冻结，25 分钟的专注也不会因为浏览器省电策略漏响。Chrome / Edge 等支持 Document Picture-in-Picture 的桌面浏览器还可打开始终置顶的悬浮小窗，跨桌面直接看到倒计时。首次点「开始」或打开设置会在用户手势里预热音频并申请通知权限：macOS 专注模式可能屏蔽通知横幅，这时把浏览器加入允许或保留响铃；关闭浏览器标签页后计时无法继续。

## 数据与备份

`data/` 下有 `work.db`、`uploads/`、`vault/`、`backups/`、`secret.key`（服务器与站点密码的加密密钥）和 `previews/`（Office 转 PDF 的缓存，可随时清空）。该目录已写进 `.gitignore`，不要提交。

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

## Agent 接入（skill）

工作台开放 `/api/agent/v1/*` 给 skill / agent 使用，覆盖待办的创建、修改、完成、恢复与查询（含已完成），日报写改查、周报创建修改，另有 `/context` 一次返回汇总素材。**不是免登录**：每次请求都要带「管理 → Agent 访问」里签发的 clientId/clientSecret；secret 只存哈希，明文仅在签发时显示一次，删除后立即失效。接口文档 `/docs`、`/openapi.json` 也需登录态或有效凭据。

1. 页面右上角「管理 → Agent 访问」填用途后点「＋ 生成凭据」（「自定义」可指定自己的 clientId/clientSecret），立即复制生成的环境变量片段。
2. 把三个环境变量配置到 agent 的运行环境，不要写进仓库、日志或对话：

   ```bash
   export WORKBENCH_BASE_URL="https://ixinglan.com/workbench"   # 本地根路径部署用 http://127.0.0.1:8000
   export WORKBENCH_CLIENT_ID="..."
   export WORKBENCH_CLIENT_SECRET="..."
   ```

3. 安装 skill（源码在仓库 `.codebuddy/skills/workbench`，软链到 agent 的 skills 搜索路径）：

   ```bash
   ln -s "$(pwd)/.codebuddy/skills/workbench" ~/.codebuddy/skills/workbench
   ```

   其它 agent 放到它自己的 skills 目录即可；不支持本地 skill 但支持 MCP 的，可把 `/api/agent/v1` 外面包一层 MCP server，端点已按 tool 粒度设计。
4. 用自然语言交互，例如「今天有哪些待办」「上周完成的待办列一下」「加个待办：周五前整理周报，工作，高优先级」「把这个待办完成了，顺带生成下一期」「根据这周完成的待办和日报写份周报」「把今天的日报改一下」。写日报/周报时会先拉素材、出草稿让用户确认再保存；写请求带幂等键，重试不会产生重复记录。

接口契约见 `.codebuddy/skills/workbench/references/api.md`；`python3 .codebuddy/skills/workbench/scripts/wb.py config` 可检查环境变量是否齐全。

## 环境变量

- `DATA_DIR`：数据目录，默认 `./data`。
- `WORKBENCH_TRUSTED_ORIGINS`：反向代理场景额外放行的主机名，逗号分隔。
- `WORKBENCH_AGENT_CLIENT_ID` / `WORKBENCH_AGENT_CLIENT_SECRET`：可选，启动时预置一对 Agent 凭据（同 clientId 不存在时才插入，secret 至少 16 位）；页面「管理」里签发的凭据不受影响。
- `WORKBENCH_AGENT_RPM`：Agent 接口每 clientId 每分钟请求上限，默认 120。

站点簿的「本地静态地址」只做记录与复制，服务端不读取、不预览宿主机文件，因此无需额外挂载或路径映射。

口令没有找回入口。忘记时停服，清掉 `work.db` 里 `settings` 表的 `password_hash` 和 `sessions` 表记录，重启后重新设置。
