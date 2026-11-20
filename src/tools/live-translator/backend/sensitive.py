# -*- coding: utf-8 -*-
"""敏感词检测（确定性词表扫描，直播间后果分级）。

词表来源：用户提供的《敏感词库_最终版.txt》清洗版——LLM 译文为规范拼写，
不存在人为混淆变体，已剔除下划线/点/横杠/leet 拼接形式，按自然形整理。

分级只看一个标准——「这条能不能播」，等级名即动作：
  软化后发（黄）：口头语，不是脏话但翻过去会变味，点软化按钮后即可发
  别发（红）：骂人的话/政治/色情，直播间不能播，必须改写或删除

匹配规则：NFD 去声调 + 小写折叠 + 词边界；带音符单词保音符精确匹配
（buồi≠buổi、đụ≠du）；中文短词两侧须非 CJK，避免 'ngu' 命中 'nguyễn'。
"""
import re
import unicodedata

# 中文：tier → 词（nature 由 tier 推导：口头语=口头禅，慎用=辱骂）
ZH_TIERS = {
    '软化后发': ('我去', '靠', '卧槽', '尼玛', '我勒个去', '奶奶的', '我擦', '我靠'),
    '别发': ('他妈的', '妈的', '妈蛋', '我操', '我日', '日了', '兔崽子', '王八蛋',
            '混蛋', '滚蛋', '滚', '傻逼', '煞笔', '二逼', '操蛋', '草泥马', '垃圾'),
}

# 越南语：口头缩写=粗话（软化后发），直接辱骂=脏话（别发）
VI_TIERS = {
    '软化后发': ('vcl', 'vkl', 'vkc', 'clgt', 'clm', 'vl', 'đm', 'đmm', 'cmm', 'đcm', 'đcmm', 'dcm'),
    '别发': ('địt', 'lồn', 'cặc', 'đéo', 'cứt', 'đĩ', 'điên', 'khốn', 'ngu', 'buồi', 'dái', 'đụ',
             'bố mày', 'mẹ mày', 'địt mẹ', 'con cặc', 'con đĩ', 'thằng ngu', 'thằng điên',
             'con điên', 'đồ khốn', 'khốn nạn', 'đồ chó', 'thằng chó', 'con chó', 'súc vật',
             'vô dụng', 'vãi lồn', 'vãi cả lồn', 'cái lồn', 'cái đéo', 'vậy cl',
             'óc chó', 'chó đẻ',
             'fuck', 'shit', 'bitch', 'cunt', 'slut', 'damn', 'dick'),
}

# 色情暴力：平台审核直接打击 → 严禁
SEXUAL_TIER, SEXUAL_NATURE = '别发', '敏感词'
VI_SEXUAL = (
    'hiếp dâm', 'gái gọi', 'gái đi đêm', 'thủ dâm', 'sex', 'rape', 'penis',
)

# 政治敏感：越南直播语境最高危（封禁+法律风险）→ 严禁
POLITICAL_TIER, POLITICAL_NATURE = '别发', '敏感词'
VI_POLITICAL = (
    'Nguyễn Phú Trọng', 'Võ Văn Thưởng', 'Phạm Minh Chính', 'Vương Đình Huệ',
    'Trương Thị Mai', 'Trần Cẩm Tú', 'Phan Văn Giang', 'Tô Lâm', 'Nguyễn Văn Nên',
    'Đinh Tiến Dũng', 'Phan Đình Trạc', 'Trần Thanh Mẫn', 'Nguyễn Xuân Thắng',
    'Lương Cường', 'Nguyễn Hòa Bình', 'Trần Tuấn Anh', 'Nguyễn Xuân Phúc',
    'Nguyễn Thị Bình', 'Trần Đại Quang', 'Chu Ngọc Anh', 'Đào Ngọc Dũng',
    'Nguyễn Văn Linh', 'Đảng Cộng Sản', 'Trường Sa', 'Hoàng Sa',
    'Hồ Chủ Tịch', 'Hà Huy Tập', 'Nguyễn Văn Cừ', 'Hồ Chí Minh', 'Lê Duẩn',
    'Lê Hồng Phong', 'Trường Chinh', 'Lê Khả Phiêu', 'Võ Nguyên Giáp',
    'Tòng Thị Phóng', 'Trần Phú', 'Nguyễn Sinh Hùng', 'Đỗ Mười',
    'Nguyễn Chí Dũng', 'Nguyễn Mạnh Hùng', 'Nguyễn Ngọc Thiện', 'Nguyễn Thanh Long',
    'Nguyễn Thiện Nhân', 'Nguyễn Thị Hồng', 'Nguyễn Thị Kim Ngân', 'Nguyễn Tấn Dũng',
    'Nguyễn Văn Bình', 'Nguyễn Văn Thể', 'Ngô Xuân Lịch', 'Nông Đức Mạnh',
    'Phùng Xuân Nhạ', 'Phạm Bình Minh', 'Phạm Hồng Hà', 'Trương Hòa Bình',
    'Trần Hồng Hà', 'Trịnh Đình Dũng', 'Võ Văn Thưởng', 'Vũ Đức Đam',
    'Đinh Thế Huynh', 'Đặng Thị Ngọc Thịnh', 'Đỗ Văn Chiến',
    'Bác Hồ', 'Việt Cộng', 'Việt Nam Cộng Hòa', 'tổng bí thư',
)

TIER_RANK = {'软化后发': 1, '别发': 2}

_CJK = re.compile(r'[一-鿿]')


def _fold(s):
    """NFD 去声调 + 小写。"""
    return ''.join(c for c in unicodedata.normalize('NFD', s)
                   if unicodedata.category(c) != 'Mn').lower()


def _norm(s):
    """折叠 + 空白归一，供短语匹配。"""
    return re.sub(r'\s+', ' ', _fold(s)).strip()


def _has_diacritic(word):
    return any(unicodedata.category(c) == 'Mn'
               for c in unicodedata.normalize('NFD', word))


def _build():
    """表项：(word, needle, tier, nature, lang, mode, strict)。"""
    table = []
    for tier, words in ZH_TIERS.items():
        nature = '粗话' if tier == '软化后发' else '脏话'
        for word in words:
            strict = len(_norm(word)) <= 2   # 短词需词边界防误报
            table.append((word, _norm(word), tier, nature, 'zh', 'fold', strict))
    for tier, words in VI_TIERS.items():
        nature = '粗话' if tier == '软化后发' else '脏话'
        for word in words:
            if ' ' in word:
                table.append((word, _norm(word), tier, nature, 'vi', 'fold', False))
            elif _has_diacritic(word):
                # 带音符单词：音符区分语义（buồi≠buổi、đụ≠du），必须保音符精确匹配
                table.append((word, word, tier, nature, 'vi', 'exact', False))
            else:
                table.append((word, _norm(word), tier, nature, 'vi', 'fold', False))
    for word in VI_SEXUAL:
        table.append((word, _norm(word), SEXUAL_TIER, SEXUAL_NATURE, 'vi', 'fold', False))
    for word in VI_POLITICAL:
        table.append((word, _norm(word), POLITICAL_TIER, POLITICAL_NATURE, 'vi', 'fold', False))
    return table


_TABLE = _build()


def scan(text, loose_zh=False):
    """扫描文本，返回命中列表 [{'word', 'hit', 'tier', 'nature'}]，长词优先、重叠抑制。

    loose_zh=True（预设名场景）：中文词不做边界限制，名称常为连续汉字。
    """
    if not text:
        return []
    folded = _fold(text)
    spaced = re.sub(r'\s+', ' ', folded)
    raw_hits = []   # (pos, length, word, hit, tier, nature)
    for word, needle, tier, nature, lang, mode, strict in _TABLE:
        if mode == 'exact':
            for m in re.finditer(re.escape(word), text, re.IGNORECASE):
                i, nl = m.start(), len(word)
                prev = text[i - 1] if i > 0 else ''
                nxt = text[i + nl] if i + nl < len(text) else ''
                if (prev and prev.isalpha()) or (nxt and nxt.isalpha()):
                    continue
                # 换算到折叠串坐标，供重叠抑制统一比较
                raw_hits.append((len(_fold(text[:i])), len(_fold(word)), word, word, tier, nature))
            continue
        nl = len(needle)
        start = 0
        while True:
            i = spaced.find(needle, start)
            if i < 0:
                break
            start = i + 1
            prev = spaced[i - 1] if i > 0 else ''
            nxt = spaced[i + nl] if i + nl < len(spaced) else ''
            if lang == 'zh':
                if strict and not loose_zh and \
                        (_CJK.match(prev or ' ') or _CJK.match(nxt or ' ')):
                    continue
            else:
                if (prev and ('a' <= prev <= 'z')) or (nxt and ('a' <= nxt <= 'z')):
                    continue
            raw_hits.append((i, nl, word, needle, tier, nature))
    # 长词优先，抑制被包含的重叠命中
    raw_hits.sort(key=lambda h: -h[1])
    kept, spans = [], []
    for pos, ln, word, hit, tier, nature in raw_hits:
        if any(not (pos + ln <= s or pos >= s + l) for s, l in spans):
            continue
        spans.append((pos, ln))
        kept.append({'word': word, 'hit': hit, 'tier': tier, 'nature': nature})
    return kept


def scan_pair(source_text, result_text):
    """同时扫描原文与译文，标注 where 字段（source/result）。"""
    out = []
    for m in scan(source_text):
        out.append(dict(m, where='source'))
    for m in scan(result_text):
        out.append(dict(m, where='result'))
    return out
