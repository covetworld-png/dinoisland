#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""恐龙岛术语表共享客户端（多项目统一引用）。

数据流：阿里云 glossary-api（唯一在线术语表，含别名）
  → HTTP 拉取（5s 超时）→ 磁盘缓存 10 分钟 → 失败回退缓存 → 再失败回退本地 md 解析

用法（任何项目）：
    sys.path.insert(0, '<dino_pd>/projects/002-内容/002-02-翻译/tools')
    import glossary_client
    terms = glossary_client.get_terms()      # [{zh,en,vn,status,note,aliases,online_only}]

规范：[引用:002-内容/002-02-翻译/tools/glossary_client.py]
"""
import json
import os
import re
import time
import unicodedata
import urllib.request

API_URL = os.environ.get(
    'GLOSSARY_API_URL', 'http://139.196.23.48/glossary/api/terms')
CACHE_PATH = os.path.join(
    os.path.expanduser('~'), '.cache', 'dino_glossary.json')
CACHE_TTL = 600  # 10 分钟

# 本地权威 md（fallback 用；在服务器上不存在时自动跳过）
_LOCAL_MD = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                         '..', 'docs', 'terminology-glossary.md')

_terms = None
_mtime = 0


def _parse_md(path):
    """解析本地权威 md（跳过变更历史章节）。与 sync_glossary.parse_md 同规则。"""
    terms, in_history = [], False
    with open(path, encoding='utf-8') as f:
        lines = f.read().splitlines()
    for line in lines:
        s = line.strip()
        if s.startswith('## '):
            in_history = s.startswith('## 10.') and '变更历史' in s
            continue
        if in_history or not (s.startswith('|') and s.endswith('|')):
            continue
        cols = [c.strip() for c in s.strip('|').split('|')]
        if len(cols) < 3 or cols[0] in ('中文', ':---') or set(cols[0]) <= set('-: '):
            continue
        zh_raw, en, vn = cols[0], cols[1] if len(cols) > 1 else '', cols[2] if len(cols) > 2 else ''
        if not zh_raw or zh_raw.startswith(':-') or zh_raw.startswith('_') or en.startswith('_'):
            continue
        if vn == '-':
            vn = ''
        for alias in re.split(r'[/／]', zh_raw):
            alias = alias.strip()
            if alias and alias != '-':
                terms.append({'zh': alias, 'en': en, 'vn': vn,
                              'status': cols[3] if len(cols) > 3 else '',
                              'note': cols[4] if len(cols) > 4 else '',
                              'aliases': [], 'online_only': False})
    seen, out = set(), []
    for t in terms:
        key = (t['zh'], t['en'], t['vn'])
        if key not in seen:
            seen.add(key)
            out.append(t)
    return out


def _fetch_remote():
    req = urllib.request.Request(API_URL, headers={'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=5) as r:
        data = json.loads(r.read().decode())
    terms = data.get('terms', [])
    try:  # 缓存写失败（如无家目录权限）不影响本次返回
        os.makedirs(os.path.dirname(CACHE_PATH), exist_ok=True)
        with open(CACHE_PATH, 'w', encoding='utf-8') as f:
            json.dump({'fetched_at': time.time(), 'terms': terms}, f, ensure_ascii=False)
    except OSError:
        pass
    return terms


def _load_cache():
    try:
        with open(CACHE_PATH, encoding='utf-8') as f:
            return json.load(f).get('terms', [])
    except (OSError, ValueError):
        return []


def get_terms(force=False):
    """获取全量术语（含别名）。优先在线，逐级回退。force=True 跳过内存缓存。"""
    global _terms, _mtime
    now = time.time()
    if not force and _terms and now - _mtime < 60:
        return _terms
    try:
        _terms = _fetch_remote()
    except Exception:
        cache = _load_cache()
        if cache:
            _terms = cache
        elif os.path.exists(_LOCAL_MD):
            _terms = _parse_md(_LOCAL_MD)
        else:
            _terms = []
    _mtime = now
    return _terms


def fold(s):
    """小写 + 去变音符号（越南语玩家常省略声调）。"""
    return ''.join(c for c in unicodedata.normalize('NFD', s or '')
                   if unicodedata.category(c) != 'Mn').casefold()


def match_terms(text, limit=30):
    """中文正向匹配：命中术语（含别名）。返回 [{zh,en,vn,aliases,matched}]。

    matched = 实际命中的名称（别名命中时为别名本身）。单字术语不参与匹配（防误命中）。
    """
    text_f = fold(text)
    hits = []
    seen_zh = set()
    for t in sorted(get_terms(), key=lambda x: (-len(x['zh']), x['zh'])):
        if t['zh'] in seen_zh or len(t['zh']) < 2:
            continue
        matched = None
        if fold(t['zh']) in text_f:
            matched = t['zh']
        else:
            for a in sorted(t.get('aliases', []), key=len, reverse=True):
                if len(a) >= 2 and fold(a) in text_f:
                    matched = a
                    break
        if matched:
            seen_zh.add(t['zh'])
            hits.append(dict(t, matched=matched))
            if len(hits) >= limit:
                break
    return hits


def match_terms_by_col(col, text, limit=30):
    """外语反向匹配（col='vn'/'en'）：匹配该列及别名对应列值。返回 [{...,matched}]。"""
    text_f = fold(text)
    seen, hits = set(), []
    for t in sorted(get_terms(),
                    key=lambda x: (-len(x.get(col) or ''), -len(x['zh']))):
        val = t.get(col) or ''
        matched = None
        if len(val) >= 2 and fold(val) in text_f:
            matched = val
        if not matched:
            for a in t.get('aliases', []):
                if len(a) >= 2 and fold(a) in text_f:
                    matched = a
                    break
        if matched and matched not in seen:
            seen.add(matched)
            hits.append(dict(t, matched=matched))
            if len(hits) >= limit:
                break
    return hits
