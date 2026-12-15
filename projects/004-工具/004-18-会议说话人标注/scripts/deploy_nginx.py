#!/usr/bin/env python3
"""部署妙计（会议说话人标注）阿里云 Nginx 反代配置。

用法：
  python3 scripts/deploy_nginx.py test
  python3 scripts/deploy_nginx.py prod --confirm

仅修改阿里云 /etc/nginx/sites-available/meeting-speaker 及 guild-resource-apply 中的 include 行；
部署前自动备份，nginx -t 失败自动回滚，不重启任何业务后端。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = PROJECT_ROOT.parents[2]
SSH_KEY = REPO_ROOT / "memory" / "keys" / "aliyun-light-server-139.196.23.48.pem"
REMOTE_HOST = "root@139.196.23.48"
REMOTE_CONF = "/etc/nginx/sites-available/meeting-speaker"
REMOTE_MAIN = "/etc/nginx/sites-enabled/guild-resource-apply"
INCLUDE_LINE = "    include /etc/nginx/sites-available/meeting-speaker;"

ENV_SPECS = {
    "test": {
        "prefix": "/mj-test/",
        "cookie": "mj_test",
        "port": 18766,
        "title": "妙计 · 测试环境",
        "key_field": "testKey",
    },
    "prod": {
        "prefix": "/mj/",
        "cookie": "mj_auth",
        "port": 8765,
        "title": "妙计 · 会议说话人标注",
        "key_field": "prodKey",
    },
}


def fail(msg: str, code: int = 1) -> None:
    print(f"[ERROR] {msg}", file=sys.stderr)
    sys.exit(code)


def ssh_run(cmd: str, input_text: str | None = None, check: bool = True) -> subprocess.CompletedProcess:
    res = subprocess.run(
        ["ssh", "-i", str(SSH_KEY), "-o", "StrictHostKeyChecking=no", "-o", "BatchMode=yes", REMOTE_HOST, cmd],
        input=input_text.encode("utf-8") if input_text is not None else None,
        capture_output=True,
    )
    if check and res.returncode != 0:
        fail(f"远程命令失败: {cmd}\n{res.stderr.decode('utf-8', errors='replace')}")
    return res


def render_location(env: str, key: str) -> str:
    spec = ENV_SPECS[env]
    prefix = spec["prefix"]
    cookie = spec["cookie"]
    port = spec["port"]
    title = spec["title"]
    html = (
        '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        f"<title>{title}</title><style>"
        "body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#0f1115;color:#e6e8ee;"
        "display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}"
        "form{background:#171a21;border:1px solid #2a2f3a;padding:28px;border-radius:14px;max-width:340px;width:90%;box-sizing:border-box}"
        "h2{margin:0 0 8px;font-size:18px}p{color:#8b93a7;font-size:13px;line-height:1.6}"
        "input{width:100%;padding:10px;margin:8px 0 12px;border:1px solid #3b4352;border-radius:8px;"
        "background:#10131a;color:#e6e8ee;box-sizing:border-box;font-size:16px}"
        "button{width:100%;padding:11px;background:#4f8cff;border:none;border-radius:8px;color:#fff;font-size:15px;font-weight:600;cursor:pointer}"
        "</style></head><body>"
        f'<form action="{prefix}" method="get"><h2>{title}</h2>'
        "<p>请输入访问密钥（首次验证后将记住本机，之后无需再输）</p>"
        '<input type="password" name="key" placeholder="访问密钥" autofocus>'
        "<button type=\"submit\">进入</button></form></body></html>"
    )
    if "'" in html:
        raise ValueError("HTML 中不允许包含单引号")

    var = f"mj_{env}"
    concat_line = '        if ($arg_key = "' + key + '") { set $' + var + '_cleanup "${' + var + '_cleanup}k"; }'
    return f"""    location = {prefix.rstrip('/')} {{
        return 301 {prefix};
    }}

    location {prefix} {{
        default_type text/html;
        set ${var}_ok "";
        if ($arg_key = "{key}") {{ set ${var}_ok 1; }}
        if ($cookie_{cookie} = "{key}") {{ set ${var}_ok 1; }}
        if (${var}_ok = "") {{
            add_header Cache-Control "no-store";
            return 200 '{html}';
        }}
        set ${var}_setcookie "";
        if ($arg_key = "{key}") {{
            set ${var}_setcookie "{cookie}={key}; Path={prefix}; Max-Age=31536000; HttpOnly; SameSite=Lax";
        }}
        add_header Set-Cookie ${var}_setcookie;
        set ${var}_cleanup "";
        if ($request_method = GET) {{ set ${var}_cleanup 1; }}
__CLEANUP_CONCAT__
        if (${var}_cleanup = "1k") {{ return 302 {prefix}; }}

        client_max_body_size 2048m;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_pass http://10.241.11.11:{port}/;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }}
""".replace("__CLEANUP_CONCAT__", concat_line)


def main() -> int:
    parser = argparse.ArgumentParser(description="部署妙计阿里云 Nginx 反代")
    parser.add_argument("env", choices=["test", "prod"])
    parser.add_argument("--confirm", action="store_true", help="正式环境必须显式加 --confirm")
    args = parser.parse_args()

    if args.env == "prod" and not args.confirm:
        fail("部署正式环境必须显式加 --confirm")

    keys_path = PROJECT_ROOT / "deploy" / "keys.local.json"
    state_path = PROJECT_ROOT / "deploy" / "nginx-state.local.json"
    if not keys_path.is_file():
        fail(f"缺少密钥文件：{keys_path}")
    keys = json.loads(keys_path.read_text(encoding="utf-8"))
    state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else {"test": False, "prod": False}
    state[args.env] = True

    blocks = []
    for env in ("test", "prod"):
        if state.get(env):
            key = keys.get(ENV_SPECS[env]["key_field"], "")
            if not key or len(key) < 16:
                fail(f"密钥无效：{ENV_SPECS[env]['key_field']}")
            blocks.append(render_location(env, key))
    conf_text = "# 妙计（会议说话人标注）反代到 Mac mini EasyTier 内网；由 scripts/deploy_nginx.py 生成\n" + "\n".join(blocks)

    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup_main = f"/etc/nginx/sites-available/guild-resource-apply.bak-mj-{ts}"
    backup_conf = f"/etc/nginx/sites-available/meeting-speaker.bak-{ts}"

    print(f"[1/4] 备份远端配置 -> {backup_main}")
    ssh_run(f"cp '{REMOTE_MAIN}' '{backup_main}' && if [ -f '{REMOTE_CONF}' ]; then cp '{REMOTE_CONF}' '{backup_conf}'; fi")

    print("[2/4] 写入 meeting-speaker 配置并确保 include 存在")
    ssh_run(f"cat > '{REMOTE_CONF}'", input_text=conf_text)
    ensure_include = (
        f"grep -qF '{INCLUDE_LINE.strip()}' '{REMOTE_MAIN}' || "
        f"python3 -c \"p='{REMOTE_MAIN}'; s=open(p).read(); i=s.rstrip().rfind('}}'); "
        f"open(p,'w').write(s[:i] + '{INCLUDE_LINE}\\n' + s[i:])\""
    )
    ssh_run(ensure_include)

    print("[3/4] nginx -t 校验（失败自动回滚）")
    test_res = ssh_run("nginx -t", check=False)
    if test_res.returncode != 0:
        print(test_res.stderr.decode("utf-8", errors="replace"), file=sys.stderr)
        ssh_run(
            f"cp '{backup_main}' '{REMOTE_MAIN}'; "
            f"if [ -f '{backup_conf}' ]; then cp '{backup_conf}' '{REMOTE_CONF}'; else rm -f '{REMOTE_CONF}'; fi",
            check=False,
        )
        fail("nginx -t 未通过，已回滚配置")

    print("[4/4] 重新加载 Nginx")
    ssh_run("systemctl reload nginx && systemctl is-active nginx")
    state_path.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"部署完成：{args.env} -> {ENV_SPECS[args.env]['prefix']} (mini :{ENV_SPECS[args.env]['port']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
