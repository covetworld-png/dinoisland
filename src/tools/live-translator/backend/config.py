# -*- coding: utf-8 -*-
"""配置：默认值 + config.local.py 覆盖 + 环境变量覆盖。

密钥类配置（DeepSeek Key、管理员密码）只允许出现在 config.local.py
（服务器/本机持有，不入 git）。
"""
import os

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(os.path.dirname(BASE_DIR), 'data')
DB_PATH = os.path.join(DATA_DIR, 'live_translator.db')

# DeepSeek
DEEPSEEK_API_KEY = os.environ.get('DEEPSEEK_API_KEY', '')
DEEPSEEK_BASE_URL = os.environ.get('DEEPSEEK_BASE_URL', 'https://api.deepseek.com')
DEEPSEEK_MODEL = os.environ.get('DEEPSEEK_MODEL', 'deepseek-chat')
# 附加请求参数：如 UCloud v4 推理模型关推理 {'reasoning_effort': 'none'}（config.local.py 可覆盖，默认空）
DEEPSEEK_EXTRA_PARAMS = {}
# 多渠道档案（config.local.py 定义，管理面板可切换）：
# {'key': {'label': '显示名', 'base_url': ..., 'api_key': ..., 'model': ..., 'extra': {...}}}
DEEPSEEK_PROFILES = {}

# Qwen MT（对比引擎）：不支持 system 角色，端点 OpenAI 兼容
QWEN_API_KEY = os.environ.get('QWEN_API_KEY', '')
QWEN_BASE_URL = os.environ.get('QWEN_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode')
QWEN_MODEL = os.environ.get('QWEN_MODEL', 'qwen-mt-plus')

# 管理员（单账号）
ADMIN_USERNAME = os.environ.get('LT_ADMIN_USERNAME', 'admin')
ADMIN_PASSWORD = os.environ.get('LT_ADMIN_PASSWORD', 'admin123')
# 签发 admin token / 用户 token 的服务端密钥
SECRET_KEY = os.environ.get('LT_SECRET_KEY', 'dev-secret-change-me')
ADMIN_TOKEN_TTL = 10 * 365 * 24 * 3600  # 10 年（实质永久，免频繁登录）

# 本地开发默认开调试；生产由环境变量关闭
DEBUG = os.environ.get('LT_DEBUG', '0') == '1'

# config.local.py 覆盖（最后生效）
_local = os.path.join(BASE_DIR, 'config.local.py')
if os.path.exists(_local):
    import importlib.util
    _spec = importlib.util.spec_from_file_location('config_local', _local)
    _mod = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_mod)
    for _k in dir(_mod):
        if _k.isupper():
            globals()[_k] = getattr(_mod, _k)
