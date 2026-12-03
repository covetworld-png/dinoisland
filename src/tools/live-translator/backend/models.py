# -*- coding: utf-8 -*-
"""SQLite 数据层：连接管理 + 表结构 + 数据访问函数。

表关系：
- users        昵称账号（escort=陪玩 / commander=指挥），token 即身份凭证
- applications 申请收件箱事实源；审批与 users.status 同事务更新
- rooms        口令房间（口令仅存 SHA-256）
- messages     房间翻译记录（直播结束后留存，管理员可回看）
"""
import json
import os
import re
import sqlite3
import threading

import config

_local = threading.local()

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    nickname      TEXT NOT NULL UNIQUE,
    role          TEXT NOT NULL CHECK(role IN ('escort','commander','mentor')),
    status        TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
    token         TEXT NOT NULL UNIQUE,
    reviewer_ref  TEXT,
    reject_reason TEXT,
    tones         TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    decided_at    TEXT
);
CREATE TABLE IF NOT EXISTS applications (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    applicant_id INTEGER NOT NULL REFERENCES users(id),
    apply_role   TEXT NOT NULL CHECK(apply_role IN ('escort','commander','mentor')),
    reviewer_ref TEXT NOT NULL,               -- 指挥 user id 字符串，'mentor' 导师组，或 'admin'
    status       TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
    note         TEXT,
    reject_reason TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    decided_at   TEXT,
    decided_by   TEXT
);
CREATE TABLE IF NOT EXISTS rooms (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    passphrase_hash TEXT NOT NULL UNIQUE,
    name            TEXT NOT NULL,
    creator_id      INTEGER REFERENCES users(id),
    langs           TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS messages (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id      INTEGER NOT NULL REFERENCES rooms(id),
    user_id      INTEGER,
    user_nickname TEXT NOT NULL,
    source_text  TEXT NOT NULL,
    tone         TEXT NOT NULL DEFAULT 'friendly',
    target_lang  TEXT NOT NULL,
    result_text  TEXT NOT NULL,
    back_text    TEXT,
    profanity    INTEGER NOT NULL DEFAULT 0,
    sensitive    TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS tones (
    key  TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    desc TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS room_presence (
    room_id   INTEGER NOT NULL,
    user_id   INTEGER NOT NULL,
    nickname  TEXT NOT NULL,
    last_seen TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (room_id, user_id)
);
CREATE TABLE IF NOT EXISTS room_presets (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id    INTEGER NOT NULL REFERENCES rooms(id),
    kind       TEXT NOT NULL,
    value      TEXT NOT NULL,
    meta       TEXT NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
-- 复制留痕审计：用户点「复制译文」未走房间发送的译文，90 天自动清理
CREATE TABLE IF NOT EXISTS translate_logs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       INTEGER NOT NULL,
    user_nickname TEXT NOT NULL DEFAULT '',
    room_id       INTEGER,
    source_text   TEXT NOT NULL DEFAULT '',
    result_text   TEXT NOT NULL DEFAULT '',
    back_text     TEXT NOT NULL DEFAULT '',
    profanity     INTEGER NOT NULL DEFAULT 0,
    sensitive     TEXT NOT NULL DEFAULT '',
    tone          TEXT NOT NULL DEFAULT '',
    target_lang   TEXT NOT NULL DEFAULT '',
    engine        TEXT NOT NULL DEFAULT '',
    col           TEXT NOT NULL DEFAULT 'main',
    kind          TEXT NOT NULL DEFAULT 'copy',   -- preview=翻译预览留痕 | copy=复制留痕
    created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_tlogs_time ON translate_logs(created_at);
-- 房间语气：房内成员共享的自定义语气（任何人可增删改，仅本房可见）
CREATE TABLE IF NOT EXISTS room_tones (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id    INTEGER NOT NULL REFERENCES rooms(id),
    key        TEXT NOT NULL,
    name       TEXT NOT NULL,
    desc       TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_room_tones_room ON room_tones(room_id);
-- 翻译用量统计：天×用户×引擎 调用计数（管理面板「用量统计」数据源）
CREATE TABLE IF NOT EXISTS usage_daily (
    day          TEXT NOT NULL,
    user_id      INTEGER NOT NULL,
    user_nickname TEXT NOT NULL DEFAULT '',
    engine       TEXT NOT NULL,
    calls        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, user_id, engine)
);
CREATE TABLE IF NOT EXISTS translate_cache (
    ckey        TEXT PRIMARY KEY,
    result_json TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS translate_perf (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    user_id     INTEGER NOT NULL DEFAULT 0,
    room_id     INTEGER,
    engine      TEXT NOT NULL DEFAULT '',
    target_lang TEXT NOT NULL DEFAULT '',
    text_len    INTEGER NOT NULL DEFAULT 0,
    seg_count   INTEGER NOT NULL DEFAULT 0,
    mixed       INTEGER NOT NULL DEFAULT 0,
    cache_hit   INTEGER NOT NULL DEFAULT 0,
    soften      INTEGER NOT NULL DEFAULT 0,
    compare     TEXT NOT NULL DEFAULT 'off',
    engine_ms   INTEGER NOT NULL DEFAULT 0,
    cmp_ms      INTEGER NOT NULL DEFAULT 0,
    total_ms    INTEGER NOT NULL DEFAULT 0,
    slow        INTEGER NOT NULL DEFAULT 0,
    reason      TEXT NOT NULL DEFAULT '',
    source_head TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_perf_time ON translate_perf(created_at);
CREATE TABLE IF NOT EXISTS perf_daily (
    day         TEXT PRIMARY KEY,
    total       INTEGER NOT NULL DEFAULT 0,
    avg_ms      INTEGER NOT NULL DEFAULT 0,
    p90_ms      INTEGER NOT NULL DEFAULT 0,
    max_ms      INTEGER NOT NULL DEFAULT 0,
    slow_n      INTEGER NOT NULL DEFAULT 0,
    cache_hits  INTEGER NOT NULL DEFAULT 0,
    mixed_n     INTEGER NOT NULL DEFAULT 0,
    summary_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_presets_room ON room_presets(room_id);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_applications_reviewer ON applications(reviewer_ref, status);
"""


def get_db():
    """每线程一个连接，开启 WAL 与外键。"""
    conn = getattr(_local, 'conn', None)
    if conn is None:
        os.makedirs(config.DATA_DIR, exist_ok=True)
        conn = sqlite3.connect(config.DB_PATH, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA journal_mode=WAL')
        conn.execute('PRAGMA foreign_keys=ON')
        _local.conn = conn
    return conn


def _rebuild_table(conn, tbl, create_sql):
    """按新 DDL 重建表（新表→拷贝→删旧→改名）。

    不用 RENAME 旧表方向：SQLite 会把其他表指向本表的外键改写成 _old 悬空引用。
    """
    tmp = tbl + '_new'
    conn.execute(create_sql.replace('CREATE TABLE %s' % tbl, 'CREATE TABLE %s' % tmp, 1))
    conn.execute('INSERT INTO %s SELECT * FROM %s' % (tmp, tbl))
    conn.execute('DROP TABLE %s' % tbl)
    conn.execute('ALTER TABLE %s RENAME TO %s' % (tmp, tbl))


def init_db():
    conn = get_db()
    conn.executescript(SCHEMA)
    # 存量库迁移：messages 增加 back_text / profanity 列
    cols = [r['name'] for r in conn.execute('PRAGMA table_info(messages)')]
    if 'back_text' not in cols:
        conn.execute('ALTER TABLE messages ADD COLUMN back_text TEXT')
    if 'profanity' not in cols:
        conn.execute('ALTER TABLE messages ADD COLUMN profanity INTEGER NOT NULL DEFAULT 0')
    if 'sensitive' not in cols:
        conn.execute("ALTER TABLE messages ADD COLUMN sensitive TEXT NOT NULL DEFAULT ''")
    if 'prof_category' not in cols:
        conn.execute('ALTER TABLE messages ADD COLUMN prof_category TEXT')
    # 存量库迁移：translate_logs 增 kind 列（preview=预览留痕/copy=复制留痕）
    tcols = [r['name'] for r in conn.execute('PRAGMA table_info(translate_logs)').fetchall()]
    if tcols and 'kind' not in tcols:
        conn.execute("ALTER TABLE translate_logs ADD COLUMN kind TEXT NOT NULL DEFAULT 'copy'")
    # 存量库迁移：role CHECK 扩展 mentor + 修复 rename 遗留的 users_old 悬空外键
    ucols = [r['name'] for r in conn.execute('PRAGMA table_info(users)')]
    if 'must_rename' not in ucols:
        conn.execute('ALTER TABLE users ADD COLUMN must_rename INTEGER NOT NULL DEFAULT 0')
    if 'tones' not in ucols:
        conn.execute('ALTER TABLE users ADD COLUMN tones TEXT')
    cols = [r['name'] for r in conn.execute('PRAGMA table_info(rooms)')]
    if 'langs' not in cols:
        conn.execute('ALTER TABLE rooms ADD COLUMN langs TEXT')
    conn.execute('PRAGMA foreign_keys=OFF')
    for tbl in ('users', 'applications', 'rooms'):
        row = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (tbl,)).fetchone()
        if not row:
            continue
        sql = row['sql']
        if 'users_old' in sql:  # 悬空外键修复
            _rebuild_table(conn, tbl, sql.replace('"users_old"', 'users'))
            sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (tbl,)).fetchone()['sql']
        col = 'role' if tbl == 'users' else 'apply_role'
        if tbl in ('users', 'applications') and "'mentor'" not in sql:
            new_sql = sql.replace(
                "CHECK(%s IN ('escort','commander'))" % col,
                "CHECK(%s IN ('escort','commander','mentor'))" % col)
            _rebuild_table(conn, tbl, new_sql)
    conn.execute('PRAGMA foreign_keys=ON')
    # 存量库迁移：room_presets 去除 kind CHECK（扩充分组用，校验在应用层）
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='room_presets'").fetchone()
    if row and 'CHECK' in row['sql']:
        _rebuild_table(conn, 'room_presets', row['sql'].replace(
            "CHECK(kind IN ('name','prefix'))", ''))
    # 存量库迁移：room_presets 增加 meta 列（PF/Skin 指令 + 已学译文，JSON）
    _cols = [c['name'] for c in conn.execute('PRAGMA table_info(room_presets)').fetchall()]
    if 'meta' not in _cols:
        conn.execute("ALTER TABLE room_presets ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'")
    # 语气预设：缺失的默认条目补种（如「普通」），已存在的同步默认排序；管理员可后续修改
    existing = {r['key'] for r in conn.execute('SELECT key FROM tones').fetchall()}
    for key, name, desc, sort in DEFAULT_TONES:
        if key not in existing:
            conn.execute('INSERT INTO tones(key, name, desc, sort) VALUES(?,?,?,?)',
                         (key, name, desc, sort))
        else:
            conn.execute('UPDATE tones SET sort=? WHERE key=?', (sort, key))
    conn.commit()


DEFAULT_TONES = [
    ('polite', '礼貌', '礼貌客气、尊重对方，像对玩家正式致歉或道谢时使用', 1),
    ('friendly', '亲切', '亲切自然、像朋友聊天，适合日常直播沟通', 2),
    ('lively', '活泼', '活泼热情、带动气氛，适合喊人组队、感谢打赏', 3),
]


def q(sql, args=(), one=False):
    cur = get_db().execute(sql, args)
    rows = cur.fetchall()
    cur.close()
    return (rows[0] if rows else None) if one else rows


def execute(sql, args=()):
    conn = get_db()
    cur = conn.execute(sql, args)
    conn.commit()
    last_id = cur.lastrowid
    cur.close()
    return last_id


# ---------- users ----------

def create_user(nickname, role, token, reviewer_ref):
    uid = execute(
        'INSERT INTO users(nickname, role, token, reviewer_ref) VALUES(?,?,?,?)',
        (nickname, role, token, reviewer_ref))
    return uid


def get_user_by_token(token):
    return q('SELECT * FROM users WHERE token = ?', (token,), one=True)


def get_user_by_nickname(nickname):
    return q('SELECT * FROM users WHERE nickname = ?', (nickname,), one=True)


def get_user_by_id(uid):
    return q('SELECT * FROM users WHERE id = ?', (uid,), one=True)


def set_user_status(uid, status, reject_reason=None):
    execute(
        "UPDATE users SET status = ?, reject_reason = ?, decided_at = datetime('now','localtime') WHERE id = ?",
        (status, reject_reason, uid))


def list_commanders():
    return q("SELECT id, nickname FROM users WHERE role = 'commander' AND status = 'approved' ORDER BY nickname")


# ---------- applications ----------

def create_application(applicant_id, apply_role, reviewer_ref, note=None):
    return execute(
        'INSERT INTO applications(applicant_id, apply_role, reviewer_ref, note) VALUES(?,?,?,?)',
        (applicant_id, apply_role, reviewer_ref, note))


def get_application(aid):
    return q('SELECT * FROM applications WHERE id = ?', (aid,), one=True)


def list_pending_applications(reviewer_refs=None, limit=100):
    """reviewer_refs=None 表示 admin（看全部）；否则为路由值列表（如 ['mentor','3']）。"""
    if reviewer_refs is None:
        return q(
            'SELECT * FROM applications WHERE status = ? ORDER BY created_at ASC LIMIT ?',
            ('pending', limit))
    marks = ','.join('?' * len(reviewer_refs))
    return q(
        'SELECT * FROM applications WHERE status = ? AND reviewer_ref IN (%s) '
        'ORDER BY created_at ASC LIMIT ?' % marks,
        ('pending',) + tuple(reviewer_refs) + (limit,))


def count_pending(reviewer_refs=None):
    if reviewer_refs is None:
        row = q('SELECT COUNT(*) c FROM applications WHERE status = ?', ('pending',), one=True)
    else:
        marks = ','.join('?' * len(reviewer_refs))
        row = q('SELECT COUNT(*) c FROM applications WHERE status = ? AND reviewer_ref IN (%s)' % marks,
                ('pending',) + tuple(reviewer_refs), one=True)
    return row['c'] if row else 0


def decide_application(aid, action, decided_by, reject_reason=None, new_nickname=None):
    """审批：applications 与 users.status（及可选昵称修改）同一事务更新。

    昵称冲突（UNIQUE 约束）时整体回滚，抛出 sqlite3.IntegrityError。
    """
    status = 'approved' if action == 'approve' else 'rejected'
    conn = get_db()
    try:
        conn.execute(
            "UPDATE applications SET status = ?, decided_by = ?, reject_reason = ?, "
            "decided_at = datetime('now','localtime') WHERE id = ? AND status = 'pending'",
            (status, decided_by, reject_reason if action == 'reject' else None, aid))
        app = conn.execute('SELECT * FROM applications WHERE id = ?', (aid,)).fetchone()
        if app and app['status'] == status:
            conn.execute(
                "UPDATE users SET status = ?, reject_reason = ?, "
                "decided_at = datetime('now','localtime') WHERE id = ?",
                (status, reject_reason if action == 'reject' else None, app['applicant_id']))
            if new_nickname:
                conn.execute('UPDATE users SET nickname = ? WHERE id = ?',
                             (new_nickname, app['applicant_id']))
        conn.commit()
    except Exception:
        conn.rollback()
        raise


# ---------- rooms ----------

def find_room_by_passphrase_hash(phash):
    return q('SELECT * FROM rooms WHERE passphrase_hash = ?', (phash,), one=True)


def create_room(phash, name, creator_id, langs=None):
    return execute(
        'INSERT INTO rooms(passphrase_hash, name, creator_id, langs) VALUES(?,?,?,?)',
        (phash, name, creator_id, ','.join(langs) if langs else None))


def get_room(rid):
    return q('SELECT * FROM rooms WHERE id = ?', (rid,), one=True)


def delete_room_full(rid):
    """级联删房：预设/房间语气/在线心跳/消息/翻译留痕，最后删房间本身。"""
    for sql in (
        'DELETE FROM room_presets WHERE room_id = ?',
        'DELETE FROM room_tones WHERE room_id = ?',
        'DELETE FROM room_presence WHERE room_id = ?',
        'DELETE FROM messages WHERE room_id = ?',
        'DELETE FROM translate_logs WHERE room_id = ?',
        'DELETE FROM rooms WHERE id = ?',
    ):
        execute(sql, (rid,))


def list_rooms(limit=200):
    return q(
        'SELECT r.*, (SELECT COUNT(*) FROM messages m WHERE m.room_id = r.id) AS message_count, '
        '(SELECT u.nickname FROM users u WHERE u.id = r.creator_id) AS creator_nickname '
        'FROM rooms r ORDER BY r.created_at DESC LIMIT ?', (limit,))


def list_room_users(rid):
    """房间参与者：昵称、发言数、最近发言时间（按最近活跃降序）。"""
    return q(
        'SELECT user_nickname, COUNT(*) AS msg_count, MAX(created_at) AS last_active '
        'FROM messages WHERE room_id = ? GROUP BY user_nickname '
        'ORDER BY last_active DESC', (rid,))


# ---------- messages ----------

def add_message(room_id, user_id, user_nickname, source_text, tone, target_lang,
                result_text, back_text=None, profanity=0, sensitive='', prof_category=None):
    return execute(
        'INSERT INTO messages(room_id, user_id, user_nickname, source_text, tone, target_lang, '
        'result_text, back_text, profanity, sensitive, prof_category) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        (room_id, user_id, user_nickname, source_text, tone, target_lang,
         result_text, back_text, 1 if profanity else 0, sensitive or '', prof_category))


def list_messages_since(room_id, since=None, limit=500):
    """增量拉取：since 为 ISO 时间字符串；空（首次进房）返回最近 limit 条；
    有 since 但无新消息返回空列表——不得兜底全量（2s 轮询下全量兜底=每客户端 1.3Mbps，
    2026-12-03 曾因此打满出口带宽致全站丢包卡死）。"""
    if since:
        return q(
            'SELECT * FROM messages WHERE room_id = ? AND created_at > ? ORDER BY created_at ASC, id ASC LIMIT ?',
            (room_id, since, limit))
    return q('SELECT * FROM messages WHERE room_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
             (room_id, limit))[::-1]


def list_room_messages(rid, limit=500):
    return q('SELECT * FROM messages WHERE room_id = ? ORDER BY created_at ASC, id ASC LIMIT ?',
             (rid, limit))


# ---------- translate_logs（复制留痕审计，90 天自动清理） ----------

LOG_RETENTION_DAYS = 90


def add_translate_log(user_id, user_nickname, room_id, source_text, result_text,
                      back_text='', profanity=0, sensitive='', tone='',
                      target_lang='', engine='', col='main', kind='copy'):
    execute(
        'INSERT INTO translate_logs(user_id, user_nickname, room_id, source_text, '
        'result_text, back_text, profanity, sensitive, tone, target_lang, engine, col, kind) '
        'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        (user_id, user_nickname, room_id, source_text, result_text, back_text,
         1 if profanity else 0, sensitive, tone, target_lang, engine, col, kind))
    # 保留期清理：写入时顺带删过期，表量小开销可忽略
    execute('DELETE FROM translate_logs WHERE created_at < '
            "datetime('now','localtime','-%d days')" % LOG_RETENTION_DAYS)


def list_translate_logs(user=None, sensitive_only=False, profanity_only=False,
                        room_id=None, kind=None, limit=200, offset=0):
    where, args = ['1=1'], []
    if user:
        where.append('user_nickname LIKE ?')
        args.append('%' + user + '%')
    if room_id:
        where.append('room_id = ?')
        args.append(room_id)
    if kind:
        where.append('kind = ?')
        args.append(kind)
    if sensitive_only:
        where.append("sensitive != '' AND sensitive != '[]'")
    if profanity_only:
        where.append('profanity = 1')
    cond = ' AND '.join(where)
    total = q('SELECT COUNT(*) AS c FROM translate_logs WHERE ' + cond, tuple(args), one=True)['c']
    rows = q('SELECT * FROM translate_logs WHERE ' + cond +
             ' ORDER BY id DESC LIMIT ? OFFSET ?', tuple(args) + (limit, offset))
    return {'rows': rows, 'total': total}


# ---------- presence（在线状态，复用轮询做心跳） ----------

def touch_presence(room_id, user_id, nickname):
    execute(
        'INSERT OR REPLACE INTO room_presence(room_id, user_id, nickname, last_seen) '
        "VALUES(?,?,?,datetime('now','localtime'))",
        (room_id, user_id, nickname))


def list_online(room_id, within_seconds=45):
    """最近 N 秒内有轮询心跳的用户（在线）。"""
    return q(
        "SELECT nickname FROM room_presence WHERE room_id = ? "
        "AND last_seen > datetime('now','localtime','-%d seconds') "
        'ORDER BY last_seen DESC' % within_seconds, (room_id,))


# ---------- tones ----------

def list_tones():
    return q('SELECT * FROM tones ORDER BY sort, key')


def get_tone(key):
    return q('SELECT * FROM tones WHERE key = ?', (key,), one=True)


def update_tone(key, name, desc):
    execute('UPDATE tones SET name = ?, desc = ? WHERE key = ?', (name, desc, key))


def delete_tone(key):
    execute('DELETE FROM tones WHERE key = ?', (key,))


# ---------- room_tones（房间共享语气） ----------

def add_room_tone(rid, key, name, desc, created_by=''):
    execute('INSERT INTO room_tones(room_id, key, name, desc, created_by) VALUES(?,?,?,?,?)',
            (rid, key, name, desc, created_by))


def get_room_tone(rid, key):
    return q('SELECT * FROM room_tones WHERE room_id = ? AND key = ?', (rid, key), one=True)


def update_room_tone(rid, key, name, desc):
    execute('UPDATE room_tones SET name = ?, desc = ? WHERE room_id = ? AND key = ?',
            (name, desc, rid, key))


def delete_room_tone(rid, key):
    execute('DELETE FROM room_tones WHERE room_id = ? AND key = ?', (rid, key))


def list_room_tones(rid):
    return q('SELECT * FROM room_tones WHERE room_id = ? ORDER BY id', (rid,))


# ---------- usage_daily（翻译用量统计） ----------

def bump_engine_usage(uid, engine, n=1):
    """翻译引擎调用计数：按 天×用户×引擎 累加（混合切分段/软化复检/对比引擎各自计一次）。
    n=一次请求内的调用次数（混合切分并行段统一计数用）。"""
    row = get_user_by_id(uid) if uid else None
    nick = row['nickname'] if row else '管理员'
    execute(
        'INSERT INTO usage_daily(day, user_id, user_nickname, engine, calls) '
        "VALUES(date('now','localtime'), ?, ?, ?, ?) "
        'ON CONFLICT(day, user_id, engine) DO UPDATE SET calls = calls + ?',
        (uid or 0, nick, engine, n, n))


# ---------- 翻译结果缓存 ----------

CACHE_TTL_MINUTES = 10


def get_translate_cache(ckey):
    """命中返回缓存的 result dict，未命中/过期返回 None。"""
    row = q("SELECT result_json FROM translate_cache WHERE ckey = ? "
            "AND created_at >= datetime('now','localtime','-%d minutes')"
            % CACHE_TTL_MINUTES, (ckey,), one=True)
    if not row:
        return None
    try:
        return json.loads(row['result_json'])
    except Exception:
        return None


def set_translate_cache(ckey, result):
    """写入缓存并顺带清理过期项（写入时懒清理，表量小开销可忽略）。"""
    execute('INSERT OR REPLACE INTO translate_cache(ckey, result_json) VALUES(?,?)',
            (ckey, json.dumps(result, ensure_ascii=False)))
    execute("DELETE FROM translate_cache WHERE created_at < "
            "datetime('now','localtime','-%d minutes')" % CACHE_TTL_MINUTES)


# ---------- 翻译性能监测 ----------

PERF_SLOW_MS = 3000          # 慢请求阈值
PERF_RETENTION_DAYS = 90     # 明细保留期（perf_daily 长期保留）


def add_perf_log(user_id, room_id, engine, target_lang, text_len, seg_count,
                 mixed, cache_hit, soften, compare, engine_ms, cmp_ms, total_ms,
                 source_head=''):
    """每次翻译请求落一行性能埋点；慢请求自动归因。"""
    slow = 1 if total_ms > PERF_SLOW_MS else 0
    reason = ''
    if slow:
        if cache_hit:
            reason = 'cache_slow'          # 缓存命中还慢，异常
        elif soften:
            reason = 'soften'              # 软化复检循环
        elif seg_count >= 3:
            reason = 'mixed_multi'         # 混合句多段（并行后仍慢=单段引擎慢）
        elif seg_count >= 1:
            reason = 'mixed_few'
        elif compare != 'off':
            reason = 'compare'             # 对比引擎串行
        elif engine_ms > 2500:
            reason = 'engine_slow'         # 引擎本身慢
        else:
            reason = 'other'
    execute(
        'INSERT INTO translate_perf(user_id, room_id, engine, target_lang, text_len, '
        'seg_count, mixed, cache_hit, soften, compare, engine_ms, cmp_ms, total_ms, '
        'slow, reason, source_head) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        (user_id or 0, room_id, engine, target_lang, text_len, seg_count,
         1 if mixed else 0, 1 if cache_hit else 0, 1 if soften else 0, compare,
         engine_ms, cmp_ms, total_ms, slow, reason,
         (source_head or '')[:60] if slow else ''))
    execute('DELETE FROM translate_perf WHERE created_at < '
            "datetime('now','localtime','-%d days')" % PERF_RETENTION_DAYS)


def perf_summary(days=7):
    """近 N 天汇总：总量/均值/p90/慢请求/缓存命中率/混合句占比 + 按天趋势 + 慢请求归因分布。"""
    since = "datetime('now','localtime','-%d days')" % int(days)
    rows = q('SELECT total_ms, slow, cache_hit, mixed, reason, created_at '
             'FROM translate_perf WHERE created_at >= ' + since)
    total = len(rows)
    if not total:
        return {'total': 0, 'days': days, 'by_day': [], 'reasons': [], 'slow_list': []}
    secs = sorted(r['total_ms'] for r in rows)
    slow_rows = [r for r in rows if r['slow']]
    by_day = {}
    for r in rows:
        d = r['created_at'][:10]
        b = by_day.setdefault(d, {'day': d, 'n': 0, 'ms': 0, 'slow': 0, 'cache': 0})
        b['n'] += 1
        b['ms'] += r['total_ms']
        b['slow'] += r['slow']
        b['cache'] += r['cache_hit']
    reasons = {}
    for r in slow_rows:
        reasons[r['reason'] or 'other'] = reasons.get(r['reason'] or 'other', 0) + 1
    slow_list = q('SELECT created_at, user_id, engine, target_lang, text_len, seg_count, '
                  'cache_hit, soften, compare, engine_ms, total_ms, reason, source_head '
                  'FROM translate_perf WHERE slow = 1 ORDER BY id DESC LIMIT 50')
    return {
        'total': total,
        'days': days,
        'avg_ms': round(sum(secs) / total),
        'p90_ms': secs[int(total * 0.9) - 1] if total >= 10 else secs[-1],
        'max_ms': secs[-1],
        'slow_n': len(slow_rows),
        'slow_pct': round(100.0 * len(slow_rows) / total, 1),
        'cache_hits': sum(r['cache_hit'] for r in rows),
        'cache_pct': round(100.0 * sum(r['cache_hit'] for r in rows) / total, 1),
        'mixed_n': sum(r['mixed'] for r in rows),
        'by_day': sorted(by_day.values(), key=lambda b: b['day'], reverse=True),
        'reasons': sorted([{'reason': k, 'n': v} for k, v in reasons.items()],
                          key=lambda x: -x['n']),
        'slow_list': [dict(r) for r in slow_list],   # Row→dict，否则 jsonify 500
    }


def perf_upsert_daily(day=None):
    """每日汇总落 perf_daily（cron 调用；day 默认昨天）。"""
    day = day or q("SELECT date('now','localtime','-1 day') d", one=True)['d']
    rows = q('SELECT total_ms, slow, cache_hit, mixed, reason FROM translate_perf '
             'WHERE created_at >= ? AND created_at < date(?, \'+1 day\')', (day, day))
    if not rows:
        return None
    secs = sorted(r['total_ms'] for r in rows)
    reasons = {}
    for r in rows:
        if r['slow']:
            reasons[r['reason'] or 'other'] = reasons.get(r['reason'] or 'other', 0) + 1
    summary = {'reasons': reasons}
    execute(
        'INSERT OR REPLACE INTO perf_daily(day, total, avg_ms, p90_ms, max_ms, slow_n, '
        'cache_hits, mixed_n, summary_json) VALUES(?,?,?,?,?,?,?,?,?)',
        (day, len(rows), round(sum(secs) / len(rows)),
         secs[int(len(rows) * 0.9) - 1] if len(rows) >= 10 else secs[-1],
         secs[-1], sum(r['slow'] for r in rows), sum(r['cache_hit'] for r in rows),
         sum(r['mixed'] for r in rows), json.dumps(summary, ensure_ascii=False)))
    return day


def list_perf_daily(days=30):
    return [dict(r) for r in q('SELECT * FROM perf_daily ORDER BY day DESC LIMIT ?', (int(days),))]


def list_usage(days=14):
    return q("SELECT * FROM usage_daily WHERE day >= date('now','localtime','-%d days') "
             'ORDER BY day DESC, calls DESC' % int(days))


# ---------- settings ----------

def get_setting(key, default=None):
    row = q('SELECT value FROM settings WHERE key = ?', (key,), one=True)
    return row['value'] if row else default


def set_setting(key, value):
    execute('INSERT OR REPLACE INTO settings(key, value) VALUES(?,?)', (key, str(value)))


# ---------- 个人语气预设 ----------

def get_user_tones(uid):
    """返回用户自定义语气 JSON（dict）或 None。"""
    row = q('SELECT tones FROM users WHERE id = ?', (uid,), one=True)
    if row and row['tones']:
        try:
            import json
            return json.loads(row['tones'])
        except ValueError:
            return None
    return None


def set_user_tones(uid, tones_json):
    execute('UPDATE users SET tones = ? WHERE id = ?', (tones_json, uid))


# ---------- 强制改名（管理员发起，用户不改名则禁止使用） ----------

def set_force_rename(uid, on):
    execute('UPDATE users SET must_rename = ? WHERE id = ?', (1 if on else 0, uid))


def list_users():
    return q('SELECT id, nickname, role, status, must_rename, created_at '
             'FROM users ORDER BY id')


PRESET_KINDS = ('name', 'guild', 'server', 'prefix', 'cmd')   # 人名/军团名/服务器名/前缀/指令
PRESET_DEFAULTS = [
    ('cmd', '/ann'),
    ('cmd', '/bcall'),
    # /pf /skin 不再预置：PF/Skin 属角色创建信息，由人名浮层绑定管理
]


# ---------- room presets（房间快捷插入：人名/前缀） ----------

def _parse_meta(raw):
    try:
        m = json.loads(raw or '{}')
        return m if isinstance(m, dict) else {}
    except ValueError:
        return {}


def list_presets(rid):
    rows = q('SELECT * FROM room_presets WHERE room_id = ? ORDER BY kind, id', (rid,))
    if not any(r['kind'] == 'cmd' for r in rows):
        # 每个房间预置 4 条指令（已存在同值预设的房间不重复播种）
        existing_vals = {r['value'] for r in rows}
        for kind, value in PRESET_DEFAULTS:
            if value not in existing_vals:
                add_preset(rid, kind, value, 'system')
        rows = q('SELECT * FROM room_presets WHERE room_id = ? ORDER BY kind, id', (rid,))
    return [{'id': r['id'], 'room_id': r['room_id'], 'kind': r['kind'],
             'value': r['value'], 'meta': _parse_meta(r['meta']),
             'created_by': r['created_by'], 'created_at': r['created_at']} for r in rows]


def add_preset(rid, kind, value, created_by, meta='{}'):
    return execute(
        'INSERT INTO room_presets(room_id, kind, value, meta, created_by) VALUES(?,?,?,?,?)',
        (rid, kind, value, meta, created_by))


def update_preset(pid, value=None, meta=None):
    if value is not None:
        execute('UPDATE room_presets SET value=? WHERE id=?', (value, pid))
    if meta is not None:
        execute('UPDATE room_presets SET meta=? WHERE id=?', (meta, pid))


# ---------- 名称译文学习 ----------

def learn_name_translation(rid, source_text, target_lang, result_text):
    """记住预设名译文。两种触发：

    1. 原文整句 == 预设值（回车确认整条就是名字）
    2. 【】标签对齐：原文与译文【】组数一致时按序号对应，组内容与某预设值匹配即学习
       （覆盖「按钮拼句后提交」场景；组数不一致不猜）
    返回是否有更新。
    """
    if target_lang == 'zh' or not source_text or not result_text:
        return False
    rows = q("SELECT * FROM room_presets WHERE room_id=? AND kind IN "
             "('name','guild','server','prefix')", (rid,))
    plain_src = source_text
    for _o, _c in (('【', '】'), ('〔', '〕'), ('「', '」'), ('『', '』'), ('[', ']')):
        plain_src = plain_src.replace(_o, '').replace(_c, '')
    plain_src = plain_src.strip()

    def _learn(row, translated):
        nonlocal changed
        meta = _parse_meta(row['meta'])
        trans = meta.get('translations') or {}
        if trans.get(target_lang) == translated:
            return
        trans[target_lang] = translated
        meta['translations'] = trans
        execute('UPDATE room_presets SET meta=? WHERE id=?',
                (json.dumps(meta, ensure_ascii=False), row['id']))
        changed = True

    changed = False
    # 触发1：整句等值
    for r in rows:
        value = r['value'].strip()
        if value == source_text or (value != '' and value == plain_src):
            _learn(r, result_text)

    # 触发2：【】标签按序号对齐
    src_groups = re.findall(r'【[^】]*】', source_text)
    res_groups = re.findall(r'【[^】]*】', result_text)
    if src_groups and len(src_groups) == len(res_groups):
        for sg, rg in zip(src_groups, res_groups):
            inner_s, inner_r = sg[1:-1].strip(), rg[1:-1].strip()
            if not inner_s or not inner_r or inner_s == inner_r:
                continue
            for r in rows:
                v = r['value'].strip()
                if v == sg or v == inner_s:
                    # 预设值带括号→存带括号译文组；裸值→存组内文本
                    _learn(r, rg if v.startswith('【') else inner_r)
    return changed


def get_preset(pid):
    r = q('SELECT * FROM room_presets WHERE id = ?', (pid,), one=True)
    if not r:
        return None
    return {'id': r['id'], 'room_id': r['room_id'], 'kind': r['kind'],
            'value': r['value'], 'meta': _parse_meta(r['meta']),
            'created_by': r['created_by'], 'created_at': r['created_at']}


def delete_preset(pid):
    execute('DELETE FROM room_presets WHERE id = ?', (pid,))
