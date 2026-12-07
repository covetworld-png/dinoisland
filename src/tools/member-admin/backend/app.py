#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# =====================================================================
# MA（Member Admin）后端 - 部署规范（硬性，编辑本文件前必读）
#
# [部署红线 - 违反即事故]
# 1. prod 部署必须等用户显式指令（"上 prod" / "部署生产"），禁止自主双端同步
# 2. 所有改动顺序：本地校验 -> 部署 test 验证 -> 用户确认 -> 才可 prod
# 3. 编码前先备份：cp 本文件 xxx.bak-$(date)，改数据前备份目标库到 /opt/backups/
# 4. 修改后提交 git（push 需用户显式确认）
# 5. 违例示例（2026-09-12）：昵称列/改名告警未经确认直接上 prod —— 禁止再犯
# =====================================================================
import os
import re
import json
import uuid
import secrets
import sqlite3
from functools import wraps
from io import BytesIO

from flask import Flask, request, session, jsonify, send_file, abort, Response
from werkzeug.security import generate_password_hash, check_password_hash

from config import (SECRET_KEY, SESSION_COOKIE_NAME, SESSION_COOKIE_PATH,
                    UPLOAD_DIR, MAX_UPLOAD_MB, ALLOWED_IMAGE_EXT, META,
                    DOMAIN_CODES, POSITION_CODES, EMP_TYPE_CODES, DATABASE_PATH,
                    CHECKIN_DB, CHECKIN_GUILD_ID)
import models
from models import (init_db, get_db, get_by_id, insert_row, update_row, delete_row,
                    list_rows, TABLE_FIELDS, ENTITY_LABEL_FIELD, now)
import vietqr
from audit import log_change, list_logs
import audit
import salary_engine
import gm_client
import notifier
from game_data import get_game_data
from query_engine import run_query, run_commission, list_leaders
from payroll_md import generate_payroll_pdf, generate_payroll_zip

app = Flask(__name__)
app.secret_key = SECRET_KEY
app.config["SESSION_COOKIE_NAME"] = SESSION_COOKIE_NAME
app.config["SESSION_COOKIE_PATH"] = SESSION_COOKIE_PATH
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_MB * 1024 * 1024

# 场次签到使用 discord-checkin 的 SQLite 数据库（只读/写签到相关表）
MEMBER_ADMIN_DB = os.environ.get("MEMBER_ADMIN_DB", DATABASE_PATH)

os.makedirs(UPLOAD_DIR, exist_ok=True)
init_db()

# 场次签到使用 discord-checkin 的 SQLite 数据库（只读/写签到相关表）
CHECKIN_DB_PATH = CHECKIN_DB

# 初始管理员：首次启动且环境变量提供密码时创建
ADMIN_USERNAME = os.environ.get("ADMIN_USERNAME", "robo")
_admin_pwd = os.environ.get("ADMIN_INITIAL_PASSWORD", "")
if _admin_pwd:
    conn = get_db()
    if not conn.execute("SELECT 1 FROM admin_users WHERE username = ?", (ADMIN_USERNAME,)).fetchone():
        conn.execute("INSERT INTO admin_users (username, password_hash, created_at) VALUES (?, ?, ?)",
                     (ADMIN_USERNAME, generate_password_hash(_admin_pwd), now()))
        conn.commit()
    conn.close()


# ---------- 鉴权 ----------

def login_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        if not session.get("user"):
            return jsonify({"ok": False, "error": "未登录"}), 401
        return f(*args, **kwargs)
    return wrapper


ROLES = {"super": "超级管理员", "admin": "管理员", "viewer": "特殊用户", "operator": "场控", "hr": "HR"}


def write_required(f):
    """写操作：super/admin 全模块可用；viewer（特殊用户）只读；operator（场控）仅签到/绑定/认领可写；
    hr 可写：签到/绑定/认领/PID映射/员工/消息中心。其余写接口一律 403。"""
    @wraps(f)
    def wrapper(*args, **kwargs):
        if not session.get("user"):
            return jsonify({"ok": False, "error": "未登录"}), 401
        role = session.get("role")
        if role in ("super", "admin"):
            return f(*args, **kwargs)
        if role == "operator" and request.path.startswith(("/api/checkin/", "/api/binding/", "/api/claim/")):
            return f(*args, **kwargs)
        if role == "hr" and request.path.startswith((
                "/api/checkin/", "/api/binding/", "/api/claim/", "/api/pids/",
                "/api/live_employees", "/api/inbox/", "/api/self/")):
            return f(*args, **kwargs)
        return jsonify({"ok": False, "error": "无编辑权限（只读或超出角色范围）"}), 403
    return wrapper


def super_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        if not session.get("user"):
            return jsonify({"ok": False, "error": "未登录"}), 401
        if session.get("role") != "super":
            return jsonify({"ok": False, "error": "仅超级管理员可操作"}), 403
        return f(*args, **kwargs)
    return wrapper


def admin_required(f):
    """查询类操作：super/admin 可用；viewer 只能查看业务数据和快照"""
    @wraps(f)
    def wrapper(*args, **kwargs):
        if not session.get("user"):
            return jsonify({"ok": False, "error": "未登录"}), 401
        if session.get("role") not in ("super", "admin"):
            return jsonify({"ok": False, "error": "查询权限需管理员及以上"}), 403
        return f(*args, **kwargs)
    return wrapper


def client_ip():
    return request.headers.get("X-Real-IP") or request.remote_addr or ""


@app.post("/api/login")
def login():
    data = request.get_json(force=True, silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    conn = get_db()
    # 登录锁定：失败 3 次锁 10 分钟
    lock = conn.execute("SELECT * FROM login_security WHERE username = ?", (username,)).fetchone()
    if lock and lock["locked_until"] and lock["locked_until"] > now():
        conn.close()
        return jsonify({"ok": False,
                        "error": f"账号已锁定，请于 {lock['locked_until']} 后再试"}), 423
    user = conn.execute("SELECT * FROM admin_users WHERE username = ?", (username,)).fetchone()
    if not user or not check_password_hash(user["password_hash"], password):
        fails = (lock["fail_count"] if lock else 0) + 1
        locked_until = None
        if fails >= 3:
            from datetime import datetime, timedelta
            locked_until = (datetime.now() + timedelta(minutes=10)).strftime("%Y-%m-%d %H:%M:%S")
            fails = 0
        conn.execute(
            "INSERT INTO login_security (username, fail_count, locked_until) VALUES (?, ?, ?)"
            " ON CONFLICT(username) DO UPDATE SET fail_count = ?, locked_until = ?",
            (username, fails, locked_until, fails, locked_until))
        conn.commit()
        conn.close()
        if locked_until:
            return jsonify({"ok": False,
                            "error": f"连续失败 3 次，账号锁定 2 小时（至 {locked_until}）"}), 423
        return jsonify({"ok": False, "error": f"用户名或密码错误（{fails}/3 次后锁定）"}), 401
    conn.execute(
        "INSERT INTO login_security (username, fail_count, locked_until) VALUES (?, 0, NULL)"
        " ON CONFLICT(username) DO UPDATE SET fail_count = 0, locked_until = NULL",
        (username,))
    conn.commit()
    role = user["role"] if "role" in user.keys() else "admin"
    session["user"] = username
    session["role"] = role
    conn.close()
    log_change(username, "login", "admin_user", user["id"], username, ip=client_ip())
    return jsonify({"ok": True, "data": {"username": username, "role": role}})


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify({"ok": True})


@app.get("/api/me")
def me():
    username = session.get("user")
    role = session.get("role")
    if username and not role:  # 旧会话无 role，回源数据库
        conn = get_db()
        row = conn.execute("SELECT role FROM admin_users WHERE username = ?",
                           (username,)).fetchone()
        conn.close()
        role = (row["role"] if row and "role" in row.keys() else None) or "admin"
        session["role"] = role
    return jsonify({"ok": True, "data": {"username": username, "role": role}})


@app.post("/api/change-password")
@login_required
def change_password():
    data = request.get_json(force=True, silent=True) or {}
    old, new = data.get("old_password") or "", data.get("new_password") or ""
    if len(new) < 6:
        return jsonify({"ok": False, "error": "新密码至少 6 位"}), 400
    conn = get_db()
    user = conn.execute("SELECT * FROM admin_users WHERE username = ?", (session["user"],)).fetchone()
    if not user or not check_password_hash(user["password_hash"], old):
        conn.close()
        return jsonify({"ok": False, "error": "原密码错误"}), 400
    conn.execute("UPDATE admin_users SET password_hash = ? WHERE id = ?",
                 (generate_password_hash(new), user["id"]))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


def guild_label(g, with_status=False):
    """军团拼接展示：(Q110)THIÊN HÀ（天河）"""
    server = g.get("server") or ""
    letter = server[0] if server else ""
    gid = g.get("game_guild_id") or ""
    prefix = f"({letter}{gid})" if gid else ""
    name = g.get("name") or ""
    cn = g.get("cn_name") or ""
    if cn and f"（{cn}）" in name:  # 名称已含中文括号则不重复
        cn = ""
    label = f"{prefix}{name}（{cn}）" if cn else f"{prefix}{name}"
    if with_status and g.get("status"):
        label += f"（{g['status']}）"
    return label


# ---------- 元数据 ----------

@app.get("/api/meta")
@login_required
def meta():
    conn = get_db()
    servers = [r["server"] for r in conn.execute(
        "SELECT DISTINCT server FROM guilds WHERE server != '' ORDER BY server").fetchall()]
    conn.close()
    data = dict(META)
    data["servers"] = servers
    return jsonify({"ok": True, "data": data})


# ---------- 通用 CRUD ----------

ENTITY_CONFIG = {
    "employees": {"keyword_fields": ["nickname", "emp_no", "real_name", "cn_name", "remark"],
                  "filter_fields": ["position", "status"],
                  "default_exclude": {"status": "离职"}},
    "guilds": {"keyword_fields": ["name", "game_guild_id", "remark"],
               "filter_fields": ["server", "status", "operation_type", "leader_employee_id"]},
    "game_accounts": {"keyword_fields": ["game_uid", "nickname", "tiktok_account", "remark"],
                      "filter_fields": ["status", "employee_id", "guild_id"]},
    "payment_accounts": {"keyword_fields": ["account_name", "account_no", "bank_name", "remark"],
                         "filter_fields": ["account_type", "employee_id"],
                         "join_filters": {"employee_status": ("employee_id", "employees", "status")}},
    "sql_scripts": {"keyword_fields": ["name", "description"],
                    "filter_fields": [], "list_min_role": "admin"},
    "commission_snapshots": {"keyword_fields": ["month", "remark", "created_by"],
                             "filter_fields": ["month"]},
    "live_employees": {"keyword_fields": ["nickname", "emp_no", "real_name", "cn_name", "alias", "remark"],
                       "filter_fields": ["position", "emp_type", "status", "domain"],
                       "order_by": "emp_no ASC"},
    "player_mapping": {"keyword_fields": ["player_name", "emp_no", "discord", "remark"],
                       "filter_fields": []},
}

ENTITY_TYPE_MAP = {
    "employees": "employee", "guilds": "guild",
    "game_accounts": "account", "payment_accounts": "payment_account",
    "sql_scripts": "sql_script",
    "commission_snapshots": "commission_snapshot",
    "live_employees": "live_employee",
    "player_mapping": "player_mapping",
    "game_ban_requests": "game_ban_request",
}


def _page_args():
    page = max(int(request.args.get("page", 1) or 1), 1)
    page_size = min(max(int(request.args.get("page_size", 20) or 20), 1), 200)
    return page, page_size


def _derive_live_codes(data, before=None):
    """live_employees 派生代码字段：以提交值优先、原值兑底，防止界面改文本后代码失效。"""
    src = dict(before or {})
    src.update(data)
    data["domain_code"] = DOMAIN_CODES.get(src.get("domain", ""), "")
    data["position_code"] = POSITION_CODES.get(src.get("position", ""), "")
    data["emp_type_code"] = EMP_TYPE_CODES.get(src.get("emp_type", ""), "")


_PD_ID_CACHE = {"ts": 0, "map": {}}
_PD_ID_CACHE_TTL = 600  # live_player 变动极少，10min 内存缓存避免每次开表都建远程 MySQL 连接


def _fold_name(x):
    """昵称折叠：NFKC 归一 + 去音标 + 压缩空白，用于模糊匹配（越南语昵称大小写/音标差异）。"""
    import unicodedata as _ud
    import re as _re
    y = _ud.normalize('NFKC', str(x or '').strip().lower())
    y = ''.join(c for c in _ud.normalize('NFD', y) if _ud.category(c) != 'Mn')
    return _re.sub(r'\s+', ' ', y).strip()


def _pd_id_map():
    """name(nick/player_name, 折叠) -> live_player.id，带 TTL 缓存；查询失败时用旧缓存兜底。"""
    import time
    now_t = time.time()
    if _PD_ID_CACHE["map"] and now_t - _PD_ID_CACHE["ts"] < _PD_ID_CACHE_TTL:
        return _PD_ID_CACHE["map"]
    try:
        import os
        import pymysql
        conn = pymysql.connect(
            host=os.environ['LIVE_MYSQL_HOST'], port=int(os.environ['LIVE_MYSQL_PORT']),
            user=os.environ['LIVE_MYSQL_USER'], password=os.environ['LIVE_MYSQL_PASSWORD'],
            database=os.environ['LIVE_MYSQL_DB'], charset='utf8mb4',
            connect_timeout=5, read_timeout=10,
            cursorclass=pymysql.cursors.DictCursor)
        cur = conn.cursor()
        cur.execute("SELECT id, player_name, nick_name FROM live_player")
        name2id = {}
        for r in cur.fetchall():
            for key in (r["player_name"], r["nick_name"]):
                f = _fold_name(key) if key else None
                if f and f not in name2id:
                    name2id[f] = r["id"]
        conn.close()
        _PD_ID_CACHE.update(ts=now_t, map=name2id)
    except Exception as e:
        print(f"[MA] pd_id map refresh failed (用旧缓存): {e}", flush=True)
    return _PD_ID_CACHE["map"]


def _attach_pd_ids(rows):
    """player_mapping 列表附加 pd ID：优先读本地列（staff_sync 每日补缺落库）；
    本地为空的行用 live_player 映射缓存兜底展示（只补缺不覆盖，不写库）。"""
    m = _pd_id_map()
    for row in rows:
        local = row.get("pd_id")
        if local:
            continue  # 本地已有值，永不覆盖
        row["pd_id"] = m.get(_fold_name(row.get("player_name") or ""), "")

def _source_staff_conn():
    """源库（live_schema）连接，复用 _pd_id_map 同款凭据来源。"""
    import os
    import pymysql
    return pymysql.connect(
        host=os.environ['LIVE_MYSQL_HOST'], port=int(os.environ['LIVE_MYSQL_PORT']),
        user=os.environ['LIVE_MYSQL_USER'], password=os.environ['LIVE_MYSQL_PASSWORD'],
        database=os.environ['LIVE_MYSQL_DB'], charset='utf8mb4',
        connect_timeout=5, read_timeout=10,
        cursorclass=pymysql.cursors.DictCursor)


@app.get("/api/source/staff")
@login_required
@write_required
def source_staff_list():
    """源库待建档员工列表：源 staff_info 有、MA live_employees 未建档（emp_no 不在 MA）。
    供新增员工表单「从源头导入」选择（只读，不写任何表）。
    与消息中心「新员工待建档」判定口径一致（源有 MA 无）。"""
    kw = (request.args.get("kw") or "").strip()
    try:
        conn = _source_staff_conn()
        cur = conn.cursor()
        sql = ("SELECT staff_no, name_vn, name_cn, nick_name, discord_name, staff_status, "
               "emp_position, emp_type, entry_date FROM staff_info "
               "WHERE emp_domain='L' AND staff_no IS NOT NULL AND staff_no != ''")
        args = []
        if kw:
            sql += " AND (staff_no LIKE %s OR name_vn LIKE %s OR name_cn LIKE %s OR nick_name LIKE %s OR discord_name LIKE %s)"
            like = '%' + kw + '%'
            args = [like] * 5
        sql += " ORDER BY staff_no"
        cur.execute(sql, args)
        rows = cur.fetchall()
        conn.close()
        # 过滤：MA live_employees 已建档的 emp_no 不列出（待建档 = 源有 MA 无）
        mconn = get_db()
        try:
            built = {r[0] for r in mconn.execute(
                "SELECT emp_no FROM live_employees WHERE emp_no != ''")}
        finally:
            mconn.close()
        pending = [r for r in rows if r["staff_no"] not in built]
        return jsonify({"ok": True, "data": pending})
    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({"ok": False, "error": "源库查询失败: " + str(e)}), 500


@app.get("/api/source/staff/<staff_no>")
@login_required
@write_required
def source_staff_detail(staff_no):
    """源库单个员工全字段：供「从源头导入」回填表单。只读。"""
    try:
        conn = _source_staff_conn()
        cur = conn.cursor()
        cur.execute("SELECT * FROM staff_info WHERE emp_domain='L' AND staff_no=%s", (staff_no,))
        row = cur.fetchone()
        if not row:
            conn.close()
            return jsonify({"ok": False, "error": "源库无此员工"}), 404
        # 银行账户：源 staff_account 专用账户表（优先本人 is_self=1，有效 status=0，最新更新）
        cur.execute("SELECT bank_name, account_no, account_name, account_mobile FROM staff_account "
                    "WHERE staff_id=%s AND account_status=0 "
                    "ORDER BY is_self DESC, update_time DESC, id DESC LIMIT 1", (row["id"],))
        acct = cur.fetchone()
        row["bank"] = (acct["bank_name"] or "").strip() if acct else ""
        row["account"] = (acct["account_no"] or "").strip() if acct else ""
        row["account_holder"] = (acct["account_name"] or "").strip() if acct else ""
        row["payee_phone"] = (acct["account_mobile"] or "").strip() if acct else ""
        conn.close()
        # 与 MA live_employees 实时比对（同 staff_watch 对账口径：源空不提示、占位过滤、格式归一）
        ma = None
        try:
            mdb = get_db()
            ma = mdb.execute("SELECT * FROM live_employees WHERE trim(emp_no)=?", (staff_no,)).fetchone()
            mdb.close()
        except Exception:
            ma = None
        diffs = []
        if ma:
            import re as _re, unicodedata as _ud
            def _fold(s):
                if not s:
                    return ""
                x = _ud.normalize("NFKC", str(s).strip().lower())
                x = "".join(c for c in _ud.normalize("NFD", x) if _ud.category(c) != "Mn")
                return _re.sub(r"\s+", " ", x).strip()
            _pairs = [
                ('name_vn', 'real_name', '真实姓名', None),
                ('name_cn', 'cn_name', '中文名', None),
                ('nick_name', 'nickname', '昵称', None),
                ('discord_name', 'discord', 'Discord', 'discord'),
                ('staff_mobile', 'phone_zalo', '电话', None),
                ('id_card', 'id_card', '身份证', 'idcard'),
                ('staff_gender', 'gender', '性别', 'str'),
                ('emp_type', 'emp_type', '雇佣类型', 'emp_type'),
                ('staff_birthday', 'birth_date', '生日', 'str'),
                ('staff_email', 'email', '邮箱', None),
            ]
            for sk, mk, label, conv in _pairs:
                sv = row.get(sk)
                if sv is None or str(sv).strip() == '':
                    continue  # 源空不比对
                sv = str(sv).strip()
                if conv == 'str':
                    sv = sv[:10]
                elif conv == 'emp_type':
                    sv = {'1': '全职', '2': '兼职'}.get(sv, sv)
                elif conv == 'discord':
                    sv = sv.split('(')[0].strip()
                elif conv == 'idcard' and len(sv) < 6:
                    continue  # 源占位脏数据
                mv = str(ma[mk] or '').strip()
                if sv != mv:
                    diffs.append({'field': mk, 'label': label, 'ma': mv, 'src': sv})
        row["field_diff"] = diffs
        row["ma_id"] = ma["id"] if ma else None
        # 日期/Decimal 序列化
        import datetime
        for k, v in list(row.items()):
            if isinstance(v, (datetime.date, datetime.datetime)):
                row[k] = v.strftime('%Y-%m-%d')
        return jsonify({"ok": True, "data": row})
    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({"ok": False, "error": "源库查询失败: " + str(e)}), 500


def _register_crud(table):
    cfg = ENTITY_CONFIG[table]
    entity_type = ENTITY_TYPE_MAP[table]
    label_field = ENTITY_LABEL_FIELD[table]

    def list_view():
        if cfg.get("list_min_role") == "admin" and session.get("role") not in ("super", "admin"):
            return jsonify({"ok": False, "error": "查询权限需管理员及以上"}), 403
        filters = {f: request.args.get(f) for f in cfg["filter_fields"]}
        exclude = {k: v for k, v in (cfg.get("default_exclude") or {}).items()
                   if not filters.get(k)}
        join_filters = []
        for param, (fk_col, ref_table, ref_col) in (cfg.get("join_filters") or {}).items():
            val = request.args.get(param)
            if val not in (None, "", "all"):
                join_filters.append((fk_col, ref_table, ref_col, val))
        page, page_size = _page_args()
        # 排序：sort/order 白名单校验（列名必须是表白名单字段），防 SQL 注入
        sort = (request.args.get("sort") or "").strip()
        order = (request.args.get("order") or "asc").strip().lower()
        sortable_cols = set(TABLE_FIELDS.get(table) or [])
        if sort in sortable_cols and order in ("asc", "desc"):
            order_by = f"{sort} {order.upper()}"
        else:
            order_by = cfg.get("order_by")
        rows, total = list_rows(table, filters, request.args.get("keyword", "").strip(),
                                cfg["keyword_fields"], page, page_size, exclude=exclude,
                                join_filters=join_filters, order_by=order_by)
        if table == "player_mapping":
            _attach_pd_ids(rows)
        return jsonify({"ok": True, "data": {"items": rows, "total": total,
                                             "page": page, "page_size": page_size}})

    def create_view():
        data = request.get_json(force=True, silent=True) or {}
        if table in ("employees", "live_employees"):
            ld = str(data.get("leave_date") or "").strip()
            st = str(data.get("status") or "").strip()
            if ld and st != "离职":
                return jsonify({"ok": False, "error": "已填写离职日期，状态必须为「离职」"}), 400
            if st == "离职" and not ld:
                return jsonify({"ok": False, "error": "状态为「离职」时必须填写离职日期"}), 400
        if table == "live_employees":
            _derive_live_codes(data)
        row_id = insert_row(table, data)
        after = get_by_id(table, row_id)
        log_change(session["user"], "create", entity_type, row_id,
                   str(after.get(label_field) or ""), after=after, ip=client_ip())
        return jsonify({"ok": True, "data": after})

    def update_view(row_id):
        before = get_by_id(table, row_id)
        if not before:
            return jsonify({"ok": False, "error": "记录不存在"}), 404
        data = request.get_json(force=True, silent=True) or {}
        if table in ("employees", "live_employees"):
            ld = str(data.get("leave_date") or "").strip()
            st = str(data.get("status") or "").strip()
            if ld and st != "离职":
                return jsonify({"ok": False, "error": "已填写离职日期，状态必须为「离职」"}), 400
            if st == "离职" and not ld:
                return jsonify({"ok": False, "error": "状态为「离职」时必须填写离职日期"}), 400
        if table == "live_employees" and str(data.get("domain") or "") == "游戏":
            return jsonify({"ok": False, "error": "直播表不支持改为游戏域（两表架构，改字段不会跨表）。游戏域人员请在「游戏管理」直接建档；转岗请先标离职再同号建档"}), 400
        if table == "live_employees":
            _derive_live_codes(data, before)
        update_row(table, row_id, data)
        after = get_by_id(table, row_id)
        log_change(session["user"], "update", entity_type, row_id,
                   str(after.get(label_field) or ""), before=before, after=after, ip=client_ip())
        return jsonify({"ok": True, "data": after})

    def delete_view(row_id):
        before = get_by_id(table, row_id)
        if not before:
            return jsonify({"ok": False, "error": "记录不存在"}), 404
        delete_row(table, row_id)
        log_change(session["user"], "delete", entity_type, row_id,
                   str(before.get(label_field) or ""), before=before, ip=client_ip())
        return jsonify({"ok": True})

    singular = table.rstrip("s")
    app.add_url_rule(f"/api/{table}", f"{table}_list", login_required(list_view), methods=["GET"])
    app.add_url_rule(f"/api/{table}", f"{table}_create", write_required(create_view), methods=["POST"])
    app.add_url_rule(f"/api/{table}/<int:row_id>", f"{singular}_update",
                     write_required(update_view), methods=["PUT"])
    app.add_url_rule(f"/api/{table}/<int:row_id>", f"{singular}_delete",
                     write_required(delete_view), methods=["DELETE"])


for _table in ENTITY_CONFIG:
    _register_crud(_table)


# ---------- 直播员工导出 CSV（格式对齐员工信息表：双表头 + K盾金额） ----------

# (中文表头, 英文字段名, db字段[None=空列], 金额VND→K盾)
LIVE_EXPORT_COLUMNS = [
    ("员工编号", "emp_no", "emp_no", False),
    ("昵称", "nickname", "nickname", False),
    ("别名", "alias", "alias", False),
    ("真实姓名", "real_name", "real_name", False),
    ("中文名", "cn_name", "cn_name", False),
    ("性别", "gender", "gender", False),
    ("业务域", "domain", "domain", False),
    ("业务域代码", "domain_code", "domain_code", False),
    ("岗位", "position", "position", False),
    ("岗位代码", "position_code", "position_code", False),
    ("雇佣类型", "emp_type", "emp_type", False),
    ("雇佣类型代码", "emp_type_code", "emp_type_code", False),
    ("在职状态", "status", "status", False),
    ("是否试用期(1/0)", "is_probation", "is_probation", False),
    ("试用期月数", "probation_months", "probation_months", False),
    ("试用底薪m1(K盾)", "probation_salary_k", "probation_salary", True),
    ("试用底薪m2(K盾)", "probation_salary_m2_k", "probation_salary_m2", True),
    ("底薪(K盾·游戏)", "g_base_salary_k", None, False),
    ("岗位津贴(K盾·游戏)", "g_position_allowance_k", None, False),
    ("GM津贴(K盾·游戏)", "g_gm_allowance_k", None, False),
    ("分成比例(游戏)", "g_commission_rate", None, False),
    ("转正底薪(K盾·直播)", "l_formal_salary_k", "formal_salary", True),
    ("缴纳保险(K盾·直播)", "l_insurance_k", "insurance", True),
    ("出勤补贴(直播)", "l_attendance_allowance_k", "attendance_allowance", True),
    ("餐补(K盾·直播)", "l_meal_allowance_k", "meal_allowance", True),
    ("住房补贴(K盾·直播)", "l_housing_allowance_k", "housing_allowance", True),
    ("交通补贴(K盾·直播)", "l_transport_allowance_k", "transport_allowance", True),
    ("薪资结构", "salary_mode", "salary_mode", False),
    ("直播分成比例", "commission_rate", "commission_rate", False),
    ("分成阶梯(JSON)", "commission_tiers", "commission_tiers", False),
    ("商单分成比例", "biz_commission_rate", "biz_commission_rate", False),
    ("导演等级(S/A/B)", "director_level", "director_level", False),
    ("YouTube分成比例", "youtube_commission_rate", "youtube_commission_rate", False),
    ("入职日期", "entry_date", "entry_date", False),
    ("离职日期", "leave_date", "leave_date", False),
    ("系统ID", "sys_id", "sys_id", False),
    ("系统角色(多值,逗号分隔)", "sys_role", "sys_role", False),
    ("账户人(非本人时填)", "account_holder", "account_holder", False),
    ("银行", "bank", "bank", False),
    ("银行账号", "account", "account", False),
    ("收款人手机号", "payee_phone", "payee_phone", False),
    ("联系电话/zalo", "phone_zalo", "phone_zalo", False),
    ("Discord 昵称", "discord", "discord", False),
    ("TikTok直播账号", "tiktok_live", "tiktok_live", False),
    ("TikTok剪辑账号", "tiktok_clip", "tiktok_clip", False),
    ("TikTok个人小号", "tiktok_personal", "tiktok_personal", False),
    ("出生日期", "birth_date", "birth_date", False),
    ("电子邮箱", "email", "email", False),
    ("家庭地址", "address", "address", False),
    ("身份证", "id_card", "id_card", False),
    ("紧急联系人", "emergency_contact", "emergency_contact", False),
    ("联系人关系", "emergency_relation", "emergency_relation", False),
    ("紧急联系电话", "emergency_phone", "emergency_phone", False),
    ("备注", "remark", "remark", False),
]


@app.get("/api/live_employees/export")
@login_required
def live_employees_export():
    import csv
    import io
    from datetime import datetime as _dt
    conn = get_db()
    rows = conn.execute("SELECT * FROM live_employees ORDER BY emp_no ASC").fetchall()
    buf = io.StringIO()
    buf.write("\ufeff")  # BOM，Excel 识别 UTF-8
    w = csv.writer(buf)
    w.writerow([c[0] for c in LIVE_EXPORT_COLUMNS])
    w.writerow([c[1] for c in LIVE_EXPORT_COLUMNS])
    for r in rows:
        keys = r.keys()
        line = []
        for _, _, col, is_money in LIVE_EXPORT_COLUMNS:
            if col is None or col not in keys:
                line.append("")
                continue
            v = r[col]
            if is_money:
                line.append(int(v / 1000) if v else "")
            elif col == "salary_mode":
                # 数字编码 → 中文（与源头一致：1纯底薪 2纯分成-固定 3底薪+分成 4底薪+阶梯分成 5计件）
                sm = {"1": "纯底薪", "2": "纯分成-固定", "3": "底薪+分成", "4": "底薪+阶梯分成", "5": "计件"}
                line.append(sm.get(str(v), "" if v is None else v))
            elif col == "gender":
                # 数字编码 → 中文（1=男 2=女）
                gd = {"1": "男", "2": "女"}
                line.append(gd.get(str(v), "" if v is None else v))
            else:
                line.append("" if v is None else v)
        w.writerow(line)
    fname = "live_employees_%s.csv" % _dt.now().strftime("%Y%m%d_%H%M")
    return Response(buf.getvalue(), mimetype="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f"attachment; filename={fname}"})


# ---------- 聚合详情 ----------

@app.get("/api/employees/<int:emp_id>/detail")
@login_required
def employee_detail(emp_id):
    emp = get_by_id("employees", emp_id)
    if not emp:
        return jsonify({"ok": False, "error": "员工不存在"}), 404
    conn = get_db()
    guilds = [dict(r) for r in conn.execute(
        "SELECT * FROM guilds WHERE leader_employee_id = ? ORDER BY id DESC", (emp_id,)).fetchall()]
    accounts = [dict(r) for r in conn.execute(
        "SELECT a.*, g.name AS guild_name, g.cn_name AS guild_cn_name, g.game_guild_id AS guild_game_id, g.server AS guild_server "
        "FROM game_accounts a "
        "LEFT JOIN guilds g ON a.guild_id = g.id WHERE a.employee_id = ? ORDER BY a.id DESC",
        (emp_id,)).fetchall()]
    payments = [dict(r) for r in conn.execute(
        "SELECT * FROM payment_accounts WHERE employee_id = ? ORDER BY id DESC", (emp_id,)).fetchall()]
    conn.close()
    return jsonify({"ok": True, "data": {"employee": emp, "guilds": guilds,
                                         "accounts": accounts, "payments": payments}})


@app.get("/api/accounts/<int:acc_id>/game-data")
@login_required
def account_game_data(acc_id):
    acc = get_by_id("game_accounts", acc_id)
    if not acc:
        return jsonify({"ok": False, "error": "账号不存在"}), 404
    result = get_game_data(acc.get("game_uid"))
    return jsonify(result)


# ---------- 下拉选项辅助（员工/军团选择器） ----------

@app.get("/api/options/<string:kind>")
@login_required
def options(kind):
    conn = get_db()
    if kind == "employees":
        rows = conn.execute(
            "SELECT id, nickname, position, status FROM employees ORDER BY nickname").fetchall()
        items = [{"id": r["id"], "label": f'{r["nickname"]}（{r["position"]}·{r["status"]}）'} for r in rows]
    elif kind == "guilds":
        rows = conn.execute("SELECT id, name, cn_name, game_guild_id, server, status FROM guilds ORDER BY name").fetchall()
        items = [{"id": r["id"], "label": guild_label(dict(r))} for r in rows]
    elif kind == "game_guilds":
        # 以游戏内军团 ID 为值（供 SQL 脚本 guild_id 参数下拉）
        rows = conn.execute(
            "SELECT id, name, cn_name, game_guild_id, server, status FROM guilds"
            " WHERE game_guild_id != '' ORDER BY server, CAST(game_guild_id AS INTEGER)").fetchall()
        items = [{"id": r["game_guild_id"], "label": guild_label(dict(r))} for r in rows]
    elif kind == "live_employees":
        # 以 emp_no 为值，供 player_mapping 等按编号关联场景使用；头部追加「已离职」历史遗留选项
        rows = conn.execute(
            "SELECT emp_no, nickname, alias, position, status FROM live_employees"
            " ORDER BY emp_no").fetchall()
        items = [{"id": r["emp_no"],
                  "label": f'{r["nickname"] or r["alias"] or r["emp_no"]}（{r["position"] or "-"}·{r["status"] or "-"}）'} for r in rows]
        items.insert(0, {"id": "LEFT", "label": "已离职（历史遗留）"})
    else:
        conn.close()
        abort(404)
    conn.close()
    return jsonify({"ok": True, "data": items})


# ---------- 图片上传（富文本内嵌） ----------

@app.post("/api/upload/image")
@write_required
def upload_image():
    f = request.files.get("file")
    if not f or not f.filename:
        return jsonify({"ok": False, "error": "未选择文件"}), 400
    ext = os.path.splitext(f.filename)[1].lower()
    if ext not in ALLOWED_IMAGE_EXT:
        return jsonify({"ok": False, "error": f"仅支持 {','.join(ALLOWED_IMAGE_EXT)}"}), 400
    filename = f"{uuid.uuid4().hex}{ext}"
    f.save(os.path.join(UPLOAD_DIR, filename))
    return jsonify({"ok": True, "data": {"url": f"api/files/{filename}"}})


@app.get("/api/files/<path:filename>")
@login_required
def serve_file(filename):
    path = os.path.join(UPLOAD_DIR, os.path.basename(filename))
    if not os.path.isfile(path):
        abort(404)
    return send_file(path)


# ---------- 审计日志 ----------

@app.get("/api/logs")
@login_required
def logs():
    page, page_size = _page_args()
    if page_size > 100:
        page_size = 100
    rows, total = list_logs(
        entity_type=request.args.get("entity_type") or None,
        action=request.args.get("action") or None,
        actor=request.args.get("actor") or None,
        date_from=request.args.get("date_from") or None,
        date_to=request.args.get("date_to") or None,
        page=page, page_size=page_size,
    )
    return jsonify({"ok": True, "data": {"items": rows, "total": total,
                                         "page": page, "page_size": page_size}})


# ---------- 用户管理（仅超级管理员） ----------

@app.get("/api/users")
@super_required
def users_list():
    conn = get_db()
    rows = conn.execute(
        "SELECT id, username, role, created_at FROM admin_users ORDER BY id").fetchall()
    conn.close()
    return jsonify({"ok": True, "data": [dict(r) for r in rows]})


@app.post("/api/users")
@super_required
def users_create():
    data = request.get_json(force=True, silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    role = data.get("role") or "viewer"
    if not username or len(password) < 6:
        return jsonify({"ok": False, "error": "用户名必填，密码至少 6 位"}), 400
    if role not in ROLES:
        return jsonify({"ok": False, "error": "角色无效"}), 400
    conn = get_db()
    if conn.execute("SELECT 1 FROM admin_users WHERE username = ?", (username,)).fetchone():
        conn.close()
        return jsonify({"ok": False, "error": "用户名已存在"}), 400
    cur = conn.execute(
        "INSERT INTO admin_users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)",
        (username, generate_password_hash(password), role, now()))
    conn.commit()
    conn.close()
    log_change(session["user"], "create", "admin_user", cur.lastrowid, username,
               after={"username": username, "role": role}, ip=client_ip())
    return jsonify({"ok": True, "data": {"id": cur.lastrowid, "username": username, "role": role}})


@app.put("/api/users/<int:uid>")
@super_required
def users_update(uid):
    data = request.get_json(force=True, silent=True) or {}
    conn = get_db()
    user = conn.execute("SELECT * FROM admin_users WHERE id = ?", (uid,)).fetchone()
    if not user:
        conn.close()
        return jsonify({"ok": False, "error": "用户不存在"}), 404
    before = dict(user)
    new_role = data.get("role")
    new_pwd = data.get("password")
    if new_role:
        if new_role not in ROLES:
            conn.close()
            return jsonify({"ok": False, "error": "角色无效"}), 400
        conn.execute("UPDATE admin_users SET role = ? WHERE id = ?", (new_role, uid))
    if new_pwd:
        if len(new_pwd) < 6:
            conn.close()
            return jsonify({"ok": False, "error": "密码至少 6 位"}), 400
        conn.execute("UPDATE admin_users SET password_hash = ? WHERE id = ?",
                     (generate_password_hash(new_pwd), uid))
    conn.commit()
    conn.close()
    log_change(session["user"], "update", "admin_user", uid, user["username"],
               before={"role": before.get("role")},
               after={"role": new_role, "password_reset": bool(new_pwd)}, ip=client_ip())
    return jsonify({"ok": True})


@app.delete("/api/users/<int:uid>")
@super_required
def users_delete(uid):
    conn = get_db()
    user = conn.execute("SELECT * FROM admin_users WHERE id = ?", (uid,)).fetchone()
    if not user:
        conn.close()
        return jsonify({"ok": False, "error": "用户不存在"}), 404
    if user["username"] == session["user"]:
        conn.close()
        return jsonify({"ok": False, "error": "不能删除当前登录账号"}), 400
    conn.execute("DELETE FROM admin_users WHERE id = ?", (uid,))
    conn.commit()
    conn.close()
    log_change(session["user"], "delete", "admin_user", uid, user["username"],
               before={"username": user["username"]}, ip=client_ip())
    return jsonify({"ok": True})


# ---------- 只读 SQL 查询 + 月度分成 ----------

@app.post("/api/query/run")
@admin_required
def query_run():
    data = request.get_json(force=True, silent=True) or {}
    result = run_query(data.get("sql"), data.get("params") or {})
    log_change(session["user"], "query", "sql_script", data.get("script_id") or 0,
               (data.get("name") or "")[:80], after={"sql": (data.get("sql") or "")[:500]},
               ip=client_ip())
    return jsonify(result)


@app.get("/api/commission/leaders")
@admin_required
def commission_leaders():
    from config import DATABASE_PATH
    return jsonify({"ok": True, "data": list_leaders(DATABASE_PATH)})


@app.post("/api/commission/run")
@admin_required
def commission_run():
    from config import DATABASE_PATH
    data = request.get_json(force=True, silent=True) or {}
    emp_ids = data.get("employee_ids")
    if emp_ids is not None:
        emp_ids = [int(x) for x in emp_ids if str(x).isdigit()]
    guild_ids = data.get("guild_ids")
    if guild_ids is not None:
        guild_ids = [int(x) for x in guild_ids if str(x).isdigit()]
    gm_ids = data.get("gm_ids")
    if gm_ids is not None:
        gm_ids = [int(x) for x in gm_ids if str(x).isdigit()]
    leader_ids = data.get("leader_ids")
    if leader_ids is not None:
        leader_ids = [int(x) for x in leader_ids if str(x).isdigit()]
    deductions = data.get("deductions")
    additions = data.get("additions")
    result = run_commission(data.get("month", ""), DATABASE_PATH,
                            employee_ids=emp_ids, guild_ids=guild_ids,
                            basis=data.get("basis", "paid"), gm_ids=gm_ids,
                            leader_ids=leader_ids, deductions=deductions,
                            additions=additions)
    log_change(session["user"], "query", "commission", 0, data.get("month", ""),
               ip=client_ip())
    return jsonify(result)


@app.post("/api/commission/save")
@write_required
def commission_save():
    from config import DATABASE_PATH
    data = request.get_json(force=True, silent=True) or {}
    month = data.get("month", "")
    emp_ids = data.get("employee_ids")
    if emp_ids is not None:
        emp_ids = [int(x) for x in emp_ids if str(x).isdigit()]
    guild_ids = data.get("guild_ids")
    if guild_ids is not None:
        guild_ids = [int(x) for x in guild_ids if str(x).isdigit()]
    gm_ids = data.get("gm_ids")
    if gm_ids is not None:
        gm_ids = [int(x) for x in gm_ids if str(x).isdigit()]
    leader_ids = data.get("leader_ids")
    if leader_ids is not None:
        leader_ids = [int(x) for x in leader_ids if str(x).isdigit()]
    deductions = data.get("deductions")
    additions = data.get("additions")
    result = run_commission(month, DATABASE_PATH, employee_ids=emp_ids,
                            guild_ids=guild_ids, basis=data.get("basis", "paid"),
                            gm_ids=gm_ids, leader_ids=leader_ids,
                            deductions=deductions, additions=additions)
    if not result.get("ok"):
        return jsonify(result)
    # 结算防漏检查（20261026）：当月离职员工必须纳入结算；未纳入则要求显式确认
    if not data.get("confirm_skip"):
        conn = get_db()
        left_rows = conn.execute(
            "SELECT id, nickname, leave_date FROM employees"
            " WHERE status = '离职' AND leave_date LIKE ?",
            (month[:7] + "-%",)).fetchall()
        conn.close()
        included = {it.get("employee_id") for it in result["data"]["items"]}
        missing = [{"id": r["id"], "nickname": r["nickname"],
                    "leave_date": r["leave_date"]}
                   for r in left_rows if r["id"] not in included]
        if missing:
            return jsonify({"ok": False, "need_confirm": True,
                            "error": "本月有 %d 名离职员工未纳入本次结算" % len(missing),
                            "missing": missing})
    emp_expectations = data.get("employee_expectations") or {}
    if not isinstance(emp_expectations, dict):
        emp_expectations = {}
    # 将按员工期望写入汇总/明细，方便 PDF 直接读取
    for s in result["data"]["summary"]:
        eid = s.get("employee_id")
        s["expectations"] = str(emp_expectations.get(str(eid), emp_expectations.get(eid, ""))).strip()
    for it in result["data"]["items"]:
        eid = it.get("employee_id")
        it["expectations"] = str(emp_expectations.get(str(eid), emp_expectations.get(eid, ""))).strip()
    payload = {
        "month": month,
        "basis": result["data"].get("basis_key", "paid"),
        "remark": (data.get("remark") or "").strip(),
        "expectations": (data.get("expectations") or "").strip(),
        "employee_expectations": json.dumps(emp_expectations, ensure_ascii=False),
    }
    row_id = insert_row("commission_snapshots", payload)
    # 快照内容与创建人单独写入（不在通用白名单内）
    conn = get_db()
    conn.execute(
        "UPDATE commission_snapshots SET items_json = ?, summary_json = ?, created_by = ? WHERE id = ?",
        (json.dumps(result["data"]["items"], ensure_ascii=False),
         json.dumps(result["data"]["summary"], ensure_ascii=False),
         session["user"], row_id))
    conn.commit()
    conn.close()
    after = get_by_id("commission_snapshots", row_id)
    log_change(session["user"], "create", "commission_snapshot", row_id, month,
               after={"month": month, "remark": payload["remark"],
                      "items": len(result["data"]["items"])}, ip=client_ip())
    return jsonify({"ok": True, "data": after})


@app.get("/api/commission/snapshot/<int:snapshot_id>/payroll.pdf")
@login_required
def commission_payroll_pdf(snapshot_id):
    """下载指定快照的中越双语工资单 PDF（Markdown → PDF）。"""
    row = get_by_id("commission_snapshots", snapshot_id)
    if not row:
        return jsonify({"ok": False, "error": "快照不存在"}), 404
    employee_id = request.args.get("employee_id")
    if employee_id:
        try:
            employee_id = int(employee_id)
        except (TypeError, ValueError):
            employee_id = None
    try:
        pdf_bytes = generate_payroll_pdf(row, employee_id=employee_id)
    except ValueError as e:
        return jsonify({"ok": False, "error": str(e)}), 400
    except RuntimeError as e:
        return jsonify({"ok": False, "error": str(e)}), 500
    month = row.get("month", "payroll")
    if employee_id:
        emp = get_by_id("employees", employee_id)
        nickname = emp.get("nickname") or emp.get("real_name") or str(employee_id) if emp else str(employee_id)
        safe = re.sub(r'[\\/:*?"<>|\s]+', '_', str(nickname)).strip('_')
        filename = f"payroll-{month}-{safe}.pdf"
    else:
        filename = f"payroll-{month}.pdf"
    return send_file(
        BytesIO(pdf_bytes),
        mimetype="application/pdf",
        as_attachment=True,
        download_name=filename,
    )


@app.get("/api/commission/snapshot/<int:snapshot_id>/payroll.zip")
@login_required
def commission_payroll_zip(snapshot_id):
    """下载指定快照的全部员工工资单 PDF 压缩包。"""
    row = get_by_id("commission_snapshots", snapshot_id)
    if not row:
        return jsonify({"ok": False, "error": "快照不存在"}), 404
    try:
        zip_bytes = generate_payroll_zip(row)
    except ValueError as e:
        return jsonify({"ok": False, "error": str(e)}), 400
    except RuntimeError as e:
        return jsonify({"ok": False, "error": str(e)}), 500
    month = row.get("month", "payroll")
    return send_file(
        BytesIO(zip_bytes),
        mimetype="application/zip",
        as_attachment=True,
        download_name=f"payroll-{month}.zip",
    )


# ---------- 月度工资表（底薪折算，20261207） ----------

def _default_salary_month():
    """默认月份：上月（工资一般在次月核算）"""
    from datetime import date as _date
    today = _date.today()
    y, m = (today.year, today.month - 1) if today.month > 1 else (today.year - 1, 12)
    return "%04d-%02d" % (y, m)


@app.get("/api/salary/monthly")
@admin_required
def salary_monthly():
    """月度工资表：按月份+模式算全员底薪（含公式串与异常标记）"""
    month = (request.args.get("month") or _default_salary_month()).strip()
    mode = request.args.get("mode") or "simple"
    return jsonify(salary_engine.compute_monthly(month, mode, DATABASE_PATH))


@app.post("/api/salary/adjust")
@admin_required
def salary_adjust_save():
    """批量保存请假天数（每人每月一条，UPSERT）"""
    data = request.get_json(force=True, silent=True) or {}
    month = (data.get("month") or "").strip()
    if not re.match(r"^\d{4}-\d{2}$", month):
        return jsonify({"ok": False, "error": "月份格式应为 YYYY-MM"}), 400
    rows = data.get("rows") or []
    conn = get_db()
    saved = 0
    for r in rows:
        emp_no = str(r.get("emp_no") or "").strip()
        if not emp_no:
            continue
        try:
            leave = max(0.0, float(r.get("leave_days") or 0))
        except (TypeError, ValueError):
            leave = 0.0
        ov = r.get("override_days")
        if ov in (None, ""):
            ov_val = None
        else:
            try:
                ov_val = max(0.0, float(ov))
            except (TypeError, ValueError):
                ov_val = None
        conn.execute(
            "INSERT INTO salary_month_adjustments"
            " (emp_no, month, leave_days, override_days, note, updated_by, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT(emp_no, month) DO UPDATE SET"
            " leave_days = excluded.leave_days, override_days = excluded.override_days,"
            " note = excluded.note,"
            " updated_by = excluded.updated_by, updated_at = excluded.updated_at",
            (emp_no, month, leave, ov_val, str(r.get("note") or "").strip(),
             session["user"], now()))
        saved += 1
    conn.commit()
    conn.close()
    log_change(session["user"], "update", "salary_adjustment", 0, month,
               after={"month": month, "rows": saved}, ip=client_ip())
    return jsonify({"ok": True, "data": {"saved": saved}})


@app.post("/api/salary/snapshot")
@admin_required
def salary_snapshot_save():
    """按当前月份/模式重算并落快照（同月可多版本）"""
    data = request.get_json(force=True, silent=True) or {}
    month = (data.get("month") or "").strip()
    mode = data.get("mode") or "simple"
    remark = (data.get("remark") or "").strip()
    result = salary_engine.compute_monthly(month, mode, DATABASE_PATH)
    if not result.get("ok"):
        return jsonify(result), 400
    d = result["data"]
    conn = get_db()
    cur = conn.execute(
        "INSERT INTO salary_snapshots"
        " (month, mode, items_json, summary_json, remark, created_by, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)",
        (month, d["mode"], json.dumps(d["items"], ensure_ascii=False),
         json.dumps(d["summary"], ensure_ascii=False), remark,
         session["user"], now()))
    conn.commit()
    sid = cur.lastrowid
    conn.close()
    log_change(session["user"], "create", "salary_snapshot", sid, month,
               after={"month": month, "mode": d["mode"],
                      "count": d["summary"]["count"],
                      "total_pay": d["summary"]["total_pay"]}, ip=client_ip())
    return jsonify({"ok": True, "data": {"id": sid, "summary": d["summary"]}})


@app.get("/api/salary/snapshots")
@admin_required
def salary_snapshots():
    """快照列表（按月份过滤，可空取全部）"""
    month = (request.args.get("month") or "").strip()
    conn = get_db()
    if month:
        rows = conn.execute(
            "SELECT id, month, mode, summary_json, remark, created_by, created_at"
            " FROM salary_snapshots WHERE month = ? ORDER BY id DESC", (month,)).fetchall()
    else:
        rows = conn.execute(
            "SELECT id, month, mode, summary_json, remark, created_by, created_at"
            " FROM salary_snapshots ORDER BY id DESC LIMIT 50").fetchall()
    conn.close()
    out = []
    for r in rows:
        d = dict(r)
        try:
            d["summary"] = json.loads(d.pop("summary_json") or "{}")
        except ValueError:
            d["summary"] = {}
            d.pop("summary_json", None)
        out.append(d)
    return jsonify({"ok": True, "data": out})


@app.delete("/api/salary/snapshot/<int:snapshot_id>")
@admin_required
def salary_snapshot_delete(snapshot_id):
    row = get_by_id("salary_snapshots", snapshot_id)
    if not row:
        return jsonify({"ok": False, "error": "快照不存在"}), 404
    delete_row("salary_snapshots", snapshot_id)
    log_change(session["user"], "delete", "salary_snapshot", snapshot_id,
               row.get("month", ""), before=row, ip=client_ip())
    return jsonify({"ok": True})


@app.get("/api/salary/monthly.xlsx")
@admin_required
def salary_monthly_xlsx():
    month = (request.args.get("month") or _default_salary_month()).strip()
    mode = request.args.get("mode") or "simple"
    result = salary_engine.compute_monthly(month, mode, DATABASE_PATH)
    if not result.get("ok"):
        return jsonify(result), 400
    d = result["data"]
    xlsx = salary_engine.export_xlsx(d["items"], month, d["mode"], d["summary"])
    return send_file(
        BytesIO(xlsx),
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        as_attachment=True,
        download_name="salary-%s-%s.xlsx" % (month, d["mode"]))


@app.get("/api/salary/snapshot/<int:snapshot_id>.xlsx")
@admin_required
def salary_snapshot_xlsx(snapshot_id):
    row = get_by_id("salary_snapshots", snapshot_id)
    if not row:
        return jsonify({"ok": False, "error": "快照不存在"}), 404
    try:
        items = json.loads(row.get("items_json") or "[]")
        summary = json.loads(row.get("summary_json") or "{}")
    except ValueError:
        return jsonify({"ok": False, "error": "快照数据损坏"}), 500
    xlsx = salary_engine.export_xlsx(items, row.get("month", ""), row.get("mode", "simple"), summary)
    # 文件名以快照备注作为后缀（非法字符过滤；备注为空则回退 snap<id>）
    remark = re.sub(r'[\\/:*?"<>|\r\n\t]', '_', (row.get("remark") or "").strip())[:40].strip()
    suffix = remark or ("snap%d" % snapshot_id)
    return send_file(
        BytesIO(xlsx),
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        as_attachment=True,
        download_name="salary-%s-%s.xlsx" % (row.get("month", ""), suffix))


@app.post("/api/salary/sync-dayoff")
@admin_required
def salary_sync_dayoff():
    """从主播源表副本 streamer_users 同步休息日到 live_employees（只补空不覆盖）"""
    conn = get_db()
    src = conn.execute(
        "SELECT streamer_name, nick_name, day_off FROM streamer_users"
        " WHERE day_off IS NOT NULL").fetchall()
    by_name, by_nick = {}, {}
    for r in src:
        nm = (r["streamer_name"] or "").strip().casefold()
        nk = (r["nick_name"] or "").strip().casefold()
        if nm:
            by_name[nm] = r["day_off"]
        if nk:
            by_nick[nk] = r["day_off"]
    emps = conn.execute(
        "SELECT id, emp_no, nickname, real_name, cn_name, day_off"
        " FROM live_employees WHERE COALESCE(domain,'直播') = '直播'").fetchall()
    matched, skipped, unmatched = [], [], []
    for e in emps:
        if e["day_off"]:
            skipped.append(e["emp_no"])
            continue
        day = by_name.get((e["real_name"] or "").strip().casefold())
        if not day:
            day = by_nick.get((e["cn_name"] or "").strip().casefold())
        if not day:
            day = by_nick.get((e["nickname"] or "").strip().casefold())
        if day:
            conn.execute("UPDATE live_employees SET day_off = ?, updated_at = ? WHERE id = ?",
                         (day, now(), e["id"]))
            matched.append({"emp_no": e["emp_no"], "nickname": e["nickname"], "day_off": day})
        else:
            unmatched.append({"emp_no": e["emp_no"], "nickname": e["nickname"]})
    conn.commit()
    conn.close()
    log_change(session["user"], "update", "live_employee", 0, "sync_dayoff",
               after={"matched": len(matched), "unmatched": len(unmatched),
                      "skipped": len(skipped)}, ip=client_ip())
    return jsonify({"ok": True, "data": {"matched": matched, "unmatched": unmatched,
                                         "skipped_existing": skipped}})


# ---------- 场次签到（discord-checkin 数据库） ----------

def _checkin_conn():
    conn = sqlite3.connect(CHECKIN_DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def _session_effective_end(conn, session, end_dt):
    """占比分母裁尾（2026-09-27 用户确认口径）：
    主播下播后挂语音的尾巴不计入总时长——取 min(end, 主播最后离场时刻)，
    与 004-11 backend/db.py get_session_effective_end 同口径（对齐 live_play_detail 120/130min 排班）。
    分子（个人时长）不改动。"""
    from datetime import datetime as _dt
    creator_id = session.get("creator_id")
    channel_id = session.get("voice_channel_id")
    start_time = session.get("start_time")
    if not creator_id or not channel_id or not start_time:
        return end_dt
    until = session.get("end_time") or end_dt.isoformat(sep=" ", timespec="seconds")
    row = conn.execute(
        """SELECT MAX(leave_time) AS last_leave FROM voice_sessions
           WHERE channel_id = ? AND user_id = ?
             AND join_time < ? AND leave_time IS NOT NULL""",
        (str(channel_id), str(creator_id), until),
    ).fetchone()
    last_leave = row["last_leave"] if row and row["last_leave"] else None
    if not last_leave:
        return end_dt
    try:
        ll_dt = _dt.fromisoformat(str(last_leave))
        st_dt = _dt.fromisoformat(str(start_time))
    except (ValueError, TypeError):
        return end_dt
    if ll_dt <= st_dt or ll_dt >= end_dt:
        return end_dt
    return ll_dt

@app.route("/api/checkin/sessions")
@login_required
def get_checkin_sessions():
    """Get sessions list with checkins."""
    import sqlite3
    from datetime import datetime
    try:
        guild_id = CHECKIN_GUILD_ID
        from_date = request.args.get("from", "")
        to_date = request.args.get("to", "")
        page = int(request.args.get("page", 1))
        page_size = int(request.args.get("page_size", 20))

        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        conditions = ["s.guild_id = ?", "s.status != 'cancelled'"]  # cancelled=判定准确的虚假/空场，静默隐藏不 review
        params = [guild_id]

        if from_date:
            conditions.append("date(s.start_time) >= ?")
            params.append(from_date)
        if to_date:
            conditions.append("date(s.start_time) <= ?")
            params.append(to_date)

        where = " AND ".join(conditions)

        count_row = conn.execute(
            f"SELECT COUNT(*) as cnt FROM sessions s WHERE {where}", params
        ).fetchone()
        total = count_row["cnt"] if count_row else 0

        offset = (page - 1) * page_size
        rows = conn.execute(
            f"""SELECT s.*,
                      (SELECT COUNT(*) FROM checkins WHERE session_id = s.id) as checkin_count
               FROM sessions s
               WHERE {where}
               ORDER BY s.start_time DESC
               LIMIT ? OFFSET ?""",
            params + [page_size, offset],
        ).fetchall()

        # ===== 批量预取（20261102）：消除 per-session N+1，场次多时接口从 16s 降到 ~1s =====
        sess_ids = [r["id"] for r in rows]
        chan_ids = list({r["voice_channel_id"] for r in rows if r["voice_channel_id"]})
        all_checkins = {}  # session_id -> [dict]
        if sess_ids:
            _ph = ",".join("?" * len(sess_ids))
            for cr in conn.execute(
                    f"SELECT * FROM checkins WHERE session_id IN ({_ph}) ORDER BY checkin_time ASC",
                    sess_ids):
                all_checkins.setdefault(cr["session_id"], []).append(dict(cr))
        all_voice = {}  # channel_id -> [dict]（时间窗在 Python 侧按场过滤）
        if chan_ids:
            _phc = ",".join("?" * len(chan_ids))
            for vr in conn.execute(
                    f"""SELECT vs.channel_id, vs.user_id, vs.duration_minutes, vs.join_time, vs.leave_time,
                               COALESCE(un.nickname,
                                   (SELECT c2.nickname FROM checkins c2 WHERE c2.user_id = vs.user_id
                                    ORDER BY c2.checkin_time DESC LIMIT 1)) as nickname
                        FROM voice_sessions vs LEFT JOIN user_nicknames un ON vs.user_id = un.user_id
                        WHERE vs.channel_id IN ({_phc}) ORDER BY vs.user_id""",
                    chan_ids):
                all_voice.setdefault(vr["channel_id"], []).append(dict(vr))
        cache_map = {r["alias"]: r["user_id"]
                     for r in conn.execute("SELECT alias, user_id FROM streamer_cache")}
        nick2uid = {}
        for r in conn.execute("SELECT user_id, nickname FROM user_nicknames"):
            if r["nickname"] not in nick2uid:
                nick2uid[r["nickname"]] = r["user_id"]
        emp_map = {}  # lower(昵称/别名) -> discord_nick（在职主播）
        try:
            member_db = os.environ.get("MEMBER_ADMIN_DB", "/opt/member-admin-prod/backend/members.db")
            emp_conn = sqlite3.connect(member_db)
            for e in emp_conn.execute(
                    "SELECT nickname, alias, discord FROM live_employees WHERE status='在职'"):
                d = e["discord"] or e["nickname"]
                for k in (e["nickname"], e["alias"]):
                    if k and k.lower() not in emp_map:
                        emp_map[k.lower()] = d
            emp_conn.close()
        except Exception:
            emp_map = {}

        items = []
        for r in rows:
            s = dict(r)
            # 该场次的语音在场（从预取集合按时间窗过滤）
            voice_users = {}  # user_id -> {nickname, duration}
            if s.get("voice_channel_id") and s.get("start_time"):
                vs_until = s["end_time"] if s.get("end_time") else datetime.now().isoformat(sep=" ", timespec="seconds")
                vs_since = s["start_time"]
                for vr in all_voice.get(s["voice_channel_id"], []):
                    if not (vr["join_time"] < vs_until and (vr["leave_time"] is None or vr["leave_time"] > vs_since)):
                        continue
                    uid = vr["user_id"]
                    dur = vr["duration_minutes"] or 0
                    nick = vr["nickname"] if vr["nickname"] else uid
                    if uid not in voice_users:
                        voice_users[uid] = {"nickname": nick, "duration": dur}
                    else:
                        voice_users[uid]["duration"] += dur

            checkin_rows = all_checkins.get(s["id"], [])
            creator_id = s.get("creator_id", "")
            streamer_name = s.get("streamer_name", "")

            checkin_map = {}
            for cr in checkin_rows:
                crd = dict(cr)
                uid = crd["user_id"]
                crd["checked_in"] = True
                crd["duration"] = voice_users.get(uid, {}).get("duration", 0) if uid in voice_users else 0
                crd["is_streamer"] = False
                checkin_map[uid] = crd

            for uid, vinfo in voice_users.items():
                if uid not in checkin_map:
                    checkin_map[uid] = {
                        "user_id": uid,
                        "nickname": vinfo["nickname"],
                        "checkin_time": "",
                        "method": "voice",
                        "checked_in": False,
                        "duration": vinfo["duration"],
                        "is_streamer": False,
                    }

            checkins = list(checkin_map.values())

            # Priority 1: match by nickname
            if streamer_name:
                for c in checkins:
                    nick = c.get("nickname", "")
                    if nick == streamer_name or nick.startswith(streamer_name):
                        c["is_streamer"] = True
                        break

            # Priority 2: check streamer_cache table（批量预取）
            if streamer_name and not any(c.get("is_streamer") for c in checkins):
                cached_uid = cache_map.get(streamer_name)
                if cached_uid:
                    for c in checkins:
                        if c["user_id"] == cached_uid:
                            c["is_streamer"] = True
                            break

            # Priority 3: query employee database, save to cache（批量预取映射）
            if streamer_name and not any(c.get("is_streamer") for c in checkins):
                try:
                    discord_nick = emp_map.get(streamer_name.lower())
                    if discord_nick:
                        target_uid = nick2uid.get(discord_nick)
                        if target_uid:
                            # Save to cache
                            conn.execute(
                                "INSERT OR REPLACE INTO streamer_cache (alias, user_id, updated_at) VALUES (?, ?, datetime('now'))",
                                (streamer_name, target_uid),
                            )
                            conn.commit()
                            cache_map[streamer_name] = target_uid
                            for c in checkins:
                                if c["user_id"] == target_uid:
                                    c["is_streamer"] = True
                                    break
                except Exception:
                    pass

            # Priority 4: fallback to creator_id
            if not any(c.get("is_streamer") for c in checkins):
                for c in checkins:
                    if c["user_id"] == creator_id:
                        c["is_streamer"] = True
                        break

            checkins.sort(key=lambda x: (0 if x.get("is_streamer") else 1 if x.get("checked_in") else 2, -x.get("duration", 0)))
            s["checkins"] = checkins
            s["checkin_count"] = len(checkins)

            if s["start_time"]:
                start = datetime.fromisoformat(s["start_time"])
                if s["end_time"]:
                    end = datetime.fromisoformat(s["end_time"])
                else:
                    from datetime import datetime as dt_now
                    end = dt_now.now()
                # 占比分母裁尾：主播最后离场早于结束时刻时，挂语音尾巴不计入总时长
                end = _session_effective_end(conn, s, end)
                s["duration_minutes"] = int((end - start).total_seconds() / 60)
            else:
                s["duration_minutes"] = 0

            items.append(s)

        conn.close()
        return jsonify({"ok": True, "data": {"items": items, "total": total, "page": page, "page_size": page_size}})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500


@app.post("/api/checkin/sessions/<int:session_id>/restore")
@write_required
def restore_checkin_session(session_id):
    """A' 策略·审计化恢复入口：恢复被误取消的场次。
    铁律：只允许恢复「有参与历史」的场（checkins ≥1 或 voice_sessions 除主播外 ≥1 人）；
    空场（从未有人参与）不可恢复——它不成立，只能保持取消。
    恢复 = status cancelled → ended（end_time/end_reason 保留作追溯），审计留痕。
    """
    import sqlite3
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        if not row:
            conn.close()
            return jsonify({"ok": False, "error": "Session not found"}), 404
        if row["status"] != "cancelled":
            conn.close()
            return jsonify({"ok": False, "error": "仅 cancelled 场次可恢复"}), 400
        chk = conn.execute("SELECT COUNT(*) c FROM checkins WHERE session_id = ?", (session_id,)).fetchone()["c"]
        part = conn.execute("SELECT COUNT(DISTINCT user_id) c FROM voice_sessions WHERE session_id = ? AND user_id != ?",
                            (session_id, str(row["creator_id"]))).fetchone()["c"]
        if chk == 0 and part == 0:
            conn.close()
            return jsonify({"ok": False, "error": "空场无参与历史，不可恢复（未成立的场次保持取消）"}), 409
        before = {"status": row["status"], "end_reason": row["end_reason"], "checkins": chk, "participants": part}
        conn.execute("UPDATE sessions SET status = 'ended' WHERE id = ?", (session_id,))
        conn.commit()
        conn.close()
        log_change(session["user"], "restore", "checkin_session", session_id,
                   row["session_no"], before=before,
                   after={"status": "ended", "note": "A'策略·误判恢复，end_reason 保留追溯"})
        return jsonify({"ok": True, "data": {"session_no": row["session_no"], "status": "ended", "checkins": chk, "participants": part}})
    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


@app.delete("/api/checkin/sessions/<int:session_id>")
@write_required
def delete_checkin_session(session_id):
    """End or cancel a session. Active → ended, Ended → cancelled (hidden)."""
    import sqlite3
    from datetime import datetime
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT id, status FROM sessions WHERE id = ?", (session_id,)).fetchone()
        if not row:
            conn.close()
            return jsonify({"ok": False, "error": "Session not found"}), 404
        if row["status"] == "cancelled":
            conn.close()
            return jsonify({"ok": False, "error": "Session already cancelled"}), 400
        now = datetime.now().isoformat()
        new_status = "ended" if row["status"] == "active" else "cancelled"

        # Fetch full session data before updating (for notification)
        session_row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()

        conn.execute("UPDATE sessions SET status = ?, end_time = COALESCE(end_time, ?) WHERE id = ?",
                     (new_status, now, session_id))
        conn.commit()

        # Send Feishu notification when force-ending (Active -> ended)
        if new_status == "ended" and session_row:
            try:
                import sys as _sys
                bot_path = "/opt/discord-checkin/backend"
                if bot_path not in _sys.path:
                    _sys.path.insert(0, bot_path)
                from notifier import notify_session_end

                start = session_row["start_time"]
                dur_min = 0
                if start:
                    try:
                        st = datetime.fromisoformat(start.replace(" ", "T"))
                        et = datetime.fromisoformat(now.replace(" ", "T"))
                        dur_min = int((et - st).total_seconds() / 60)
                    except:
                        pass
                hours = dur_min // 60
                mins = dur_min % 60
                dur_str = f"{hours}h {mins}m" if hours else f"{mins}m"

                checkin_rows = conn.execute(
                    "SELECT c.*, u.nickname as cached_nickname FROM checkins c "
                    "LEFT JOIN user_nicknames u ON c.user_id = u.user_id "
                    "WHERE c.session_id = ?", (session_id,)
                ).fetchall()
                checkins = []
                for c in checkin_rows:
                    nick = c["cached_nickname"] or c["nickname"] or c["user_id"]
                    checkins.append({"nickname": nick, "method": c.get("method", "button")})

                notify_session_end(
                    streamer_name=session_row["streamer_name"] or "Unknown",
                    session_no=session_row["session_no"],
                    duration=dur_str,
                    checkin_count=len(checkins),
                    checkins=checkins,
                    start_time=session_row.get("start_time", ""),
                    end_time=now,
                )
            except Exception as notify_err:
                print(f"[MA] Failed to send end notification: {notify_err}", flush=True)

        conn.close()
        return jsonify({"ok": True, "new_status": new_status})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500


# --- Retro session start time ---


@app.route("/api/checkin/retro/<session_no>", methods=["POST"])
@write_required
def retro_session(session_no):
    """Retroactively fix session start_time to 2nd person's voice join time."""
    import sqlite3
    from datetime import datetime
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row

        # 1. Get session
        session = conn.execute(
            "SELECT * FROM sessions WHERE session_no = ?", (session_no,)
        ).fetchone()
        if not session:
            conn.close()
            return jsonify({"ok": False, "error": f"场次 {session_no} 不存在"}), 404

        if session["status"] != "active" and not session["end_time"]:
            conn.close()
            return jsonify({"ok": False, "error": "仅支持已结束的场次（end_time 不为空）"}), 400

        voice_channel_id = session["voice_channel_id"]
        if not voice_channel_id:
            conn.close()
            return jsonify({"ok": False, "error": "该场次没有关联语音频道"}), 400

        old_start = session["start_time"]
        creator_id = session["creator_id"]

        # 2. Get voice sessions ordered by join_time
        until = session["end_time"] or datetime.now().isoformat(sep=" ", timespec="seconds")
        rows = conn.execute(
            """SELECT user_id, MIN(join_time) as join_time FROM voice_sessions
               WHERE channel_id = ? AND join_time >= ? AND join_time < ?
               GROUP BY user_id
               ORDER BY join_time ASC""",
            (voice_channel_id, old_start, until),
        ).fetchall()

        if not rows:
            conn.close()
            return jsonify({"ok": False, "error": "场次期间没有语音进出记录"}), 400

        # 3. Find second person (skip creator)
        # 查找上一场次的结束时间，用于排除滞留用户
        prev_session = conn.execute(
            "SELECT end_time FROM sessions WHERE voice_channel_id = ? AND id < ? AND end_time IS NOT NULL ORDER BY id DESC LIMIT 1",
            (voice_channel_id, session["id"]),
        ).fetchone()
        prev_end_time = prev_session["end_time"] if prev_session else None

        second_user_id = None
        second_join = None
        for r in rows:
            uid = r["user_id"]
            if uid == creator_id:
                continue
            # 排除滞留用户：进入时间早于上一场次结束时间，说明是上一场次遗留
            if prev_end_time and r["join_time"] < prev_end_time:
                continue
            second_user_id = uid
            second_join = r["join_time"]
            break

        if second_user_id is None:
            conn.close()
            return jsonify({"ok": False, "error": "场次期间只有主播一人进入语音（无第二人）"}), 400

        new_start = second_join
        if new_start >= old_start:
            conn.close()
            return jsonify({"ok": False, "error": f"第二人进入时间 ({new_start}) 不早于当前 start_time ({old_start})，无需修正"}), 400

        # 4. Update start_time
        conn.execute(
            "UPDATE sessions SET start_time = ? WHERE id = ?",
            (new_start, session["id"]),
        )
        conn.commit()
        conn.close()

        return jsonify({
            "ok": True,
            "data": {
                "session_no": session_no,
                "old_start": old_start,
                "new_start": new_start,
                "second_user_id": second_user_id,
            }
        })
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] retro_session error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500
# --- Checkin settings API ---


@app.post("/api/checkin/sessions/<int:session_id>/checkins")
@write_required
def batch_add_checkins(session_id):
    """Batch add manual checkins to a session."""
    import sqlite3
    from datetime import datetime, date
    data = request.get_json(force=True, silent=True)
    if not data or "nicknames" not in data:
        return jsonify({"ok": False, "error": "缺少 nicknames 参数"}), 400
    nicknames = data["nicknames"]
    if not isinstance(nicknames, list) or not nicknames:
        return jsonify({"ok": False, "error": "nicknames 必须是非空列表"}), 400

    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        session = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        if not session:
            conn.close()
            return jsonify({"ok": False, "error": "Session not found"}), 404

        guild_id = session["guild_id"]
        channel_id = session["channel_id"] if session["channel_id"] else ""
        session_date = session["start_time"][:10] if session["start_time"] else date.today().isoformat()
        now = datetime.now().isoformat(sep=" ", timespec="seconds")

        added = []
        skipped = []
        for nickname in nicknames:
            nickname = nickname.strip()
            if not nickname:
                continue
            # Check duplicate
            existing = conn.execute(
                "SELECT 1 FROM checkins WHERE user_id = ? AND session_id = ?",
                (nickname, session_id),
            ).fetchone()
            if existing:
                skipped.append(nickname)
                continue
            conn.execute(
                """INSERT INTO checkins
                   (user_id, nickname, guild_id, channel_id, checkin_time, method, date, session_id)
                   VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)""",
                (nickname, nickname, guild_id, channel_id, now, session_date, session_id),
            )
            added.append(nickname)
        conn.commit()
        conn.close()
        return jsonify({"ok": True, "data": {"added": added, "skipped": skipped}})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500


@app.delete("/api/checkin/sessions/<int:session_id>/checkins/<int:checkin_id>")
@write_required
def delete_session_checkin(session_id, checkin_id):
    """Delete a single checkin record from a session."""
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        checkin = conn.execute(
            "SELECT id FROM checkins WHERE id = ? AND session_id = ?",
            (checkin_id, session_id),
        ).fetchone()
        if not checkin:
            conn.close()
            return jsonify({"ok": False, "error": "Checkin not found"}), 404
        conn.execute("DELETE FROM checkins WHERE id = ?", (checkin_id,))
        conn.commit()
        conn.close()
        return jsonify({"ok": True})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/checkin/sessions/<int:session_id>/participants")
def get_session_participants(session_id):
    """语音参与者实算时长（含未达标者），供手动标记达标修复使用。
    时长口径与 bot 的 get_voice_durations_in_range 一致：各语音会话与场次时段取交集。"""
    import sqlite3
    from datetime import datetime
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        session = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        if not session:
            conn.close()
            return jsonify({"ok": False, "error": "Session not found"}), 404
        if not session["voice_channel_id"]:
            conn.close()
            return jsonify({"ok": True, "data": []})
        # 注意：SQL 比较必须用与库内一致的 'YYYY-MM-DD HH:MM:SS' 格式（空格），T 格式会导致字符串比较恒假
        since_raw = session["start_time"] or ""
        until_raw = session["end_time"] or datetime.now().isoformat(sep=" ", timespec="seconds")
        since_dt = datetime.fromisoformat(since_raw.replace(" ", "T"))
        until_dt = datetime.fromisoformat(until_raw.replace(" ", "T"))
        rows = conn.execute(
            """SELECT user_id, join_time, leave_time FROM voice_sessions
               WHERE channel_id = ? AND join_time < ? AND (leave_time IS NULL OR leave_time > ?)""",
            (session["voice_channel_id"], until_raw, since_raw),
        ).fetchall()
        totals = {}
        for r in rows:
            join_dt = datetime.fromisoformat(r["join_time"].replace(" ", "T"))
            leave_dt = datetime.fromisoformat(r["leave_time"].replace(" ", "T")) if r["leave_time"] else datetime.now()
            start = max(join_dt, since_dt)
            end = min(leave_dt, until_dt)
            mins = (end - start).total_seconds() / 60
            if mins > 0:
                totals[r["user_id"]] = totals.get(r["user_id"], 0) + mins
        creator = str(session["creator_id"] or "")
        participants = []
        for uid, mins in totals.items():
            nick_row = conn.execute("SELECT nickname FROM user_nicknames WHERE user_id = ?", (uid,)).fetchone()
            nickname = nick_row["nickname"] if nick_row else ("#" + uid[-6:] if str(uid).isdigit() else str(uid))
            # 兼容旧补签（user_id 存的是昵称）：按 user_id 或昵称任一命中即视为已签到
            checked = conn.execute(
                "SELECT 1 FROM checkins WHERE session_id = ? AND (user_id = ? OR nickname = ?)",
                (session_id, uid, nickname),
            ).fetchone()
            participants.append({
                "user_id": str(uid),
                "nickname": nickname,
                "minutes": int(round(mins)),
                "checked_in": bool(checked),
                "is_streamer": str(uid) == creator,
            })
        participants.sort(key=lambda x: -x["minutes"])
        conn.close()
        return jsonify({"ok": True, "data": participants})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_session_participants error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500


@app.post("/api/checkin/sessions/<int:session_id>/mark-qualified")
@write_required
def mark_participant_qualified(session_id):
    """手动将某位语音参与者标记为达标（生成 method=manual 的签到记录）。
    用于修复 bot 宕机/重启导致的时长失真；不修改实际时长，幂等（已存在则跳过）。"""
    import sqlite3
    from datetime import datetime, date
    data = request.get_json(force=True, silent=True) or {}
    user_id = str(data.get("user_id") or "").strip()
    if not user_id:
        return jsonify({"ok": False, "error": "缺少 user_id 参数"}), 400
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        session = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        if not session:
            conn.close()
            return jsonify({"ok": False, "error": "Session not found"}), 404
        nick_row0 = conn.execute("SELECT nickname FROM user_nicknames WHERE user_id = ?", (user_id,)).fetchone()
        nick0 = nick_row0["nickname"] if nick_row0 else ("#" + user_id[-6:] if user_id.isdigit() else user_id)
        # 兼容旧补签：user_id 或昵称任一命中即视为已签到（幂等）
        existing = conn.execute(
            "SELECT id FROM checkins WHERE session_id = ? AND (user_id = ? OR nickname = ?)",
            (session_id, user_id, nick0),
        ).fetchone()
        if existing:
            conn.close()
            return jsonify({"ok": True, "data": {"added": False, "reason": "already_checked_in"}})
        nickname = nick0
        now = datetime.now().isoformat(sep=" ", timespec="seconds")
        session_date = (session["start_time"] or "")[:10] or date.today().isoformat()
        conn.execute(
            """INSERT INTO checkins
               (user_id, nickname, guild_id, channel_id, checkin_time, method, date, session_id)
               VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)""",
            (user_id, nickname, session["guild_id"], session["channel_id"] or "", now, session_date, session_id),
        )
        conn.commit()
        conn.close()
        return jsonify({"ok": True, "data": {"added": True, "nickname": nickname}})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] mark_participant_qualified error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500



import subprocess, json

@app.route("/api/checkin/sync-nicknames")
@write_required
def sync_nicknames():
    import sys, os
    try:
        result = subprocess.run(
            [sys.executable, os.path.join(os.path.dirname(__file__), "sync_nicknames.py")],
            capture_output=True, text=True, timeout=300,
            env={**os.environ, "CHECKIN_DB_PATH": CHECKIN_DB_PATH}
        )
        out = result.stdout.strip()
        lines = out.split("\n")
        last_line = lines[-1].strip() if lines else ""
        if last_line.startswith("{"):
            data = json.loads(last_line)
            return jsonify({"ok": True, "data": data})
        return jsonify({"ok": True, "data": {"synced": 0, "detail": last_line if last_line else "ok"}})
    except subprocess.TimeoutExpired:
        return jsonify({"ok": False, "error": "sync timeout"})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)})


@app.route("/api/checkin/user-nicknames")
@login_required
def get_user_nicknames():
    """返回本地缓存的昵称列表。"""
    import sqlite3
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT user_id, nickname, updated_at FROM user_nicknames ORDER BY nickname"
        ).fetchall()
        conn.close()
        items = [dict(r) for r in rows]
        return jsonify({"ok": True, "data": items})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)})


@app.route("/api/checkin/settings")
@login_required
def get_checkin_settings():
    """Get all checkin settings."""
    import sqlite3
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
        settings = {r["key"]: r["value"] for r in rows}
        conn.close()
        return jsonify({"ok": True, "data": settings})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/checkin/settings", methods=["POST"])
@write_required
def update_checkin_settings():
    """Update checkin settings."""
    import sqlite3
    try:
        data = request.get_json()
        if not data or "key" not in data or "value" not in data:
            return jsonify({"ok": False, "error": "key and value required"}), 400
        # Log the save
        print(f"[MA] SAVE settings: key={data['key']!r} value={data['value']!r}", flush=True)
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                     (data["key"], data["value"]))
        conn.commit()
        conn.close()
        return jsonify({"ok": True})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500

# --- Checkin daily report API ---

@app.route("/api/checkin/today")
@login_required
def get_checkin_today():
    import sqlite3
    from datetime import date, datetime
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        today = date.today().isoformat()
        guild_id = CHECKIN_GUILD_ID
        rows = conn.execute(
            "SELECT c.* FROM checkins c JOIN sessions s ON c.session_id = s.id "
            "WHERE c.date = ? AND s.guild_id = ? "
            "ORDER BY c.checkin_time ASC",
            (today, guild_id),
        ).fetchall()
        items = [dict(r) for r in rows]
        conn.close()
        return jsonify({"ok": True, "data": {"total": len(items), "date": today, "items": items}})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/checkin/history")
@login_required
def get_checkin_history():
    import sqlite3
    from datetime import datetime
    try:
        page = int(request.args.get("page", 1))
        page_size = int(request.args.get("page_size", 50))
        from_date = request.args.get("from", "")
        to_date = request.args.get("to", "")
        guild_id = CHECKIN_GUILD_ID

        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        conditions = ["s.guild_id = ?", "s.status != 'cancelled'"]  # cancelled 隐藏：判定准确即无需 review
        params = [guild_id]
        if from_date:
            conditions.append("c.date >= ?")
            params.append(from_date)
        if to_date:
            conditions.append("c.date <= ?")
            params.append(to_date)
        where = " AND ".join(conditions)

        count_row = conn.execute(
            f"SELECT COUNT(*) as cnt FROM checkins c JOIN sessions s ON c.session_id = s.id WHERE {where}",
            params,
        ).fetchone()
        total = count_row["cnt"] if count_row else 0
        offset = (page - 1) * page_size
        rows = conn.execute(
            f"SELECT c.* FROM checkins c JOIN sessions s ON c.session_id = s.id "
            f"WHERE {where} ORDER BY c.checkin_time DESC LIMIT ? OFFSET ?",
            params + [page_size, offset],
        ).fetchall()
        items = [dict(r) for r in rows]
        conn.close()
        return jsonify({"ok": True, "data": {"items": items, "total": total, "page": page, "page_size": page_size}})
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/checkin/export")
@login_required
def export_checkin_csv():
    import sqlite3, csv, io
    from datetime import datetime
    try:
        date_str = request.args.get("date", "")
        guild_id = CHECKIN_GUILD_ID
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        if date_str:
            rows = conn.execute(
                "SELECT c.*, s.streamer_name, s.session_no FROM checkins c "
                "JOIN sessions s ON c.session_id = s.id "
                "WHERE c.date = ? AND s.guild_id = ? "
                "ORDER BY c.checkin_time ASC",
                (date_str, guild_id),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT c.*, s.streamer_name, s.session_no FROM checkins c "
                "JOIN sessions s ON c.session_id = s.id "
                "WHERE s.guild_id = ? ORDER BY c.checkin_time DESC LIMIT 1000",
                (guild_id,),
            ).fetchall()
        conn.close()

        output = io.StringIO()
        w = csv.writer(output)
        w.writerow(["checkin_time", "nickname", "method", "streamer_name", "session_no"])
        for r in rows:
            w.writerow([r["checkin_time"], r["nickname"], r["method"], r["streamer_name"], r["session_no"]])
        csv_content = output.getvalue()
        output.close()

        from flask import Response
        return Response(
            csv_content,
            mimetype="text/csv",
            headers={"Content-Disposition": f"attachment;filename=checkin_{date_str or 'all'}.csv"},
        )
    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"[MA] get_checkin_settings error: {e}", flush=True)
        return jsonify({"ok": False, "error": str(e)}), 500


# ---------- 待认领人员（C' 方案③修复层：与 bot reconcile.py 共用同一口径源） ----------

def _reconcile_mod():
    """引入 bot 侧对账模块（MA 与 bot 共用未认领判定，保证两端清单一致）。"""
    import sys as _sys
    bot_path = "/opt/discord-checkin/backend"
    if bot_path not in _sys.path:
        _sys.path.insert(0, bot_path)
    import reconcile
    return reconcile


def _staff_watch_mod():
    """引入 bot 侧 staff 源头对账模块（新员工/疑似离职检测，与 04:50 定时同源）。"""
    import sys as _sys
    bot_path = "/opt/discord-checkin/backend"
    if bot_path not in _sys.path:
        _sys.path.insert(0, bot_path)
    import staff_watch
    return staff_watch


@app.post("/api/sync/staff-watch")
@write_required
def sync_staff_watch():
    """手动触发 staff 源头对账 → 写消息中心 inbox（幂等，重复点不重复造消息）。"""
    import traceback
    try:
        rc = _staff_watch_mod()
        res = rc.scan(members_db=MEMBER_ADMIN_DB)
        # 显式传 db_path=CHECKIN_DB_PATH：test 环境通过 .env 的 CHECKIN_DB 指向独立 test 库，
        # 避免 test 触发时写入 prod 共用 checkins.db（2026-09-12 垃圾消息事故）
        n = rc.write_inbox(res, db_path=CHECKIN_DB_PATH)
        return jsonify({"ok": True, "data": {
            "new_employees": len(res["new_employees"]),
            "offboard": len(res["offboard"]),
            "inbox_added": n}})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


def _split_ids(raw):
    return [x.strip() for x in str(raw or '').split(',') if x.strip().isdigit()]


def _attach_unclaimed_sessions(checkins_db, unclaimed):
    """为每条未认领 uid 补充近期参与场次（checkins→sessions JOIN，按场次去重，最多 6 场）。

    原地修改 unclaimed 列表元素，追加字段 sessions=[{session_no, streamer_name, date}]。
    """
    if not unclaimed:
        return unclaimed
    ids = [u['user_id'] for u in unclaimed if u.get('user_id')]
    if not ids:
        return unclaimed
    marks = ','.join('?' * len(ids))
    try:
        conn = sqlite3.connect(checkins_db)
        conn.row_factory = sqlite3.Row
        try:
            rows = conn.execute(
                f"""SELECT c.user_id, s.session_no, s.streamer_name, s.start_time,
                           MAX(c.checkin_time) AS last_in
                    FROM checkins c JOIN sessions s ON c.session_id = s.id
                    WHERE c.user_id IN ({marks})
                    GROUP BY c.user_id, s.id
                    ORDER BY last_in DESC""", ids).fetchall()
        finally:
            conn.close()
    except Exception as e:
        print(f"[MA] _attach_unclaimed_sessions error: {e}", flush=True)
        return unclaimed
    by_uid = {}
    for r in rows:
        by_uid.setdefault(r['user_id'], []).append({
            'session_no': r['session_no'],
            'streamer_name': r['streamer_name'],
            'date': (r['start_time'] or r['last_in'] or '')[:10],
        })
    for u in unclaimed:
        u['sessions'] = (by_uid.get(u['user_id']) or [])[:6]
    return unclaimed


def _attach_renamed_prev(checkins_db, renamed):
    """为改名告警补 prev_nickname（该 uid 历史最近一次 ≠ 当前 的昵称，来自 checkins）。

    renamed 判定本身依赖 checkins 历史，故原昵称一定存在于 checkins；取最近一条非当前昵称。
    """
    if not renamed:
        return renamed
    ids = [r['user_id'] for r in renamed if r.get('user_id')]
    if not ids:
        return renamed
    marks = ','.join('?' * len(ids))
    try:
        conn = sqlite3.connect(checkins_db)
        conn.row_factory = sqlite3.Row
        try:
            rows = conn.execute(
                f"""SELECT user_id, nickname, MAX(checkin_time) AS last_t
                    FROM checkins
                    WHERE user_id IN ({marks})
                    GROUP BY user_id, nickname
                    ORDER BY last_t DESC""", ids).fetchall()
        finally:
            conn.close()
    except Exception as e:
        print(f"[MA] _attach_renamed_prev error: {e}", flush=True)
        return renamed
    by_uid = {}
    for r in rows:
        by_uid.setdefault(r['user_id'], []).append((r['nickname'], r['last_t']))
    for r in renamed:
        cur_nick = (r.get('nickname') or '').strip()
        prev = None
        for nick, t in by_uid.get(r['user_id'], []):
            if nick and nick != cur_nick:
                prev = nick
                break
        r['prev_nickname'] = prev or ''
    return renamed


@app.get("/api/claim/pending")
@login_required
def claim_pending():
    """未认领 uid / 改名告警 / 疑似过期 ID 清单（口径 = 每日对账推送）。"""
    try:
        rc = _reconcile_mod()
        res = rc.scan(checkins_db=CHECKIN_DB_PATH, members_db=MEMBER_ADMIN_DB,
                      days=7, stale_days=14)
        _attach_unclaimed_sessions(CHECKIN_DB_PATH, res.get('unclaimed') or [])
        _attach_renamed_prev(CHECKIN_DB_PATH, res.get('renamed') or [])
        return jsonify({"ok": True, "data": res})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


@app.post("/api/claim/bind")
@write_required
def claim_bind():
    """绑定未认领 uid 到员工：追加进 live_employees.discord_user_id（只增不改，审计留痕）。

    防错：uid 已绑定其他员工 → 409 拒绝；同员工重复绑定 → 409 幂等提示。
    """
    data = request.get_json(force=True, silent=True) or {}
    user_id = str(data.get("user_id") or "").strip()
    emp_no = str(data.get("emp_no") or "").strip()
    nickname = str(data.get("nickname") or "").strip()
    if not user_id.isdigit() or not emp_no:
        return jsonify({"ok": False, "error": "user_id/emp_no 无效"}), 400
    try:
        rc = _reconcile_mod()
        known = rc.load_known(MEMBER_ADMIN_DB)
        cur_label = known["uids"].get(user_id)
        if cur_label and not str(cur_label).startswith(emp_no):
            return jsonify({"ok": False, "error": f"该 uid 已绑定 {cur_label}，请先解绑"}), 409
        db = get_db()
        emp = db.execute("SELECT * FROM live_employees WHERE emp_no = ?", (emp_no,)).fetchone()
        if not emp:
            return jsonify({"ok": False, "error": f"员工 {emp_no} 不存在"}), 404
        ids = _split_ids(emp["discord_user_id"]) + _split_ids(emp["discord_id"])
        if user_id in ids:
            return jsonify({"ok": False, "error": "该 uid 已在此员工映射中"}), 409
        new_val = (emp["discord_user_id"] or "").strip()
        new_val = f"{new_val},{user_id}" if new_val else user_id
        before = dict(emp)
        db.execute("UPDATE live_employees SET discord_user_id = ?, updated_at = ? WHERE id = ?",
                   (new_val, now(), emp["id"]))
        db.commit()
        after = dict(db.execute("SELECT * FROM live_employees WHERE id = ?", (emp["id"],)).fetchone())
        log_change(session["user"], "update", "live_employee", emp["id"],
                   f"{emp_no} 绑定 uid #{user_id[-6:]}", before=before, after=after, ip=client_ip())
        # 昵称侧兜底：把 player_mapping 同名行的归属与本次绑定员工对齐（避免同一 uid 被拆成两个主人）；
        # 若该昵称已在其他员工名下则不静默追加 uid（避免隐性多归属），收集进 conflicts 交前端提示。
        conflicts = []
        if nickname:
            row = db.execute("SELECT id, emp_no, discord_id FROM player_mapping WHERE player_name = ?",
                             (nickname,)).fetchone()
            if row:
                row_emp = (row["emp_no"] or "").strip()
                if row_emp in ("", emp_no):
                    upd = {}
                    if user_id not in _split_ids(row["discord_id"]):
                        pv = (row["discord_id"] or "").strip()
                        upd["discord_id"] = f"{pv},{user_id}" if pv else user_id
                    if row_emp != emp_no:
                        upd["emp_no"] = emp_no  # 归属空→对齐为本员工，保证与员工侧一致
                    if upd:
                        db.execute("UPDATE player_mapping SET {}, updated_at=? WHERE id=?".format(
                            ", ".join(k + "=?" for k in upd)),
                            list(upd.values()) + [now(), row["id"]])
                        db.commit()
                        log_change(session["user"], "update", "player_mapping", row["id"],
                                   f"{emp_no} 绑定 uid #{user_id[-6:]}（归属对齐）",
                                   before={"emp_no": row_emp},
                                   after=dict(db.execute("SELECT * FROM player_mapping WHERE id=?", (row["id"],)).fetchone()),
                                   ip=client_ip())
                else:
                    # 该昵称已在其他员工名下：不把 uid 塞进去（避免同一 uid 变成两个主人），交前端提示
                    conflicts.append({"id": row["id"], "player_name": nickname, "emp_no": row_emp})
            else:
                cur = db.execute(
                    "INSERT INTO player_mapping (player_name, emp_no, discord, discord_id, remark, created_at, updated_at)"
                    " VALUES (?,?,?,?,?,?,?)",
                    (nickname, emp_no, nickname, user_id, "绑定来源：待认领绑定", now(), now()))
                db.commit()
                log_change(session["user"], "create", "player_mapping", cur.lastrowid,
                           f"{emp_no} 绑定 uid #{user_id[-6:]}（新昵称行）",
                           after=dict(db.execute("SELECT * FROM player_mapping WHERE id=?", (cur.lastrowid,)).fetchone()),
                           ip=client_ip())
        return jsonify({"ok": True, "data": {"emp_no": emp_no, "discord_user_id": new_val, "conflicts": conflicts}})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


@app.post("/api/claim/foreign")
@write_required
def claim_foreign():
    """标记外聘/临时：player_mapping 补行（emp_no 空 + discord_id），对账不再告警；只增不改。"""
    data = request.get_json(force=True, silent=True) or {}
    user_id = str(data.get("user_id") or "").strip()
    nickname = str(data.get("nickname") or "").strip()
    if not user_id.isdigit() or not nickname:
        return jsonify({"ok": False, "error": "user_id/nickname 无效"}), 400
    try:
        db = get_db()
        row = db.execute("SELECT * FROM player_mapping WHERE player_name = ?", (nickname,)).fetchone()
        if row:
            if user_id in _split_ids(row["discord_id"]):
                return jsonify({"ok": False, "error": "该昵称行已含此 uid"}), 409
            new_val = (row["discord_id"] or "").strip()
            new_val = f"{new_val},{user_id}" if new_val else user_id
            before = dict(row)
            db.execute("UPDATE player_mapping SET discord_id = ?, updated_at = ? WHERE id = ?",
                       (new_val, now(), row["id"]))
            db.commit()
            after = dict(db.execute("SELECT * FROM player_mapping WHERE id = ?", (row["id"],)).fetchone())
            log_change(session["user"], "update", "player_mapping", row["id"],
                       f"{nickname} 标记外聘 uid #{user_id[-6:]}", before=before, after=after, ip=client_ip())
        else:
            cur = db.execute(
                "INSERT INTO player_mapping (player_name, emp_no, discord, discord_id, remark, created_at, updated_at)"
                " VALUES (?, '', '', ?, ?, ?, ?)",
                (nickname, user_id, "外聘/临时（待认领页标记）", now(), now()))
            db.commit()
            log_change(session["user"], "create", "player_mapping", cur.lastrowid,
                       nickname, before={}, after={"player_name": nickname, "discord_id": user_id},
                       ip=client_ip())
        return jsonify({"ok": True})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


@app.post("/api/claim/exclude")
@write_required
def claim_exclude():
    """排除 uid：写入 checkins.db settings.excluded_user_ids（对账/展示均不再出现）。"""
    data = request.get_json(force=True, silent=True) or {}
    user_id = str(data.get("user_id") or "").strip()
    if not user_id.isdigit():
        return jsonify({"ok": False, "error": "user_id 无效"}), 400
    try:
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        row = conn.execute("SELECT value FROM settings WHERE key = 'excluded_user_ids'").fetchone()
        before_v = row[0] if row else ""
        ids = _split_ids(before_v)
        if user_id not in ids:
            ids.append(user_id)
            conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('excluded_user_ids', ?)",
                         (",".join(ids),))
            conn.commit()
        conn.close()
        log_change(session["user"], "update", "checkin_setting", 0,
                   f"排除 uid #{user_id[-6:]}",
                   before={"excluded_user_ids": before_v}, after={"excluded_user_ids": ",".join(ids)},
                   ip=client_ip())
        return jsonify({"ok": True})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


# ---------- PID 全景（方案 B：live_player 全量 + 映射状态，只读） ----------


def _live_players():
    """源库 live_player 全量（id, player_name, nick_name）。连接失败抛异常（调用方处理）。"""
    conn = _source_staff_conn()
    try:
        cur = conn.cursor()
        cur.execute("SELECT id, player_name, nick_name FROM live_player ORDER BY id")
        return list(cur.fetchall())
    finally:
        conn.close()


def _pids_panorama_rows():
    """PID 全景核心：live_player 全量 + player_mapping/live_employees 关联 + 陪玩明细最后出现时间。只读。"""
    players = _live_players()
    db = get_db()
    try:
        pm = [dict(r) for r in db.execute(
            "SELECT id, player_name, emp_no, discord, pd_id, remark, updated_at FROM player_mapping")]
        le = [dict(r) for r in db.execute(
            "SELECT emp_no, nickname, cn_name, discord, discord_user_id, discord_id, status FROM live_employees")]
    finally:
        db.close()
    # 陪玩明细最后出现时间（数据依据：MAX(live_date)）；源库连接复用，失败不阻塞全景
    last_seen_map = {}
    try:
        conn = _source_staff_conn()
        try:
            cur = conn.cursor()
            cur.execute("SELECT player_id, MAX(live_date) last_date FROM live_play_detail GROUP BY player_id")
            for r in cur.fetchall():
                last_seen_map[r["player_id"]] = str(r["last_date"] or "")
        finally:
            conn.close()
    except Exception as e:
        print(f"[MA] pids last_seen load error: {e}", flush=True)
    by_pd = {r["pd_id"]: r for r in pm if r.get("pd_id")}
    le_map = {r["emp_no"]: r for r in le if r.get("emp_no")}
    rows = []
    for p in players:
        pid = p["id"]
        name = p["player_name"] or ""
        nick = p["nick_name"] or ""
        mapping = by_pd.get(pid)
        emp_no = (mapping or {}).get("emp_no") or ""
        emp_label = ""
        emp_disc = ""
        emp_uid = ""
        if emp_no and emp_no in le_map:
            e = le_map[emp_no]
            emp_label = "%s %s" % (emp_no, e.get("nickname") or e.get("cn_name") or "")
            # Discord 信息以员工表为准（权威 uid 列优先），映射表 discord 仅兜底
            emp_disc = e.get("discord") or ""
            emp_uid = e.get("discord_user_id") or e.get("discord_id") or ""
        # 状态判定：只由数据事实决定（名字后缀≠身份）
        # ok=已映射且员工有效 / no_emp=已映射但员工空 / unmapped=无映射行 / left=已离职历史遗留
        # 状态判定：LEFT（历史字面量）或员工档案已离职 → 均视为 left（20261117 修复：离职员工映射此前仍显示 ok）
        if mapping:
            _emp_status = ""
            if emp_no and emp_no in le_map:
                _emp_status = le_map[emp_no].get("status") or ""
            if emp_no == "LEFT" or _emp_status == "离职":
                status = "left"
                emp_label = "已离职（历史遗留）" if emp_no == "LEFT" else ((emp_label + "（已离职）") if emp_label else "已离职")
            else:
                status = "ok" if emp_no and emp_label else "no_emp"
        else:
            status = "unmapped"
            # 源库重复记录：同名已有映射行（如 Nguyễn Việt Đức #73/#74）→ 标记重复，不再提示缺映射（20261121）
            name_fold = _fold_name(name)
            dup_from = None
            for r2 in pm:
                if r2.get("pd_id") and _fold_name(r2.get("player_name")) == name_fold:
                    status = "duplicate"
                    dup_from = r2.get("pd_id")
                    break
        rows.append({
            "pid": pid,
            "player_name": name,
            "nick_name": nick,
            "status": status,
            "mapping_id": (mapping or {}).get("id") or 0,
            "mapping_player_name": (mapping or {}).get("player_name") or "",
            "emp_no": emp_no,
            "emp_label": emp_label,
            "emp_disc": emp_disc,
            "emp_uid": emp_uid,
            # 展示优先员工表联动值，映射表 discord 仅作兜底（员工空/LEFT 时仍可见旧快照）
            "discord": emp_disc or (mapping or {}).get("discord") or "",
            "remark": (("源库重复记录，已由 PID #%s 映射（残留数据，无需处理）" % dup_from)
                       if status == "duplicate" else ((mapping or {}).get("remark") or "")),
            "updated_at": (mapping or {}).get("updated_at") or "",
            "last_seen": last_seen_map.get(pid, ""),
        })
    return rows


@app.get("/api/pids/panorama")
@login_required
def pids_panorama():
    """PID 全景：源库 live_player 全量 + 本地映射/员工关联，缺映射标红、无员工标黄、FREE 标灰。只读。"""
    try:
        rows = _pids_panorama_rows()
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": "源库读取失败: %s" % e}), 502
    return jsonify({"ok": True, "data": {"items": rows, "total": len(rows)}})


@app.post("/api/pids/mapping")
@write_required
def pids_set_mapping():
    """PID 全景补映射/改映射（幂等）：
    ①已存在 pd_id=pid 的行 → 更新 emp_no；
    ②否则同名(player_name 精确)且 pd_id 空的行 → 补 pd_id+emp_no；
    ③否则新建（player_name=源库名, pd_id=pid）。
    emp_no 传空时保留原归属。修复：通用表单新建缺 pd_id + 同名撞唯一约束 500 的缺陷。"""
    data = request.get_json(force=True, silent=True) or {}
    pid = data.get("pid")
    emp_no = str(data.get("emp_no") or "").strip()
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "pid 必填且为数字"}), 400
    if pid <= 0:
        return jsonify({"ok": False, "error": "pid 非法"}), 400
    src_name = ""
    try:
        for p in _live_players():
            if p["id"] == pid:
                src_name = p.get("player_name") or ""
                break
    except Exception:
        pass
    now_ts = now()
    db = get_db()
    try:
        exist = db.execute("SELECT * FROM player_mapping WHERE pd_id=? ORDER BY id DESC LIMIT 1", (pid,)).fetchone()
        if exist:
            row_id, action = exist["id"], "update"
            if emp_no:
                db.execute("UPDATE player_mapping SET emp_no=?, remark=?, updated_at=? WHERE id=?",
                           (emp_no, f"补映射：PID #{pid} ({src_name})", now_ts, row_id))
            else:
                db.execute("UPDATE player_mapping SET remark=?, updated_at=? WHERE id=?",
                           (f"补映射：PID #{pid} ({src_name})", now_ts, row_id))
        else:
            cand = None
            if src_name:
                cand = db.execute("SELECT * FROM player_mapping WHERE pd_id IN (0, '') AND player_name=? LIMIT 1",
                                  (src_name,)).fetchone()
            if cand:
                row_id, action = cand["id"], "update"
                if emp_no:
                    db.execute("UPDATE player_mapping SET pd_id=?, emp_no=?, remark=?, updated_at=? WHERE id=?",
                               (pid, emp_no, f"补映射：PID #{pid} ({src_name})", now_ts, row_id))
                else:
                    db.execute("UPDATE player_mapping SET pd_id=?, remark=?, updated_at=? WHERE id=?",
                               (pid, f"补映射：PID #{pid} ({src_name})", now_ts, row_id))
            else:
                cur = db.execute("INSERT INTO player_mapping (player_name, emp_no, discord, discord_id, remark, created_at, updated_at, pd_id) "
                                 "VALUES (?,?,?,?,?,?,?,?)",
                                 (src_name or f"pid{pid}", emp_no, "", "", f"补映射：PID #{pid} ({src_name})", now_ts, now_ts, pid))
                row_id, action = cur.lastrowid, "create"
        db.commit()
        after = dict(db.execute("SELECT * FROM player_mapping WHERE id=?", (row_id,)).fetchone())
        log_change(session["user"], "update" if action == "update" else "create", "player_mapping", row_id,
                   f"PID #{pid} ({src_name}) 关联员工 {emp_no or '(保留)'}", after=after, ip=client_ip())
        return jsonify({"ok": True, "data": {"id": row_id, "action": action, "pd_id": pid, "emp_no": emp_no}})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        db.close()


@app.post("/api/pids/sync-fill")
@write_required
def pids_sync_fill():
    """映射同步补缺（只补缺不覆盖，幂等）：
    对每个 live_player：已映射（pd_id=pid）跳过；否则折叠名匹配空 pd 行则只补 pd_id，
    无匹配则新增一行（emp_no 空 + remark=自动补缺）。
    事务内只做数据变更；commit 后再统一写审计日志（避免 audit 新连接撞写锁）。
    """
    import traceback
    try:
        players = _live_players()
        db = get_db()
        updated, created, skipped = 0, 0, 0
        logs = []  # (action, entity_id, before, after, label) 待 commit 后审计
        try:
            pm_rows = [dict(r) for r in db.execute(
                "SELECT id, player_name, pd_id, emp_no, discord_id FROM player_mapping")]
            by_pd = {r["pd_id"]: r for r in pm_rows if r.get("pd_id")}
            # 原名集合：live_player 存在同一人多条重复记录（如 Nguyễn Việt Đức #73/#74），
            # 已挂过映射的同名记录须跳过，否则 INSERT 撞 player_name 唯一索引导致整体同步失败（20261102）
            names_in_pm = {r["player_name"] for r in pm_rows}
            cand_map = {_fold_name(r["player_name"]): r for r in pm_rows if not r.get("pd_id")}
            for p in players:
                pid = p["id"]
                if pid in by_pd:
                    skipped += 1
                    continue
                name = p["player_name"] or ""
                cand = cand_map.get(_fold_name(name))
                if not cand and p.get("nick_name"):
                    cand = cand_map.get(_fold_name(p["nick_name"]))
                if cand:
                    before = dict(cand)
                    db.execute("UPDATE player_mapping SET pd_id=?, updated_at=? WHERE id=?",
                               (pid, now(), cand["id"]))
                    after = dict(db.execute("SELECT * FROM player_mapping WHERE id=?", (cand["id"],)).fetchone())
                    logs.append(("update", cand["id"], before, after, f"PID同步补缺 #{pid} ({name})"))
                    updated += 1
                else:
                    if name in names_in_pm:  # 同名重复记录已挂过映射 → 跳过（20261102）
                        skipped += 1
                        continue
                    cur = db.execute(
                        "INSERT INTO player_mapping (player_name, emp_no, discord, discord_id, remark, created_at, updated_at, pd_id)"
                        " VALUES (?,?,?,?,?,?,?,?)",
                        (name, "", "", "", "自动补缺：未关联员工", now(), now(), pid))
                    names_in_pm.add(name)  # 同轮循环内防重复 INSERT
                    logs.append(("create", cur.lastrowid, None, dict(
                        db.execute("SELECT * FROM player_mapping WHERE id=?", (cur.lastrowid,)).fetchone()),
                        f"PID同步补缺 #{pid} ({name})"))
                    created += 1
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": "同步失败: %s" % e}), 500
    # commit 成功后统一写审计（新连接，此时无写锁冲突）
    for action, eid, before, after, label in logs:
        try:
            if action == "update":
                log_change(session["user"], "update", "player_mapping", eid, label,
                           before=before, after=after, ip=client_ip())
            else:
                log_change(session["user"], "create", "player_mapping", eid, label,
                           after=after, ip=client_ip())
        except Exception as e:
            print(f"[MA] pids sync audit fail: {e}", flush=True)
    return jsonify({"ok": True, "data": {"created": created, "updated": updated, "skipped": skipped}})


# ---------- 排班数据同步与考勤对照（源库 live_schema，20261103） ----------

def _fmt_td(td):
    """timedelta/'HH:MM:SS'/None → 'HH:MM'"""
    if td is None:
        return ""
    if hasattr(td, "total_seconds"):
        sec = int(td.total_seconds()) % 86400
    else:
        parts = str(td).split(":")
        sec = int(parts[0]) * 3600 + int(parts[1]) * 60 if len(parts) >= 2 else 0
    return f"{sec//3600:02d}:{(sec%3600)//60:02d}"


def sync_schedule_data():
    """从 live_schema 同步排班模板（live_session）+ 主播（streamer_user）到本地库。
    返回 {schedules, streamers}；源库连接失败抛异常（调用方处理）。cron/接口共用。"""
    conn = _source_staff_conn()
    try:
        cur = conn.cursor()
        cur.execute("SELECT id, live_title, start_time, end_time, streamer_ids, live_status"
                    " FROM live_session ORDER BY id")
        sessions = [dict(r) for r in cur.fetchall()]
        cur.execute(
            "SELECT su.id, su.streamer_name, su.tt_name, su.day_off, su.tt_pct,"
            " su.order_pct, su.game_pct, su.streamer_status, si.nick_name"
            " FROM streamer_user su LEFT JOIN staff_info si ON si.id = su.staff_id ORDER BY su.id")
        users = [dict(r) for r in cur.fetchall()]
    finally:
        conn.close()
    umap = {u["id"]: u for u in users}
    now_s = now()
    db = get_db()
    try:
        db.execute("DELETE FROM live_schedules")
        db.execute("DELETE FROM streamer_users")
        for s in sessions:
            ids = []
            try:
                ids = json.loads(s.get("streamer_ids") or "[]")
            except Exception:
                pass
            uid = ids[0] if ids else None
            u = umap.get(uid) or {}
            db.execute(
                "INSERT INTO live_schedules (source_id, title, start_time, end_time, streamer_id,"
                " streamer_name, nick_name, live_status, synced_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (s["id"], s.get("live_title"), _fmt_td(s.get("start_time")), _fmt_td(s.get("end_time")),
                 uid, u.get("streamer_name"), u.get("nick_name"), s.get("live_status"), now_s))
        for u in users:
            db.execute(
                "INSERT INTO streamer_users (source_id, streamer_name, tt_name, nick_name, day_off,"
                " tt_pct, order_pct, game_pct, streamer_status, synced_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (u["id"], u.get("streamer_name"), u.get("tt_name"), u.get("nick_name"), u.get("day_off"),
                 u.get("tt_pct"), u.get("order_pct"), u.get("game_pct"), u.get("streamer_status"), now_s))
        db.commit()
    finally:
        db.close()
    return {"schedules": len(sessions), "streamers": len(users)}


@app.post("/api/schedule/sync")
@write_required
def schedule_sync():
    try:
        result = sync_schedule_data()
    except Exception as e:  # noqa: BLE001
        return jsonify({"ok": False, "error": f"同步失败: {e}"}), 500
    log_change(session["user"], "query", "schedule_sync", 0,
               f"排班同步 schedules={result['schedules']} streamers={result['streamers']}", ip=client_ip())
    return jsonify({"ok": True, "data": result})


WD_LABELS = ["星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日"]

# 主播(streamer_user.id) → 考勤场次名（Discord 语音频道名）
# 与场次 bot 的 streamer_user_map / EMP_NO_TO_CHANNEL 同源；新主播接入时补一行（20261103）
STREAMER_ACT_NAME = {
    1: "Ricon",       # 志青
    2: "Heni",        # 阿贤
    3: "MIU",         # 阿美（暂无考勤记录）
    4: "Sữa Chua",    # 阿园
    5: "Hồng Miner",  # pink
    7: "Vanie",
    10: "Pé Lùn",     # 矮妹
    11: "Yuuri",      # 芳儿
    12: "Maku",
    14: "Mia",        # 明书
}


@app.get("/api/checkin/monthly-stats")
@login_required
def checkin_monthly_stats():
    """按月统计主播直播场次（排除 cancelled），多月并排便于对比。
    参数 months=YYYY-MM,YYYY-MM（1~6 个月，自动排序去重）。"""
    raw = (request.args.get("months") or "").strip()
    months = []
    for m in raw.split(","):
        m = m.strip()
        if re.match(r"^\d{4}-\d{2}$", m) and m not in months:
            months.append(m)
    months = sorted(months)[:6]
    if not months:
        return jsonify({"ok": False, "error": "请提供月份参数 months=YYYY-MM（可多个，逗号分隔）"}), 400
    import calendar as _cal
    start_d = months[0] + "-01"
    y, m = int(months[-1][:4]), int(months[-1][5:7])
    end_d = f"{months[-1]}-{_cal.monthrange(y, m)[1]:02d}"
    ck = sqlite3.connect(CHECKIN_DB_PATH)
    ck.row_factory = sqlite3.Row
    try:
        rows = ck.execute(
            "SELECT streamer_name, substr(date(start_time),1,7) m, COUNT(*) c"
            " FROM sessions WHERE date(start_time) >= ? AND date(start_time) <= ?"
            " AND status != 'cancelled' GROUP BY streamer_name, m",
            (start_d, end_d)).fetchall()
    finally:
        ck.close()
    by_name = {}
    for r in rows:
        name = r["streamer_name"] or "未知"
        by_name.setdefault(name, {})[r["m"]] = r["c"]
    result = [{"name": n, "by_month": v, "total": sum(v.values())}
              for n, v in by_name.items()]
    result.sort(key=lambda x: -x["total"])
    return jsonify({"ok": True, "data": {"months": months, "streamers": result}})


@app.get("/api/schedule/attendance-compare")
@login_required
def schedule_attendance_compare():
    """排班 × 考勤对照：排班(live_schedules+day_off) vs 场次签到(sessions)。
    按主播逐日比对：应播未播=缺勤、休息日有场=加班。"""
    month = (request.args.get("month") or "").strip()
    if not re.match(r"^\d{4}-\d{2}$", month):
        return jsonify({"ok": False, "error": "月份格式应为 YYYY-MM"}), 400
    from datetime import date as _date
    import calendar as _cal
    ndays = _cal.monthrange(int(month[:4]), int(month[5:7]))[1]

    db = get_db()
    db.row_factory = sqlite3.Row
    try:
        streamers = [dict(r) for r in db.execute(
            "SELECT * FROM streamer_users ORDER BY source_id").fetchall()]
        scheds = [dict(r) for r in db.execute(
            "SELECT * FROM live_schedules ORDER BY start_time").fetchall()]
        synced_at = (streamers[0]["synced_at"] if streamers else "")
    finally:
        db.close()

    # 班次按主播分组（streamer_id -> [班次]）；考勤名走显式映射 STREAMER_ACT_NAME
    shifts_by_sid = {}
    for s in scheds:
        sid = s["streamer_id"]
        if sid is None:
            continue
        shifts_by_sid.setdefault(sid, []).append(s)

    # 考勤：该月所有非 cancelled 场次，按 (fold(streamer_name), date) 计数
    ck = sqlite3.connect(CHECKIN_DB_PATH)
    ck.row_factory = sqlite3.Row
    try:
        rows = ck.execute(
            "SELECT streamer_name, date(start_time) d, COUNT(*) c FROM sessions"
            " WHERE date(start_time) >= ? AND date(start_time) <= ? AND status != 'cancelled'"
            " GROUP BY streamer_name, date(start_time)",
            (month + "-01", month + "-%02d" % ndays)).fetchall()
    finally:
        ck.close()
    act = {}
    act_names = set()
    for r in rows:
        key = _fold_name(r["streamer_name"])
        act[(key, r["d"])] = r["c"]
        act_names.add(key)

    result_streamers = []
    for st in streamers:
        sid = st["source_id"]
        shifts = shifts_by_sid.get(sid)
        if not shifts:
            continue  # 无排班主播不纳入对照
        if st.get("streamer_status") not in (0, None):
            continue  # 源库已停用/离职主播不纳入（如阿美班次残留，20261121）
        day_off = st.get("day_off")
        mapped = STREAMER_ACT_NAME.get(sid, "")
        act_key = _fold_name(mapped) if mapped else ""
        planned = attended = absent_n = extra_n = 0
        absents, extras = [], []
        for dnum in range(1, ndays + 1):
            ds = f"{month}-{dnum:02d}"
            wd = _date(int(month[:4]), int(month[5:7]), dnum).isoweekday()  # 1=周一
            is_rest = (day_off is not None and wd == day_off)
            n_act = act.get((act_key, ds), 0) if act_key else 0
            if not is_rest:
                planned += 1
                if n_act:
                    attended += 1
                else:
                    absent_n += 1
                    absents.append({"date": ds, "weekday": WD_LABELS[wd - 1],
                                    "planned_shifts": len(shifts)})
            elif n_act:
                extra_n += 1
                extras.append({"date": ds, "weekday": WD_LABELS[wd - 1], "sessions": n_act})
        result_streamers.append({
            "streamer_id": sid,
            "nick_name": st.get("nick_name") or st.get("streamer_name") or str(sid),
            "streamer_name": st.get("streamer_name") or "",
            "day_off": day_off,
            "day_off_label": WD_LABELS[day_off - 1] if day_off else "",
            "planned_days": planned, "attended_days": attended,
            "absent_days": absent_n, "extra_days": extra_n,
            "absents": absents, "extras": extras,
        })

    # 有考勤但无排班映射的主播（如已撤排班的 Maku）
    planned_act_keys = {_fold_name(v) for v in STREAMER_ACT_NAME.values() if v}
    unplanned = []
    for n in act_names:
        if n in planned_act_keys:
            continue
        days = sum(1 for (k, _), c in act.items() if k == n and c)
        sess = sum(c for (k, _), c in act.items() if k == n)
        unplanned.append({"streamer_name": n, "days": days, "sessions": sess})
    return jsonify({"ok": True, "data": {
        "month": month,
        "synced_at": synced_at,
        "streamers": result_streamers,
        "unplanned": unplanned,
    }})


# ---------- Discord 绑定管理（方案 A 独立模块：全量视图 + 解绑，审计留痕） ----------

@app.get("/api/binding/employees")
@login_required
def binding_employees():
    """员工富信息列表（绑定选择器数据源）：返回可选员工的关键参考信息，供前端搜索+展示。"""
    db = get_db()
    rows = db.execute(
        "SELECT emp_no, nickname, alias, real_name, cn_name, gender, position, status,"
        " domain, discord, discord_id, discord_user_id, entry_date FROM live_employees"
        " ORDER BY emp_no").fetchall()
    db.close()
    items = []
    gmap = {"1": "男", "2": "女"}
    for r in rows:
        items.append({
            "emp_no": r["emp_no"],
            "nickname": r["nickname"] or "",
            "alias": r["alias"] or "",
            "real_name": r["real_name"] or "",
            "cn_name": r["cn_name"] or "",
            "gender": gmap.get(str(r["gender"]), ""),
            "position": r["position"] or "",
            "status": r["status"] or "",
            "domain": r["domain"] or "",
            "discord": r["discord"] or "",
            "discord_user_id": r["discord_user_id"] or "",
            "discord_id": r["discord_id"] or "",
            "entry_date": r["entry_date"] or "",
        })
    return jsonify({"ok": True, "data": items})


@app.get("/api/binding/list")
@login_required
def binding_list():
    """已绑定全量视图：聚合 live_employees.discord_id/discord_user_id + player_mapping.discord_id，标注来源。

    每行 = 一个 uid + 归属（员工编号/陪玩昵称）+ 来源表字段 + Discord 昵称（checkins.user_nicknames，
    对账实时昵称，优先；员工表 discord 列兜底）。解绑按 (uid, source, owner) 定位。
    """
    db = get_db()
    rows = []
    try:
        for r in db.execute("SELECT emp_no, nickname, alias, discord, discord_id, discord_user_id FROM live_employees"):
            owner = r["emp_no"] or r["nickname"] or r["alias"] or "?"
            for uid in _split_ids(r["discord_id"]):
                rows.append({"user_id": uid, "owner": owner, "discord": r["discord"] or "",
                             "source": "live_employees.discord_id",
                             "owner_key": r["emp_no"] or "",
                             "norm_owner": r["emp_no"] or ""})
            for uid in _split_ids(r["discord_user_id"]):
                rows.append({"user_id": uid, "owner": owner, "discord": r["discord"] or "",
                             "source": "live_employees.discord_user_id",
                             "owner_key": r["emp_no"] or "",
                             "norm_owner": r["emp_no"] or ""})
        for r in db.execute("SELECT player_name, emp_no, discord, discord_id FROM player_mapping"):
            for uid in _split_ids(r["discord_id"]):
                rows.append({"user_id": uid,
                             "owner": (r["emp_no"] or "外聘") + "/" + (r["player_name"] or "?"),
                             "discord": r["discord"] or "",
                             "source": "player_mapping.discord_id",
                             "owner_key": r["player_name"] or "",
                             "norm_owner": (r["emp_no"] or ("外聘/" + (r["player_name"] or "?")))})
    finally:
        db.close()
    # Discord 昵称增强：user_nicknames（checkins 库，对账实时昵称）优先，员工/映射表 discord 列兜底
    try:
        cdb = sqlite3.connect(CHECKIN_DB_PATH)
        cdb.row_factory = sqlite3.Row
        try:
            nick_map = {r["user_id"]: r["nickname"] for r in cdb.execute(
                "SELECT user_id, nickname FROM user_nicknames")}
        finally:
            cdb.close()
    except Exception as e:
        print(f"[MA] binding/list user_nicknames load error: {e}", flush=True)
        nick_map = {}
    for x in rows:
        if x["user_id"] in nick_map and nick_map[x["user_id"]]:
            x["discord_name"] = nick_map[x["user_id"]]
        else:
            x["discord_name"] = x.get("discord") or ""
    rows.sort(key=lambda x: (x["user_id"], x["source"]))
    return jsonify({"ok": True, "data": {"bound": rows}})


@app.post("/api/binding/unbind")
@write_required
def binding_unbind():
    """解绑 uid：从指定来源的指定行移除该 uid（只删该 uid，不影响其他 uid/字段）。审计留痕。

    source 支持：live_employees.discord_id / live_employees.discord_user_id / player_mapping.discord_id
    owner_key 定位行：员工用 emp_no，陪玩映射用 player_name。
    """
    data = request.get_json(force=True, silent=True) or {}
    user_id = str(data.get("user_id") or "").strip()
    source = str(data.get("source") or "").strip()
    owner_key = str(data.get("owner_key") or "").strip()
    if not user_id.isdigit() or not source or not owner_key:
        return jsonify({"ok": False, "error": "user_id/source/owner_key 无效"}), 400
    db = get_db()
    try:
        if source == "live_employees.discord_id" or source == "live_employees.discord_user_id":
            field = "discord_user_id" if source.endswith("discord_user_id") else "discord_id"
            row = db.execute("SELECT * FROM live_employees WHERE emp_no = ?", (owner_key,)).fetchone()
            if not row:
                return jsonify({"ok": False, "error": f"员工 {owner_key} 不存在"}), 404
            ids = _split_ids(row[field])
            if user_id not in ids:
                return jsonify({"ok": False, "error": "该员工此来源不含此 uid"}), 409
            before = dict(row)
            ids.remove(user_id)
            new_val = ",".join(ids)
            db.execute("UPDATE live_employees SET {} = ?, updated_at = ? WHERE id = ?".format(field),
                       (new_val, now(), row["id"]))
            db.commit()
            after = dict(db.execute("SELECT * FROM live_employees WHERE id = ?", (row["id"],)).fetchone())
            log_change(session["user"], "update", "live_employee", row["id"],
                       f"{owner_key} 解绑 uid #{user_id[-6:]}（{field}）",
                       before=before, after=after, ip=client_ip())
        elif source == "player_mapping.discord_id":
            row = db.execute("SELECT * FROM player_mapping WHERE player_name = ?", (owner_key,)).fetchone()
            if not row:
                return jsonify({"ok": False, "error": f"陪玩映射 {owner_key} 不存在"}), 404
            ids = _split_ids(row["discord_id"])
            if user_id not in ids:
                return jsonify({"ok": False, "error": "该映射行不含此 uid"}), 409
            before = dict(row)
            ids.remove(user_id)
            new_val = ",".join(ids)
            db.execute("UPDATE player_mapping SET discord_id = ?, updated_at = ? WHERE id = ?",
                       (new_val, now(), row["id"]))
            db.commit()
            after = dict(db.execute("SELECT * FROM player_mapping WHERE id = ?", (row["id"],)).fetchone())
            log_change(session["user"], "update", "player_mapping", row["id"],
                       f"{owner_key} 解绑 uid #{user_id[-6:]}",
                       before=before, after=after, ip=client_ip())
        else:
            return jsonify({"ok": False, "error": "未知 source"}), 400
        return jsonify({"ok": True, "data": {"user_id": user_id, "source": source}})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500
    finally:
        db.close()


# ---------- 数据校对报告 ----------

@app.route("/api/verify/reports", methods=["GET"])
@login_required
def list_verify_reports():
    page, page_size = _page_args()
    conn = get_db()
    total = conn.execute("SELECT COUNT(*) as cnt FROM verify_reports").fetchone()["cnt"]
    rows = conn.execute(
        "SELECT * FROM verify_reports ORDER BY report_date DESC LIMIT ? OFFSET ?",
        (page_size, (page - 1) * page_size),
    ).fetchall()
    conn.close()
    return jsonify({
        "ok": True,
        "data": {
            "items": [dict(r) for r in rows],
            "total": total,
            "page": page,
            "page_size": page_size,
        },
    })


@app.route("/api/verify/reports/<date>", methods=["GET"])
@login_required
def get_verify_report(date):
    conn = get_db()
    row = conn.execute("SELECT * FROM verify_reports WHERE report_date = ?", (date,)).fetchone()
    conn.close()
    if not row:
        return jsonify({"ok": False, "error": "报告不存在"}), 404
    return jsonify({"ok": True, "data": dict(row)})


@app.route("/api/verify/reports/run", methods=["POST"])
@write_required
def run_verify_report():
    import traceback
    import sys
    data = request.get_json(force=True, silent=True) or {}
    date = data.get("date", "").strip()
    lang = str(data.get("lang") or "zh").strip()
    if lang not in ("zh", "vi"):
        lang = "zh"
    report_key = date + ".vi" if lang == "vi" else date
    if not date:
        return jsonify({"ok": False, "error": "请提供日期"}), 400
    # 优先调用深度校对脚本（verify_playdetail.py：play_detail vs 签到 三方核对，支持 --lang）；
    # 未配置 VERIFY_SCRIPT 时回退内置简化版（仅中文）。脚本自带写库，这里只负责触发+读回。
    script = os.environ.get("VERIFY_SCRIPT", "").strip()
    if script:
        try:
            import subprocess
            proc = subprocess.run(
                [sys.executable, script, "--date", date, "--lang", lang, "--no-push"],
                capture_output=True, text=True, timeout=280,
                env=dict(os.environ),
            )
            if proc.returncode != 0:
                return jsonify({"ok": False, "error": "校对脚本失败: " + (proc.stderr or proc.stdout or "")[-300:]}), 500
        except Exception as e:
            traceback.print_exc()
            return jsonify({"ok": False, "error": f"校对脚本执行异常: {e}"}), 500
        conn = get_db()
        row = conn.execute("SELECT * FROM verify_reports WHERE report_date = ?", (report_key,)).fetchone()
        conn.close()
        if not row:
            return jsonify({"ok": False, "error": "脚本执行成功但未写入报告"}), 500
        return jsonify({"ok": True, "data": dict(row)})
    try:
        report = _generate_verify_report(date)
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500
    conn = get_db()
    conn.execute(
        """INSERT INTO verify_reports (report_date, summary, content, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(report_date) DO UPDATE SET
             summary=excluded.summary,
             content=excluded.content,
             updated_at=excluded.updated_at""",
        (report_key, report["summary"], report["content"], now(), now()),
    )
    conn.commit()
    row = conn.execute("SELECT * FROM verify_reports WHERE report_date = ?", (report_key,)).fetchone()
    conn.close()
    return jsonify({"ok": True, "data": dict(row)})


def _generate_verify_report(date):
    """按日期生成签到/陪玩映射校对报告（占位实现，具体规则需用户确认）。"""
    import sqlite3
    import json
    from datetime import datetime
    guild_id = CHECKIN_GUILD_ID
    conn = sqlite3.connect(CHECKIN_DB_PATH)
    conn.row_factory = sqlite3.Row

    sessions = conn.execute(
        """SELECT s.*,
                  (SELECT COUNT(*) FROM checkins WHERE session_id = s.id) as checkin_count
           FROM sessions s
           WHERE s.guild_id = ? AND date(s.start_time) = ?
           ORDER BY s.start_time""",
        (guild_id, date),
    ).fetchall()

    # 收集所有签到人员昵称 + user_id（uid 稳定，昵称随时会改）
    all_persons = {}   # nickname -> user_id
    matched_nicknames = set()
    session_rows = []
    for s in sessions:
        sid = s["id"]
        checkins = conn.execute(
            "SELECT nickname, user_id FROM checkins WHERE session_id = ? ORDER BY checkin_time",
            (sid,),
        ).fetchall()
        # 实算时长（与 participants 接口同口径：voice_sessions 各会话与场次时段取交集）
        dur_by_uid = {}
        if s["voice_channel_id"]:
            since_raw = s["start_time"] or ""
            until_raw = s["end_time"] or datetime.now().isoformat(sep=" ", timespec="seconds")
            try:
                since_dt = datetime.fromisoformat(since_raw.replace(" ", "T"))
                until_dt = datetime.fromisoformat(until_raw.replace(" ", "T"))
                vs_rows = conn.execute(
                    """SELECT user_id, join_time, leave_time FROM voice_sessions
                       WHERE channel_id = ? AND join_time < ? AND (leave_time IS NULL OR leave_time > ?)""",
                    (s["voice_channel_id"], until_raw, since_raw),
                ).fetchall()
                for r in vs_rows:
                    join_dt = datetime.fromisoformat(r["join_time"].replace(" ", "T"))
                    leave_dt = datetime.fromisoformat(r["leave_time"].replace(" ", "T")) if r["leave_time"] else datetime.now()
                    start = max(join_dt, since_dt)
                    end = min(leave_dt, until_dt)
                    mins = (end - start).total_seconds() / 60
                    if mins > 0:
                        dur_by_uid[r["user_id"]] = dur_by_uid.get(r["user_id"], 0) + mins
            except Exception:
                pass
        persons = []
        for c in checkins:
            nick = c["nickname"] or ""
            if nick not in all_persons:
                all_persons[nick] = c["user_id"] or ""
            dur = dur_by_uid.get(c["user_id"]) if c["user_id"] else None
            persons.append({"nickname": nick, "duration": int(round(dur)) if dur is not None else None})
        session_rows.append({
            "session_no": s["session_no"] or "",
            "streamer": s["streamer_name"] or "",
            "start": s["start_time"] or "",
            "end": s["end_time"] or "",
            "persons": persons,
        })
    conn.close()

    # UID 优先匹配（员工绑定 > 映射行），昵称精确匹配兜底
    conn = get_db()
    mappings = conn.execute("SELECT player_name, emp_no, discord, discord_id FROM player_mapping").fetchall()
    emps = conn.execute("SELECT emp_no, nickname, discord_user_id, discord_id FROM live_employees").fetchall()
    conn.close()

    uid_to_owner = {}
    for e in emps:
        for src in (e["discord_user_id"], e["discord_id"]):
            for u in str(src or "").split(","):
                u = u.strip()
                if u and u not in uid_to_owner:
                    uid_to_owner[u] = {"emp_no": e["emp_no"], "discord": e["nickname"] or "", "via": "员工"}
    for m in mappings:
        for u in str(m["discord_id"] or "").split(","):
            u = u.strip()
            if u and u not in uid_to_owner:
                uid_to_owner[u] = {"emp_no": m["emp_no"], "discord": m["discord"] or "", "via": "映射"}

    name_to_emp = {}
    for m in mappings:
        key = (m["player_name"] or "").strip()
        if key:
            name_to_emp[key] = m

    matched = []
    unmatched = []
    for nick, uid in sorted(all_persons.items()):
        owner = uid_to_owner.get(uid) if uid else None
        if owner:
            matched.append({"nickname": nick, "emp_no": owner["emp_no"], "discord": owner["discord"]})
            matched_nicknames.add(nick)
        elif nick in name_to_emp:
            m = name_to_emp[nick]
            matched.append({"nickname": nick, "emp_no": m["emp_no"], "discord": m["discord"]})
            matched_nicknames.add(nick)
        else:
            unmatched.append(nick)

    total_persons = len(all_persons)
    match_rate = round(len(matched) / total_persons * 100, 1) if total_persons else 0.0
    summary = {
        "date": date,
        "verdict": "ok" if not unmatched else "warn",
        "verdict_icon": "✅" if not unmatched else "⚠️",
        "verdict_cn": "数据正常" if not unmatched else "存在未匹配人员",
        "sessions": len(sessions),
        "persons": total_persons,
        "matched_persons": len(matched),
        "total_persons": total_persons,
        "match_rate": match_rate,
        "avg_diff": None,
        "over_threshold": 0,
        "unmatched_persons": len(unmatched),
    }

    lines = [f"# 数据校对报告 {date}", ""]
    lines.append(f"- 场次数：{len(sessions)}")
    lines.append(f"- 参与人数：{total_persons}")
    lines.append(f"- 已匹配人数：{len(matched)} ({match_rate}%)")
    lines.append(f"- 未匹配人数：{len(unmatched)}")
    lines.append("")
    lines.append("## 场次明细")
    for sr in session_rows:
        lines.append(f"### {sr['streamer']} · {sr['session_no']} ({sr['start']} ~ {sr['end']})")
        if sr["persons"]:
            lines.append("| 昵称 | 语音时长(分钟) |")
            lines.append("|------|----------------|")
            for p in sr["persons"]:
                lines.append(f"| {p['nickname']} | {'-' if p['duration'] is None else p['duration']} |")
        else:
            lines.append("_本场暂无签到记录_")
        lines.append("")
    if unmatched:
        lines.append("## 未匹配昵称")
        for nick in unmatched:
            lines.append(f"- {nick}")
    content = "\n".join(lines)
    return {"report_date": date, "summary": json.dumps(summary), "content": content}


@app.errorhandler(413)
def too_large(_e):
    return jsonify({"ok": False, "error": f"文件超过 {MAX_UPLOAD_MB}MB 限制"}), 413


# ========== 消息中心 inbox（承接 staff_watch/reconcile 同步消息，bot checkins.db） ==========

@app.get("/api/inbox")
@login_required
def inbox_list():
    """消息中心列表。status=all|pending|done|dismissed，默认 pending。"""
    status = request.args.get("status", "pending") or "pending"
    limit = min(int(request.args.get("limit", 200) or 200), 500)
    try:
        import sqlite3
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        conn.row_factory = sqlite3.Row
        try:
            tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")]
            if "inbox" not in tables:
                return jsonify({"ok": True, "data": {"items": [], "total": 0, "pending_count": 0}})
            cond, params = "", []
            if status != "all":
                cond = "WHERE status = ?"
                params = [status]
            items = conn.execute(
                f"SELECT * FROM inbox {cond} ORDER BY created_at DESC, id DESC LIMIT ?",
                params + [limit]).fetchall()
            total = conn.execute(f"SELECT COUNT(*) c FROM inbox {cond}", params).fetchone()["c"]
            pc = conn.execute("SELECT COUNT(*) c FROM inbox WHERE status='pending'").fetchone()["c"]
            return jsonify({"ok": True, "data": {
                "items": [dict(r) for r in items], "total": total, "pending_count": pc}})
        finally:
            conn.close()
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


@app.post("/api/inbox/<int:item_id>/status")
@write_required
def inbox_update_status(item_id):
    """标记消息为 done/dismissed（只进不退：处理后不浮回待办）。"""
    data = request.get_json(force=True, silent=True) or {}
    status = str(data.get("status") or "").strip()
    if status not in ("done", "dismissed"):
        return jsonify({"ok": False, "error": "status 仅支持 done/dismissed"}), 400
    try:
        import sqlite3
        conn = sqlite3.connect(CHECKIN_DB_PATH)
        try:
            cur = conn.execute(
                "UPDATE inbox SET status=?, resolved_at=datetime('now','localtime'), resolved_by=? "
                "WHERE id=? AND status='pending'",
                (status, session["user"], item_id))
            conn.commit()
            if cur.rowcount == 0:
                return jsonify({"ok": False, "error": "消息不存在或已处理"}), 404
            return jsonify({"ok": True, "data": {"id": item_id, "status": status}})
        finally:
            conn.close()
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


@app.get("/api/live_employees/<int:row_id>/vietqr")
@login_required
def employee_vietqr(row_id):
    """返回该直播员工的 VietQR 静态收款码 payload（仅账号+银行，无金额）。"""
    row = get_by_id("live_employees", row_id)
    if not row:
        return jsonify({"ok": False, "error": "员工不存在"}), 404
    account = str(row.get("account") or "").strip()
    bank = str(row.get("bank") or "").strip()
    if not account:
        return jsonify({"ok": False, "error": "该员工未填写收款账号"}), 400
    bin_code = vietqr.normalize_bank(bank)
    if not bin_code:
        return jsonify({"ok": False, "error": f"未识别收款银行：{bank or '(空)'}"}), 400
    payload = vietqr.build_payload(account, bin_code)
    return jsonify({"ok": True, "data": {
        "payload": payload, "account": account, "bank": bank, "bin": bin_code,
        "note": "静态收款码：仅含账号+收款银行，不含金额"
    }})


PAY_SPLIT_LIMIT = 100_000_000  # 银行单笔限额：超此金额拆成多笔收款码


def _pay_name(emp, emp_no):
    """收款人显示名：原名优先；括号内容依次回退 昵称 → 中文名（cn_name）。"""
    real = str(emp["real_name"] or "").strip() if emp else ""
    nick = str(emp["nickname"] or "").strip() if emp else ""
    cn = str(emp["cn_name"] or "").strip() if emp else ""
    sub = nick or cn
    if real and sub:
        return real + "（" + sub + "）"
    if real:
        return real
    if sub:
        return sub
    return str(emp_no or "")


def _split_pay_amount(amount):
    """将金额拆成 ≤PAY_SPLIT_LIMIT 的多个分片（每笔限额内）。"""
    if amount <= PAY_SPLIT_LIMIT:
        return [amount]
    parts = []
    while amount > 0:
        take = min(PAY_SPLIT_LIMIT, amount)
        parts.append(take)
        amount -= take
    return parts


@app.post("/api/paycode/generate")
@write_required
def paycode_generate():
    """Excel/CSV(员工编号+金额) -> 批量生成带金额 VietQR，并创建批次快照。
    成功行写入 pay_records（含 payload 快照），供批次历史重开二维码。"""
    try:
        rows = _paycode_read_rows()
        db = get_db()
        try:
            now_ts = now()
            cur = db.execute(
                "INSERT INTO pay_batches(created_at, created_by, total_rows, ok_rows, total_amount, remark) "
                "VALUES(?,?,?,?,?,'')", (now_ts, session["user"], len(rows), 0, 0))
            batch_id = cur.lastrowid
            results, ok_n, err_n, total_amt = [], 0, 0, 0

            def _fail(emp_no, amount, error, name=""):
                """失败行入库（status='failed'），批次历史持久可见失败原因。"""
                nonlocal err_n
                err_n += 1
                rec = {"emp_no": emp_no, "ok": False, "error": error}
                if name:
                    rec["name"] = name
                if amount is not None and amount != "":
                    rec["amount"] = amount
                results.append(rec)
                try:
                    amt_val = int(float(str(amount).replace(",", "").strip() or 0))
                except (ValueError, TypeError):
                    amt_val = 0
                curf = db.execute(
                    "INSERT INTO pay_records(batch_id, emp_no, amount, status, paid_at, paid_by, remark, payload, updated_at) "
                    "VALUES(?,?,?,'failed','','',?,'',?)",
                    (batch_id, emp_no or "", amt_val, error, now_ts))
                rec["id"] = curf.lastrowid
            for emp_no, amount in rows:
                amt_raw = amount  # K 盾原始值（报错展示用）
                emp_no = str(emp_no or "").strip()
                if not emp_no:
                    _fail(emp_no, "", "员工编号为空")
                    continue
                # 兼容 Excel 数值单元格丢失前导零：纯数字工号左补零到 5 位（57 → 00057）
                if emp_no.isdigit() and len(emp_no) < 5:
                    emp_no = emp_no.zfill(5)
                try:
                    # 原始文档金额单位为 K 盾（1 K 盾 = 1,000 VND），导入自动换算
                    amount = int(float(str(amount).replace(",", "").strip() or 0) * 1000)
                except (ValueError, TypeError):
                    _fail(emp_no, amt_raw, f"金额非法: {amt_raw}")
                    continue
                if amount <= 0:
                    _fail(emp_no, amt_raw, f"金额须大于0(K盾): {amt_raw}")
                    continue
                emp, account, bank = _pay_resolve_emp(db, emp_no)
                if not emp:
                    _fail(emp_no, amount, "未找到该员工编号")
                    continue
                name = _pay_name(emp, emp_no)
                if not account:
                    _fail(emp_no, amount, "该员工未填收款账号", name=name)
                    continue
                bin_code = vietqr.normalize_bank(bank)
                if not bin_code:
                    _fail(emp_no, amount, f"未识别收款银行: {bank}", name=name)
                    continue
                # 超单笔限额拆成多片，每片一张收款码
                parts = _split_pay_amount(amount)
                for idx, part in enumerate(parts):
                    payload = vietqr.build_payload(account, bin_code, amount=part)
                    sp_idx = idx + 1 if len(parts) > 1 else 0
                    sp_total = len(parts) if len(parts) > 1 else 0
                    cur2 = db.execute(
                        "INSERT INTO pay_records(batch_id, emp_no, amount, status, paid_at, paid_by, remark, payload, split_idx, split_total, updated_at) "
                        "VALUES(?,?,?,'unpaid','','','',?,?,?,?)",
                        (batch_id, emp_no, part, payload, sp_idx, sp_total, now_ts))
                    rid = cur2.lastrowid
                    items5 = {"id": rid, "emp_no": emp_no, "name": name,
                               "account": account, "bank": bank, "amount": part, "payload": payload,
                               "status": "unpaid", "paid_at": "", "paid_by": "", "remark": "", "ok": True}
                    if len(parts) > 1:
                        items5["split"] = {"idx": idx + 1, "total": len(parts)}
                    results.append(items5)
                ok_n += 1
                total_amt += amount
            db.execute("UPDATE pay_batches SET ok_rows=?, total_amount=? WHERE id=?", (ok_n, total_amt, batch_id))
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()
        return jsonify({"ok": True, "data": {
            "batch_id": batch_id, "items": results, "ok_count": ok_n, "err_count": err_n,
            "total_amount": total_amt, "total_rows": len(rows),
            "note": "扫码即带出收款账号+金额，请逐张核对后付款"}})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


@app.get("/api/paycode/records")
@login_required
def paycode_records_list():
    """工资代发「已发」记录（含批次/备注）。"""
    db = get_db()
    try:
        rows = db.execute("SELECT id, batch_id, emp_no, amount, status, paid_at, paid_by, remark, updated_at"
                          " FROM pay_records ORDER BY batch_id DESC, id ASC").fetchall()
        return jsonify({"ok": True, "data": [dict(r) for r in rows]})
    finally:
        db.close()


@app.get("/api/paycode/batches")
@login_required
def paycode_batches_list():
    """批次历史列表（含每批已发数）。"""
    db = get_db()
    try:
        rows = db.execute("""
            SELECT b.id, b.created_at, b.created_by, b.total_rows, b.ok_rows, b.total_amount, b.remark,
                   (SELECT COUNT(*) FROM pay_records r WHERE r.batch_id=b.id AND r.status='paid') AS paid_rows
            FROM pay_batches b ORDER BY b.id DESC""").fetchall()
        return jsonify({"ok": True, "data": [dict(r) for r in rows]})
    finally:
        db.close()


@app.get("/api/paycode/batches/<int:batch_id>")
@login_required
def paycode_batch_detail(batch_id):
    """某批次详情：批次信息 + 每笔记录（含 payload 快照，可重开二维码）。"""
    db = get_db()
    try:
        batch = db.execute("SELECT * FROM pay_batches WHERE id=?", (batch_id,)).fetchone()
        if not batch:
            return jsonify({"ok": False, "error": "批次不存在"}), 404
        rows = db.execute("SELECT id, emp_no, amount, status, paid_at, paid_by, remark, payload, split_idx, split_total FROM pay_records "
                          "WHERE batch_id=? ORDER BY id ASC", (batch_id,)).fetchall()
        items = []
        for r in rows:
            emp, _acct, _bank = _pay_resolve_emp(db, r["emp_no"])
            items.append(dict(r))
            items[-1]["name"] = _pay_name(emp, r["emp_no"])
            items[-1]["bank"] = emp["bank"] if emp else ""
            items[-1]["has_emp"] = bool(emp)
            if r["status"] == "failed":
                items[-1]["error"] = r["remark"] or "失败"
                items[-1]["ok"] = False
            if r["split_total"] and r["split_total"] > 1:
                items[-1]["split"] = {"idx": r["split_idx"] or 0, "total": r["split_total"]}
        return jsonify({"ok": True, "data": {"batch": dict(batch), "items": items}})
    finally:
        db.close()


@app.post("/api/paycode/batches/<int:batch_id>/remark")
@write_required
def paycode_batch_remark(batch_id):
    """为批次添加/更新备注。"""
    data = request.get_json(force=True, silent=True) or {}
    remark = str(data.get("remark") or "").strip()
    db = get_db()
    try:
        cur = db.execute("UPDATE pay_batches SET remark=? WHERE id=?", (remark, batch_id))
        db.commit()
        if cur.rowcount == 0:
            return jsonify({"ok": False, "error": "批次不存在"}), 404
        return jsonify({"ok": True, "data": {"batch_id": batch_id, "remark": remark}})
    finally:
        db.close()


@app.delete("/api/paycode/batches/<int:batch_id>")
@write_required
def paycode_batch_delete(batch_id):
    """删除批次：含已发（paid）记录的批次不允许删除（留痕），其余连记录一并删除。"""
    db = get_db()
    try:
        batch = db.execute("SELECT * FROM pay_batches WHERE id=?", (batch_id,)).fetchone()
        if not batch:
            return jsonify({"ok": False, "error": "批次不存在"}), 404
        paid = db.execute("SELECT COUNT(*) c FROM pay_records WHERE batch_id=? AND status='paid'",
                          (batch_id,)).fetchone()["c"]
        if paid > 0:
            return jsonify({"ok": False, "error": f"该批次含 {paid} 笔已发记录，不可删除（发放留痕需保留）"}), 400
        n_rec = db.execute("SELECT COUNT(*) c FROM pay_records WHERE batch_id=?", (batch_id,)).fetchone()["c"]
        db.execute("DELETE FROM pay_records WHERE batch_id=?", (batch_id,))
        db.execute("DELETE FROM pay_batches WHERE id=?", (batch_id,))
        db.commit()
    finally:
        db.close()
    log_change(session["user"], "delete", "pay_batch", batch_id,
               f"批次#{batch_id}（{batch['created_at']}，{batch['ok_rows']}行，"
               f"{batch['total_amount']} VND，含{n_rec}笔未发记录）", ip=client_ip())
    return jsonify({"ok": True, "data": {"batch_id": batch_id, "removed_records": n_rec}})


@app.post("/api/paycode/records")
@write_required
def paycode_records_update():
    """按记录 id 标记某笔为已发(paid)/未发(unpaid)。"""
    data = request.get_json(force=True, silent=True) or {}
    rec_id = data.get("id")
    status = str(data.get("status") or "").strip()
    try:
        rec_id = int(rec_id)
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "id 必填且为数字"}), 400
    if status not in ("paid", "unpaid"):
        return jsonify({"ok": False, "error": "status 仅支持 paid/unpaid"}), 400
    now_ts = now()
    paid_at = now_ts if status == "paid" else ""
    paid_by = session["user"] if status == "paid" else ""
    db = get_db()
    try:
        row = db.execute("SELECT payload, status FROM pay_records WHERE id=?", (rec_id,)).fetchone()
        if not row:
            return jsonify({"ok": False, "error": "记录不存在"}), 404
        if status == "paid" and (not row["payload"] or row["status"] == "failed"):
            return jsonify({"ok": False, "error": "失败行不能标记已发"}), 400
        cur = db.execute("UPDATE pay_records SET status=?, paid_at=?, paid_by=?, updated_at=? WHERE id=?",
                         (status, paid_at, paid_by, now_ts, rec_id))
        db.commit()
        if cur.rowcount == 0:
            return jsonify({"ok": False, "error": "记录不存在"}), 404
        return jsonify({"ok": True, "data": {"id": rec_id, "status": status, "paid_at": paid_at, "paid_by": paid_by}})
    finally:
        db.close()


def _pay_resolve_emp(db, emp_no):
    """三级匹配员工与收款信息：直播档案 → 游戏侧档案 → 收款账户表。
    返回 (emp, account, bank)；emp 为 None 表示两表都无此工号。"""
    emp = db.execute("SELECT emp_no, nickname, cn_name, real_name, account, bank FROM live_employees WHERE trim(emp_no)=?", (emp_no,)).fetchone()
    account = str(emp["account"] or "").strip() if emp else ""
    bank = str(emp["bank"] or "").strip() if emp else ""
    if not emp or not account:
        g = db.execute("SELECT id, emp_no, nickname, cn_name, real_name, account, bank FROM employees WHERE trim(emp_no)=?", (emp_no,)).fetchone()
        if g:
            if not emp:
                emp = g
            if not account:
                ga = str(g["account"] or "").strip()
                gb = str(g["bank"] or "").strip()
                if ga:
                    account, bank = ga, gb
                else:
                    pa = db.execute("SELECT bank_name, account_no FROM payment_accounts WHERE employee_id=? AND COALESCE(account_no,'')!='' ORDER BY id LIMIT 1", (g["id"],)).fetchone()
                    if pa:
                        account = str(pa["account_no"] or "").strip()
                        bank = str(pa["bank_name"] or "").strip()
                        emp = dict(emp)
                        emp["account"] = account
                        emp["bank"] = bank
    return emp, account, bank


def _paycode_read_rows():
    """从上传文件或 JSON 读取 [(emp_no, amount), ...]。"""
    f = request.files.get("file")
    if f:
        filename = (f.filename or "").lower()
        raw = f.read()
        if filename.endswith(".xlsx") or filename.endswith(".xls"):
            import openpyxl
            wb = openpyxl.load_workbook(BytesIO(raw), data_only=True)
            sh = wb.active
            grid = [["" if c is None else str(c).strip() for c in row] for row in sh.iter_rows(values_only=True)]
        else:
            text = raw.decode("utf-8-sig", errors="replace")
            sep = "\t" if "\t" in text and ("," not in text or text.count("\t") >= text.count(",")) else ","
            grid = [[c.strip() for c in line.split(sep)] for line in text.splitlines() if line.strip()]
        grid = [r for r in grid if any(c for c in r)]
        if not grid:
            return []
        header = [h.lower() for h in grid[0]]
        EMP_KEYS = ("员工编号", "工号", "员工号", "emp_no", "empno", "编号", "mã nhân viên")
        AMT_KEYS = ("金额", "工资", "应发", "实发", "amount", "salary", "lương", "tien")
        ei = next((i for i, h in enumerate(header) if h in EMP_KEYS or h.replace("_", "") == "empno"), None)
        ai = next((i for i, h in enumerate(header) if h in AMT_KEYS or h == "vnd"), None)
        if ei is None:
            ei = 0
        if ai is None:
            ai = ei + 1 if ei + 1 < len(header) else 0
        rows = []
        for r in grid[1:]:
            if ei >= len(r):
                continue
            emp = r[ei]
            amt = r[ai] if ai < len(r) else ""
            if emp == "" and amt == "":
                continue
            rows.append((emp, amt))
        return rows
    data = request.get_json(force=True, silent=True) or {}
    return [(str(x.get("emp_no") or "").strip(), x.get("amount")) for x in (data.get("rows") or [])]


# =====================================================================
# 员工自助表单（self form）：管理员生成一次性邀请链接 → 越南员工自助填写 → 待审核 → 审核写 live_employees
# =====================================================================
SELF_FORM_FIELDS = [
    # 个人信息
    "real_name", "gender", "birth_date", "phone_zalo", "email", "id_card",
    # 银行账号
    "account_holder", "bank", "account", "payee_phone",
    # 家庭信息
    "address", "emergency_contact", "emergency_relation", "emergency_phone",
]
SELF_FORM_REQUIRED = ["real_name", "gender", "birth_date", "phone_zalo", "id_card", "bank", "account", "account_holder"]
# 必填字段中越名称（员工侧错误提示用）
SELF_FORM_REQUIRED_LABELS = {
    "real_name": ("Họ và tên", "姓名"),
    "gender": ("Giới tính", "性别"),
    "birth_date": ("Ngày sinh", "出生日期"),
    "phone_zalo": ("SĐT / Zalo", "手机/Zalo"),
    "id_card": ("Số CCCD / CMND", "身份证号"),
    "bank": ("Ngân hàng", "开户银行"),
    "account": ("Số tài khoản", "银行账号"),
}
SELF_FORM_GENDERS = ("1", "2")
SELF_FORM_RELATIONS = ("父母", "配偶", "兄弟", "其他")


# 提交队列 diff 用的「员工当前值」：直播域优先、回落游戏域（2026-09-24 两域分流后，
# 纯游戏域员工如军团长只在 employees 有档案，diff 必须能取到）
SELF_FORM_CURRENT_COLS = ["nickname", "cn_name", "real_name", "gender", "birth_date", "phone_zalo",
                          "email", "id_card", "account_holder", "bank", "account", "payee_phone",
                          "address", "emergency_contact", "emergency_relation", "emergency_phone"]
SELF_FORM_SELECT_COLS = (",".join(
    " COALESCE(NULLIF(e.%s,''), g.%s, '') AS %s" % (c, c, c) for c in SELF_FORM_CURRENT_COLS)
    + ", e.alias")


def _self_token_check(token):
    """校验 token：存在、未过期、未使用。返回 (ok, error, row)。"""
    conn = get_db()
    try:
        row = conn.execute("SELECT * FROM self_form_tokens WHERE token=?", (token,)).fetchone()
    finally:
        conn.close()
    if not row:
        return False, "Liên kết không tồn tại（链接不存在）", None
    if row["status"] == "used":
        return False, "Liên kết đã được sử dụng（链接已被使用，如需修改请联系管理员重新生成）", row
    if row["expires_at"] and row["expires_at"] < now():
        return False, "Liên kết đã hết hạn（链接已过期，请联系管理员重新获取）", row
    return True, "", row


def _self_form_url(token):
    """拼员工页完整链接：优先环境变量 SELF_FORM_BASE_URL，回退按 url_root 前缀替换。"""
    base = os.environ.get("SELF_FORM_BASE_URL", "").strip()
    if not base:
        root = request.url_root.rstrip("/")
        base = root.replace("/ma-test", "/ma-test-self").replace("/ma", "/ma-self")
        base = base.rstrip("/") + "/"
    return (base.rstrip("/") + "/?token=" + token) if not base.endswith("=") else base + token


@app.post("/api/self/forms/tokens")
@write_required
def self_form_token_create():
    """管理员为员工生成一次性邀请链接（默认 7 天，可选 1/3/7/30 天）。"""
    data = request.get_json(force=True, silent=True) or {}
    emp_no = str(data.get("emp_no") or "").strip()  # 空 = 无编号链接（新员工入职填写，审核通过后建档）
    days = int(data.get("days") or 7)
    if days not in (1, 3, 7, 30):
        days = 7
    conn = get_db()
    try:
        label = "新员工（无编号）"
        if emp_no:
            emp = conn.execute(
                "SELECT id, emp_no, nickname, cn_name, real_name, status FROM live_employees WHERE trim(emp_no)=?",
                (emp_no,)).fetchone()
            if not emp:
                return jsonify({"ok": False, "error": f"员工编号 {emp_no} 不存在"}), 404
            if emp["status"] == "离职":
                return jsonify({"ok": False, "error": f"员工 {emp_no} 已离职，不生成链接"}), 400
            label = f"{emp['nickname'] or emp['real_name'] or emp_no}（{emp_no}）"
        token = secrets.token_urlsafe(24)
        from datetime import datetime as _dt, timedelta as _td
        expires_at = (_dt.now() + _td(days=days)).strftime("%Y-%m-%d %H:%M:%S")
        cur = conn.execute(
            "INSERT INTO self_form_tokens(emp_no, token, expires_at, status, created_by, created_at)"
            " VALUES(?,?,?,'unused',?,?)",
            (emp_no, token, expires_at, session["user"], now()))
        conn.commit()
        return jsonify({"ok": True, "data": {
            "id": cur.lastrowid, "token": token, "url": _self_form_url(token),
            "expires_at": expires_at, "emp_no": emp_no, "label": label}})
    finally:
        conn.close()


@app.get("/api/self/forms/tokens")
@admin_required
def self_form_token_list():
    """链接列表（含员工昵称），支持 status 筛选。"""
    status = request.args.get("status", "").strip()
    conn = get_db()
    try:
        sql = ("SELECT t.id, t.emp_no, t.token, t.expires_at, t.status, t.created_by, t.created_at, t.used_at,"
               " e.nickname, e.cn_name, e.real_name"
               " FROM self_form_tokens t LEFT JOIN live_employees e ON trim(t.emp_no) != '' AND trim(e.emp_no)=trim(t.emp_no)")
        args = []
        if status in ("unused", "used"):
            sql += " WHERE t.status=?"
            args.append(status)
        sql += " ORDER BY t.id DESC LIMIT 200"
        rows = conn.execute(sql, args).fetchall()
        return jsonify({"ok": True, "data": [dict(r) for r in rows]})
    finally:
        conn.close()


@app.get("/api/self/next-emp-no")
@admin_required
def self_next_emp_no():
    """下一个可用员工编号（现有数字编号最大值+1，5位补零）。"""
    conn = get_db()
    try:
        r = conn.execute("SELECT MAX(CAST(emp_no AS INTEGER)) m FROM live_employees"
                         " WHERE emp_no GLOB '[0-9]*' AND CAST(emp_no AS INTEGER) > 0").fetchone()
        nxt = (r["m"] or 0) + 1
        return jsonify({"ok": True, "data": {"emp_no": str(nxt).zfill(5)}})
    finally:
        conn.close()


@app.get("/api/self/form/<token>")
def self_form_get(token):
    """员工打开链接：校验 token，返回员工基本信息 + 现有字段值（预填，员工可改）。"""
    ok, err, trow = _self_token_check(token)
    if not ok:
        return jsonify({"ok": False, "error": err}), 400
    conn = get_db()
    try:
        emp = None
        if trow["emp_no"]:
            emp = conn.execute("SELECT * FROM live_employees WHERE trim(emp_no)=?", (trow["emp_no"],)).fetchone()
        # 按 token 查（本链接是否已提交），不能用 emp_no：员工历史提交会把新链接误判为「已提交」
        sub = conn.execute(
            "SELECT status FROM self_form_submissions WHERE token=? ORDER BY id DESC LIMIT 1",
            (token,)).fetchone()
    finally:
        conn.close()
    if not emp:
        # 无编号 / 未建档：新员工空白表单
        data = {f: "" for f in SELF_FORM_FIELDS}
        data.update({"emp_no": trow["emp_no"] or "", "nickname": "", "alias": "",
                     "cn_name": "", "is_new": True})
    else:
        data = {f: (emp[f] if f in emp.keys() else "") for f in SELF_FORM_FIELDS}
        data.update({"emp_no": emp["emp_no"], "nickname": emp["nickname"], "alias": emp["alias"],
                     "cn_name": emp["cn_name"], "is_new": False})
    data["expires_at"] = trow["expires_at"]
    data["submission_status"] = (sub["status"] if sub else "")
    return jsonify({"ok": True, "data": data})


@app.post("/api/self/form/<token>")
def self_form_submit(token):
    """员工提交表单：白名单过滤 + 必填校验 → 写入待审队列，token 置 used。"""
    ok, err, trow = _self_token_check(token)
    if not ok:
        return jsonify({"ok": False, "error": err}), 400
    data = request.get_json(force=True, silent=True) or {}
    form = {f: str(data.get(f) or "").strip() for f in SELF_FORM_FIELDS}
    # 白名单清洗在前（否则非法值会绕过必填校验后被清空）
    if form["gender"] not in SELF_FORM_GENDERS:
        form["gender"] = ""
    if form["emergency_relation"] not in SELF_FORM_RELATIONS:
        form["emergency_relation"] = ""
    for f in SELF_FORM_REQUIRED:
        if not form[f]:
            vi, zh = SELF_FORM_REQUIRED_LABELS[f]
            return jsonify({"ok": False, "error": f"Vui lòng điền {vi}（请填写{zh}）"}), 400
    conn = get_db()
    try:
        now_ts = now()
        cur = conn.execute(
            "INSERT INTO self_form_submissions(emp_no, token, form_json, status, submitted_at, created_at)"
            " VALUES(?,?,?,'pending',?,?)",
            (trow["emp_no"], token, json.dumps(form, ensure_ascii=False), now_ts, now_ts))
        conn.execute("UPDATE self_form_tokens SET status='used', used_at=? WHERE id=?", (now_ts, trow["id"]))
        conn.commit()
        return jsonify({"ok": True, "data": {"id": cur.lastrowid}})
    finally:
        conn.close()


@app.get("/api/self/submissions")
@admin_required
def self_form_submissions_list():
    """提交队列（含员工当前值，供中越对照 diff）。"""
    status = request.args.get("status", "").strip()
    conn = get_db()
    try:
        sql = ("SELECT s.id, s.emp_no, s.token, s.form_json, s.status, s.review_remark,"
               " s.reviewed_by, s.reviewed_at, s.submitted_at,"
               " ((e.emp_no IS NOT NULL) OR (g.emp_no IS NOT NULL)) AS emp_exists,"
               + SELF_FORM_SELECT_COLS +
               " FROM self_form_submissions s"
               " LEFT JOIN live_employees e ON trim(s.emp_no) != '' AND trim(e.emp_no)=trim(s.emp_no)"
               " LEFT JOIN employees g ON trim(s.emp_no) != '' AND trim(g.emp_no)=trim(s.emp_no)")
        args = []
        if status in ("pending", "approved", "rejected"):
            sql += " WHERE s.status=?"
            args.append(status)
        sql += " ORDER BY s.id DESC LIMIT 200"
        rows = conn.execute(sql, args).fetchall()
        return jsonify({"ok": True, "data": [dict(r) for r in rows]})
    finally:
        conn.close()


@app.post("/api/self/submissions/<int:sub_id>/review")
@write_required
def self_form_submission_review(sub_id):
    """审核：approve 只把提交中非空字段写入员工档案（未提交字段不动，防覆盖手工维护）；reject 留备注。

    写入目标（2026-09-24 裁定）：编号在直播表→写 live_employees；在游戏表→写 employees；
    两表都有（真交叉）→两边都写；都没有→按审核弹窗所选业务域新建一张。
    """
    data = request.get_json(force=True, silent=True) or {}
    action = str(data.get("action") or "").strip()
    remark = str(data.get("remark") or "").strip()
    if action not in ("approve", "reject"):
        return jsonify({"ok": False, "error": "action 仅支持 approve/reject"}), 400
    conn = get_db()
    writes = []  # [(table, after_row, before_row)]：审核通过后的写入记录（用于审计）
    try:
        sub = conn.execute("SELECT * FROM self_form_submissions WHERE id=?", (sub_id,)).fetchone()
        if not sub:
            return jsonify({"ok": False, "error": "提交不存在"}), 404
        if sub["status"] != "pending":
            return jsonify({"ok": False, "error": f"该提交已处理（{sub['status']}）"}), 400
        now_ts = now()
        if action == "reject":
            conn.execute("UPDATE self_form_submissions SET status='rejected', review_remark=?, reviewed_by=?, reviewed_at=? WHERE id=?",
                         (remark, session["user"], now_ts, sub_id))
            conn.commit()
            result = {"id": sub_id, "status": "rejected"}
        else:
            form = json.loads(sub["form_json"] or "{}")
            SUPPLY = request.get_json(force=True, silent=True) or {}
            # 提交中非空字段（两域共用的人事字段，两表同名同义）
            vals = {f: str(form.get(f) or "").strip() for f in SELF_FORM_FIELDS}
            vals = {f: v for f, v in vals.items() if v}
            emp_no_final = str(SUPPLY.get("emp_no") or sub["emp_no"] or "").strip()
            sel_domain = str(SUPPLY.get("domain") or "").strip()
            # 2026-09-24 裁定：直播域→live_employees，游戏域→employees；同一编号两表都有档案（真交叉）时两边都写；
            # 两边都没有时按审核弹窗所选域新建一张；游戏域员工不再往直播表写空壳记录。
            if not emp_no_final:
                return jsonify({"ok": False, "error": "建档需填写员工编号（审核弹窗补充）"}), 400
            row_live = conn.execute("SELECT * FROM live_employees WHERE trim(emp_no)=?", (emp_no_final,)).fetchone()
            row_game = conn.execute("SELECT * FROM employees WHERE trim(emp_no)=?", (emp_no_final,)).fetchone()
            if row_live or row_game:
                targets = ([("live_employees", row_live)] if row_live else []) \
                        + ([("employees", row_game)] if row_game else [])
            elif sel_domain == "游戏":
                targets = [("employees", None)]
            else:
                targets = [("live_employees", None)]
            # 管理员审核补充字段（来自审核弹窗提交）
            supply_vals = {f: str(SUPPLY.get(f) or "").strip()
                           for f in ("nickname", "position", "emp_type", "domain", "status", "entry_date")}
            supply_vals = {f: v for f, v in supply_vals.items() if v}
            created_any = False
            changed_all = set()
            for table, before_row in targets:
                if before_row is None:
                    # ---- 建档分支 ----
                    if table == "live_employees":
                        data = dict(vals)
                        data["emp_no"] = emp_no_final
                        data["domain"] = supply_vals.get("domain") or "直播"
                        data["emp_type"] = supply_vals.get("emp_type") or "全职"
                        data["status"] = supply_vals.get("status") or "在职"
                        data["position"] = supply_vals.get("position") or "陪玩"
                        data["nickname"] = supply_vals.get("nickname") or data.get("real_name") or emp_no_final
                        if supply_vals.get("entry_date"):
                            data["entry_date"] = supply_vals["entry_date"]
                        _derive_live_codes(data)
                        rid = insert_row("live_employees", data)
                        after_row = get_by_id("live_employees", rid)
                        changed_all |= set(vals.keys())
                    else:
                        gpos = supply_vals.get("position") if supply_vals.get("position") in META["positions"] else "其他"
                        gdata = {"emp_no": emp_no_final,
                                 "nickname": supply_vals.get("nickname") or vals.get("real_name") or emp_no_final,
                                 "position": gpos,
                                 "status": supply_vals.get("status") or "在职",
                                 # emp_type(全职/兼职) 不适用游戏表，游戏域雇佣类型取审核弹窗值（试用期/转正）
                                 "employment_type": str(SUPPLY.get("employment_type") or "转正").strip() or "转正",
                                 "entry_date": supply_vals.get("entry_date", "")}
                        gdata.update(vals)  # 人事字段同名同义，直接落库
                        rid = insert_row("employees", gdata)
                        after_row = get_by_id("employees", rid)
                        changed_all |= set(vals.keys())
                    created_any = True
                else:
                    # ---- 更新分支：只写提交中非空且发生变化的字段（防覆盖手工维护）----
                    before_dict = dict(before_row)
                    changed = {f: v for f, v in vals.items() if f in before_dict.keys() and before_dict.get(f) != v}
                    if changed:
                        sets = ", ".join(f"{f} = ?" for f in changed)
                        conn.execute(f"UPDATE {table} SET {sets}, updated_at=? WHERE id=?",
                                     list(changed.values()) + [now_ts, before_row["id"]])
                    after_row = dict(conn.execute(f"SELECT * FROM {table} WHERE id=?", (before_row["id"],)).fetchone())
                    before_row = before_dict
                    changed_all |= set(changed.keys())
                writes.append((table, after_row, before_row))
            result = {"id": sub_id, "status": "approved", "created": created_any,
                      "emp_no": emp_no_final,
                      "changed": sorted(changed_all),
                      "tables": [t for t, _a, _b in writes],
                      "live_id": next((a["id"] for t, a, _b in writes if t == "live_employees"), None),
                      "game_emp_id": next((a["id"] for t, a, _b in writes if t == "employees"), None)}
            conn.execute("UPDATE self_form_submissions SET status='approved', review_remark=?, reviewed_by=?, reviewed_at=? WHERE id=?",
                         (remark, session["user"], now_ts, sub_id))
            conn.commit()
    finally:
        conn.close()
    if action == "approve":
        for table, after_row, before_row in writes:
            etype = "live_employee" if table == "live_employees" else "employee"
            label = str(after_row.get("nickname") or after_row.get("real_name") or sub["emp_no"] or "")
            if before_row is None:
                log_change(session["user"], "create", etype, after_row["id"], label,
                           after=after_row, ip=client_ip())
            else:
                log_change(session["user"], "update", etype, after_row["id"], label,
                           before=before_row, after=after_row, ip=client_ip())
    return jsonify({"ok": True, "data": result})


# ==================== 员工全景（两域聚合） ====================

# 两域同名同义的人事字段（聚合时优先取直播域，缺失回落游戏域）
PANORAMA_HUMAN_COLS = ["gender", "birth_date", "phone_zalo", "id_card", "email", "address",
                       "emergency_contact", "emergency_relation", "emergency_phone",
                       "account_holder", "payee_phone", "bank", "account"]


def _pano_first(pair, col):
    """两域取值：先直播域后游戏域，返回首个非空值。"""
    for src in ("live", "game"):
        v = (pair.get(src) or {}).get(col)
        if v not in (None, ""):
            return v
    return ""


def _pano_human(pair):
    return {c: _pano_first(pair, c) for c in PANORAMA_HUMAN_COLS}


@app.get("/api/employee-panorama")
@login_required
def employee_panorama():
    """员工全景：直播域（live_employees）与游戏域（employees）按员工编号聚合，一行一人。

    对齐状态 align：
      both       - 两表同编号都有档案（真交叉：直播侧身份 + 游戏侧身份）
      live_only  - 仅直播域有档案
      game_only  - 仅游戏域有档案（纯游戏员工）
      game_no_no - 游戏域有档案但无员工编号（历史军团长），按 id 单独成行
    """
    conn = get_db()
    try:
        lives = [dict(r) for r in conn.execute("SELECT * FROM live_employees").fetchall()]
        games = [dict(r) for r in conn.execute("SELECT * FROM employees").fetchall()]
        guilds = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM guilds").fetchall()}
    finally:
        conn.close()

    by_no = {}
    for r in lives:
        no = str(r.get("emp_no") or "").strip()
        if no:
            by_no.setdefault(no, {})["live"] = r
    for r in games:
        no = str(r.get("emp_no") or "").strip()
        if no:
            by_no.setdefault(no, {})["game"] = r

    def _domain_info(src, r, guild_name):
        if not r:
            return None
        if src == "live":
            return {"id": r["id"], "position": r.get("position", ""), "domain": r.get("domain", ""),
                    "emp_type": r.get("emp_type", ""), "status": r.get("status", ""),
                    "entry_date": r.get("entry_date", ""), "leave_date": r.get("leave_date", ""),
                    "sys_role": r.get("sys_role", ""), "discord": r.get("discord", ""),
                    "salary_mode": r.get("salary_mode", ""), "guild_name": ""}
        return {"id": r["id"], "position": r.get("position", ""), "employment_type": r.get("employment_type", ""),
                "status": r.get("status", ""), "entry_date": r.get("entry_date", ""),
                "leave_date": r.get("leave_date", ""), "guild_id": r.get("guild_id"),
                "guild_name": guild_name}

    items = []
    for no, pair in by_no.items():
        live, game = pair.get("live"), pair.get("game")
        align = "both" if (live and game) else ("live_only" if live else "game_only")
        gname = (guilds.get((game or {}).get("guild_id")) or {}).get("name", "")
        domains = []
        if live:
            domains.append(live.get("domain") or "直播")
        if game:
            domains.append("游戏")
        items.append({
            "key": no, "align": align, "emp_no": no,
            "nickname": _pano_first(pair, "nickname"),
            "alias": (live or {}).get("alias", ""),
            "cn_name": _pano_first(pair, "cn_name"),
            "real_name": _pano_first(pair, "real_name"),
            "human": _pano_human(pair),
            "status": (live or {}).get("status") or (game or {}).get("status") or "",
            "entry_date": (live or {}).get("entry_date") or (game or {}).get("entry_date") or "",
            "live_id": (live or {}).get("id"), "game_id": (game or {}).get("id"),
            "domains": domains,
            "live": _domain_info("live", live, ""),
            "game": _domain_info("game", game, gname),
        })

    # 游戏域无编号档案（历史军团长）：按 id 单独成行，不参与编号聚合
    for r in games:
        if str(r.get("emp_no") or "").strip():
            continue
        gname = (guilds.get(r.get("guild_id")) or {}).get("name", "")
        items.append({
            "key": "game#%s" % r["id"], "align": "game_no_no", "emp_no": "",
            "nickname": r.get("nickname", ""), "alias": "",
            "cn_name": r.get("cn_name", ""), "real_name": r.get("real_name", ""),
            "human": _pano_human({"game": r}),
            "status": r.get("status", ""), "entry_date": r.get("entry_date", ""),
            "live_id": None, "game_id": r["id"], "domains": ["游戏"],
            "live": None, "game": _domain_info("game", r, gname),
        })

    order = {"both": 0, "live_only": 1, "game_only": 2, "game_no_no": 3}
    items.sort(key=lambda x: (order.get(x["align"], 9), x["emp_no"] or "zzzz"))
    return jsonify({"ok": True, "data": {"items": items, "total": len(items)}})



# ==================== 军团长账号封禁/解封（20261208）====================
# 流程：查询(GM 实时状态，只读) → 发起申请(pending，不直接执行) → 飞书通知 + 后台待确认
#       → 人工确认 → 调 GM UpdateDinouserStatusByUid 执行（永久封禁 banAction=1 / 解封 banAction=0）
# GM status 语义（逆向 GM 前端）：1=正常 / 2=永久封禁 / 0=旧数据封禁 / null=未设置
# 全局限时/单服限时由 globalTempBanActive/serverTempBans 独立表示（见 gm_client.query_status）
BAN_STATUS_LABELS = {1: "正常", 2: "永久封禁", 0: "旧数据封禁"}
# GM 状态 → 本地 game_accounts.status 建议值（仅提示，不自动改库）
GM_STATUS_TO_LOCAL = {1: "正常", 2: "封禁", 0: "封禁"}


def _ban_temp_text(extra):
    """临时封禁附加文本（全局限时/单服限时）"""
    parts = []
    if extra and extra.get("global_temp_active"):
        parts.append("全局限时封禁" + (("至%s" % extra.get("global_temp_until")) if extra.get("global_temp_until") else ""))
    for sb in (extra or {}).get("server_temp_bans") or []:
        parts.append("单服(%s)限时封禁" % (sb.get("serverId") or "?"))
    return "、".join(parts)


def _ban_state_text(status, extra):
    """组合状态文本：status 枚举 + 临时封禁附加"""
    base = BAN_STATUS_LABELS.get(status, "未设置" if status is None else "未知(%s)" % status)
    tmp = _ban_temp_text(extra)
    return "%s + %s" % (base, tmp) if tmp else base


def _ban_next_req_no(conn):
    from datetime import datetime as _dt
    prefix = "FB-" + _dt.now().strftime("%Y%m%d")
    row = conn.execute(
        "SELECT req_no FROM game_ban_requests WHERE req_no LIKE ? ORDER BY req_no DESC LIMIT 1",
        (prefix + "-%",)).fetchone()
    n = (int(row["req_no"].rsplit("-", 1)[1]) + 1) if row else 1
    return "%s-%03d" % (prefix, n)


GM_SERVER_ID_MAP = {"Q服": "750748016054341", "K服": "768538488131653"}
DEFAULT_GM_SERVER_ID = "750748016054341"


def _resolve_server_id(g_server_text):
    """guilds.server（Q服/K服 文本）→ GM 数字 serverId；空/未知默认 Q 服（GM 主服）"""
    key = (g_server_text or "").strip()
    return GM_SERVER_ID_MAP.get(key, DEFAULT_GM_SERVER_ID)


@app.get("/api/gameban/accounts")
@admin_required
def gameban_accounts():
    """军团长账号列表（game_accounts JOIN guilds），支持军团/关键字/状态筛选"""
    guild_id = (request.args.get("guild_id") or "").strip()
    keyword = (request.args.get("keyword") or "").strip()
    status = (request.args.get("status") or "").strip()
    page = max(int(request.args.get("page", 1) or 1), 1)
    page_size = min(max(int(request.args.get("page_size", 50) or 50), 1), 200)
    where, args = [], []
    if guild_id:
        where.append("a.guild_id = ?")
        args.append(guild_id)
    if status:
        where.append("a.status = ?")
        args.append(status)
    if keyword:
        like = "%" + keyword + "%"
        where.append("(a.game_uid LIKE ? OR a.nickname LIKE ? OR g.name LIKE ?)")
        args += [like, like, like]
    w = ("WHERE " + " AND ".join(where)) if where else ""
    conn = get_db()
    total = conn.execute(
        "SELECT COUNT(*) c FROM game_accounts a LEFT JOIN guilds g ON a.guild_id=g.id " + w,
        args).fetchone()["c"]
    rows = conn.execute(
        "SELECT a.id, a.game_uid, a.nickname, a.guild_id, a.status, a.employee_id, a.remark, "
        "g.name guild_name, g.game_guild_id, g.server server_id "
        "FROM game_accounts a LEFT JOIN guilds g ON a.guild_id=g.id " + w +
        " ORDER BY a.id DESC LIMIT ? OFFSET ?",
        args + [page_size, (page - 1) * page_size]).fetchall()
    conn.close()
    return jsonify({"ok": True, "data": {
        "total": total, "items": [dict(r) for r in rows],
        "page": page, "page_size": page_size}})


@app.post("/api/gameban/check-state")
@admin_required
def gameban_check_state():
    """调 GM 查询账号真实封禁状态（只读，不写库）"""
    data = request.get_json(force=True, silent=True) or {}
    account_id = data.get("account_id")
    if not account_id:
        return jsonify({"ok": False, "error": "缺少 account_id"}), 400
    conn = get_db()
    acc = conn.execute(
        "SELECT a.*, g.name guild_name, g.server server_id FROM game_accounts a "
        "LEFT JOIN guilds g ON a.guild_id=g.id WHERE a.id=?", (account_id,)).fetchone()
    conn.close()
    if not acc:
        return jsonify({"ok": False, "error": "账号不存在"}), 404
    try:
        status, found, extra = gm_client.query_status(acc["game_uid"])
    except gm_client.GmError as e:
        return jsonify({"ok": False, "error": str(e)}), 502
    local = acc["status"] or ""
    gm_label = BAN_STATUS_LABELS.get(status, "未设置" if status is None else "未知(%s)" % status)
    temp_text = _ban_temp_text(extra)
    if temp_text:
        gm_label = "%s + %s" % (gm_label, temp_text)
    suggests = GM_STATUS_TO_LOCAL.get(status) if status is not None else None
    audit.log_change(session["user"], "query", "game_ban_request", account_id,
                     entity_label="check-state uid=%s" % acc["game_uid"],
                     before=None, after={"gm_status": status, "found": found,
                                         "local_status": local}, ip=client_ip())
    return jsonify({"ok": True, "data": {
        "account": dict(acc), "gm_status": status, "gm_status_label": gm_label,
        "gm_status_text": "账号存在" if found else "GM 未查到该 UID",
        "found": found, "local_status": local,
        "differs": bool(suggests) and suggests != local,
        "suggest_local": suggests, "ban_extra": extra, "banned": gm_client._is_banned(status, extra)}})


@app.post("/api/gameban/request")
@write_required
def gameban_request():
    """发起封禁/解封申请（写入 pending，不直接执行；飞书通知）"""
    data = request.get_json(force=True, silent=True) or {}
    account_id = data.get("account_id")
    action = data.get("action")
    reason = (data.get("reason") or "").strip()
    if action not in ("ban", "unban"):
        return jsonify({"ok": False, "error": "action 必须为 ban 或 unban"}), 400
    if not reason:
        return jsonify({"ok": False, "error": "请填写原因"}), 400
    conn = get_db()
    acc = conn.execute(
        "SELECT a.*, g.name guild_name, g.server server_id FROM game_accounts a "
        "LEFT JOIN guilds g ON a.guild_id=g.id WHERE a.id=?", (account_id,)).fetchone()
    if not acc:
        conn.close()
        return jsonify({"ok": False, "error": "账号不存在"}), 404
    try:
        status, found, extra = gm_client.query_status(acc["game_uid"])
    except gm_client.GmError as e:
        conn.close()
        return jsonify({"ok": False, "error": "GM 查询失败：%s（请确认 .env 已配置 GM 凭据）" % e}), 502
    banned = gm_client._is_banned(status, extra)
    if action == "ban" and banned:
        conn.close()
        return jsonify({"ok": False, "error": "该账号当前已是「%s」，无需重复封禁" %
                        _ban_state_text(status, extra)}), 400
    if action == "unban" and not banned:
        conn.close()
        return jsonify({"ok": False, "error": "该账号当前状态正常，无需解封"}), 400
    req_no = _ban_next_req_no(conn)
    now = models.now()
    server_id = _resolve_server_id(acc["server_id"])
    conn.execute(
        "INSERT INTO game_ban_requests (req_no, action, account_id, game_uid, server_id,"
        " nickname_snapshot, guild_name_snapshot, gm_status_before, reason, status,"
        " requested_by, requested_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (req_no, action, account_id, acc["game_uid"], server_id,
         acc["nickname"] or "", acc["guild_name"] or "", status, reason,
         "pending", session["user"], now, now))
    conn.commit()
    audit.log_change(session["user"], "create", "game_ban_request", req_no,
                     entity_label=req_no,
                     before=None,
                     after={"account_id": account_id, "action": action,
                            "reason": reason, "gm_status_before": status},
                     ip=client_ip())
    conn.close()
    op_label = "封禁（永久）" if action == "ban" else "解封"
    text = ("【账号封禁/解封】%s\n单号：%s\nUID：%s（%s）\n军团：%s\n操作：%s\n原因：%s\n"
            "申请人：%s\n请在后台确认：http://139.196.23.48/ma/ 游戏管理→账号封禁") % (
        op_label, req_no, acc["game_uid"], acc["nickname"] or "",
        acc["guild_name"] or "", op_label, reason, session["user"])
    ok, err = notifier.push_text(text)
    return jsonify({"ok": True, "data": {"req_no": req_no,
                                         "push_ok": ok, "push_err": err if not ok else ""}})


@app.get("/api/gameban/requests")
@admin_required
def gameban_requests_list():
    """申请记录列表（status/action 筛选；默认全部，按时间倒序）"""
    status = (request.args.get("status") or "").strip()
    action = (request.args.get("action") or "").strip()
    page = max(int(request.args.get("page", 1) or 1), 1)
    page_size = min(max(int(request.args.get("page_size", 50) or 50), 1), 200)
    where, args = [], []
    if status and status != "all":
        where.append("r.status = ?")
        args.append(status)
    if action and action != "all":
        where.append("r.action = ?")
        args.append(action)
    w = ("WHERE " + " AND ".join(where)) if where else ""
    conn = get_db()
    total = conn.execute(
        "SELECT COUNT(*) c FROM game_ban_requests r " + w, args).fetchone()["c"]
    rows = conn.execute(
        "SELECT r.*, a.nickname nickname FROM game_ban_requests r "
        "LEFT JOIN game_accounts a ON r.account_id=a.id " + w +
        " ORDER BY r.id DESC LIMIT ? OFFSET ?",
        args + [page_size, (page - 1) * page_size]).fetchall()
    conn.close()
    out = []
    for r in rows:
        d = dict(r)
        d["gm_status_label"] = BAN_STATUS_LABELS.get(d.get("gm_status_before"),
                                                     "未知(%s)" % d.get("gm_status_before")) \
            if d.get("gm_status_before") is not None else ""
        d["action_label"] = "封禁（永久）" if d.get("action") == "ban" else "解封"
        out.append(d)
    return jsonify({"ok": True, "data": {"total": total, "items": out,
                                         "page": page, "page_size": page_size}})


@app.post("/api/gameban/requests/<int:req_id>/confirm")
@write_required
def gameban_confirm(req_id):
    """人工确认后执行：重查 GM 最新状态 → 调 GM 封禁/解封 → 写结果 + 审计"""
    conn = get_db()
    row = conn.execute("SELECT * FROM game_ban_requests WHERE id=?", (req_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"ok": False, "error": "记录不存在"}), 404
    if row["status"] != "pending":
        conn.close()
        return jsonify({"ok": False, "error": "该记录已处理（当前 %s）" % row["status"]}), 400
    try:
        status, found, extra = gm_client.query_status(row["game_uid"])
    except gm_client.GmError as e:
        conn.close()
        return jsonify({"ok": False, "error": "确认前重查 GM 失败：%s" % e}), 502
    action = row["action"]
    banned = gm_client._is_banned(status, extra)
    if action == "ban" and banned:
        conn.execute("UPDATE game_ban_requests SET status='failed', verify_note=?,"
                     " confirmed_by=?, confirmed_at=? WHERE id=?",
                     ("确认时已是「%s」，取消执行" % _ban_state_text(status, extra),
                      session["user"], models.now(), req_id))
        conn.commit()
        conn.close()
        return jsonify({"ok": False, "error": "账号已是封禁状态，已拒绝执行"}), 400
    if action == "unban" and not banned:
        conn.execute("UPDATE game_ban_requests SET status='failed', verify_note=?,"
                     " confirmed_by=?, confirmed_at=? WHERE id=?",
                     ("确认时状态已正常，取消执行", session["user"], models.now(), req_id))
        conn.commit()
        conn.close()
        return jsonify({"ok": False, "error": "账号已正常，已拒绝执行"}), 400
    try:
        result = gm_client.update_status(
            row["game_uid"], 1 if action == "ban" else 0,
            server_id=row["server_id"] or DEFAULT_GM_SERVER_ID)
    except gm_client.GmError as e:
        conn.execute("UPDATE game_ban_requests SET status='failed', gm_result=?,"
                     " confirmed_by=?, confirmed_at=?, verify_note=? WHERE id=?",
                     ("GM 执行失败: %s" % e, session["user"], models.now(),
                      "可重试或人工处理", req_id))
        conn.commit()
        conn.close()
        return jsonify({"ok": False, "error": "GM 执行失败：%s" % e}), 502
    gm_result_str = json.dumps(result, ensure_ascii=False)[:2000]
    conn.execute("UPDATE game_ban_requests SET status='executed', gm_result=?,"
                 " confirmed_by=?, confirmed_at=?, verify_note='GM 已受理' WHERE id=?",
                 (gm_result_str, session["user"], models.now(), req_id))
    conn.commit()
    audit.log_change(session["user"], "update", "game_ban_request", row["req_no"],
                     entity_label=row["req_no"],
                     before={"status": "pending"},
                     after={"status": "executed", "gm_status_before": status,
                            "gm_result": gm_result_str}, ip=client_ip())
    conn.close()
    return jsonify({"ok": True, "data": {"req_no": row["req_no"],
                                         "gm_status": status,
                                         "gm_status_label": _ban_state_text(status, extra),
                                         "gm_result": gm_result_str}})


@app.post("/api/gameban/requests/<int:req_id>/reject")
@write_required
def gameban_reject(req_id):
    """拒绝执行（留痕）"""
    data = request.get_json(force=True, silent=True) or {}
    remark = (data.get("remark") or "").strip()[:200]
    conn = get_db()
    row = conn.execute("SELECT * FROM game_ban_requests WHERE id=?", (req_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"ok": False, "error": "记录不存在"}), 404
    if row["status"] != "pending":
        conn.close()
        return jsonify({"ok": False, "error": "该记录已处理"}), 400
    conn.execute("UPDATE game_ban_requests SET status='rejected', verify_note=?,"
                 " confirmed_by=?, confirmed_at=? WHERE id=?",
                 (remark or "拒绝执行", session["user"], models.now(), req_id))
    conn.commit()
    audit.log_change(session["user"], "update", "game_ban_request", row["req_no"],
                     entity_label=row["req_no"],
                     before={"status": "pending"},
                     after={"status": "rejected", "remark": remark}, ip=client_ip())
    conn.close()
    return jsonify({"ok": True})

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=True)
