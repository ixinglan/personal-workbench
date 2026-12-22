"""SQLite 数据层：WAL 模式、Schema 自初始化、tools 注册表。"""
import sqlite3
from datetime import datetime

from .settings import DB_PATH, ensure_dirs

# 每张表统一用 TEXT 存字段，前端负责类型转换；id/时间戳由后端生成。
SCHEMAS = {
    "tools": {
        "columns": {
            "id": "TEXT PRIMARY KEY", "name": "TEXT NOT NULL", "display_name": "TEXT",
            "en_label": "TEXT", "ord": "INTEGER", "visible": "INTEGER",
            "view_type": "TEXT", "scope_enabled": "INTEGER", "created_at": "TEXT",
        },
        "seed": [
            ("01", "总览", "工作台总览", "DASHBOARD", 1, 1, "dashboard", 0),
            ("02", "服务器", "服务器登记台", "SERVERS", 2, 1, "table", 0),
            ("03", "待办", "待办清单", "TODOS", 3, 1, "capsule", 1),
            ("04", "灵感", "灵感收集箱", "IDEAS", 4, 1, "list", 1),
            ("05", "随记", "随记与资料", "NOTES & FILES", 5, 1, "composite", 0),
            ("06", "任务", "日常任务", "TASKS", 6, 1, "board", 1),
            ("07", "部署", "部署记录", "DEPLOY LOG", 7, 1, "timeline", 0),
            ("08", "脑图", "思维导图", "MINDMAP", 8, 1, "canvas", 0),
            ("09", "私档", "私人档案", "PRIVATE VAULT", 9, 1, "vault", 0),
            ("10", "日报", "工作日报", "DAILY REPORT", 10, 1, "report", 0),
            ("11", "站点簿", "常用站点与账号", "SITE BOOK", 11, 1, "sites", 1),
            ("12", "笔记本", "笔记本", "NOTEBOOK", 12, 1, "notebook", 0),
            ("13", "番茄钟", "番茄工作法", "POMODORO", 13, 1, "pomodoro", 0),
        ],
    },
    "servers": {"columns": {
        "id": "TEXT PRIMARY KEY", "ip": "TEXT NOT NULL", "port": "TEXT", "username": "TEXT",
        "password": "TEXT", "purpose": "TEXT", "note": "TEXT", "env": "TEXT",
        "expiry_date": "TEXT", "tags": "TEXT", "created_at": "TEXT", "updated_at": "TEXT",
    }, "encrypted": ["password"]},
    # 站点簿：密码与服务器密码共用 Fernet 加密；远程链接由 crud 层校验协议白名单，
    # local_path 只是供用户复制后在本机打开的静态地址，服务端不做站内预览
    "sites": {"columns": {
        "id": "TEXT PRIMARY KEY", "name": "TEXT NOT NULL", "url": "TEXT NOT NULL",
        "local_path": "TEXT", "username": "TEXT", "password": "TEXT", "scope": "TEXT",
        "tags": "TEXT", "note": "TEXT", "sort_order": "INTEGER NOT NULL DEFAULT 0",
        "created_at": "TEXT", "updated_at": "TEXT",
    }, "encrypted": ["password"]},
    "todos": {"columns": {
        "id": "TEXT PRIMARY KEY", "title": "TEXT NOT NULL", "description": "TEXT",
        "priority": "TEXT", "due_date": "TEXT", "scope": "TEXT", "status": "TEXT",
        "tags": "TEXT",
        # 子任务是记录内的轻量清单：JSON 数组 [{id,title,done}]，随父记录一起增删，
        # 不单独建表，避免删除父待办时残留孤儿行。完成度是它的派生百分比，由服务端写入。
        "subtasks": "TEXT", "subtask_progress": "INTEGER NOT NULL DEFAULT 0",
        "completed_at": "TEXT", "created_at": "TEXT", "updated_at": "TEXT",
        # 重复待办：规则是紧凑 JSON（空串 = 不重复）；series_id 把每一期串成系列，
        # series_seq 是期号，next_id 指向本期完成后生成的那一期（幂等 + 撤销回滚）。
        # 老库由 init_db 自动补列，历史行这些值为空 / 0，行为与不重复完全一致。
        "recurrence": "TEXT", "series_id": "TEXT",
        "series_seq": "INTEGER NOT NULL DEFAULT 0", "next_id": "TEXT",
        # 1 = 由完成动作自动生成、尚未被人工编辑；撤销完成时才能安全删除它
        "generated": "INTEGER NOT NULL DEFAULT 0",
    }},
    "ideas": {"columns": {
        "id": "TEXT PRIMARY KEY", "content": "TEXT NOT NULL", "tags": "TEXT",
        "scope": "TEXT", "status": "TEXT", "done_flag": "TEXT", "done_note": "TEXT",
        "created_at": "TEXT", "updated_at": "TEXT",
    }},
    "notes": {"columns": {
        "id": "TEXT PRIMARY KEY", "title": "TEXT", "content": "TEXT", "source": "TEXT",
        "tags": "TEXT", "done_flag": "TEXT", "done_note": "TEXT", "images": "TEXT",
        "created_at": "TEXT", "updated_at": "TEXT",
    }},
    # 速记草稿：独立表，绝不写进 notes —— 否则会污染未整理计数、导出与总览统计
    "note_drafts": {"columns": {
        "id": "TEXT PRIMARY KEY", "title": "TEXT", "content": "TEXT", "source": "TEXT",
        "tags": "TEXT", "created_at": "TEXT", "updated_at": "TEXT",
    }},
    "tasks": {"columns": {
        "id": "TEXT PRIMARY KEY", "title": "TEXT NOT NULL", "description": "TEXT",
        "status": "TEXT", "scope": "TEXT", "directory": "TEXT", "priority": "TEXT",
        "progress": "TEXT", "due_date": "TEXT", "next_step": "TEXT", "note": "TEXT",
        "last_active": "TEXT", "sort_order": "INTEGER NOT NULL DEFAULT 0",
        "created_at": "TEXT", "updated_at": "TEXT",
    }},
    "deployments": {"columns": {
        "id": "TEXT PRIMARY KEY", "title": "TEXT NOT NULL", "env_type": "TEXT",
        "server_id": "TEXT", "target": "TEXT", "version": "TEXT", "executed_at": "TEXT",
        "executor": "TEXT", "result": "TEXT", "tags": "TEXT", "note": "TEXT",
        "created_at": "TEXT", "updated_at": "TEXT",
    }},
    "deployment_steps": {"columns": {
        "id": "TEXT PRIMARY KEY", "deployment_id": "TEXT NOT NULL", "seq": "INTEGER",
        "step_title": "TEXT", "step_kind": "TEXT NOT NULL DEFAULT '文档'", "command": "TEXT",
        "expected": "TEXT", "actual": "TEXT", "note": "TEXT", "images": "TEXT", "created_at": "TEXT",
    }},
    "mindmaps": {"columns": {
        "id": "TEXT PRIMARY KEY", "title": "TEXT NOT NULL", "data_json": "TEXT",
        "thumbnail": "TEXT", "created_at": "TEXT", "updated_at": "TEXT",
    }},
    "work_reports": {"columns": {
        "id": "TEXT PRIMARY KEY", "work_date": "TEXT NOT NULL", "content": "TEXT",
        "created_at": "TEXT", "updated_at": "TEXT",
    }},
    "week_reports": {"columns": {
        "id": "TEXT PRIMARY KEY", "week_start": "TEXT", "week_label": "TEXT",
        "content": "TEXT", "created_at": "TEXT", "updated_at": "TEXT",
    }},
    "files": {"columns": {
        "id": "TEXT PRIMARY KEY", "original_name": "TEXT", "stored_name": "TEXT",
        "path": "TEXT", "mime": "TEXT", "size": "INTEGER", "group_id": "TEXT",
        "library_type": "TEXT", "note": "TEXT", "uploaded_at": "TEXT",
    }},
    "groups": {"columns": {
        "id": "TEXT PRIMARY KEY", "name": "TEXT NOT NULL", "library_type": "TEXT",
        # 空 / NULL 表示顶层；只允许一层子目录，父级自身的 parent_id 必须为空
        "parent_id": "TEXT", "created_at": "TEXT", "sort_order": "INTEGER NOT NULL DEFAULT 0",
    }},
    "settings": {"columns": {"key": "TEXT PRIMARY KEY", "value": "TEXT"}},
    "sessions": {"columns": {
        "token": "TEXT PRIMARY KEY", "created_at": "TEXT", "expires_at": "TEXT",
    }},
    # Agent 专用 clientId/clientSecret 对：secret 只存 PBKDF2 哈希，明文仅签发时返回一次。
    # 审计与幂等表也由专用模块维护，三张表都不进入通用 CRUD 白名单。
    "agent_clients": {"columns": {
        "id": "TEXT PRIMARY KEY", "name": "TEXT", "client_id": "TEXT NOT NULL UNIQUE",
        "secret_hash": "TEXT NOT NULL", "created_at": "TEXT", "last_used_at": "TEXT",
    }},
    "agent_requests": {"columns": {
        "id": "TEXT PRIMARY KEY", "client_id": "TEXT", "method": "TEXT", "path": "TEXT",
        "status": "INTEGER", "duration_ms": "INTEGER", "idempotency_key": "TEXT",
        "created_at": "TEXT",
    }},
    "agent_idempotency": {"columns": {
        "scope_key": "TEXT PRIMARY KEY", "status": "INTEGER", "body": "TEXT", "created_at": "TEXT",
    }},
    # 私档解锁凭证：与主会话完全隔离，绝不复用 sessions 表（否则会被当成全局登录凭证）
    "vault_sessions": {"columns": {
        "token": "TEXT PRIMARY KEY", "session_token": "TEXT",
        "created_at": "TEXT", "last_active_at": "TEXT",
    }},
    # 密码本：password / note 由专用接口用 Fernet 加密后落库。
    # 只登记 SCHEMAS 以获得自动建表，绝不进入通用 CRUD 白名单。
    "vault_credentials": {"columns": {
        "id": "TEXT PRIMARY KEY", "site": "TEXT NOT NULL", "username": "TEXT",
        "url": "TEXT", "password": "TEXT", "note": "TEXT",
        "created_at": "TEXT", "updated_at": "TEXT",
    }},
    # 笔记本：目录只支持一层子目录；笔记正文走 /api/notebook 实时保存，
    # 两张表都由专用接口维护，不开放给通用 CRUD（服务端统一生成时间戳与序号）。
    "notebook_folders": {"columns": {
        "id": "TEXT PRIMARY KEY", "name": "TEXT NOT NULL", "parent_id": "TEXT",
        "sort_order": "INTEGER NOT NULL DEFAULT 0",
        "created_at": "TEXT", "updated_at": "TEXT",
    }},
    "notebook_notes": {"columns": {
        "id": "TEXT PRIMARY KEY", "folder_id": "TEXT", "title": "TEXT", "content": "TEXT",
        "sort_order": "INTEGER NOT NULL DEFAULT 0",
        "created_at": "TEXT", "updated_at": "TEXT",
    }},
    # 番茄钟：只记「完成的专注段」与任务清单；运行中的计时状态存浏览器 localStorage，
    # 切标签页 / 刷新页面靠绝对结束时间戳恢复，不需要往服务端频繁写心跳。
    "pomodoro_sessions": {"columns": {
        "id": "TEXT PRIMARY KEY", "day": "TEXT", "phase": "TEXT", "minutes": "INTEGER",
        "task_id": "TEXT", "task_title": "TEXT", "started_at": "TEXT", "ended_at": "TEXT",
        "completed": "TEXT", "created_at": "TEXT",
    }},
    "pomodoro_tasks": {"columns": {
        "id": "TEXT PRIMARY KEY", "title": "TEXT NOT NULL", "estimate": "INTEGER NOT NULL DEFAULT 0",
        "done_pomos": "INTEGER NOT NULL DEFAULT 0", "done_flag": "TEXT",
        "created_at": "TEXT", "updated_at": "TEXT",
    }},
}

# 凭证表 / 密码本不进入通用 CRUD 白名单：
# 否则 /api/data/vault_sessions 会读走 token，/api/data/vault_credentials 会绕过私档锁读到密文（且被 _decode 解密）
# 笔记本两张表由 /api/notebook 专用接口维护，避免通用写入绕过时间戳与目录级联规则
DATA_TABLES = [k for k in SCHEMAS
               if k not in ("tools", "settings", "sessions", "vault_sessions",
                            "vault_credentials", "notebook_folders", "notebook_notes",
                            "agent_clients", "agent_requests", "agent_idempotency")]

# 声明式级联删除：删除父表记录时，同步清理子表。key=父表，value=[(子表, 外键列)]。
# 新增关联表只需在此登记，CRUD 删除逻辑无需再改动。
CASCADE = {
    "deployments": [("deployment_steps", "deployment_id")],
}


def now():
    return datetime.now().isoformat(timespec="seconds")


def connect():
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=15000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


# 归属归一化：空值视作个人；排序、查重、历史回填统一用这一个口径
SCOPE_EXPR = "CASE WHEN scope IS NULL OR scope='' THEN 'personal' ELSE scope END"
_SORT_ORDER_TABLES = ("tasks", "sites")


def _backfill_sort_orders(conn):
    """老库补列后给历史数据编号：每个归属内按插入时间倒序（最新为 1）依次 1..N。

    只处理还没有有效序号的行，重复启动不会打乱用户后来手动调整过的顺序。
    """
    for table in _SORT_ORDER_TABLES:
        rows = conn.execute(
            f"SELECT id, {SCOPE_EXPR} AS s FROM {table} "
            f"WHERE sort_order IS NULL OR CAST(sort_order AS INTEGER) <= 0 "
            f"ORDER BY s, COALESCE(created_at, '') DESC, rowid DESC"
        ).fetchall()
        if not rows:
            continue
        used = {
            r["s"]: (r["m"] or 0)
            for r in conn.execute(
                f"SELECT {SCOPE_EXPR} AS s, MAX(CAST(sort_order AS INTEGER)) AS m "
                f"FROM {table} GROUP BY s"
            )
        }
        for row in rows:
            scope = row["s"]
            used[scope] = used.get(scope, 0) + 1
            conn.execute(f"UPDATE {table} SET sort_order=? WHERE id=?", (used[scope], row["id"]))


def init_db():
    ensure_dirs()
    conn = connect()
    try:
        for table, spec in SCHEMAS.items():
            cols = ", ".join(f"{k} {v}" for k, v in spec["columns"].items())
            conn.execute(f"CREATE TABLE IF NOT EXISTS {table} ({cols})")
        # 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段。
        # 按 SCHEMAS 自动做差集，避免新增字段忘记登记迁移后导致内容扫描缺列。
        for table, spec in SCHEMAS.items():
            existing = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
            for col, ddl in spec["columns"].items():
                if col in existing or "PRIMARY KEY" in ddl:
                    continue
                # SQLite 不允许 ADD COLUMN NOT NULL 且无默认值；历史库补列一律允许 NULL
                safe_ddl = ddl.replace("NOT NULL", "").strip() if "NOT NULL" in ddl and "DEFAULT" not in ddl else ddl
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {safe_ddl}")
        # 历史库可能有同日重复日报：保留最新一条后建唯一索引，保证后续 upsert 原子生效
        dup_dates = [
            r["work_date"] for r in conn.execute(
                "SELECT work_date FROM work_reports GROUP BY work_date HAVING COUNT(*)>1"
            )
        ]
        for d in dup_dates:
            keep = conn.execute(
                "SELECT id FROM work_reports WHERE work_date=? "
                "ORDER BY COALESCE(updated_at, created_at, '') DESC, rowid DESC LIMIT 1", (d,)
            ).fetchone()
            conn.execute("DELETE FROM work_reports WHERE work_date=? AND id<>?", (d, keep["id"]))
        conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS ux_work_reports_date ON work_reports(work_date)")
        for row in SCHEMAS["tools"]["seed"]:
            conn.execute(
                "INSERT OR IGNORE INTO tools (id,name,display_name,en_label,ord,visible,view_type,scope_enabled,created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?)", row + (now(),),
            )
        _backfill_sort_orders(conn)
        # 历史部署时间存在「空格分隔 / 带秒 / 纯日期」三种写法，统一成与写入口径
        # 一致的 YYYY-MM-DDTHH:mm；排序 SQL 里另有 replace 兜底，两者互为双保险。
        # 条件保证幂等：归一化后是 16 字符、含 T、无空格，不会被再次 UPDATE。
        conn.execute(
            "UPDATE deployments SET executed_at = "
            "CASE WHEN length(trim(executed_at)) = 10 THEN trim(executed_at) || 'T00:00' "
            "ELSE substr(replace(trim(executed_at), ' ', 'T'), 1, 16) END "
            "WHERE executed_at IS NOT NULL AND trim(executed_at) <> '' "
            "AND (instr(executed_at, ' ') > 0 OR length(trim(executed_at)) <> 16 "
            "OR instr(executed_at, 'T') = 0)"
        )
        conn.commit()
    finally:
        conn.close()


def rows_to_dicts(rows):
    return [dict(r) for r in rows]
