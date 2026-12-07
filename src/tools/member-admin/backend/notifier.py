#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
飞书群机器人推送（军团长账号封禁/解封通知）20261208
webhook + 可选签名密钥走环境变量：GM_FEISHU_WEBHOOK / GM_FEISHU_SECRET
签名算法：timestamp\\nsecret 作 HMAC-SHA256（与 004-11 notifier / 004-15 同款）
"""
import os
import time
import json
import hmac
import hashlib
import base64
import urllib.request
import urllib.error

WEBHOOK = (os.environ.get("GM_FEISHU_WEBHOOK") or "").strip()
SECRET = (os.environ.get("GM_FEISHU_SECRET") or "").strip()


def _build_signature(timestamp, secret):
    string_to_sign = "{}\n{}".format(timestamp, secret)
    hmac_code = hmac.new(string_to_sign.encode("utf8"), digestmod=hashlib.sha256).digest()
    return base64.b64encode(hmac_code).decode("utf8")


def push_text(text):
    """推送纯文本。返回 (ok, errmsg)"""
    if not WEBHOOK:
        return False, "GM_FEISHU_WEBHOOK 未配置"
    payload = {"msg_type": "text", "content": {"text": text}}
    if SECRET:
        ts = str(int(time.time()))
        payload["timestamp"] = ts
        payload["sign"] = _build_signature(ts, SECRET)
    req = urllib.request.Request(
        WEBHOOK, data=json.dumps(payload).encode("utf8"),
        headers={"Content-Type": "application/json"})
    try:
        resp = urllib.request.urlopen(req, timeout=8)
        j = json.loads(resp.read().decode("utf8") or "{}")
        if j.get("code") == 0:
            return True, ""
        return False, "飞书返回 code=%s msg=%s" % (j.get("code"), j.get("msg"))
    except urllib.error.HTTPError as e:
        return False, "飞书 HTTP %s: %s" % (e.code, e.read().decode("utf8")[:200])
    except Exception as e:
        return False, "飞书推送异常: %r" % e
