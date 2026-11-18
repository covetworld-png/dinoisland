# -*- coding: utf-8 -*-
"""游戏术语表：恐龙岛权威术语 md → 运行时术语列表。

- 权威源：projects/002-内容/002-02-翻译/docs/terminology-glossary.md
  [引用:002-内容/002-02-翻译/docs/terminology-glossary.md]，运行时解析，按文件 mtime 缓存
- 服务器部署（无权威 md）回退到 backend/glossary_cache.json —— 快照由 md 可用时
  自动刷新；权威表更新后需本地触发一次加载再重新部署
- 越南语目标：使用 zh→vn 对照；其他语言：使用 zh→en（英文官方名）对照
"""
import json
import os
import re
import unicodedata

_MD_SOURCE = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    '..', '..', '..', '002-内容', '002-02-翻译', 'docs', 'terminology-glossary.md'))
_CACHE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'glossary_cache.json')

_terms = []
_mtime = 0


def _parse(md_text):
    """解析所有含 中文/越南语 表头的 md 表格行，抽取 zh/en/vn 三列。

    中文列的 "/" 分隔视为别名（如 "巨人牛龙 / 远古牛龙"），每条别名独立成项。
    """
    terms = []
    for line in md_text.splitlines():
        s = line.strip()
        if not (s.startswith('|') and s.endswith('|')):
            continue
        cols = [c.strip() for c in s.strip('|').split('|')]
        if len(cols) < 3 or cols[0] in ('中文', ':---') or set(cols[0]) <= set('-: '):
            continue
        zh_raw, en, vn = cols[0], cols[1] if len(cols) > 1 else '', cols[2] if len(cols) > 2 else ''
        if not zh_raw or zh_raw.startswith(':-'):
            continue
        # 排除形态后缀规则表（zh/en 以 _ 开头）与未定术语（vn 为 -）
        if zh_raw.startswith('_') or en.startswith('_'):
            continue
        if vn == '-':
            vn = ''
        for alias in re.split(r'[/／]', zh_raw):
            alias = alias.strip()
            if alias and alias != '-':
                terms.append({'zh': alias, 'en': en, 'vn': vn})
    # 按 (zh,en,vn) 去重
    seen, dedup = set(), []
    for t in terms:
        key = (t['zh'], t['en'], t['vn'])
        if key not in seen:
            seen.add(key)
            dedup.append(t)
    return dedup


def _load():
    global _terms, _mtime
    try:
        mtime = os.path.getmtime(_MD_SOURCE)
    except OSError:
        mtime = 0
    if mtime and mtime != _mtime:
        with open(_MD_SOURCE, encoding='utf-8') as f:
            _terms = _parse(f.read())
        _mtime = mtime
        try:
            with open(_CACHE, 'w', encoding='utf-8') as f:
                json.dump({'terms': _terms}, f, ensure_ascii=False)
        except OSError:
            pass
        return
    if not _terms and os.path.exists(_CACHE):
        try:
            with open(_CACHE, encoding='utf-8') as f:
                _terms = json.load(f).get('terms', [])
        except (OSError, ValueError):
            _terms = []


def _fold(s):
    """小写 + 去变音符号（越南语玩家常省略声调）。"""
    return ''.join(c for c in unicodedata.normalize('NFD', s)
                   if unicodedata.category(c) != 'Mn').casefold()


def match_terms(text, limit=30):
    """返回输入文本中命中的术语列表 [{zh,en,vn}]，按术语长度降序（长词优先）。

    同一中文词在表中多次出现时只保留首次出现（权威表主表在前）。
    匹配大小写不敏感、变音符号不敏感（越南语/英语术语常有变体）。
    """
    _load()
    text_f = _fold(text)
    seen_zh, hits = set(), []
    for t in sorted(_terms, key=lambda x: -len(x['zh'])):
        if t['zh'] in seen_zh or not t['zh'] or _fold(t['zh']) not in text_f:
            continue
        seen_zh.add(t['zh'])
        hits.append(t)
        if len(hits) >= limit:
            break
    return hits


def match_terms_by_col(col, text, limit=30):
    """按指定列（'vn'/'en'）反向匹配：输入为外语时的术语命中。

    大小写不敏感、变音符号不敏感。
    """
    _load()
    text_f = _fold(text)
    seen, hits = set(), []
    for t in sorted(_terms, key=lambda x: -len(x[col] or '')):
        val = t.get(col) or ''
        if not val or val in seen or _fold(val) not in text_f:
            continue
        seen.add(val)
        hits.append(t)
        if len(hits) >= limit:
            break
    return hits


def glossary_note(target_lang, hits):
    """按目标语言拼装术语提示词片段；无命中返回空串。"""
    if not hits:
        return ''
    if target_lang == 'vi':
        lines = [f"- {t['zh']} = {t['vn']}" for t in hits if t['vn']]
        return ('必须严格遵守以下游戏术语对照（中文 = 越南语），不得自行改写或翻译：\n'
                + '\n'.join(lines) + '\n')
    lines = [f"- {t['zh']}（官方英文名：{t['en'] or t['zh']}）" for t in hits if t['en']]
    if not lines:
        return ''
    return ('以下游戏术语以英文官方名为准，翻译时按游戏官方叫法准确表达，不得随意改写：\n'
            + '\n'.join(lines) + '\n')


def glossary_note_to_zh(source_lang, hits):
    """外→中反向翻译的术语注入：vi 源匹配 vn 列，en 源匹配 en 列。"""
    if not hits:
        return ''
    col = 'vn' if source_lang == 'vi' else ('en' if source_lang == 'en' else None)
    if not col:
        return ''
    lines = [f"- {t[col]} = {t['zh']}" for t in hits if t.get(col) and t['zh']]
    if not lines:
        return ''
    return ('必须严格遵守以下游戏术语对照（原文 = 中文），不得自行改写：\n'
            + '\n'.join(lines) + '\n')
