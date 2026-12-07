#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
月度工资表引擎（底薪折算）20261207

口径（用户确认）：
- 简单模式（默认）：应出勤 = 当月天数 - 5（30天→25、31天→26、28天→23、29天→24）
- 精确模式：应出勤 = 当月天数 - 当月「休息日星期几」出现次数（day_off 为空回退简单模式并标记）
- 计薪区间 = max(月初, 入职日) ~ min(月末, 离职日)（闭区间，入职/离职当天计入）
- 自动出勤：简单模式 = round_half_up(区间天数 × 应出勤 / 当月天数)；
            精确模式 = 区间内除去休息日的天数
- 实发出勤 = max(0, 自动出勤 - 请假天数)
- 合同工资 = formal_salary，为空回退 probation_salary（标记「试用期底薪」）
- 实发工资 = round_half_up_thousand(合同工资 ÷ 应出勤 × 实发出勤)
"""
import calendar
import datetime
import math
import sqlite3

from config import DATABASE_PATH

WD_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]  # day_off 1..7


def _parse_date(s):
    s = (s or "").strip()
    if len(s) < 10:
        return None
    try:
        return datetime.date(int(s[:4]), int(s[5:7]), int(s[8:10]))
    except ValueError:
        return None


def _round_half_up(x):
    """四舍五入（避免 Python round() 银行家舍入：12.5→13）"""
    return int(math.floor(x + 0.5))


def _round_thousand(x):
    """千位取整（half-up）"""
    return int(math.floor(x / 1000.0 + 0.5)) * 1000


def _count_weekday(year, month, weekday_iso):
    """当月「weekday_iso」(1=周一…7=周日) 出现次数；weekday_iso 为空返回 0"""
    if not weekday_iso:
        return 0
    days = calendar.monthrange(year, month)[1]
    py_wd = (int(weekday_iso) - 1) % 7  # Python: 0=周一
    return sum(1 for d in range(1, days + 1)
               if datetime.date(year, month, d).weekday() == py_wd)


def _workdays_in_range(start, end, day_off):
    """区间内除去休息日的天数（day_off 为空则视为每天都是工作日）"""
    n = 0
    d = start
    py_wd = (int(day_off) - 1) % 7 if day_off else None
    while d <= end:
        if py_wd is None or d.weekday() != py_wd:
            n += 1
        d += datetime.timedelta(days=1)
    return n


def compute_monthly(month, mode="simple", db_path=None):
    """计算某月全员底薪。month: 'YYYY-MM'；mode: simple|precise。

    返回 {ok, data:{month, mode, days_in_month, base_days, items[], summary{}}}
    """
    db_path = db_path or DATABASE_PATH
    try:
        year, mon = int(month[:4]), int(month[5:7])
        first = datetime.date(year, mon, 1)
        last = datetime.date(year, mon, calendar.monthrange(year, mon)[1])
    except (ValueError, TypeError):
        return {"ok": False, "error": "月份格式应为 YYYY-MM"}

    mode = "precise" if mode == "precise" else "simple"
    D = last.day
    base_default = max(0, D - 5)  # 简单模式应出勤

    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    emps = conn.execute(
        "SELECT * FROM live_employees WHERE COALESCE(domain,'直播') = '直播'"
        " AND (status = '在职' OR leave_date LIKE ? OR entry_date LIKE ?)"
        # 计薪规则（三态 salary_included）：1=强制计入（例外，如主播转兼职陪玩）；
        # 2=强制不计薪（仍列入工资表，实发 0 并标记）；其它=按规则（兼职陪玩不列入）
        " AND (COALESCE(salary_included, 0) IN (1, 2)"
        "      OR (COALESCE(salary_included, 0) = 0"
        "          AND NOT (COALESCE(position,'') = '陪玩' AND COALESCE(emp_type,'') LIKE '%兼职%')))"
        " ORDER BY emp_no",
        (month + "-%", month + "-%")).fetchall()
    adjs = {}
    for r in conn.execute(
            "SELECT emp_no, leave_days, override_days, note FROM salary_month_adjustments WHERE month = ?",
            (month,)):
        adjs[r["emp_no"]] = {"leave_days": r["leave_days"] or 0,
                             "override_days": r["override_days"],
                             "note": r["note"] or ""}
    conn.close()

    items = []
    for e in emps:
        emp = dict(e)
        emp_no = emp.get("emp_no") or ""
        entry = _parse_date(emp.get("entry_date"))
        leave = _parse_date(emp.get("leave_date"))
        start = max(first, entry) if entry else first
        end = min(last, leave) if leave else last
        if start > end:
            continue  # 当月不在计薪区间
        range_days = (end - start).days + 1

        day_off = emp.get("day_off")
        flags = []
        if mode == "precise":
            if day_off:
                base = D - _count_weekday(year, mon, day_off)
            else:
                base = base_default
                flags.append("未设置休息日（按简单模式口径）")
            auto_days = _workdays_in_range(start, end, day_off)
        else:
            base = base_default
            auto_days = _round_half_up(range_days * base / float(D)) if D else 0

        base = max(0, base)
        auto_days = max(0, min(auto_days, base))

        adj = adjs.get(emp_no) or {}
        leave_days = float(adj.get("leave_days") or 0)
        override = adj.get("override_days")
        if override is None:
            actual_days = auto_days - leave_days
            if actual_days < 0:
                actual_days = 0
                flags.append("请假天数超出应出勤（实发按 0 天计）")
            if leave_days:
                flags.append("请假 %g 天" % leave_days)
        else:
            # 核定出勤：人工指定，优先于「自动出勤 − 请假」，不再计请假
            actual_days = max(0.0, float(override))
            leave_days = 0
            flags.append("核定出勤 %g 天（人工）" % actual_days)

        salary = emp.get("formal_salary") or 0
        if salary:
            salary_source = "转正底薪"
        else:
            salary = emp.get("probation_salary") or 0
            salary_source = "试用期底薪" if salary else "—"
        if not salary:
            flags.append("档案无合同工资")
        elif salary > 20000000:
            flags.append("薪资异常（>2000万，疑似录错）")

        pay = _round_thousand(salary / base * actual_days) if base else 0
        formula = "%s ÷ %d × %g = %s" % (
            "{:,.0f}".format(salary), base, actual_days, "{:,.0f}".format(pay))
        # 强制不计薪（salary_included=2）：仍入表，实发归 0
        if int(emp.get("salary_included") or 0) == 2:
            pay = 0
            formula = "强制不计薪（不计入实发）"
            flags.append("强制不计薪")

        items.append({
            "emp_no": emp_no,
            "nickname": emp.get("nickname") or "",
            "real_name": emp.get("real_name") or "",
            "position": emp.get("position") or "",
            "status": emp.get("status") or "",
            "day_off": day_off,
            "day_off_label": WD_LABELS[int(day_off) - 1] if day_off and 1 <= int(day_off) <= 7 else "",
            "salary": salary,
            "salary_source": salary_source,
            "base_days": base,
            "range_days": range_days,
            "auto_days": auto_days,
            "leave_days": leave_days,
            "override_days": override,
            "actual_days": actual_days,
            "pay": pay,
            "formula": formula,
            "entry_date": emp.get("entry_date") or "",
            "leave_date": emp.get("leave_date") or "",
            "note": adj.get("note") or "",
            "flags": flags,
        })

    summary = {
        "count": len(items),
        "total_pay": sum(it["pay"] for it in items),
        "days_in_month": D,
        "base_days": base_default,
        "mode": mode,
        "month": month,
    }
    return {"ok": True, "data": {"month": month, "mode": mode,
                                 "days_in_month": D, "base_days": base_default,
                                 "items": items, "summary": summary}}


XLSX_HEADERS = ["工号", "昵称", "越南姓名", "岗位", "休息日", "状态",
                "合同工资", "薪资口径", "应出勤", "自动出勤", "请假", "实发出勤",
                "实发工资", "计算公式", "入职日期", "离职日期", "标记"]


def export_xlsx(items, month, mode, summary=None):
    """生成 xlsx 字节流（openpyxl）"""
    import openpyxl
    from openpyxl.styles import Font, Alignment, PatternFill
    from openpyxl.utils import get_column_letter

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = month or "salary"

    mode_label = "简单（当月天数-5）" if mode != "precise" else "精确（按休息日）"
    ws.append(["月度工资表（底薪折算）", month, "模式：" + mode_label])
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=len(XLSX_HEADERS))
    ws["A1"].font = Font(bold=True, size=13)
    ws["A1"].alignment = Alignment(horizontal="center")
    ws.append(XLSX_HEADERS)
    head_fill = PatternFill("solid", fgColor="EEF2F7")
    for c in range(1, len(XLSX_HEADERS) + 1):
        cell = ws.cell(row=2, column=c)
        cell.font = Font(bold=True)
        cell.fill = head_fill
        cell.alignment = Alignment(horizontal="center", vertical="center")

    for it in items:
        ws.append([
            it["emp_no"], it["nickname"], it["real_name"], it["position"],
            it["day_off_label"], it["status"],
            it["salary"], it["salary_source"], it["base_days"],
            it["auto_days"], it["leave_days"], it["actual_days"],
            it["pay"], it["formula"], it["entry_date"], it["leave_date"],
            "；".join(it.get("flags") or []),
        ])
        r = ws.max_row
        ws.cell(row=r, column=7).number_format = "#,##0"
        ws.cell(row=r, column=13).number_format = "#,##0"

    total = sum(it["pay"] for it in items)
    ws.append(["合计", "%d 人" % len(items), "", "", "", "", "", "", "", "", "",
               "", total, "", "", "", ""])
    last_row = ws.max_row
    ws.cell(row=last_row, column=1).font = Font(bold=True)
    ws.cell(row=last_row, column=13).font = Font(bold=True)
    ws.cell(row=last_row, column=13).number_format = "#,##0"

    widths = [10, 12, 24, 10, 8, 8, 14, 12, 9, 10, 8, 10, 14, 30, 12, 12, 30]
    for i, w in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "A3"

    from io import BytesIO
    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf.getvalue()
