"""重复待办的周期规则：校验、归一化与下一期日期计算。

前后端唯一的日期计算真源：表单与完成确认弹窗都走 /todos/recurrence-preview，
浏览器端不再实现第二套「加 N 月」逻辑。

口径：
- 每一期都是一条真实 todos 行，点「完成」时在同一事务内物化下一期；
- 期次由 anchor + (seq - anchor_seq) * interval 推出，绝不从「上一期日期」累加，
  避免 1/31 -> 2/28 -> 3/28 的永久漂移；
- 月 / 年按日历推进，目标月没有锚点日时裁剪到月末（1/31 -> 2/28、闰日 -> 平年 2/28）；
- 逾期完成时跳过所有不晚于完成日的期次，不生成一出生就超期的待办；
- 用户手动指定下一期日期时，该日期成为新的 anchor，后续从它重新起算。
"""
from __future__ import annotations

import calendar
import json
import re
from datetime import date, timedelta

FREQS = ("day", "week", "month", "year")
MAX_INTERVAL = 120
END_TYPES = ("never", "until", "count")
_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
# 逾期多年 / 每天重复时向前找期次的上限，防止异常配置把请求拖死
_MAX_STEPS = 100_000


def valid_date(value) -> date | None:
    """严格解析 YYYY-MM-DD；非法（含 2026-02-30）返回 None。"""
    text = str(value or "").strip()[:10]
    if not _ISO_RE.fullmatch(text):
        return None
    try:
        return date.fromisoformat(text)
    except ValueError:
        return None


def _int_in(raw, low: int, high: int, fallback: int) -> int:
    if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
        return fallback
    try:
        n = int(raw)
    except (ValueError, TypeError):
        return fallback
    return n if low <= n <= high else fallback


def _normalize(raw, due_date: str = "", strict: bool = False) -> dict | None:
    def bad(msg: str):
        if strict:
            raise ValueError(msg)
        return None

    if raw in (None, "", "null", {}):
        return None
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except (ValueError, TypeError):
            return bad("规则不是合法的 JSON")
    if not isinstance(raw, dict):
        return bad("规则格式不合法")

    freq = raw.get("freq")
    if freq not in FREQS:
        return bad("重复单位不支持")
    mode = raw.get("mode", "due")
    if mode != "due":
        return bad("只支持按到期日重复")
    interval = _int_in(raw.get("interval", 1), 1, MAX_INTERVAL, 0)
    if not interval:
        return bad(f"重复间隔必须是 1–{MAX_INTERVAL} 的整数")

    anchor_day = valid_date(raw.get("anchor")) or valid_date(due_date)
    if not anchor_day:
        return bad("重复规则缺少合法的起始日期")
    anchor_seq = _int_in(raw.get("anchor_seq", 1), 1, 10**9, 1)

    raw_end = raw.get("end") if isinstance(raw.get("end"), dict) else {}
    end_type = raw_end.get("type", "never")
    if end_type not in END_TYPES:
        return bad("结束条件不合法")
    end: dict = {"type": "never"}
    if end_type == "until":
        until = valid_date(raw_end.get("until"))
        if not until:
            return bad("结束日期不合法")
        end = {"type": "until", "until": until.isoformat()}
    elif end_type == "count":
        count = _int_in(raw_end.get("count"), 1, 10**6, 0)
        if not count:
            return bad("重复次数不合法")
        end = {"type": "count", "count": count}

    return {
        "mode": "due",
        "freq": freq,
        "interval": interval,
        "anchor": anchor_day.isoformat(),
        "anchor_seq": anchor_seq,
        "end": end,
    }


def parse_rule(raw) -> dict | None:
    """读库用：宽容解析，历史脏规则一律当作「不重复」，绝不让完成动作炸掉。"""
    return _normalize(raw, strict=False)


def validate_rule(raw, due_date: str = "") -> dict | None:
    """写入 / 预览用：严格校验，不合法抛 ValueError。"""
    return _normalize(raw, due_date=due_date, strict=True)


def dump_rule(rule: dict | None) -> str:
    """落库统一为紧凑 JSON 文本；空规则写空串，老库补列后天然兼容。"""
    if not rule:
        return ""
    return json.dumps(rule, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _advance(anchor: date, k: int, freq: str, interval: int) -> date:
    """第 k 期（k 从 0 起）的日期：日历推进 + 月末裁剪。"""
    step = k * interval
    if freq == "day":
        return anchor + timedelta(days=step)
    if freq == "week":
        return anchor + timedelta(days=step * 7)
    months = step * (1 if freq == "month" else 12)
    year, month0 = divmod(anchor.year * 12 + anchor.month - 1 + months, 12)
    if year < 1 or year > 9999:
        raise OverflowError("日期超出范围")
    month = month0 + 1
    return date(year, month, min(anchor.day, calendar.monthrange(year, month)[1]))


def _within_end(rule: dict, day: date, seq: int) -> bool:
    end = rule.get("end") or {}
    kind = end.get("type", "never")
    if kind == "until":
        until = valid_date(end.get("until"))
        return bool(until) and day <= until
    if kind == "count":
        count = end.get("count")
        return isinstance(count, int) and not isinstance(count, bool) and seq <= count
    return True


def next_occurrence(rule, current_seq: int = 1, completed_on=None, override: str = "") -> dict | None:
    """返回 {"due": "YYYY-MM-DD", "seq": 期号, "rule": 新一期应携带的规则} 或 None（周期已结束）。

    override 是用户在完成弹窗里手动改过的下一期日期；此时该日期成为新 anchor，
    系列从它重新起算，但 series_id 与期号保持连续，历史记录不受影响。
    """
    rule = rule if isinstance(rule, dict) else parse_rule(rule)
    if not rule:
        return None
    done_day = valid_date(completed_on) if isinstance(completed_on, str) else completed_on
    done_day = done_day or date.today()
    seq = max(1, int(current_seq or 1)) + 1

    if override:
        picked = valid_date(override)
        if not picked:
            raise ValueError("下一期日期不合法")
        new_rule = {**rule, "anchor": picked.isoformat(), "anchor_seq": seq}
        if not _within_end(new_rule, picked, seq):
            return None
        return {"due": picked.isoformat(), "seq": seq, "rule": new_rule}

    anchor = valid_date(rule.get("anchor"))
    if not anchor:
        return None
    base = int(rule.get("anchor_seq") or 1)
    k = max(seq - base, 0)
    for _ in range(_MAX_STEPS):
        try:
            day = _advance(anchor, k, rule["freq"], rule["interval"])
        except (OverflowError, ValueError):
            return None
        if day > done_day:
            target_seq = base + k
            if not _within_end(rule, day, target_seq):
                return None
            return {"due": day.isoformat(), "seq": target_seq, "rule": rule}
        k += 1
    return None


def preview(rule, seq: int = 1, completed_on=None, override: str = "") -> dict:
    """给前端的统一预览结果；ended=true 表示按规则不会再有下一期。"""
    occ = next_occurrence(rule, current_seq=seq, completed_on=completed_on, override=override)
    return {
        "next": occ["due"] if occ else None,
        "seq": occ["seq"] if occ else None,
        "ended": occ is None,
    }
