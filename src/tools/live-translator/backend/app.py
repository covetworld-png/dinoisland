# -*- coding: utf-8 -*-
"""004-16 直播翻译台后端入口：REST API + 静态前端（同源，无 CORS）。

启动：gunicorn -w 2 -b 127.0.0.1:8016 app:app
本地调试：python app.py（FLASK 自带 5000 端口）
"""
import concurrent.futures
import hashlib
import json
import os
import re
import secrets
import sqlite3
import time

from flask import Flask, jsonify, request, send_from_directory

import auth
import config
import models
import sensitive
import translate

BASE_DIR = config.BASE_DIR
FRONTEND_DIR = os.path.join(os.path.dirname(BASE_DIR), 'frontend')

app = Flask(__name__, static_folder=None)

# 简单翻译限流：每 token 2 秒 1 次
_last_translate = {}


# ---------- 工具 ----------

def err(msg, code=400):
    return jsonify({'error': msg}), code


def ok(**payload):
    return jsonify(payload)


def require_user():
    """从 ?token= 或 Authorization 取用户，未通过审批返回 (None, response)。

    管理员 token 识别为伪用户（id=0），放行房间读写（R8）。
    """
    token = request.args.get('token') or ''
    if not token and request.is_json:
        token = request.json.get('token') or ''
    if not token:
        token = request.headers.get('Authorization', '').replace('Bearer ', '')
    if not token:
        return None, err('缺少 token', 401)
    user = models.get_user_by_token(token)
    if not user:
        if auth.verify_admin_token(token):
            user = {'id': 0, 'nickname': '管理员', 'role': 'admin',
                    'status': 'approved', 'token': token}
        else:
            return None, err('身份无效，请重新注册', 401)
    elif user['status'] != 'approved':
        return None, err(f'账号状态为 {user["status"]}，未通过审批', 403)
    # 管理员强制改名：除查看自身/提交新昵称外，全部接口拒绝（前端弹窗引导改名）
    if ('must_rename' in user.keys() and user['must_rename']) \
            and request.endpoint not in ('me', 'change_nickname'):
        return None, err('管理员要求规范昵称：请修改昵称后继续使用', 403)
    return user, None


def require_admin():
    token = (request.args.get('token') or
             (request.json.get('token') if request.is_json else None) or
             request.headers.get('Authorization', '').replace('Bearer ', ''))
    username = auth.verify_admin_token(token)
    if not username:
        return None, err('管理员未登录或登录过期', 401)
    return username, None


def _valid_nickname(nickname):
    """昵称规则（2026-11-18 裁定）：2-8 个汉字。"""
    return bool(re.fullmatch(r'[\u4e00-\u9fff]{2,8}', nickname or ''))


def user_payload(user):
    return {
        'id': user['id'],
        'nickname': user['nickname'],
        'role': user['role'],
        'status': user['status'],
        'reject_reason': user['reject_reason'],
        'must_rename': bool(user['must_rename']) if 'must_rename' in user.keys() else False,
    }


# ---------- 静态前端 ----------

@app.route('/')
def index():
    return send_from_directory(FRONTEND_DIR, 'index.html')


@app.route('/<path:path>')
def static_proxy(path):
    return send_from_directory(FRONTEND_DIR, path)


# ---------- 身份 ----------

@app.route('/api/me/nickname', methods=['PUT'])
def change_nickname():
    """自助改昵称：保留 id/token/审批状态，仅改显示名；唯一性校验。"""
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    data = request.json or {}
    nickname = (data.get('nickname') or '').strip()
    if not _valid_nickname(nickname):
        return err('昵称需为 2-8 个汉字（例如：狗蛋）')
    existing = models.get_user_by_nickname(nickname)
    if existing and existing['id'] != user['id']:
        return err('该昵称已被使用')
    models.execute('UPDATE users SET nickname = ?, must_rename = 0 WHERE id = ?',
                   (nickname, user['id']))   # 改名即解除强制改名状态
    fresh = models.get_user_by_id(user['id'])
    return ok(user=user_payload(fresh), message='昵称已修改')


def _auto_application(applicant_id, apply_role, reviewer_ref, note):
    """开放模式下留痕：直接生成已通过的申请记录。"""
    aid = models.create_application(applicant_id, apply_role, reviewer_ref, note)
    models.decide_application(aid, 'approve', 'system(审批关闭)', None)


@app.route('/api/register', methods=['POST'])
def register():
    data = request.json or {}
    nickname = (data.get('nickname') or '').strip()
    role = data.get('role')
    commander_id = data.get('commander_id')
    note = (data.get('note') or '').strip() or None

    if not _valid_nickname(nickname):
        return err('昵称需为 2-8 个汉字（例如：狗蛋）')

    approval_on = models.get_setting('approval_enabled', '1') == '1'

    existing = models.get_user_by_nickname(nickname)
    # 昵称即账号（2026-11-18 裁定）：已注册昵称沿用原角色
    effective_role = existing['role'] if existing else role
    if effective_role not in ('escort', 'commander', 'mentor'):
        return err('申请角色无效')

    # 审批路由（2026-11-18 导师制）：陪玩→指挥或导师；指挥→导师；导师→管理员
    # 开放模式（审批关闭）下审批人无意义，跳过选择校验
    reviewer_ref = 'admin'
    if approval_on:
        if effective_role == 'escort':
            if commander_id == 'mentor':
                reviewer_ref = 'mentor'
            else:
                commander = models.get_user_by_id(int(commander_id)) if commander_id else None
                if not commander or commander['role'] != 'commander' or commander['status'] != 'approved':
                    return err('请选择一位已通过审批的指挥，或由导师审批')
                reviewer_ref = str(commander['id'])
        elif effective_role == 'commander':
            reviewer_ref = 'mentor'

    if existing:
        # 已注册昵称再次提交 = 重新申请/找回（token 轮换，旧登录态失效）
        token = auth.gen_user_token()
        if approval_on:
            models.execute(
                "UPDATE users SET token = ?, status = 'pending', reviewer_ref = ?, "
                "reject_reason = NULL, decided_at = NULL WHERE id = ?",
                (token, reviewer_ref, existing['id']))
            models.create_application(existing['id'], effective_role, reviewer_ref, note)
            return ok(token=token, status='pending',
                      message='该昵称已注册，已重新提交申请，审批通过后即可使用')
        # 开放模式：找回即开通
        models.execute(
            "UPDATE users SET token = ?, status = 'approved', reviewer_ref = ?, "
            "reject_reason = NULL, decided_at = datetime('now','localtime') WHERE id = ?",
            (token, reviewer_ref, existing['id']))
        _auto_application(existing['id'], effective_role, reviewer_ref, note)
        return ok(token=token, status='approved',
                  message='该昵称已找回，已自动开通（审批已关闭）')

    token = auth.gen_user_token()
    uid = models.create_user(nickname, role, token, reviewer_ref)
    if approval_on:
        models.create_application(uid, role, reviewer_ref, note)
        return ok(token=token, status='pending', message='申请已提交，等待审批')
    # 开放模式：直接开通（留痕）
    models.set_user_status(uid, 'approved')
    _auto_application(uid, role, reviewer_ref, note)
    return ok(token=token, status='approved', message='已自动开通（审批已关闭），开始使用')


@app.route('/api/me')
def me():
    token = request.args.get('token') or ''
    user = models.get_user_by_token(token)
    if user:
        return ok(user=user_payload(user))
    admin = auth.verify_admin_token(token)
    if admin:
        return ok(user={'role': 'admin', 'nickname': config.ADMIN_USERNAME, 'status': 'approved'})
    return err('身份无效', 401)


@app.route('/api/commanders')
def commanders():
    rows = models.list_commanders()
    return ok(commanders=[{'id': r['id'], 'nickname': r['nickname']} for r in rows])


# ---------- 审批收件箱（指挥/导师/管理员共用） ----------

def _reviewer_scope(user=None, admin=None):
    """返回 None 表示 admin（看全部）；否则返回该审批人可见的路由值列表。"""
    if admin:
        return None
    if user['role'] == 'mentor':
        return ['mentor', str(user['id'])]
    return [str(user['id'])]


def _can_review(user):
    return (user['status'] == 'approved'
            and user['role'] in ('commander', 'mentor'))


@app.route('/api/applications/pending-count')
def pending_count():
    token = request.args.get('token') or ''
    user = models.get_user_by_token(token)
    if user and _can_review(user):
        return ok(count=models.count_pending(_reviewer_scope(user=user)))
    if auth.verify_admin_token(token):
        return ok(count=models.count_pending(None))
    return ok(count=0)


@app.route('/api/applications')
def applications():
    token = request.args.get('token') or ''
    user = models.get_user_by_token(token)
    admin = auth.verify_admin_token(token)
    if not user and not admin:
        return err('未登录', 401)
    if user and not _can_review(user):
        return err('仅指挥、导师或管理员可查看收件箱', 403)
    rows = models.list_pending_applications(_reviewer_scope(user, admin))
    result = []
    for r in rows:
        applicant = models.get_user_by_id(r['applicant_id'])
        result.append({
            'id': r['id'],
            'nickname': applicant['nickname'] if applicant else '?',
            'apply_role': r['apply_role'],
            'note': r['note'],
            'created_at': r['created_at'],
        })
    return ok(applications=result)


@app.route('/api/applications/<int:aid>/decide', methods=['POST'])
def decide(aid):
    data = request.json or {}
    token = data.get('token') or ''
    action = data.get('action')
    reason = (data.get('reason') or '').strip() or None
    new_nickname = (data.get('new_nickname') or '').strip() or None
    if action not in ('approve', 'reject'):
        return err('action 必须为 approve 或 reject')
    if action == 'reject' and not reason:
        return err('驳回必须填写原因')

    user = models.get_user_by_token(token)
    admin = auth.verify_admin_token(token)
    if not user and not admin:
        return err('未登录', 401)
    if user and not _can_review(user):
        return err('仅指挥、导师或管理员可审批', 403)

    app_row = models.get_application(aid)
    if not app_row or app_row['status'] != 'pending':
        return err('该申请不存在或已处理', 404)
    # 审批权（R5）：指挥=仅自己路由；导师=mentor 路由或自己；管理员=admin 与 mentor 路由
    if admin:
        if app_row['reviewer_ref'] not in ('admin', 'mentor'):
            return err('该申请应由指名指挥审批', 403)
        decided_by = f"admin:{config.ADMIN_USERNAME}"
    elif user['role'] == 'mentor':
        if app_row['reviewer_ref'] not in ('mentor', str(user['id'])):
            return err('该申请不属于导师审批范围', 403)
        decided_by = f"mentor:{user['nickname']}"
    else:
        if app_row['reviewer_ref'] != str(user['id']):
            return err('该申请不属于你审批', 403)
        decided_by = f"commander:{user['nickname']}"

    # 通过时的昵称修改校验
    if new_nickname:
        if action != 'approve':
            return err('仅通过时可修改昵称')
        if not _valid_nickname(new_nickname):
            return err('昵称需为 2-8 个汉字（例如：狗蛋）')
        taken = models.get_user_by_nickname(new_nickname)
        if taken and taken['id'] != app_row['applicant_id']:
            return err('该昵称已被占用', 409)

    try:
        models.decide_application(aid, action, decided_by, reason, new_nickname)
    except sqlite3.IntegrityError:
        return err('该昵称已被占用', 409)
    msg = '已通过' if action == 'approve' else '已驳回'
    if new_nickname:
        msg += f'（昵称已改为 {new_nickname}）'
    return ok(message=msg)


# ---------- 房间快捷预设（人名/前缀，点击插入输入框） ----------

def _clean_meta(meta, kind):
    """净化预设 meta：name 可带 pf/skin 完整指令与 translations；guild 仅 translations。"""
    clean = {}
    if kind == 'name':
        for k in ('pf', 'skin'):
            v = (meta.get(k) or '').strip()
            if v:
                if not (v.startswith('/') and 2 <= len(v) <= 100):
                    return None, f'{k.upper()} 指令须为 / 开头的完整指令（100 字内）'
                clean[k] = v
    trans = meta.get('translations') or {}
    if not isinstance(trans, dict):
        return None, 'translations 格式无效'
    ct = {}
    for lang, text in trans.items():
        if lang not in translate.LANGS:
            continue
        text = (text or '').strip()
        if text:
            if len(text) > 200:
                return None, '译文超长（200 字内）'
            ct[lang] = text
    if ct:
        clean['translations'] = ct
    return clean, None


def _preset_payload(p):
    return {'id': p['id'], 'kind': p['kind'], 'value': p['value'],
            'meta': p.get('meta') or {}}


@app.route('/api/rooms/<int:rid>/presets', methods=['POST'])
def room_add_preset(rid):
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    if not models.get_room(rid):
        return err('房间不存在', 404)
    data = request.json or {}
    kind = data.get('kind')
    value = (data.get('value') or '').strip()
    if kind not in models.PRESET_KINDS:
        return err('kind 必须为 name/guild/server/prefix/cmd')
    if not (1 <= len(value) <= 100):
        return err('内容长度需 1-100 字')
    # 创建时敏感词检测：命中即拒绝并告知明细
    hits = sensitive.scan(value, loose_zh=True)
    if hits:
        detail = '、'.join(f'「{h["word"]}」（{h["tier"]}·{h["nature"]}）' for h in hits[:5])
        return err(f'名称含敏感内容：{detail}，请更换', 422)
    meta_raw = data.get('meta') or {}
    if not isinstance(meta_raw, dict):
        return err('meta 格式无效')
    clean, meta_err = _clean_meta(meta_raw, kind)
    if meta_err:
        return err(meta_err)
    pid = models.add_preset(rid, kind, value, user['nickname'],
                            json.dumps(clean, ensure_ascii=False))
    # 创建时预翻译：非指令类按当前目标语言先译一版，免「先发一次才认识」；
    # 用户已手填译文时尊重手填，不得用模型预译覆盖
    target_lang = data.get('target_lang') or ''
    if kind != 'cmd' and target_lang in translate.LANGS:
        user_trans = (clean.get('translations') or {}).get(target_lang)
        if not user_trans:
            pre, _ = translate.translate(value, target_lang, 'friendly', uid=user['id'])
            if pre and pre.get('result'):
                clean.setdefault('translations', {})[target_lang] = pre['result']
                models.update_preset(pid, meta=json.dumps(clean, ensure_ascii=False))
    return ok(id=pid, meta=clean)


@app.route('/api/rooms/<int:rid>/presets/<int:pid>', methods=['PUT'])
def room_update_preset(rid, pid):
    """编辑预设：改名 / 改 meta（浮层编辑角色名称、PF/Skin、已确认译文）。"""
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    p = models.get_preset(pid)
    if not p or p['room_id'] != rid:
        return err('预设不存在', 404)
    data = request.json or {}
    value = (data.get('value') or '').strip() or None
    if value is not None and not (1 <= len(value) <= 100):
        return err('内容长度需 1-100 字')
    if value is not None:
        hits = sensitive.scan(value, loose_zh=True)
        if hits:
            detail = '、'.join(f'「{h["word"]}」（{h["tier"]}·{h["nature"]}）' for h in hits[:5])
            return err(f'名称含敏感内容：{detail}，请更换', 422)
    old_value = p['value']
    meta_json = None
    if 'meta' in data:
        meta_raw = data.get('meta') or {}
        if not isinstance(meta_raw, dict):
            return err('meta 格式无效')
        clean, meta_err = _clean_meta(meta_raw, p['kind'])
        if meta_err:
            return err(meta_err)
        meta_json = json.dumps(clean, ensure_ascii=False)
    models.update_preset(pid, value, meta_json)
    # 改名后预翻译当前目标语言（原译文不适用于新名）；用户本次已带译文则尊重手填
    if value is not None and value != old_value and p['kind'] != 'cmd':
        target_lang = data.get('target_lang') or ''
        if target_lang in translate.LANGS:
            cur_meta = json.loads(meta_json) if meta_json else json.loads(p['meta'] or '{}')
            user_trans = (cur_meta.get('translations') or {}).get(target_lang)
            if not user_trans:
                pre, _ = translate.translate(value, target_lang, 'friendly', uid=user['id'])
                if pre and pre.get('result'):
                    cur_meta.setdefault('translations', {})[target_lang] = pre['result']
                    models.update_preset(pid, meta=json.dumps(cur_meta, ensure_ascii=False))
    return ok(message='已保存', meta=models.get_preset(pid)['meta'])


@app.route('/api/rooms/<int:rid>/presets/<int:pid>', methods=['DELETE'])
def room_delete_preset(rid, pid):
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    p = models.get_preset(pid)
    if not p or p['room_id'] != rid:
        return err('预设不存在', 404)
    models.delete_preset(pid)
    return ok(message='已删除')


# ---------- 审批总开关 ----------

@app.route('/api/settings')
def settings():
    profiles = [{'key': k, 'label': v.get('label', k)}
                for k, v in getattr(config, 'DEEPSEEK_PROFILES', {}).items()]
    return ok(approval_enabled=models.get_setting('approval_enabled', '1') == '1',
              deepseek_profile=models.get_setting('deepseek_profile', ''),
              deepseek_profiles=profiles)


@app.route('/api/admin/settings', methods=['PUT'])
def admin_update_settings():
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    data = request.json or {}
    enabled = data.get('approval_enabled')
    if not isinstance(enabled, bool):
        return err('approval_enabled 必须为布尔值')
    models.set_setting('approval_enabled', '1' if enabled else '0')
    msg = '审批机制已开启' if enabled else '审批机制已关闭，所有人输入昵称即可使用'
    if 'deepseek_profile' in data:
        prof = data.get('deepseek_profile') or ''
        profiles = getattr(config, 'DEEPSEEK_PROFILES', {})
        if prof and prof not in profiles:
            return err('未知的翻译渠道：' + prof)
        models.set_setting('deepseek_profile', prof)
        msg += '；翻译渠道已切至：' + (profiles[prof].get('label', prof) if prof else '默认配置')
    return ok(approval_enabled=enabled, message=msg)


# ---------- 语气预设 ----------

@app.route('/api/tones')
def tones():
    rows = models.list_tones()
    return ok(tones=[{'key': r['key'], 'name': r['name'], 'desc': r['desc']} for r in rows])


@app.route('/api/my-tones', methods=['GET', 'PUT'])
def my_tones():
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    if request.method == 'GET':
        merged = translate.get_tones()
        custom = models.get_user_tones(user['id'])
        if custom:
            for k, v in custom.items():
                if isinstance(v, dict) and v.get('desc'):
                    merged[k] = v
        return ok(tones=[{'key': k, 'name': t['name'], 'desc': t['desc'],
                          'custom': bool(custom and k in custom)}
                         for k, t in merged.items()])
    data = request.json or {}
    tones = data.get('tones')
    if not isinstance(tones, list):
        return err('tones 必须为数组（空数组=清空个人自定义）')
    cleaned = {}
    for t in tones:
        if not isinstance(t, dict) or not t.get('key'):
            return err('语气条目格式错误')
        name = (t.get('name') or '').strip()
        desc = (t.get('desc') or '').strip()
        if not (1 <= len(name) <= 20):
            return err('名称长度需 1-20 字')
        if not (1 <= len(desc) <= 200):
            return err('描述长度需 1-200 字')
        cleaned[t['key']] = {'name': name, 'desc': desc}
    models.set_user_tones(user['id'], json.dumps(cleaned, ensure_ascii=False))
    return ok(message='已保存，翻译即时生效')


@app.route('/api/admin/tones', methods=['POST'])
def admin_create_tone():
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    data = request.json or {}
    name = (data.get('name') or '').strip()
    desc = (data.get('desc') or '').strip()
    if not (1 <= len(name) <= 20):
        return err('名称长度需 1-20 字')
    if not (1 <= len(desc) <= 200):
        return err('描述长度需 1-200 字')
    # 键自动分配：t<max+1>
    existing = [t['key'] for t in models.list_tones()]
    nums = [int(k[1:]) for k in existing if k.startswith('t') and k[1:].isdigit()]
    key = f't{(max(nums) if nums else 0) + 1}'
    models.execute('INSERT INTO tones(key, name, desc, sort) VALUES(?,?,?,?)',
                   (key, name, desc, (max(nums) if nums else 0) + 10))
    return ok(key=key, message='已创建')


@app.route('/api/admin/tones/<key>', methods=['PUT'])
def admin_update_tone(key):
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    if not models.get_tone(key):
        return err('该语气预设不存在', 404)
    data = request.json or {}
    name = (data.get('name') or '').strip()
    desc = (data.get('desc') or '').strip()
    if not (1 <= len(name) <= 20):
        return err('名称长度需 1-20 字')
    if not (1 <= len(desc) <= 200):
        return err('描述长度需 1-200 字')
    models.update_tone(key, name, desc)
    return ok(message='已保存')


@app.route('/api/admin/tones/<key>', methods=['DELETE'])
def admin_delete_tone(key):
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    if not models.get_tone(key):
        return err('该语气预设不存在', 404)
    if len(models.list_tones()) <= 1:
        return err('至少保留一个语气预设')
    models.delete_tone(key)
    return ok(message='已删除')


@app.route('/api/admin/tones/ai-desc', methods=['POST'])
def admin_tone_ai_desc():
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    data = request.json or {}
    keyword = (data.get('keyword') or '').strip()
    if not (1 <= len(keyword) <= 20):
        return err('请先填写 1-20 字的语气名称')
    desc, error = translate.ai_tone_desc(keyword, uid=user['id'])
    if error:
        return err(error, 502)

    # 漏译兜底（中→外）：模型偶发把中文片段原样保留；剥掉【】后结果仍含汉字=漏译，点名重试一次
    if not to_zh:
        stripped = re.sub(r'【[^】]*】', '', result['result'])
        if re.search(r'[\u4e00-\u9fff]', stripped):
            retried, retry_err = translate.translate(
                text, target_lang, tone, tones=tones_for_prompt, to_zh=False, uid=user['id'],
                extra='上次结果中仍有中文片段未翻译：所有中文都必须翻译成目标语言，'
                      '不得把任何中文原文原样保留在结果中。')
            if not retry_err:
                re_stripped = re.sub(r'【[^】]*】', '', retried['result'])
                if not re.search(r'[\u4e00-\u9fff]', re_stripped):
                    result = retried   # 重试干净才采用
    return ok(desc=desc)


@app.route('/api/tones/ai-desc', methods=['POST'])
def tone_ai_desc():
    """AI 生成语气描述：管理员或通过审批的用户均可用。"""
    data = request.json or {}
    token = data.get('token') or ''
    user = models.get_user_by_token(token)
    admin = auth.verify_admin_token(token)
    if not admin and not (user and user['status'] == 'approved'):
        return err('未登录或未通过审批', 401)
    keyword = (data.get('keyword') or '').strip()
    if not (1 <= len(keyword) <= 20):
        return err('请先填写 1-20 字的语气名称')
    desc, error = translate.ai_tone_desc(keyword, uid=user['id'])
    if error:
        return err(error, 502)
    return ok(desc=desc)


# ---------- 房间共享语气（房内成员全员可见可用） ----------

@app.route('/api/rooms/<int:rid>/traces')
def room_traces(rid):
    """房间翻译留痕（成员可读）：房内每个人的每次翻译，含预览/复制，最新 200 条。"""
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    if not models.get_room(rid):
        return err('房间不存在', 404)
    data = models.list_translate_logs(room_id=rid, limit=200)
    return ok(logs=[_log_payload(r) for r in data['rows']], total=data['total'])

@app.route('/api/rooms/<int:rid>/tones', methods=['GET', 'POST'])
def room_tones(rid):
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    if not models.get_room(rid):
        return err('房间不存在', 404)
    if request.method == 'GET':
        merged = translate.get_tones()
        custom = models.get_user_tones(user['id'])
        if custom:
            for k, v in custom.items():
                if isinstance(v, dict) and v.get('desc'):
                    merged[k] = v
        room_keys = set()
        for t in models.list_room_tones(rid):
            if t['key'] not in merged:
                merged[t['key']] = {'name': t['name'], 'desc': t['desc']}
            room_keys.add(t['key'])
        return ok(tones=[{'key': k, 'name': t['name'], 'desc': t['desc'],
                          'custom': bool(custom and k in custom),
                          'room': k in room_keys}
                         for k, t in merged.items()])
    data = request.json or {}
    name = (data.get('name') or '').strip()
    desc = (data.get('desc') or '').strip()
    if not (1 <= len(name) <= 20):
        return err('名称长度需 1-20 字')
    if not (1 <= len(desc) <= 200):
        return err('描述长度需 1-200 字')
    key = 'rt_' + secrets.token_hex(3)
    models.add_room_tone(rid, key, name, desc, user['nickname'])
    return ok(key=key, message='已保存为房间语气，本房间所有人可用')


@app.route('/api/rooms/<int:rid>/tones/<key>', methods=['PUT', 'DELETE'])
def room_tone_item(rid, key):
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    if not models.get_room(rid):
        return err('房间不存在', 404)
    if not models.get_room_tone(rid, key):
        return err('该房间语气不存在', 404)
    if request.method == 'DELETE':
        models.delete_room_tone(rid, key)
        return ok(message='已删除')
    data = request.json or {}
    name = (data.get('name') or '').strip()
    desc = (data.get('desc') or '').strip()
    if not (1 <= len(name) <= 20):
        return err('名称长度需 1-20 字')
    if not (1 <= len(desc) <= 200):
        return err('描述长度需 1-200 字')
    models.update_room_tone(rid, key, name, desc)
    return ok(message='已保存')


# ---------- 复制留痕（审计：复制但未发送的译文） ----------

@app.route('/api/admin/usage')
def admin_usage():
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    try:
        days = min(int(request.args.get('days') or 14), 60)
    except ValueError:
        days = 14
    rows = models.list_usage(days)
    return ok(usage=[{'day': r['day'], 'user_id': r['user_id'],
                      'user_nickname': r['user_nickname'], 'engine': r['engine'],
                      'calls': r['calls']} for r in rows])


@app.route('/api/admin/perf')
def admin_perf():
    """性能监测：近 N 天汇总 + 慢请求归因 + 每日趋势（perf_daily 长期 + 今日实时）。"""
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    try:
        days = min(int(request.args.get('days') or 7), 30)
    except ValueError:
        days = 7
    summary = models.perf_summary(days)
    summary['daily'] = models.list_perf_daily(30)
    return ok(perf=summary)

@app.route('/api/translate-log', methods=['POST'])
def translate_log():
    """用户点「复制译文」时静默上报：记录被取走但未发到房间的译文。"""
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    data = request.json or {}
    result_text = (data.get('result_text') or '').strip()
    if not result_text or len(result_text) > 2000:
        return err('无效的译文')
    sensitive = data.get('sensitive')
    if not isinstance(sensitive, list):
        sensitive = []
    models.add_translate_log(
        user_id=user['id'], user_nickname=user['nickname'],
        room_id=data.get('room_id'),
        source_text=(data.get('source_text') or '')[:1000],
        result_text=result_text,
        back_text=(data.get('back_text') or '')[:1000],
        profanity=1 if data.get('profanity') else 0,
        sensitive=json.dumps(sensitive, ensure_ascii=False)[:4000],
        tone=data.get('tone') or '', target_lang=data.get('target_lang') or '',
        engine=data.get('engine') or '', col=data.get('col') or 'main',
        kind=data.get('kind') or 'copy')
    return ok()


@app.route('/api/admin/translate-logs')
def admin_translate_logs():
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    try:
        limit = min(int(request.args.get('limit') or 200), 500)
        offset = max(int(request.args.get('offset') or 0), 0)
    except ValueError:
        return err('分页参数无效')
    data = models.list_translate_logs(
        user=(request.args.get('user') or '').strip() or None,
        sensitive_only=request.args.get('sensitive_only') == '1',
        profanity_only=request.args.get('profanity_only') == '1',
        room_id=request.args.get('room_id') or None,
        kind=(request.args.get('kind') or '') or None,
        limit=limit, offset=offset)
    return ok(logs=[_log_payload(r) for r in data['rows']], total=data['total'])


# ---------- 管理员 ----------

@app.route('/api/admin/login', methods=['POST'])
def admin_login():
    data = request.json or {}
    token = auth.verify_admin_login_request(data.get('username'),
                                            data.get('password'))
    if not token:
        return err('账号或密码错误', 401)
    return ok(admin_token=token, username=config.ADMIN_USERNAME)


@app.route('/api/admin/rooms')
def admin_rooms():
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    rows = models.list_rooms()
    result = []
    for r in rows:
        users = models.list_room_users(r['id'])
        result.append({
            'id': r['id'], 'name': r['name'], 'created_at': r['created_at'],
            'message_count': r['message_count'],
            # creator_id 为 NULL = 管理员伪用户创建（id=0 or None 落库）
            'creator': r['creator_nickname'] or '管理员',
            'users': [{'nickname': u['user_nickname'], 'msg_count': u['msg_count'],
                       'last_active': u['last_active']} for u in users],
        })
    return ok(rooms=result)


@app.route('/api/admin/rooms/<int:rid>/messages')
def admin_room_messages(rid):
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    rows = models.list_room_messages(rid, limit=1000)
    return ok(messages=[_msg_payload(r) for r in rows])


@app.route('/api/admin/users')
def admin_users():
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    rows = models.list_users()
    return ok(users=[{'id': r['id'], 'nickname': r['nickname'], 'role': r['role'],
                      'status': r['status'], 'must_rename': bool(r['must_rename']),
                      'created_at': r['created_at']} for r in rows])


@app.route('/api/admin/users/<int:uid>/force-rename', methods=['POST'])
def admin_force_rename(uid):
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    target = models.get_user_by_id(uid)
    if not target:
        return err('用户不存在', 404)
    data = request.json or {}
    on = bool(data.get('on'))
    models.set_force_rename(uid, on)
    return ok(message=('已要求「' + target['nickname'] + '」修改昵称，其下次操作将弹出改名窗口')
              if on else ('已解除「' + target['nickname'] + '」的改名要求'))


@app.route('/api/admin/rooms/<int:rid>', methods=['DELETE'])
def admin_delete_room(rid):
    """手动删房（级联）：预设/房间语气/在线/消息/留痕一并删除，不可恢复。"""
    admin, resp_err = require_admin()
    if resp_err:
        return resp_err
    if not models.get_room(rid):
        return err('房间不存在', 404)
    models.delete_room_full(rid)
    return ok(message='房间已删除（含房内记录/预设/留痕）')


# ---------- 房间 ----------

def _log_payload(r):
    payload = {
        'id': r['id'],
        'user_nickname': r['user_nickname'],
        'room_id': r['room_id'],
        'source_text': r['source_text'],
        'result_text': r['result_text'],
        'back_text': r['back_text'] if 'back_text' in r.keys() else '',
        'profanity': bool(r['profanity']),
        'tone': r['tone'], 'target_lang': r['target_lang'],
        'engine': r['engine'], 'col': r['col'], 'kind': r['kind'] if 'kind' in r.keys() else 'copy',
        'created_at': r['created_at'],
        'sensitive': [],
    }
    if r['sensitive']:
        try:
            payload['sensitive'] = json.loads(r['sensitive'])
        except ValueError:
            payload['sensitive'] = []
    return payload


def _msg_payload(r):
    payload = {
        'id': r['id'],
        'user_nickname': r['user_nickname'],
        'source_text': r['source_text'],
        'tone': r['tone'],
        'target_lang': r['target_lang'],
        'result_text': r['result_text'],
        'back_text': r['back_text'] if 'back_text' in r.keys() else None,
        'profanity': bool(r['profanity']) if 'profanity' in r.keys() else False,
        'prof_category': r['prof_category'] if 'prof_category' in r.keys() else None,
        'created_at': r['created_at'],
    }
    if 'sensitive' in r.keys() and r['sensitive']:
        try:
            payload['sensitive'] = json.loads(r['sensitive'])
        except ValueError:
            payload['sensitive'] = []
    else:
        payload['sensitive'] = []
    return payload


@app.route('/api/rooms/lookup')
def room_lookup():
    """入房前检查：房间是否已存在及语言预设（决定语言选择是否锁定）。"""
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    passphrase = (request.args.get('passphrase') or '').strip()
    if len(passphrase) < 4:
        return ok(exists=False, langs=None)
    phash = hashlib.sha256(passphrase.encode()).hexdigest()
    room = models.find_room_by_passphrase_hash(phash)
    if not room:
        return ok(exists=False, langs=None)
    return ok(exists=True, name=room['name'],
              langs=room['langs'].split(',') if room['langs'] else None)


@app.route('/api/rooms/join', methods=['POST'])
def room_join():
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    data = request.json or {}
    passphrase = (data.get('passphrase') or '').strip()
    if len(passphrase) < 4:
        return err('口令至少 4 位')
    phash = hashlib.sha256(passphrase.encode()).hexdigest()
    room = models.find_room_by_passphrase_hash(phash)
    if not room:
        langs = data.get('langs')
        if langs is not None:
            if not isinstance(langs, list) or not langs or \
                    any(l not in translate.LANGS for l in langs):
                return err('langs 必须为至少一种支持的语言代码数组')
        rid = models.create_room(phash, passphrase, user['id'] or None, langs)
        room = models.get_room(rid)
    models.touch_presence(room['id'], user['id'], user['nickname'])
    room_langs = room['langs'].split(',') if room['langs'] else None
    return ok(room_id=room['id'], room_name=room['name'], langs=room_langs)


@app.route('/api/rooms/<int:rid>/messages')
def room_messages(rid):
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    if not models.get_room(rid):
        return err('房间不存在', 404)
    since = request.args.get('since') or None
    models.touch_presence(rid, user['id'], user['nickname'])   # 轮询即心跳
    rows = models.list_messages_since(rid, since)
    online = [r['nickname'] for r in models.list_online(rid)]
    room = models.get_room(rid)
    room_langs = room['langs'].split(',') if room and room['langs'] else None
    presets = [_preset_payload(p) for p in models.list_presets(rid)]
    return ok(messages=[_msg_payload(r) for r in rows], online=online,
              langs=room_langs, presets=presets)


@app.route('/api/rooms/<int:rid>/messages', methods=['POST'])
def room_add_message(rid):
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    if not models.get_room(rid):
        return err('房间不存在', 404)
    data = request.json or {}
    source_text = (data.get('source_text') or '').strip()
    result_text = (data.get('result_text') or '').strip()
    back_text = (data.get('back_text') or '').strip() or None
    profanity = 1 if data.get('profanity') else 0
    prof_category = (data.get('prof_category') or '').strip()[:20] or None
    tone = data.get('tone') or 'friendly'
    target_lang = data.get('target_lang') or ''
    if not source_text or not result_text:
        return err('内容不能为空')
    if (target_lang not in translate.LANGS and target_lang != 'zh'):
        return err('语言或语气无效')
    tone_pool = translate.get_tones()
    for t in models.list_room_tones(rid):   # 房间语气同样可入消息
        tone_pool[t['key']] = {'name': t['name'], 'desc': t['desc']}
    if tone not in tone_pool:
        return err('语言或语气无效')
    room = models.get_room(rid)
    if room['langs'] and target_lang != 'zh' and target_lang not in room['langs'].split(','):
        return err('该房间未开启此语言的翻译')
    mid = models.add_message(rid, user['id'], user['nickname'], source_text,
                             tone, target_lang, result_text, back_text, profanity,
                             prof_category=prof_category,
                             sensitive=json.dumps(
                                 sensitive.scan_pair(source_text, result_text),
                                 ensure_ascii=False))
    # 名称译文学习：原文整句命中预设名时按语言记译文；有更新则随响应下发新预设
    learned = models.learn_name_translation(rid, source_text, target_lang, result_text)
    row = q_one_message(mid)
    payload = {'message': _msg_payload(row)}
    if learned:
        payload['presets'] = [_preset_payload(p) for p in models.list_presets(rid)]
    return ok(**payload)


def q_one_message(mid):
    return models.q('SELECT * FROM messages WHERE id = ?', (mid,), one=True)


# ---------- 翻译 ----------

# 连续中文段：CJK+中文标点+全角符号+阿拉伯数字 glued（数字属于中文句，不切开）；
# 是否需翻译以「含真汉字」判定（纯数字段原样保留）；【】等括号对整组原子切分
_ZH_RUN_RE = re.compile(r'[\u4e00-\u9fff\u3000-\u303f\uff01-\uffef0-9]+')
_CJK_RE = re.compile(r'[\u4e00-\u9fff]')
_BRACKET_RE = re.compile(r'[【〔「『][^】〕」』]*[】〕」』]')


def _has_cjk(s):
    return bool(_CJK_RE.search(s))


# 段首/段尾的纯标点（无汉字无数字）属于排版边界，原位保留不送译
_PUNCT_CLASS = r'\u3000-\u303f\uff01-\uffef,.!?;:、'


def _peel_boundary_punct(seg):
    """剥出中文段首尾的纯标点，返回 (头标点, 中段, 尾标点)；中段必含汉字。"""
    lead_m = re.match(r'^[' + _PUNCT_CLASS + r']+', seg)
    lead = lead_m.group(0) if lead_m else ''
    rest = seg[len(lead):]
    trail = ''
    while True:
        tm = re.search(r'[' + _PUNCT_CLASS + r']+$', rest)
        if not tm:
            break
        core = rest[:tm.start()]
        if not _has_cjk(core) or re.search(r'[0-9]$', core):
            break   # 剩余不含汉字或以数字结尾（如 8.5）：停止剥
        trail = tm.group(0) + trail
        rest = core
    return lead, rest, trail


def _split_plain(seg, runs):
    p = 0
    for m in _ZH_RUN_RE.finditer(seg):
        if m.start() > p:
            runs.append((False, seg[p:m.start()]))
        runs.append((_has_cjk(m.group()), m.group()))
        p = m.end()
    if p < len(seg):
        runs.append((False, seg[p:]))


def _translate_mixed_zh(text, target_lang, tone, tones_for_prompt, soften=False, uid=None):
    """中→外混合输入兜底：切出中文段逐段翻译后原位拼接，非中文段原样保留。

    模型对「目标语+中文」混合句偶发整段照抄（点名重试无效），切分翻译根除该问题。
    【】整组原子处理：组内含中文→整组翻译（模型保括号），否则原样保留。
    返回 None 表示非混合输入，走常规整句翻译。
    """
    runs = []
    pos = 0
    for m in _BRACKET_RE.finditer(text):
        if m.start() > pos:
            _split_plain(text[pos:m.start()], runs)
        inner_cjk = _has_cjk(m.group()[1:-1])
        runs.append((inner_cjk, m.group()))   # 括号对：内含中文才译
        pos = m.end()
    if pos < len(text):
        _split_plain(text[pos:], runs)
    if not any(z for z, _ in runs) or not any(not z for z, _ in runs):
        return None   # 纯中文或纯外语，常规翻译

    # 预处理：剥边界标点/括号，中文段生成待译任务；非中文段原位占位
    tasks = []   # (core, lead, trail, bopen, bclose)
    plan = []    # ('raw', seg) 或 ('zh', task_idx)
    for is_zh, seg in runs:
        if not is_zh:
            plan.append(('raw', seg))
            continue
        lead, core, trail = _peel_boundary_punct(seg)
        bopen = bclose = ''
        m_br = re.match(r'^([【〔「『])(.*)([】〕」』])$', core, re.S)
        if m_br:
            bopen, bclose = m_br.group(1), m_br.group(3)
            core = m_br.group(2)
        plan.append(('zh', len(tasks)))
        tasks.append((core, lead, trail, bopen, bclose))

    def _one(t):
        core = t[0]
        # 线程内只做 HTTP：不传 uid，usage 由主线程按成功段数统一计数
        return translate.translate(core, target_lang, tone,
                                   tones=tones_for_prompt, soften=soften, uid=None)

    # 段间并行（上限 3：公司账号共享，避免打满 QPS）；总耗时 = 最慢段而非段数×单段
    results = [None] * len(tasks)
    if tasks:
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            futs = {pool.submit(_one, t): i for i, t in enumerate(tasks)}
            for fut in concurrent.futures.as_completed(futs):
                results[futs[fut]] = fut.result()

    parts, backs, prof, reasons, cats = [], [], False, [], []
    ok_segs = 0
    for kind, payload in plan:
        if kind == 'raw':
            parts.append(payload)
            continue
        core, lead, trail, bopen, bclose = tasks[payload]
        r, e = results[payload]
        if e or not r or not r.get('result'):
            return None   # 分段失败：回退整句翻译，由漏译检测再兜
        ok_segs += 1
        out = r['result'].strip()
        out = re.sub(r'^[【〔「『]|[】〕」』]$', '', out)   # 剥模型自加的括号
        if lead:
            parts.append(lead)   # 边界标点原位保留
        # 模型已带句末标点时，不再追加剥出的原标点（防 ?？/！ 叠用）
        if trail and out and re.match(r'[' + _PUNCT_CLASS + r']$', out):
            trail = ''
        parts.append(bopen + out + bclose if bopen else out)
        if trail:
            parts.append(trail)
        if r.get('back'):
            backs.append(r['back'])
        if r.get('profanity'):
            prof = True
        if r.get('prof_category'):
            cats.append(r['prof_category'])
        if r.get('reason'):
            reasons.append(r['reason'])
    # 类别取最严重：群体蔑称 > 敏感 > 性脏话 > 其他
    cat = None
    for c in ('群体蔑称', '敏感', '性脏话'):
        if c in cats:
            cat = c
            break
    if cat is None and cats:
        cat = cats[0]
    # usage 统一计数（线程内不写库，避免并发写 SQLite）
    if uid is not None and ok_segs:
        models.bump_engine_usage(uid, 'deepseek', n=ok_segs)
    return {'result': ''.join(parts), 'back': ' '.join(backs),
            'profanity': prof, 'prof_category': cat,
            'reason': '; '.join(reasons) if reasons else None,
            'terms': [], '_segs': ok_segs}

@app.route('/api/translate', methods=['POST'])
def do_translate():
    _req_t0 = time.time()   # 性能埋点：请求起点
    user, resp_err = require_user()
    if resp_err:
        return resp_err
    data = request.json or {}
    text = (data.get('text') or '').strip()
    target_lang = data.get('target_lang') or ''
    tone = data.get('tone') or 'friendly'
    to_zh = data.get('direction') == 'to_zh'   # 外语→中文反向翻译
    engine = data.get('engine') or 'deepseek'
    if engine not in ('deepseek', 'qwen'):
        return err('不支持的引擎')
    # off=关闭 | other=双模型(右栏跑另一引擎) | polish=双语(右栏当前主引擎润色)
    compare = data.get('compare') or 'off'
    if compare not in ('off', 'other', 'polish'):
        return err('不支持的对比模式')
    soften = bool(data.get('soften'))   # 换委婉说法重译
    if not text:
        return err('请输入要翻译的内容')
    if len(text) > 1000:
        return err('内容过长（限 1000 字）')
    if target_lang not in translate.LANGS:
        return err('不支持的语言')
    # 语气池 = 全局默认 + 房间共享语气（携带 room_id 时）；校验与提示词注入共用它
    tone_pool = translate.get_tones()
    room_id = data.get('room_id')
    if room_id and models.get_room(int(room_id)):
        for t in models.list_room_tones(int(room_id)):
            tone_pool[t['key']] = {'name': t['name'], 'desc': t['desc']}
    if not to_zh and tone not in tone_pool:
        return err('不支持的语气')

    # 限流：每 token×引擎 1 秒 1 次（原 2s 窗口下 6% 请求被 429 排队）
    # 注意：只限制真实引擎调用，缓存命中不计（见下方缓存检查后更新限流时间戳）
    now = time.time()
    limit_key = user['token'] + ':' + engine
    last = _last_translate.get(limit_key, 0)
    if now - last < 1:
        return err('翻译太频繁，请稍候', 429)

    # 个人语气预设（管理员的全局 tones 为默认/回退；房间语气已并入 tone_pool）
    user_tones = models.get_user_tones(user['id'])
    tones_for_prompt = None
    if user_tones:
        effective = {k: v for k, v in user_tones.items()
                     if isinstance(v, dict) and v.get('desc')}
        if effective:
            merged = dict(tone_pool)
            merged.update(effective)
            tones_for_prompt = merged
    elif room_id and models.get_room(int(room_id)):
        tones_for_prompt = tone_pool

    # 结果缓存：key=原文|语言|语气|引擎|方向|语气池签名；soften 不缓存（软化结果不可复用）
    cache_key = None
    cache_hit = False
    if not soften:
        tone_sig = ''
        if tones_for_prompt:
            tone_sig = hashlib.sha1(json.dumps(
                tones_for_prompt, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:12]
        cache_key = hashlib.sha1('|'.join([
            text, target_lang, tone, engine,
            'to_zh' if to_zh else 'zh2x', tone_sig]).encode()).hexdigest()
        cached = models.get_translate_cache(cache_key)
        if cached is not None:
            result, error = cached, None
            cache_hit = True
        else:
            result = error = None
    else:
        result = error = None

    if result is None:
        _last_translate[limit_key] = time.time()   # 仅真实引擎调用计入限流
        _eng_t0 = time.time()
        if engine == 'qwen':
            result, error = translate.qwen_translate(text, target_lang, tone,
                                                     tones=tones_for_prompt, to_zh=to_zh,
                                                     soften=soften, uid=user['id'])
        elif not to_zh:
            # 中→外混合输入：中文段与非中文段切分翻译（模型对混合句偶发整段照抄，切分根除）
            result = _translate_mixed_zh(text, target_lang, tone, tones_for_prompt,
                                         soften=soften, uid=user['id'])
            if result is None:
                result, error = translate.translate(text, target_lang, tone,
                                                    tones=tones_for_prompt, to_zh=to_zh,
                                                    soften=soften, uid=user['id'])
            else:
                error = None
        else:
            result, error = translate.translate(text, target_lang, tone,
                                                tones=tones_for_prompt, to_zh=to_zh,
                                                soften=soften, uid=user['id'])
        engine_ms = int((time.time() - _eng_t0) * 1000)
    else:
        engine_ms = 0
    if error:
        return err(error, 502)

    # 软化迭代：译文仍有命中（别发优先，其次软化后发）时，点名残留词再译
    # 软化统一走 DeepSeek：千问 MT 不执行软化指令（实测原样保留 phế vật）
    if soften:
        for _pass in range(2):
            remain = [h for h in sensitive.scan(result['result'])
                      if h['tier'] in ('别发', '软化后发')]
            if not remain:
                break
            remain.sort(key=lambda h: 0 if h['tier'] == '别发' else 1)
            extra = (' 注意：上一轮译文中仍含「' +
                     '」「'.join(h['word'] for h in remain[:5]) +
                     '」，这些词必须全部替换掉，不得保留。')
            _s_t0 = time.time()
            retried, error = translate.translate(
                text, target_lang, tone, tones=tones_for_prompt, to_zh=to_zh,
                soften=True, soften_extra=extra, uid=user['id'])
            engine_ms += int((time.time() - _s_t0) * 1000)   # 软化重译计入引擎耗时
            if error:
                break   # 重译失败保留上一轮结果，不回退整次请求
            result = retried

    # 写缓存（引擎原始结果，不含 sensitive/_segs——敏感词表更新后命中仍能重扫）
    seg_count = result.pop('_segs', 0) if isinstance(result, dict) else 0
    if cache_key and not soften and result and result.get('result'):
        models.set_translate_cache(cache_key,
                                   {k: v for k, v in result.items() if k != 'sensitive'})

    # 敏感词表确定性扫描（原文+译文），与模型 profanity 判定互补
    result['sensitive'] = sensitive.scan_pair(text, result['result'])

    # 每次翻译留痕（kind=preview）：房间翻译留痕页签的数据源，含未发送的预览
    models.add_translate_log(
        user_id=user['id'], user_nickname=user['nickname'], room_id=room_id,
        source_text=text[:1000], result_text=result['result'][:2000],
        back_text=(result.get('back') or '')[:1000],
        profanity=1 if result.get('profanity') else 0,
        sensitive=json.dumps(result['sensitive'], ensure_ascii=False)[:4000],
        tone=tone, target_lang=target_lang, engine=engine,
        col='main', kind='preview')

    # 对比模式：同请求内跑第二引擎，结果放 cmp 字段；提交哪栏由前端「采用」决定
    cmp_result = None
    _cmp_t0 = time.time()
    if compare == 'other':
        other = 'qwen' if engine != 'qwen' else 'deepseek'
        if other == 'qwen':
            cmp_result, cmp_error = translate.qwen_translate(
                text, target_lang, tone, tones=tones_for_prompt, to_zh=to_zh,
                uid=user['id'])
        else:
            cmp_result, cmp_error = translate.translate(
                text, target_lang, tone, tones=tones_for_prompt, to_zh=to_zh,
                uid=user['id'])
        if cmp_error:
            cmp_result = {'result': '', 'back': '', 'profanity': False,
                          'terms': [], 'error': cmp_error}
    elif compare == 'polish':
        cmp_result, cmp_error = translate.polish_translate(
            text, result['result'], target_lang, tone,
            tones=tones_for_prompt, to_zh=to_zh, engine=engine, uid=user['id'])
        if cmp_error:
            cmp_result = {'result': '', 'back': '', 'profanity': False,
                          'terms': [], 'error': cmp_error}
        else:
            cmp_result['sensitive'] = sensitive.scan_pair(text, cmp_result['result'])
    cmp_ms = int((time.time() - _cmp_t0) * 1000) if compare != 'off' else 0

    # 性能埋点：每次请求落一行（慢请求自动归因），管理面板「性能」页签数据源
    total_ms = int((time.time() - _req_t0) * 1000)
    try:
        models.add_perf_log(
            user_id=user['id'], room_id=room_id, engine=engine, target_lang=target_lang,
            text_len=len(text), seg_count=seg_count, mixed=1 if seg_count else 0,
            cache_hit=cache_hit, soften=soften, compare=compare,
            engine_ms=engine_ms, cmp_ms=cmp_ms, total_ms=total_ms,
            source_head=text)
    except Exception:
        pass   # 埋点失败不影响翻译主流程

    return ok(result=result['result'], back=result['back'],
              profanity=result['profanity'], prof_category=result.get('prof_category'),
              terms=result.get('terms', []),
              reason=result.get('reason'), sensitive=result.get('sensitive', []),
              cmp=cmp_result,
              target_lang=target_lang, tone=tone)


if __name__ == '__main__':
    models.init_db()
    app.run(host='127.0.0.1', port=8016, debug=config.DEBUG)
else:
    models.init_db()
