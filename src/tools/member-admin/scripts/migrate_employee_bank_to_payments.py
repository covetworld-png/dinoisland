#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""一次性迁移（幂等）：employees 人事字段里的银行/账号 → payment_accounts 收款账户。

背景：员工详情抽屉「收款账户」区块读 payment_accounts；历史数据有一部分只填在
employees.account_holder/bank/account/payee_phone，从未在收款账户模块建档，导致
详情页收款账户显示为空。

规则：仅对「employees.bank/account 非空 且 payment_accounts 无该员工任何记录」的
员工补建一条 account_type='银行账户'，原字段原样带入。执行前应备份 members.db。

用法：MEMBER_ADMIN_DB=<db路径> python3 migrate_employee_bank_to_payments.py
"""
import datetime
import os
import sqlite3
import sys

DB = os.environ.get(
    "MEMBER_ADMIN_DB",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend", "members.db"),
)


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def main():
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        """
        SELECT e.id, e.emp_no, e.nickname, e.account_holder, e.bank, e.account, e.payee_phone
        FROM employees e
        WHERE e.bank IS NOT NULL AND e.bank != ''
          AND e.account IS NOT NULL AND e.account != ''
          AND NOT EXISTS (SELECT 1 FROM payment_accounts p WHERE p.employee_id = e.id)
        """
    ).fetchall()
    if not rows:
        print("无需迁移：无员工有银行信息但缺收款账户记录")
        return
    t = now()
    for r in rows:
        conn.execute(
            """
            INSERT INTO payment_accounts
                (employee_id, account_type, account_name, account_no, bank_name, phone, remark, created_at, updated_at)
            VALUES (?, '银行账户', ?, ?, ?, ?, '由 employees 人事字段自动迁移（20261208）', ?, ?)
            """,
            (r["id"], r["account_holder"] or "", r["account"], r["bank"] or "",
             r["payee_phone"] or "", t, t),
        )
        conn.execute(
            """
            INSERT INTO audit_logs (actor, action, entity_type, entity_id, entity_label, changes, ip, created_at)
            VALUES ('migration', 'create', 'payment_account', ?, ?, ?, '', ?)
            """,
            (
                conn.execute("SELECT last_insert_rowid() AS rid").fetchone()["rid"],
                "emp_no=%s 银行信息自动迁移" % r["emp_no"],
                '{"remark": {"before": "", "after": "由 employees 人事字段自动迁移（20261208）"}}',
                t,
            ),
        )
        print("补建: emp_no=%s %s %s %s" % (r["emp_no"], r["nickname"], r["bank"], r["account"]))
    conn.commit()
    conn.close()
    print("完成，共补建 %d 条" % len(rows))


if __name__ == "__main__":
    sys.exit(main())
