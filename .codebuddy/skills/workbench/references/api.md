# 工作台 Agent API v1 契约

## 认证与地址

- 基址：`WORKBENCH_BASE_URL`，接口前缀固定 `/api/agent/v1`。子路径部署时基址要带前缀，如 `https://ixinglan.com/workbench`（Nginx 剥掉前缀后后端仍见根路径）。
- 每个请求带 `X-Client-Id`、`X-Client-Secret`；也支持等价的 Basic Auth（`clientId:clientSecret`）。client 对在「管理 → Agent 访问」里签发，只在该登录会话里可增删。
- 没有 cookie、没有 CSRF 校验，但**不是免登录**：凭据由登录用户委派，middleware 对整个前缀 fail-closed；无凭据/错误凭据一律 401。`/docs`、`/openapi.json` 也需登录态或有效凭据。
- 成功响应 `{"data": ...}`；失败 `{"data": null, "error": {"code": ..., "message": ...}}` + HTTP 状态码。每次响应带 `X-Request-Id`。
- 写请求（POST/PUT/PATCH/DELETE）自动带 `Idempotency-Key`；同一 client + method + path + key 的重复请求回放首次响应，不再执行业务。`wb.py` 由请求内容推导稳定 key，重试安全。
- 限流默认 120 次/分钟/client（`WORKBENCH_AGENT_RPM`）；429 带 `Retry-After`。所有请求写 `agent_requests` 审计表。
- 日期一律 `YYYY-MM-DD`；「今天」「本周一」由服务端时区 `Asia/Shanghai` 判定。时间字段是本地 ISO 秒（如 `2026-12-11T09:30:42`），无时区后缀。

## 端点总表

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/todos` | 查询待办（默认含已完成） |
| GET | `/todos/{id}` | 单条详情 |
| POST | `/todos` | 创建待办 |
| PATCH | `/todos/{id}` | 修改待办（部分字段） |
| DELETE | `/todos/{id}` | 删除待办 |
| POST | `/todos/{id}/complete` | 完成 / 恢复 + 完成向导 + 下一期生成 |
| PATCH | `/todos/{id}/subtasks/{sub_id}` | 勾选子任务 |
| POST | `/todos/recurrence-preview` | 下一期日期预览 |
| GET | `/reports/daily` | 日报列表（可区间） |
| GET | `/reports/daily/{date}` | 单日日报 |
| PUT | `/reports/daily/{date}` | 写 / 改日报（按日期覆盖） |
| DELETE | `/reports/daily/{date}` | 删除某日日报 |
| GET | `/reports/weekly` | 周报列表 |
| POST | `/reports/weekly` | 创建周报（每次新增一条） |
| PUT | `/reports/weekly/{id}` | 修改周报 |
| DELETE | `/reports/weekly/{id}` | 删除周报 |
| GET | `/context` | 汇总素材：区间内待办 + 日报 + 周报 + 总览统计 |

## GET /todos

参数：`status=all|open|done`（默认 **all**）、`scope=personal|work`、`q`（搜标题/标签）、`tag`（token 精确匹配）、`from` / `to`（同时覆盖 `completed_at` 与 `due_date` 的日期区间）、`page`、`size`（≤200）。

返回 `{items, total, page, size}`，items 是完整 todos 行。`status=done` 按完成时间倒序，其余按页面同一排序（逾期 → 今天 → 未来 → 无截止日）。

## 待办字段（POST / PATCH）

| 字段 | 取值 | 说明 |
|---|---|---|
| `title` | 字符串 | 新建必填 |
| `description` | 字符串 | 描述 / 附图，可含 `![名](/api/files/{id}/preview)` |
| `priority` | `高` / `中` / `低` | 默认 `中` |
| `due_date` | `YYYY-MM-DD` 或空串 | 空串 = 无截止日；重复待办必须有截止日（作为 anchor 兜底） |
| `scope` | `personal` / `work` | 默认 `personal` |
| `tags` | 字符串或数组 | 逗号分隔，数组会自动 join |
| `subtasks` | `[{id?,title,done?}]` | 最多 50 条，标题 ≤200；服务端补 id、算 `subtask_progress` |
| `recurrence` | 规则对象 / JSON 字符串 / `null` | `null` 或空串 = 不重复 |

不支持的字段返回 422 并列出字段名。`status` 只能经 `/complete` 修改；`completed_at`、`subtask_progress`、`series_id`、`series_seq`、`next_id`、`generated` 是服务端只读列。

重复规则对象：
```json
{"mode":"due","freq":"day|week|month|year","interval":1,
 "anchor":"2026-12-11","anchor_seq":1,
 "end":{"type":"never|until|count","until":"YYYY-MM-DD","count":10}}
```
`freq` 必填，`interval` 1–120；`mode` 只支持 `due`。月/年按日历推进并裁剪月末；逾期完成会跳过已过期次，日期算法只在服务端有一份。

创建示例：
```json
{"title":"周五前整理周报","priority":"高","due_date":"2026-12-11",
 "scope":"work","tags":["汇报","工具"],
 "subtasks":[{"title":"拉数据","done":false}],
 "recurrence":{"freq":"week","interval":1}}
```

## POST /todos/{id}/complete

与页面完成向导同源，同一事务完成「本期归档 + 下一期生成」：
```json
{"status":"done|todo",
 "completion":{"title":"...","description":"...","priority":"中","tags":"...","subtasks":[]},
 "next":{"mode":"auto|create|skip","due_date":"2026-12-18",
         "recurrence":{...},
         "fields":{"title":"...","description":"...","priority":"中","tags":"...","subtasks":[]}}}
```
- 省略 `next`（`auto`）：本期有重复规则就按规则自动生成下一期，没有规则则只完成。
- `create`：显式生成下一期（无规则时需给 `due_date`）；`skip`：到此结束。
- `completion` 只改本期归档记录；`next.fields` 只改新生成的待办，两组数据严格隔离。
- 恢复用 `{"status":"todo"}`，只删除「自动生成且未被人工编辑」的下一期，返回 `rolled_back`。
- 幂等：`next_id` 已指向存在的待办时不再生成；重复完成返回已有 `next`。
- 响应含 `ok`、`completion_applied?`、`next?: {id,due_date,status,seq,title}`、`rolled_back?`、`stopped?`、`skipped?`。

`PATCH /todos/{id}/subtasks/{sub_id}` body `{"done": true|false}`，返回整条新记录；子任务全部勾选**不**改变待办状态。

`POST /todos/recurrence-preview` body `{"rule": {...}, "seq": 1, "completed_on": "YYYY-MM-DD", "next_due": "..."}` → `{next, seq, ended}`。

## 日报 / 周报

- 日报：`PUT /reports/daily/{date}` body `{"content": "..."}` 是**覆盖式 upsert**（同一天唯一），返回整行 `{id, work_date, content, created_at, updated_at}`。修改前先 `GET /reports/daily/{date}` 取原文。
- 日报列表：`GET /reports/daily?from=&to=` 返回 `{items,total}`；单日不存在返回 404。
- 周报：`POST /reports/weekly` body `{content, week_label?, week_start?}`；`week_start` 缺省取**本周一**，`week_label` 缺省为 `"YYYY-MM-DD ~ YYYY-MM-DD"`（周一 ~ 周日），与页面一致。**每次 POST 都新增一行**。
- 修改周报用 `PUT /reports/weekly/{id}`，字段 `content` / `week_label` / `week_start`；创建前先 `GET /reports/weekly` 查同周是否已存在，避免重复。
- 日报、周报正文都是单块自由文本 / Markdown，无结构化字段、无服务端自动汇总；要汇总就先取 `context`，由 agent 生成内容再写入。

## GET /context

参数 `from` / `to`，默认本周一至今天（服务端时区）。返回：
```json
{"range":{"from":"...","to":"..."},
 "todos_done":[...],"todos_done_total":0,
 "todos_open":[...],"todos_open_total":0,
 "daily_reports":[...],"weekly_reports":[...],
 "truncated":false,"overview":{...}}
```
两类待办各最多 200 条，超出时 `truncated=true`。`overview` 是总览统计（`today`、`overdue`、`today_done`、`trend` 等）；agent 请求无浏览器 cookie，私档相关统计不会外露。

## 语义坑清单

1. `todos list` 默认 `all`；`open` 会排除已完成。`status` 不能作为过滤参数传给 `todos edit`。
2. 完成状态是 `status='done'` + `completed_at`；直接改 `status` 会绕过完成向导与下一期生成，接口明确拒绝。
3. 日报按 `work_date` 覆盖，不是追加；周报 POST 是纯 INSERT，不是 upsert。
4. `recurrence` / `subtasks` 由服务端归一化，客户端不用手工拼 JSON 字符串；但传 JSON 字符串也兼容。
5. `from/to` 同时匹配完成日与截止日；只要「完成时间」语义时，配合 `status=done`。
6. `/api/data/*` 也接受同一对凭据（可应急），但契约是表/列白名单的通用 CRUD，字段不语义化，优先用 `/api/agent/v1`。
7. demo 环境另有 30 次/分钟写限流与配额，429 需退避。

## 错误码

| 状态码 | code | 常见原因 |
|---|---|---|
| 401 | `unauthorized` | 环境变量未配置、secret 错误、凭据已删除 |
| 403 | `forbidden` | 跨站请求（浏览器会话路径） |
| 400 / 422 | `invalid_argument` | 日期格式、字段枚举、未知字段、缺少 title |
| 404 | `not_found` | id / 日期 / 路径不存在 |
| 429 | `rate_limited` | 触发限流，稍后重试 |
| 500 | `internal_error` | 服务端异常，看 `X-Request-Id` 查日志 |
