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
import models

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
    'en': '英语',
}

# 内置默认语气预设：数据库 tones 表为空/不可读时的回退
_FALLBACK_TONES = {
    'polite': {'name': '礼貌', 'desc': '礼貌客气、尊重对方，像对玩家正式致歉或道谢时使用'},
    'friendly': {'name': '亲切', 'desc': '亲切自然、像朋友聊天，适合日常直播沟通'},
    'lively': {'name': '活泼', 'desc': '活泼热情、带动气氛，适合喊人组队、感谢打赏'},
}


def get_tones():
    """语气预设：优先数据库（管理员可编辑），异常时回退内置默认。"""
    try:
        rows = models.list_tones()
        if rows:
            return {r['key']: {'name': r['name'], 'desc': r['desc']} for r in rows}
    except Exception:
        pass
    return _FALLBACK_TONES

_SYSTEM_TMPL = (
    '你是游戏直播场景的翻译助手。将用户输入的中文翻译成{lang}。\n'
    '要求：\n'
    '1. 语气{tone_desc}。\n'
    '2. 仅当输入是完整句子时，才按{lang}的口语习惯融入合适的语气词'
    '（如越南语句尾的 "ạ"、泰语的 "นะครับ/ค่ะ"、印尼语的 "ya" 等，'
    '选择符合语气要求的即可，不要堆砌）；'
    '若输入仅为名称、术语或短词组，保持原样，不添加语气词。\n'
    '3. {glossary}'
    '4. 保持原意完整，适合直接发给玩家。\n'
    '5. **混合输入处理**：逐段判断输入的语言——已是{lang}的片段（命令、编号、表情、'
    '已译好的名称等）保持原样并留在原位置；所有中文片段都必须翻译成{lang}，'
    '绝对不允许中文原文未译出现在结果中。'
    '**特别注意：【】只是名称的标记符号，若括号内仍是中文（如【黄飞鸿】），必须把内容翻译并保留括号'
    '（如【Huỳnh Phi Hồng】）；【】内的功能性标签（如【翻译】【公告】【通知】）同样要翻译内容并保留括号'
    '（如【翻译】→【Dịch】）；不得整段照抄、不得丢弃任何【】片段，'
    '仅当括号内已是{lang}、命令或编号时才原样保留。**'
    '输出必须包含输入的全部内容，不得丢弃任何片段。\n'
    '6. 把你的译文逐句回译成中文（供发送者核对是否走样，回译要忠实于你的译文）。\n'
    '同时判断你的【译文】是否包含侮辱/粗俗/敏感用语（profanity）——发送者看不懂'
    '{lang}，只能依赖此标记知晓实际发出内容是否出格。\n'
    'profanity=true 判定标准（命中任一即 true），并填 category：\n'
    'a) 群体蔑称：以国籍、种族、地域、民族指代并贬损群体，'
    '**任何国家/地区均适用**（如 越南猴子、越南人很恶心、đồ khỉ Việt Nam、野猴子指代越南玩家，'
    '以及针对中国/美国/老挝/泰国等任何国家的同类表述）；\n'
    'b) 个体贬损：对个人以废物/傻子/恶魔/狗东西/低能/废物东西等贬损人格；\n'
    'c) 人格羞辱：要求或描述对方做屈辱行为（跪、舔鞋、去死、没脸活、哪来的脸等）；\n'
    'd) 人身威胁：宣告伤害对方人身（打死你、抽死你、击杀家人等）；\n'
    'e) 性脏话：性器官脏字或性侮辱（địt mẹ/lồn/cặc/fuck/操/玩你媳妇 等）；\n'
    'f) 粗俗：粗话口头禅、非性的脏字（đéo/屁/vãi/混蛋/滚 等）；\n'
    'g) 政治、色情等直播间敏感内容。\n'
    '明确排除（必须判 false）：游戏宣战/战术宣告（灭服、占服、打团、爆装备等 PVP 玩法术语）；'
    '强硬情绪但无人身贬损（如「这是你逼我的」）；无恶意的粗话口头禅（如 我去/vãi）。\n'
    '只输出一个 JSON 对象，格式：{{"result": "<译文>", "back": "<回译中文>", '
    '"profanity": <true 或 false>, '
    '"category": "<群体蔑称/个体贬损/羞辱/威胁/性脏话/粗俗/敏感 之一；false 时填 null>", '
    '"reason": "<profanity 为 true 时填「触发词|一句说明」；false 时填 null>"}}。'
    '不要输出任何其他内容。'
)

_SYSTEM_TO_ZH = (
    '你是游戏直播场景的翻译助手。将用户输入的{lang}翻译成中文。\n'
    '要求：\n'
    '1. 准确、通顺的中文，保留原意与说话语气。\n'
    '2. {glossary}'
    '3. **混合输入处理**：逐段判断输入的语言——已是中文的片段（命令、编号、表情等）'
    '保持原样并留在原位置；所有{lang}片段都必须翻译成中文，'
    '绝对不允许{lang}原文整段未译出现在结果中。'
    '**特别注意：【】只是名称的标记符号，若括号内仍是{lang}（如【Bạo Chúa】），必须把内容译成中文并保留括号'
    '（如【霸王龙】）；【】内的功能性标签同样要翻译内容并保留括号（如【Dịch】→【翻译】）；'
    '不得整段照抄、不得丢弃任何【】片段，'
    '仅当括号内已是中文、命令或编号时才原样保留。**'
    '输出必须包含输入的全部内容，不得丢弃任何片段。\n'
    '4. 判断原文是否包含侮辱/粗俗/敏感用语（profanity），标准（命中任一即 true），并填 category：\n'
    'a) 群体蔑称：以国籍、种族、地域、民族指代并贬损群体，**任何国家/地区均适用**；\n'
    'b) 个体贬损：对个人以废物/傻子/恶魔/狗东西/低能等贬损人格；\n'
    'c) 人格羞辱：要求或描述对方做屈辱行为（跪、舔鞋、去死、没脸活等）；\n'
    'd) 人身威胁：宣告伤害对方人身（打死你、击杀家人等）；\n'
    'e) 性脏话：性器官脏字或性侮辱（địt mẹ/lồn/cặc/fuck/操/玩你媳妇 等）；\n'
    'f) 粗俗：粗话口头禅、非性的脏字（đéo/屁/vãi/混蛋/滚 等）；\n'
    'g) 政治、色情等直播间敏感内容。\n'
    '明确排除（必须判 false）：游戏宣战/战术宣告（灭服、占服、打团等 PVP 玩法术语）；'
    '强硬情绪但无人身贬损；无恶意的粗话口头禅。\n'
    '5. 把你的中文译文回译成{lang}（供发送者核对是否走样）。\n'
    '只输出一个 JSON 对象，格式：{{"result": "<中文译文>", "back": "<回译为lang>", '
    '"profanity": <true 或 false>, '
    '"category": "<群体蔑称/个体贬损/羞辱/威胁/性脏话/粗俗/敏感 之一；false 时填 null>", '
    '"reason": "<profanity 为 true 时填「触发词|一句说明」；false 时填 null>"}}。'
    '不要输出任何其他内容。'
)


def build_prompt(text, target_lang, tone, tones=None, to_zh=False):
    """返回 (system_prompt, 命中术语列表)。"""
    lang = LANGS.get(target_lang)
    if to_zh:
        if not lang:
            return None
        col = 'vn' if target_lang == 'vi' else ('en' if target_lang == 'en' else None)
        hits = glossary.match_terms_by_col(col, text) if col else []
        note = glossary.glossary_note_to_zh(target_lang, hits)
        g = note if note else '普通词汇按常用译法即可。\n'
        return _SYSTEM_TO_ZH.format(lang=lang, glossary=g), hits
    tones = tones or get_tones()
    tone_info = tones.get(tone)
    if not lang or not tone_info:
        return None
    hits = glossary.match_terms(text)
    note = glossary.glossary_note(target_lang, hits)
    g = note if note else '普通词汇按常用译法即可。\n'
    return _SYSTEM_TMPL.format(lang=lang, tone_desc=tone_info['desc'], glossary=g), hits


def _term_pairs(hits, target_lang, to_zh):
    """命中术语的展示对 [{src, dst}]，按翻译方向生成；src 优先显示实际命中的名称（含别名）。"""
    pairs = []
    for t in hits:
        matched = t.get('matched') or t['zh']
        if to_zh:
            col = 'vn' if target_lang == 'vi' else 'en'
            if t.get(col) and t.get('zh'):
                pairs.append({'src': matched, 'dst': t['zh']})
        else:
            dst = t.get('vn') if (target_lang == 'vi' and t.get('vn')) else t.get('en')
            if dst:
                pairs.append({'src': matched, 'dst': dst})
    return pairs


def _deepseek_conf():
    """解析当前 DeepSeek 渠道：settings 表选的档案（config.DEEPSEEK_PROFILES）优先，
    回退 config.local.py 的 DEEPSEEK_* 单渠道配置。返回 (base_url, api_key, model, extra)。"""
    try:
        prof = models.get_setting('deepseek_profile')
        profiles = getattr(config, 'DEEPSEEK_PROFILES', None)
        if prof and profiles and prof in profiles:
            p = profiles[prof]
            return (p.get('base_url') or config.DEEPSEEK_BASE_URL,
                    p.get('api_key') or config.DEEPSEEK_API_KEY,
                    p.get('model') or 'deepseek-chat',
                    p.get('extra') or {})
    except Exception:
        pass
    return (config.DEEPSEEK_BASE_URL, config.DEEPSEEK_API_KEY, config.DEEPSEEK_MODEL,
            getattr(config, 'DEEPSEEK_EXTRA_PARAMS', {}))


def translate(text, target_lang, tone, timeout=30, tones=None, to_zh=False,
              soften=False, soften_extra='', extra='', uid=None):
    """调用 DeepSeek，返回 (result_dict, error)。tones 可传个人预设；to_zh=外语译中文。
    extra=附加系统指令（如漏译重试点名）。"""
    built = build_prompt(text, target_lang, tone, tones, to_zh=to_zh)
    if built is None:
        return None, '不支持的目标语言或语气'
    system, hits = built
    base_url, api_key, model, ds_extra = _deepseek_conf()
    if not api_key:
        return None, '服务器未配置 DeepSeek API Key'
    if extra:
        system += '\n' + extra + '\n'
    if soften:
        system += ('\n软化要求（外科手术式，勿整句重写）：译文中如出现粗鲁或敏感词语，'
                   '只把这些词替换为更委婉、意思相近的说法（例如 ngu→chưa quen、'
                   'phế vật→chơi chưa tốt、đồ ngu→bạn mới chơi）；'
                   '句子其余部分（事实、语气、情绪、其他用词）保持原样，'
                   '不要添加安慰或缓和语句，不要改变句子原意。' + soften_extra + '\n')

    # 输出预算随输入长度放大：译文+回译，避免长文本时译文被截短
    max_tokens = min(4096, max(1500, int(len(text) * 4) + 800))

    body = json.dumps({
        'model': model,
        'messages': [
            {'role': 'system', 'content': system},
            {'role': 'user', 'content': text},
        ],
        'temperature': 0.4,
        'max_tokens': max_tokens,
        'response_format': {'type': 'json_object'},
        **ds_extra,
    }).encode()

    req = urllib.request.Request(
        f'{base_url.rstrip("/")}/chat/completions',
        data=body,
        headers={
            'Content-Type': 'application/json',
            'Authorization': f'Bearer {api_key}',
        },
        method='POST')
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_SSL_CTX) as resp:
            data = json.loads(resp.read().decode())
        content = data['choices'][0]['message']['content'].strip()
        if not content:
            return None, '模型返回空内容'
        result = parse_result(content)
        result['terms'] = _term_pairs(hits or [], target_lang, to_zh)
        if uid is not None:
            models.bump_engine_usage(uid, 'deepseek')
        return result, None
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors='replace')[:300]
        return None, f'DeepSeek 接口错误 {e.code}: {detail}'
    except Exception as e:
        return None, f'翻译请求失败: {e}'


def _post_chat(messages, timeout=30, response_format=None, max_tokens=1500):
    """DeepSeek chat 通用调用，返回 (content, error)。"""
    base_url, api_key, model, ds_extra = _deepseek_conf()
    if not api_key:
        return None, '服务器未配置 DeepSeek API Key'
    payload = {
        'model': model,
        'messages': messages,
        'temperature': 0.4,
        'max_tokens': max_tokens,
    }
    payload.update(ds_extra)
    if response_format:
        payload['response_format'] = response_format
    req = urllib.request.Request(
        f'{base_url.rstrip("/")}/chat/completions',
        data=json.dumps(payload).encode(),
        headers={
            'Content-Type': 'application/json',
            'Authorization': f'Bearer {api_key}',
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
        return None, f'请求失败: {e}'


def ai_tone_desc(keyword, uid=None):
    """根据语气名称自动生成预设描述（管理员确认后保存）。"""
    system = (
        '你在为游戏直播翻译工具编写「语气预设」的描述。'
        '该描述会作为系统提示词的一部分，指导翻译模型以指定语气把中文翻译成'
        '越南语、印尼语、泰语、葡萄牙语、西班牙语或马来西亚语。\n'
        '要求：1-2 句话，说明这种语气对玩家说话时的口吻、用词特点和适用场景，'
        '可点明常见语气词风格（如句尾词、称呼方式）。只输出描述本身，不要解释。'
    )
    content, error = _post_chat(
        [{'role': 'system', 'content': system},
         {'role': 'user', 'content': f'语气名称：{keyword}'}],
        max_tokens=200)
    if error:
        return None, error
    if len(content) > 200:
        content = content[:200]
    if uid is not None:
        models.bump_engine_usage(uid, 'deepseek')
    return content, None


def qwen_translate(text, target_lang, tone, tones=None, to_zh=False, timeout=45,
                   soften=False, soften_extra='', uid=None):
    """千问 MT 引擎：不支持 system 角色（合并进 user）；JSON 不合规时降级为裸译文。"""
    built = build_prompt(text, target_lang, tone, tones, to_zh=to_zh)
    if built is None:
        return None, '不支持的目标语言或语气'
    system, hits = built
    if soften:
        system += ('\n软化要求（外科手术式，勿整句重写）：译文中如出现粗鲁或敏感词语，'
                   '只把这些词替换为更委婉、意思相近的说法（例如 ngu→chưa quen、'
                   'phế vật→chơi chưa tốt、đồ ngu→bạn mới chơi）；'
                   '句子其余部分（事实、语气、情绪、其他用词）保持原样，'
                   '不要添加安慰或缓和语句，不要改变句子原意。' + soften_extra + '\n')
    max_tokens = min(4096, max(1500, int(len(text) * 4) + 800))
    content, error = _post_qwen(
        [{'role': 'user', 'content': system + '\n\n用户输入：\n' + text}],
        timeout=timeout, response_format={'type': 'json_object'},
        max_tokens=max_tokens)
    if error:
        return None, error
    if content.strip().startswith('{'):
        result = parse_result(content)
    else:  # 未按 JSON 返回：降级为裸译文
        result = {'result': content.strip().strip('"'), 'back': '',
                  'profanity': False, 'raw': True}
    result['terms'] = _term_pairs(hits or [], target_lang, to_zh)
    if uid is not None:
        models.bump_engine_usage(uid, 'qwen')
    return result, None


def _post_qwen(messages, timeout=45, response_format=None, max_tokens=1500):
    """千问 chat 通用调用（OpenAI 兼容端点），返回 (content, error)。"""
    if not config.QWEN_API_KEY:
        return None, '服务器未配置 Qwen API Key'
    payload = {
        'model': config.QWEN_MODEL,
        'messages': messages,
        'temperature': 0.4,
        'max_tokens': max_tokens,
    }
    if response_format:
        payload['response_format'] = response_format
    req = urllib.request.Request(
        f'{config.QWEN_BASE_URL.rstrip("/")}/chat/completions',
        data=json.dumps(payload).encode(),
        headers={
            'Content-Type': 'application/json',
            'Authorization': f'Bearer {config.QWEN_API_KEY}',
        },
        method='POST')
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_SSL_CTX) as resp:
            data = json.loads(resp.read().decode())
        content = data['choices'][0]['message']['content'].strip()
        if not content:
            return None, '千问返回空内容'
        return content, None
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors='replace')[:300]
        return None, f'千问接口错误 {e.code}: {detail}'
    except Exception as e:
        return None, f'千问请求失败: {e}'


_POLISH_TMPL = (
    '你是游戏直播场景的翻译润色专家。用户会给出「原始输入」和「第一版{lang}译文」，'
    '请输出一个更地道自然的润色版本。\n'
    '要求：\n'
    '1. 语气{tone_desc}，符合{lang}直播口播/弹幕的口语习惯，不生硬。\n'
    '2. {glossary}'
    '3. 保持原意完整，不删减、不添加内容；第一版译文中已是{lang}的内容'
    '（命令、前缀、名称、编号等）原样保留在原有位置；'
    '开场称呼与人称代词（如 anh/chị/em/cậu/mày/tớ 等）与第一版保持一致，不得更换。\n'
    '4. 把你的润色版逐句回译成中文（回译要忠实于你的润色版）。\n'
    '只输出一个 JSON 对象，格式：{{"result": "<润色译文>", "back": "<回译中文>"}}。'
    '不要输出任何其他内容。'
)

_POLISH_TO_ZH = (
    '你是游戏直播场景的翻译润色专家。用户会给出「原始输入」和「第一版中文译文」，'
    '请输出一个更准确通顺的中文润色版本。\n'
    '要求：\n'
    '1. 保留原意与说话语气，符合中文直播沟通习惯。\n'
    '2. {glossary}'
    '3. 第一版译文中已是中文的内容（命令、前缀、名称、编号等）原样保留在原有位置；'
    '称呼与人称措辞与第一版保持一致。\n'
    '4. 把你的润色版回译成{lang}（回译要忠实于你的润色版）。\n'
    '只输出一个 JSON 对象，格式：{{"result": "<润色中文>", "back": "<回译为lang>"}}。'
    '不要输出任何其他内容。'
)


def polish_translate(text, first, target_lang, tone, tones=None, to_zh=False,
                     engine='deepseek', timeout=30, uid=None):
    """二次润色（双语模式）：输入原文+第一版译文，用指定引擎输出更地道版本。"""
    lang = LANGS.get(target_lang)
    if not lang:
        return None, '不支持的目标语言'
    if to_zh:
        col = 'vn' if target_lang == 'vi' else ('en' if target_lang == 'en' else None)
        hits = glossary.match_terms_by_col(col, text) if col else []
        note = glossary.glossary_note_to_zh(target_lang, hits)
        g = note if note else '普通词汇按常用译法即可。\n'
        system = _POLISH_TO_ZH.format(lang=lang, glossary=g)
    else:
        tones = tones or get_tones()
        tone_info = tones.get(tone)
        if not tone_info:
            return None, '不支持的语气'
        hits = glossary.match_terms(text)
        note = glossary.glossary_note(target_lang, hits)
        g = note if note else '普通词汇按常用译法即可。\n'
        system = _POLISH_TMPL.format(lang=lang, tone_desc=tone_info['desc'], glossary=g)
    if engine == 'qwen':
        if not config.QWEN_API_KEY:
            return None, '服务器未配置 Qwen API Key'
        max_tokens = min(4096, max(1500, int((len(text) + len(first)) * 3) + 800))
        content, error = _post_qwen(
            [{'role': 'user', 'content': system +
              f'\n\n原始输入：\n{text}\n\n第一版译文：\n{first}'}],
            timeout=timeout, response_format={'type': 'json_object'},
            max_tokens=max_tokens)
    else:
        if not _deepseek_conf()[1]:
            return None, '服务器未配置 DeepSeek API Key'
        max_tokens = min(4096, max(1500, int((len(text) + len(first)) * 3) + 800))
        content, error = _post_chat(
            [{'role': 'system', 'content': system},
             {'role': 'user', 'content': f'原始输入：\n{text}\n\n第一版译文：\n{first}'}],
            timeout=timeout, response_format={'type': 'json_object'},
            max_tokens=max_tokens)
    if error:
        return None, error
    text = content.strip()
    if text.startswith('```'):
        text = text.strip('`')
        if text.startswith('json'):
            text = text[4:]
    try:
        obj = json.loads(text)
        result = (obj.get('result') or '').strip()
        if result:
            if uid is not None:
                models.bump_engine_usage(uid, engine)
            return {'result': result,
                    'back': (obj.get('back') or '').strip(),
                    'profanity': False,
                    'terms': _term_pairs(hits or [], target_lang, to_zh)}, None
    except ValueError:
        pass
    return None, '润色输出解析失败'


def parse_result(content):
    """解析模型 JSON 输出；失败时降级为纯译文。返回 {result, back, profanity}。"""
    text = content.strip()
    if text.startswith('```'):
        text = text.strip('`')
        if text.startswith('json'):
            text = text[4:]
    try:
        obj = json.loads(text)
        result = (obj.get('result') or '').strip()
        if result:
            return {
                'result': result,
                'back': (obj.get('back') or '').strip(),
                'profanity': bool(obj.get('profanity')),
                'prof_category': (obj.get('category') or '').strip() or None,
                'reason': (obj.get('reason') or '').strip() or None,
            }
    except ValueError:
        pass
    return {'result': content, 'back': '', 'profanity': False,
            'prof_category': None, 'reason': None}
