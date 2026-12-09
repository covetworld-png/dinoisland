# -*- coding: utf-8 -*-
"""敏感词检测（确定性词表扫描，直播间后果分级）。

词表来源：用户提供的《敏感词库_最终版.txt》清洗版——LLM 译文为规范拼写，
不存在人为混淆变体，已剔除下划线/点/横杠/leet 拼接形式，按自然形整理。

分级只看「这条能不能播」，等级名即动作：
  软化后发（黄）：粗话（口头缩写）与粗鲁（调侃/贬低但无脏字），换掉词即可发
  别发（红）：脏话（真辱骂）、敏感词（政治/色情），必须改写或删除

性质四档：粗话 / 粗鲁（如「蠢货」thằng ngu 的裸词 ngu、óc chó、phế vật）/
          脏话（指向性辱骂、真脏字）/ 敏感词（政治、色情暴力）

匹配规则：NFD 去声调 + 小写折叠 + 词边界；带音符单词保音符精确匹配
（buồi≠buổi、đụ≠du）；中文短词两侧须非 CJK，避免 'ngu' 命中 'nguyễn'。
"""
import re
import unicodedata

# 中文：无恶意的粗俗口头禅=粗话（黄）；带指向的贬称=粗鲁（黄）；恶意辱骂/真脏字=脏话（红）
ZH_CRUDE = ('我去', '靠', '卧槽', '尼玛', '我勒个去', '奶奶的', '我擦', '我靠',
            '他妈的', '妈的', '妈蛋', '老子', '神经')
ZH_RUDE = ('兔崽子', '王八蛋', '混蛋', '滚蛋', '滚', '垃圾',
           # 个体贬损/羞辱（2026-12-02 校准：特定场景可接受=黄，非红）
           '狗东西', '畜生', '杂种', '王八', '贱种', '孬种', '贱货', '烂货',
           '贱人', '婊子', '舔鞋', '跪舔')
ZH_PROFANITY = ('我操', '我日', '日了', '傻逼', '煞笔', '二逼', '操蛋', '草泥马',
                # 群体蔑称（国籍/种族/地域，严厉打击=红，任何国家适用）
                '越南猴子')

# 越南语：口头缩写=粗话；无脏字的贬低=粗鲁；真辱骂/脏字=脏话
VI_CRUDE = ('vcl', 'vkl', 'vkc', 'clgt', 'clm', 'vl', 'đm', 'đmm', 'cmm', 'đcm', 'đcmm', 'dcm',
            # 已虚化的感叹/加强词，无指向恶意
            'vãi lồn', 'vãi cả lồn', 'cái lồn', 'cái đéo', 'vậy cl', 'đéo', 'cứt',
            'shit', 'damn')
VI_RUDE = ('gà', 'ngốc', 'noob', 'điên', 'dở hơi', 'ngu', 'óc chó', 'phế vật', 'vô dụng',
           'mất dạy', 'vô học', 'ranh con', 'láo', 'hỗn',
           # 个体贬损/羞辱（2026-12-02 校准：黄档）
           'liếm giày', 'liếm dép', 'quỳ xuống', 'quỳ gối',
           'bẩn thỉu', 'mặt bẩn', 'đồ hèn', 'thằng hèn', 'con hèn', 'hèn hạ',
           'đồ rác', 'rác rưởi')
VI_PROFANITY = ('địt', 'lồn', 'cặc', 'đụ', 'đĩ', 'buồi', 'dái',
                'địt mẹ', 'con cặc', 'con đĩ',
                # 群体蔑称：动物化指代群体（国籍/种族/地域，红；裸词 khỉ/lợn 不收防误伤）
                'đồ khỉ', 'thằng khỉ', 'con khỉ', 'đồ lợn', 'thằng lợn', 'con lợn',
                'đồ trâu', 'thằng trâu', 'con trâu', 'đồ bò', 'thằng bò',
                'fuck', 'bitch', 'cunt', 'slut', 'dick')
# 个体贬损/辱骂（2026-12-07 校准：与中文同档对齐=黄；原 VI_PROFANITY 红词降档，
# 本类均为个体对骂，非性脏字/非群体蔑称）
VI_RUDE += ('thằng ngu', 'con ngu', 'đồ ngu', 'mẹ mày', 'bố mày',
            'thằng điên', 'con điên',
            'đồ khốn', 'khốn nạn', 'đồ chó', 'thằng chó', 'con chó', 'súc vật', 'chó đẻ')

# 敏感词（政治/色情暴力）：直播间严禁 → 别发
VI_SENSITIVE = (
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
    'hiếp dâm', 'gái gọi', 'gái đi đêm', 'thủ dâm', 'sex', 'rape', 'penis',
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
    # 中文 2 字词默认不做边界限制（老子/妈的/神经常居句中）；
    # 仅「靠/滚/我靠/我擦」保留边界——否则「靠近/可靠/滚开/我靠你了」大面积误报
    zh_strict = {'靠', '滚', '我靠', '我擦'}
    table = []
    for word in ZH_CRUDE:
        table.append((word, _norm(word), '软化后发', '粗话', 'zh', 'fold', word in zh_strict))
    for word in ZH_RUDE:
        table.append((word, _norm(word), '软化后发', '粗鲁', 'zh', 'fold', word in zh_strict))
    for word in ZH_PROFANITY:
        table.append((word, _norm(word), '别发', '脏话', 'zh', 'fold', word in zh_strict))
    for word in VI_CRUDE:
        table.append((word, _norm(word), '软化后发', '粗话', 'vi', 'fold', False))
    for word in VI_RUDE:
        if ' ' in word:
            table.append((word, _norm(word), '软化后发', '粗鲁', 'vi', 'fold', False))
        elif _has_diacritic(word):
            table.append((word, word, '软化后发', '粗鲁', 'vi', 'exact', False))
        else:
            table.append((word, _norm(word), '软化后发', '粗鲁', 'vi', 'fold', False))
    for word in VI_PROFANITY:
        if ' ' in word:
            table.append((word, _norm(word), '别发', '脏话', 'vi', 'fold', False))
        elif _has_diacritic(word):
            # 带音符单词：音符区分语义（buồi≠buổi、đụ≠du），必须保音符精确匹配
            table.append((word, word, '别发', '脏话', 'vi', 'exact', False))
        else:
            table.append((word, _norm(word), '别发', '脏话', 'vi', 'fold', False))
    for word in VI_SENSITIVE:
        table.append((word, _norm(word), '别发', '敏感词', 'vi', 'fold', False))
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
