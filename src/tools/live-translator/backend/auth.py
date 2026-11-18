# -*- coding: utf-8 -*-
"""身份与令牌：用户 token（随机 256bit）+ admin token（HMAC 签名，带过期）。"""
import base64
import hashlib
import hmac
import json
import secrets
import time

from werkzeug.security import check_password_hash, generate_password_hash

import config


def gen_user_token():
    return secrets.token_urlsafe(32)


def hash_password(plain):
    return generate_password_hash(plain)


def verify_password(pwhash, plain):
    return check_password_hash(pwhash, plain)


def _sig(payload_b64):
    return hmac.new(config.SECRET_KEY.encode(), payload_b64.encode(), hashlib.sha256).hexdigest()


def issue_admin_token(username):
    payload = {'u': username, 'exp': int(time.time()) + config.ADMIN_TOKEN_TTL}
    b64 = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode()
    return f'{b64}.{_sig(b64)}'


def verify_admin_token(token):
    """校验通过返回 username，否则返回 None。"""
    if not token or '.' not in token:
        return None
    b64, sig = token.rsplit('.', 1)
    if not hmac.compare_digest(_sig(b64), sig):
        return None
    try:
        payload = json.loads(base64.urlsafe_b64decode(b64.encode()))
    except Exception:
        return None
    if payload.get('u') != config.ADMIN_USERNAME or payload.get('exp', 0) < time.time():
        return None
    return payload['u']


def verify_admin_login(username, password):
    if username == config.ADMIN_USERNAME and hmac.compare_digest(
            password.encode(), config.ADMIN_PASSWORD.encode()):
        return issue_admin_token(username)
    return None


def verify_admin_login_request(username, password):
    """容忍首尾空格的登录（如误触空格/全角转半角由前端提示）。"""
    return verify_admin_login((username or '').strip(), (password or '').strip())
