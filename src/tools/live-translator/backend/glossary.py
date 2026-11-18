# -*- coding: utf-8 -*-
"""游戏术语表：共享客户端封装（含别名匹配）。

数据事实源：
- 官方列 ← 002-02-翻译 本地 md（单向同步）
- 别名 ← 阿里云 glossary-api 管理页（同步永不覆盖）
- 多项目统一引用 [引用:002-内容/002-02-翻译/tools/glossary_client.py]

本文件随 004-16 部署，glossary_client.py 为其同目录副本（源头在 002-02-翻译/tools）。
"""
import os
import sys

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

try:
    import glossary_client as _client
except ImportError:  # 极端情况：客户端文件缺失，术语功能降级为空
    _client = None


def _c():
    return _client


def match_terms(text, limit=30):
    """中文正向匹配（含别名）。返回 [{zh,en,vn,aliases,matched}]。"""
    if not _c():
        return []
    return _client.match_terms(text, limit)


def match_terms_by_col(col, text, limit=30):
    """外语反向匹配（col='vn'/'en'，含别名）。"""
    if not _c():
        return []
    return _client.match_terms_by_col(col, text, limit)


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
    lines = [f"- {t.get(col) or t['zh']} = {t['zh']}" for t in hits if t['zh']]
    if not lines:
        return ''
    return ('必须严格遵守以下游戏术语对照（原文 = 中文），不得自行改写：\n'
            + '\n'.join(lines) + '\n')
