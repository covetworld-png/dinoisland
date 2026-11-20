# -*- coding: utf-8 -*-
"""敏感词检测（确定性词表扫描）。

词表来源：用户提供的《敏感词库_最终版.txt》清洗版——LLM 译文为规范拼写，
不存在人为混淆变体，已剔除下划线/点/横杠/leet 拼接形式，按自然形整理。
匹配规则：NFD 去声调 + 小写折叠 + 词边界（越南语/英文两侧非拉丁字母，
中文两侧非 CJK），避免 'ngu' 命中 'nguyễn' 这类子串误报。
"""
import re
import unicodedata

# 中文口头禅/粗话源词：原文命中即提示「译文可能被加重成脏话」
ZH_PROFANITY = (
    '他妈的', '妈的', '妈蛋', '卧槽', '我操', '我靠', '我日', '我擦', '日了',
    '奶奶的', '尼玛', '兔崽子', '王八蛋', '混蛋', '滚蛋', '傻逼', '煞笔', '二逼',
    '操蛋', '我去', '我勒个去', '草泥马', '垃圾',
)

# 越南语脏话/辱骂：单词、玩家自然缩写、自然多词形
VI_PROFANITY = (
    'địt', 'lồn', 'cặc', 'đéo', 'đm', 'đmm', 'cmm', 'đcm', 'đcmm', 'dcm',
    'vcl', 'vkl', 'vkc', 'clgt', 'clm', 'vl',
    'cứt', 'đĩ', 'điên', 'khốn', 'ngu', 'buồi', 'dái', 'đụ',
    'bố mày', 'mẹ mày', 'địt mẹ', 'con cặc', 'con đĩ', 'thằng ngu', 'thằng điên',
    'con điên', 'đồ khốn', 'khốn nạn', 'đồ chó', 'thằng chó', 'con chó', 'súc vật',
    'vô dụng', 'vãi lồn', 'vãi cả lồn', 'cái lồn', 'cái đéo', 'vậy cl',
    'óc chó', 'chó đẻ',
    'fuck', 'shit', 'bitch', 'cunt', 'slut', 'damn', 'dick',
)

# 色情相关
VI_SEXUAL = (
    'hiếp dâm', 'gái gọi', 'gái đi đêm', 'thủ dâm', 'sex', 'rape', 'penis',
)

# 政治敏感：越南语领导人/政权/主权专名（折叠匹配覆盖大小写与声调变体）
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

_CJK = re.compile(r'[一-鿿]')


def _fold(s):
    """NFD 去声调 + 小写。"""
    return ''.join(c for c in unicodedata.normalize('NFD', s)
                   if unicodedata.category(c) != 'Mn').lower()


def _norm(s):
    """折叠 + 空白归一，供短语匹配。"""
    return re.sub(r'\s+', ' ', _fold(s)).strip()


def _build():
    table = []
    for word in ZH_PROFANITY:
        # 短词（≤2字）需词边界防误报；长词允许句中直连
        strict = len(_norm(word)) <= 2
        table.append((word, _norm(word), '中文口头禅', 'zh', 'fold', strict))
    for word in VI_PROFANITY:
        if ' ' in word:
            table.append((word, _norm(word), '脏话粗俗', 'vi', 'fold', False))
        elif any(unicodedata.category(c) == 'Mn'
                 for c in unicodedata.normalize('NFD', word)):
            # 带音符单词：音符区分语义（buồi≠buổi、đụ≠du），必须保音符精确匹配
            table.append((word, word, '脏话粗俗', 'vi', 'exact', False))
        else:
            table.append((word, _norm(word), '脏话粗俗', 'vi', 'fold', False))
    for word in VI_SEXUAL:
        table.append((word, _norm(word), '色情敏感', 'vi', 'fold', False))
    for word in VI_POLITICAL:
        table.append((word, _norm(word), '政治敏感', 'vi', 'fold', False))
    return table


_TABLE = _build()


def scan(text, loose_zh=False):
    """扫描文本，返回命中列表 [{'word', 'hit', 'category'}]，长词优先、重叠抑制。

    fold 模式：去声调折叠匹配（短语/缩写/专名/中文）；exact 模式：保音符大小写不敏感。
    词边界：vi/英文两侧须非拉丁字母；中文短词两侧须非 CJK。
    loose_zh=True（预设名场景）：中文词不做边界限制，名称常为连续汉字。
    """
    if not text:
        return []
    folded = _fold(text)
    spaced = re.sub(r'\s+', ' ', folded)
    raw_hits = []   # (pos, length, word, hit, category)
    for word, needle, category, lang, mode, strict in _TABLE:
        if mode == 'exact':
            for m in re.finditer(re.escape(word), text, re.IGNORECASE):
                i, nl = m.start(), len(word)
                prev = text[i - 1] if i > 0 else ''
                nxt = text[i + nl] if i + nl < len(text) else ''
                if (prev and prev.isalpha()) or (nxt and nxt.isalpha()):
                    continue
                # 换算到折叠串坐标，供重叠抑制统一比较
                pos_s = len(_fold(text[:i]))
                nl_s = len(_fold(word))
                raw_hits.append((pos_s, nl_s, word, word, category))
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
            raw_hits.append((i, nl, word, needle, category))
    # 长词优先，抑制被包含的重叠命中（如 địt mẹ 命中后不再报 mẹ mày 的子串）
    raw_hits.sort(key=lambda h: -h[1])
    kept, spans = [], []
    for pos, ln, word, hit, category in raw_hits:
        if any(not (pos + ln <= s or pos >= s + l) for s, l in spans):
            continue
        spans.append((pos, ln))
        kept.append({'word': word, 'hit': hit, 'category': category})
    return kept


def scan_pair(source_text, result_text):
    """同时扫描原文与译文，标注 where 字段（source/result）。"""
    out = []
    for m in scan(source_text):
        out.append(dict(m, where='source'))
    for m in scan(result_text):
        out.append(dict(m, where='result'))
    return out
