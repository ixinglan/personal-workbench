---
name: workbench
description: 个人工作台（待办、日报、周报）的 agent 操作能力。This skill should be used when the user asks to 创建/修改/完成/恢复/查询待办（含查询已完成待办）、写或改工作日报、创建或修改周报、根据待办与日报汇总生成日报或周报，或提到「工作台」「workbench」并希望由 agent 代为操作。也覆盖 CodeBuddy、workbuddy 等 agent 通过环境变量里的 clientId/clientSecret 访问工作台 API 的场景。
---

# 工作台 Agent

把自然语言请求转成 `scripts/wb.py` 的命令，操作个人工作台的待办、日报与周报。业务规则以服务端为准，脚本只负责鉴权、请求与结果格式化。

## 配置（安全边界）

配置只从环境变量读取：`WORKBENCH_BASE_URL`（如 `https://abc.com/workbench`）、`WORKBENCH_CLIENT_ID`、`WORKBENCH_CLIENT_SECRET`。凭据由用户在工作台页面「管理 → Agent 访问」签发并自行配置到 agent 运行环境。

- 绝不把 clientSecret 写进 skill 文件、命令行参数、日志、代码或对话回复。
- 绝不通过 `--data` 或其它参数传递凭据；脚本不接受凭据参数。
- 遇到 401，提示用户检查三个环境变量与凭据是否在「管理」里被删除，不要尝试其它登录方式。
- 用 `wb.py config --dry-run` 检查配置是否齐全（不输出密钥内容）。

## 基本流程

1. 解析意图与必要参数；缺失的信息（归属、日期、要改的字段、目标记录）先向用户澄清，不臆造。无偏好时默认 `scope=personal` 并在回复里说明。
2. 写操作前回显将要执行的动作与关键字段，等用户确认；完成/恢复待办、覆盖日报、创建/删除周报、删除待办必须确认。
3. 执行 `python scripts/wb.py <命令>`；需要看清请求时用 `--dry-run`（脚本不会输出密钥）。
4. 用返回结果做精简汇报：id、日期、状态、下一期 id，不回显大段正文。

## 意图 → 命令

| 意图 | 命令 |
|---|---|
| 查待办（未完成） | `todos list --status open [--scope personal\|work] [--from --to] [--q --tag]` |
| 查已完成待办 | `todos list --status done [--from --to]`；不确定状态时用默认 `--status all` |
| 查单条详情 | `todos get <id>` |
| 创建待办 | `todos add --title "..." [--priority 高\|中\|低] [--due-date YYYY-MM-DD] [--scope] [--tags "a,b"] [--data '<JSON>']` |
| 修改待办 | `todos edit <id> --data '{"priority":"高"}'`（复杂字段用 `--data`） |
| 完成 / 恢复待办 | `todos complete <id> [--data '{"status":"done","completion":{...},"next":{...}}']` |
| 勾选子任务 | `todos subtask <id> <sub_id> --done true\|false` |
| 下一期日期预览 | `todos recurrence-preview --data '{"rule":{...},"seq":1}'` |
| 删除待办 | `todos delete <id>` |
| 查 / 写 / 改日报 | `reports daily list\|get\|put\|delete`；`put <date> --content ...` 或 `--content @文件` |
| 查 / 建 / 改周报 | `reports weekly list\|create\|update\|delete` |
| 汇总素材 | `context [--from --to]` |

长正文与复杂 payload 用 `--data @/path/to/file.json` 或 `--content @/path/to/file.md`，避免命令行转义与 shell history 泄露内容。

## 必须遵守的业务规则

- **查完成的待办**：显式 `--status done` 或用默认 `all`；`open` 视图只返回未完成。
- **日期与「今天 / 本周 / 上周」**：由服务端时区（Asia/Shanghai）为准；请求里只传 `YYYY-MM-DD`，不自行用 UTC 换算。可用 `context` 的 `range` 与 `overview.today` 校准。
- **完成状态**：只能通过 `todos complete` 修改；`todos edit` 传 `status` 会被拒绝，避免绕过完成向导与重复待办下一期生成。
- **日报是覆盖式 upsert**：修改前先 `reports daily get <date>`，展示差异再 `put`，不要追加式重复提交。
- **周报 POST 每次新增**：「创建周报」用 `create` 且先 `list` 查同周是否已存在；「修改周报」用 `update <id>`，绝不能用 `create` 重复保存。
- **幂等**：写命令自动带 `Idempotency-Key`（由方法、路径、请求体推导），重试安全；确实要重复创建相同内容时加 `--fresh`。
- **页面功能全覆盖**：子任务、重复规则、完成补充记录、下一期属性、恢复为待办等字段契约见 `references/api.md`，不要自行简化或另造字段。

## 写日报 / 周报

先读 `references/workflows.md` 与 `assets/report-template.md`。固定流程：`context`（必要时 `reports daily list`）拉素材 → 按模板整理成草稿 → 给用户过目并确认 → `reports daily put` 或 `reports weekly create/update`。汇总由 agent 完成，服务端不生成内容，不要假装有「自动生成」接口。

## 参考资源

- `scripts/wb.py`：唯一入口，封装鉴权、幂等键、错误与退避；先看 `python scripts/wb.py --help`。
- `references/api.md`：端点、字段枚举、payload 示例、语义坑与错误码。
- `references/workflows.md`：日报/周报汇总流程、歧义消解、日期口径。
- `assets/report-template.md`：日报 / 周报正文模板。

## 错误处理

- `401`：环境变量缺失或凭据已被删除，提示用户到「管理 → Agent 访问」重新签发。
- `422 invalid_argument`：字段不合法或用了不支持的字段，对照 `references/api.md` 修正，不要换接口硬试。
- `404 not_found`：目标 id / 日期不存在，先重新查询列表确认。
- `429 rate_limited`：脚本会自动退避重试；仍失败就稍后再试并告知用户。
