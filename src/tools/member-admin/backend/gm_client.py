#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
GM 后台客户端（军团长账号封禁/解封）20261208

接口（GM 前端 bundle 逆向 + 真实调用验证）：
- POST /api/sysAuth/login                       登录（密码 SM2-C1C3C2 加密）
- POST /api/customBase/QueryDinouserStatusByUid 查询封禁状态 {playerUid}
- POST /api/customBase/QueryPlayerInfo          查询玩家信息 {serverId, uids}
- POST /api/customBase/UpdateDinouserStatusByUid 封禁/解封 {serverId, playerUid, banAction, banDays, banHours}

SM2 加密使用 node 桥接（backend/vendor/sm2.cjs，与 004-15 禁言工作台同款，已验证登录兼容）。
凭据走环境变量（服务器 .env）：GM_BASE_URL / GM_ACCOUNT / GM_PASSWORD。
"""
import os
import re
import json
import time
import subprocess
import urllib.request
import urllib.error

BASE_URL = (os.environ.get("GM_BASE_URL") or "").strip().rstrip('/')
ACCOUNT = (os.environ.get("GM_ACCOUNT") or "").strip()
PASSWORD = os.environ.get("GM_PASSWORD") or ""
SM2_JS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor", "sm2.cjs")


def _resolve_node():
    """解析 node 可执行文件：环境变量 > PATH > 常见固定路径（systemd 环境下 PATH 常缺 node）"""
    env_node = (os.environ.get("GM_NODE_PATH") or "").strip()
    if env_node and os.path.exists(env_node):
        return env_node
    import shutil
    w = shutil.which("node")
    if w:
        return w
    for p in ("/usr/local/bin/node", "/usr/bin/node", "/opt/homebrew/bin/node"):
        if os.path.exists(p):
            return p
    return env_node or "node"  # 最后兜底，让 subprocess 报错带原始信息


NODE_BIN = _resolve_node()

_TOKEN = {"token": "", "ts": 0}
TOKEN_TTL = 3600
_PUB = {"key": "", "ts": 0}

# 封禁状态枚举（GM 前端逆向 index-D9XbgHiR.js：1=正常 / 2=封禁 / 0=旧数据封禁 / null=未设置）
# 全局限时/单服限时封禁不在 status 字段，由 globalTempBanActive/serverTempBans 独立表示
BAN_STATUS_LABELS = {1: "正常", 2: "永久封禁", 0: "旧数据封禁"}


class GmError(Exception):
    pass


def configured():
    """GM 是否已配置（.env 三要素 + node + sm2.cjs 存在）"""
    return bool(BASE_URL and ACCOUNT and PASSWORD and os.path.exists(SM2_JS))


def _public_key():
    if _PUB["key"] and time.time() - _PUB["ts"] < 3600:
        return _PUB["key"]
    req = urllib.request.Request(BASE_URL + "/config.js")
    text = urllib.request.urlopen(req, timeout=10).read().decode("utf8")
    m = re.search(r'VITE_SM_PUBLIC_KEY["\']?\s*[:=]\s*["\']([0-9a-fA-F]+)["\']', text)
    if not m:
        raise GmError("GM config.js 未找到 SM2 公钥")
    _PUB.update(key=m.group(1), ts=time.time())
    return m.group(1)


def _sm2_encrypt(plain):
    """SM2-C1C3C2 加密（node 桥接，输出大写 hex，无 0x 前缀）"""
    code = ("const sm2=require('%s');"
            "process.stdout.write(sm2.doEncrypt(process.argv[1],process.argv[2],1));") % SM2_JS
    try:
        r = subprocess.run([NODE_BIN, "-e", code, plain, _public_key()],
                           capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise GmError("SM2 node 调用失败: %r" % e)
    if r.returncode != 0:
        raise GmError("SM2 加密失败: %s" % (r.stderr or r.stdout or "").strip()[:200])
    out = (r.stdout or "").strip()
    if len(out) < 200:
        raise GmError("SM2 输出异常: %r" % out[:60])
    out = out[2:] if out[:2].lower() == "0x" else out
    return out.upper()


def _login():
    if not configured():
        raise GmError("GM 未配置：请在 .env 设置 GM_BASE_URL / GM_ACCOUNT / GM_PASSWORD")
    pwd = _sm2_encrypt(PASSWORD)
    body = json.dumps({"account": ACCOUNT, "password": pwd}).encode("utf8")
    req = urllib.request.Request(BASE_URL + "/api/sysAuth/login", data=body,
                                 headers={"Content-Type": "application/json"})
    try:
        resp = urllib.request.urlopen(req, timeout=15)
        j = json.loads(resp.read().decode("utf8"))
    except Exception as e:
        raise GmError("GM 登录请求失败: %r" % e)
    if j.get("code") == 200 and (j.get("result") or {}).get("accessToken"):
        _TOKEN.update(token=j["result"]["accessToken"], ts=time.time())
        return True
    raise GmError("GM 登录失败: %s" % (j.get("message") or j.get("type") or "未知错误"))


def gm_post(path, payload, retry=True):
    """调用 GM 业务接口；401 自动重新登录并重试一次"""
    if not _TOKEN["token"] or time.time() - _TOKEN["ts"] > TOKEN_TTL:
        _login()
    body = json.dumps(payload).encode("utf8")
    req = urllib.request.Request(
        BASE_URL + path, data=body,
        headers={"Content-Type": "application/json",
                 "Authorization": "Bearer " + _TOKEN["token"]})
    try:
        resp = urllib.request.urlopen(req, timeout=20)
        j = json.loads(resp.read().decode("utf8"))
    except urllib.error.HTTPError as e:
        try:
            j = json.loads(e.read().decode("utf8") or "{}")
        except Exception:
            j = {"code": e.code, "message": "HTTP %s" % e.code}
    except Exception as e:
        raise GmError("GM 请求失败: %r" % e)
    if j.get("code") == 401 and retry:
        _TOKEN.update(token="", ts=0)
        _login()
        return gm_post(path, payload, retry=False)
    if j.get("code") != 200:
        raise GmError("GM 返回错误(code=%s): %s" % (
            j.get("code"), j.get("message") or j.get("type") or "未知错误"))
    return j


def query_status(player_uid):
    """查询账号封禁状态（只读）。返回 (status_int|None, found_bool, extra_dict)
    extra = {"global_temp_active": bool, "global_temp_until": str|None,
             "server_temp_bans": [{serverId, banUntilIso}]}
    status 语义：1=正常 / 2=封禁 / 0=旧数据封禁 / None=未设置"""
    j = gm_post("/api/customBase/QueryDinouserStatusByUid",
                {"playerUid": str(player_uid)})
    d = j.get("result") or {}
    found = bool(d.get("found"))
    status = d.get("status")
    extra = {
        "global_temp_active": bool(d.get("globalTempBanActive")),
        "global_temp_until": d.get("globalTempBanUntilIso") or None,
        "server_temp_bans": [{"serverId": x.get("serverId"), "banUntilIso": x.get("banUntilIso")}
                              for x in (d.get("serverTempBans") or [])],
    }
    return (int(status) if status is not None else None), found, extra


def _is_banned(status, extra):
    """判定当前是否处于封禁中（永久/旧数据/全局临时/单服临时任一）"""
    if status in (0, 2):
        return True
    if extra.get("global_temp_active"):
        return True
    if extra.get("server_temp_bans"):
        return True
    return False


def update_status(player_uid, ban_action, server_id=0, ban_days=0, ban_hours=0):
    """封禁(ban_action=1 永久封禁)/解封(ban_action=0)。返回 GM result dict"""
    j = gm_post("/api/customBase/UpdateDinouserStatusByUid", {
        "serverId": int(server_id or 0),
        "playerUid": str(player_uid),
        "banAction": int(ban_action),
        "banDays": int(ban_days or 0),
        "banHours": int(ban_hours or 0),
    })
    return j.get("result")


def query_player(server_id, player_uid):
    """查询玩家信息（只读，用于快照补充）。返回 result.datas[0] 或 None"""
    j = gm_post("/api/customBase/QueryPlayerInfo",
                {"serverId": int(server_id or 0), "uids": [str(player_uid)]})
    datas = (j.get("result") or {}).get("datas") or []
    return datas[0] if datas else None
