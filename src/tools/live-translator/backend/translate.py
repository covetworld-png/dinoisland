# -*- coding: utf-8 -*-
"""DeepSeek 翻译代理 + 语气词提示词。

语气词策略（已确认）：提示词自动融入。系统提示词按目标语言口语习惯，
要求模型自然加入亲切/游戏化语气词（越南语 ạ、泰语 นะครับ/ค่ะ 等），
不解释、只输出译文。
"""
import json
import ssl
import urllib.request
import urllib.error

import config
import glossary

# 部分环境（如旧版 macOS Python）系统 CA 缺失，优先用 certifi
try:
    import certifi
    _SSL_CTX = ssl.create_default_context(cafile=certifi.where())
except ImportError:
    _SSL_CTX = None

LANGS = {
    'vi': '越南语',
    'id': '印尼语',
    'th': '泰语',
    'pt': '葡萄牙语',
    'es': '西班牙语',
    'ms': '马来西亚语',
}

TONES = {
    'polite': {
        'name': '礼貌',
        'desc': '礼貌客气、尊重对方，像对玩家正式致歉或道谢时使用',
    },
    'friendly': {
        'name': '亲切',
        'desc': '亲切自然、像朋友聊天，适合日常直播沟通',
    },
    'lively': {
        'name': '活泼',
        'desc': '活泼热情、带动气氛，适合喊人组队、感谢打赏',
    },
}

_SYSTEM_TMPL = (
    '你是游戏直播场景的翻译助手。将用户输入的中文翻译成{lang}。\n'
    '要求：\n'
    '1. 语气{tone_desc}。\n'
    '2. 按{lang}的口语习惯自然融入合适的语气词'
    '（例如越南语句尾的 "ạ"、泰语的 "นะครับ/ค่ะ"、印尼语的 "ya" 等，'
    '选择符合语气要求的即可，不要堆砌）。\n'
    '3. {glossary}'
    '4. 保持原意完整，适合直接发给玩家，不要解释，只输出译文。'
)


def build_prompt(text, target_lang, tone):
    lang = LANGS.get(target_lang)
    tone_info = TONES.get(tone)
    if not lang or not tone_info:
        return None
    hits = glossary.match_terms(text)
    note = glossary.glossary_note(target_lang, hits)
    g = note if note else '普通词汇按常用译法即可。\n'
    return _SYSTEM_TMPL.format(lang=lang, tone_desc=tone_info['desc'], glossary=g), len(hits)


def translate(text, target_lang, tone, timeout=30):
    """调用 DeepSeek，返回 (result_text, error)。"""
    built = build_prompt(text, target_lang, tone)
    if built is None:
        return None, '不支持的目标语言或语气'
    system, _n_hits = built
    if not config.DEEPSEEK_API_KEY:
        return None, '服务器未配置 DeepSeek API Key'

    body = json.dumps({
        'model': config.DEEPSEEK_MODEL,
        'messages': [
            {'role': 'system', 'content': system},
            {'role': 'user', 'content': text},
        ],
        'temperature': 0.4,
        'max_tokens': 1024,
    }).encode()

    req = urllib.request.Request(
        f'{config.DEEPSEEK_BASE_URL.rstrip("/")}/chat/completions',
        data=body,
        headers={
            'Content-Type': 'application/json',
            'Authorization': f'Bearer {config.DEEPSEEK_API_KEY}',
        },
        method='POST')
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_SSL_CTX) as resp:
            data = json.loads(resp.read().decode())
        content = data['choices'][0]['message']['content'].strip()
        if not content:
            return None, '模型返回空内容'
        return content, None
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors='replace')[:300]
        return None, f'DeepSeek 接口错误 {e.code}: {detail}'
    except Exception as e:
        return None, f'翻译请求失败: {e}'
