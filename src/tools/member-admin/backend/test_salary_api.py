#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""月度工资表接口冒烟测试（Flask test_client，本地副本库）"""
import json
import os
import sys

os.environ.setdefault("MEMBER_ADMIN_DB", "/tmp/ma-ui-test.db")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import app as A

A.app.config["TESTING"] = True


def client_as(role="super"):
    c = A.app.test_client()
    with c.session_transaction() as s:
        s["user"] = "tester"
        s["role"] = role
    return c


def main():
    c = client_as()
    ok = 0
    fail = []

    # 1. GET monthly (simple)
    r = c.get("/api/salary/monthly?month=2026-11&mode=simple")
    d = r.get_json()
    assert r.status_code == 200 and d["ok"], d
    items = d["data"]["items"]
    watch = {it["emp_no"]: it for it in items if it["emp_no"] in
             ("00054", "00056", "00013", "00072", "00076", "00077", "00063", "00065", "00066", "00069")}
    expect = {"00054": 4158000, "00056": 4158000, "00013": 4400000, "00076": 1540000,
              "00077": 660000, "00063": 7676000, "00065": 7676000, "00066": 7676000,
              "00069": 7676000}
    for emp, pay in expect.items():
        got = watch[emp]["pay"] if emp in watch else None
        if got == pay:
            ok += 1
        else:
            fail.append("simple %s 期望%s 实得%s" % (emp, pay, got))
    print("[1] GET monthly simple: %d 人, 合计 %s" % (len(items), format(d["data"]["summary"]["total_pay"], ",")))

    # 2. GET monthly (precise) — Mi 应变 6 天
    r = c.get("/api/salary/monthly?month=2026-11&mode=precise")
    d2 = r.get_json()
    mi = [it for it in d2["data"]["items"] if it["emp_no"] == "00076"][0]
    print("[2] precise Mi auto_days=%s (期望 6)" % mi["auto_days"])
    if mi["auto_days"] == 6:
        ok += 1
    else:
        fail.append("precise Mi auto_days 期望 6 实得 %s" % mi["auto_days"])

    # 3. POST adjust：给 00077 kudo 请假 1 天
    r = c.post("/api/salary/adjust", json={"month": "2026-11",
                                           "rows": [{"emp_no": "00077", "leave_days": 1, "note": "测试"}]})
    assert r.get_json()["ok"], r.get_json()
    r = c.get("/api/salary/monthly?month=2026-11&mode=simple")
    ku = [it for it in r.get_json()["data"]["items"] if it["emp_no"] == "00077"][0]
    print("[3] adjust 后 kudo 请假=%s 实发=%s" % (ku["leave_days"], format(ku["pay"], ",")))
    if ku["leave_days"] == 1 and ku["actual_days"] == 2:
        ok += 1
    else:
        fail.append("adjust 后 kudo 异常: %s" % ku)

    # 4. POST snapshot
    r = c.post("/api/salary/snapshot", json={"month": "2026-11", "mode": "simple", "remark": "冒烟测试"})
    d = r.get_json()
    assert d["ok"], d
    sid = d["data"]["id"]
    print("[4] snapshot id=%s count=%s total=%s" % (sid, d["data"]["summary"]["count"],
                                                    format(d["data"]["summary"]["total_pay"], ",")))
    ok += 1

    # 5. GET snapshots
    r = c.get("/api/salary/snapshots?month=2026-11")
    lst = r.get_json()["data"]
    print("[5] snapshots: %d 条" % len(lst))
    if lst and lst[0]["id"] == sid:
        ok += 1
    else:
        fail.append("snapshot 列表异常: %s" % lst[:1])

    # 6. xlsx 导出
    r = c.get("/api/salary/monthly.xlsx?month=2026-11&mode=simple")
    print("[6] monthly.xlsx: status=%s bytes=%s" % (r.status_code, len(r.data)))
    if r.status_code == 200 and len(r.data) > 3000:
        ok += 1
    else:
        fail.append("xlsx 导出异常 status=%s len=%s" % (r.status_code, len(r.data)))

    # 7. snapshot xlsx
    r = c.get("/api/salary/snapshot/%d.xlsx" % sid)
    print("[7] snapshot.xlsx: status=%s bytes=%s" % (r.status_code, len(r.data)))
    if r.status_code == 200 and len(r.data) > 3000:
        ok += 1
    else:
        fail.append("snapshot xlsx 异常 %s" % r.status_code)

    # 8. sync-dayoff
    r = c.post("/api/salary/sync-dayoff", json={})
    d = r.get_json()
    print("[8] sync-dayoff: matched=%d unmatched=%d skipped=%d" % (
        len(d["data"]["matched"]), len(d["data"]["unmatched"]), len(d["data"]["skipped_existing"])))
    ok += 1

    # 9. 权限：viewer 访问应 403
    cv = client_as("viewer")
    r = cv.get("/api/salary/monthly?month=2026-11")
    print("[9] viewer 访问 status=%s (期望 403)" % r.status_code)
    if r.status_code == 403:
        ok += 1
    else:
        fail.append("viewer 未拦截: %s" % r.status_code)

    # 10. 删除快照
    r = c.delete("/api/salary/snapshot/%d" % sid)
    print("[10] delete snapshot status=%s" % r.status_code)
    if r.status_code == 200 and r.get_json()["ok"]:
        ok += 1
    else:
        fail.append("删除快照失败")

    print("\n===== 通过 %d 项，失败 %d 项 =====" % (ok, len(fail)))
    for f in fail:
        print("  ✗", f)
    return 0 if not fail else 1


if __name__ == "__main__":
    sys.exit(main())
