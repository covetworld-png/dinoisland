"""FunASR Paraformer 转写 + ERes2NetV2 滑窗声纹预分组流水线。

- 全程离线：设置 MODELSCOPE_CACHE / HF_HUB_OFFLINE=1，并将模型别名解析为本地目录，
  缓存缺失时直接报错，绝不触发联网下载。
- 初始分组复用 windemb + label_win 思路：2.0s/0.5s 滑窗、低能量过滤、KMeans 聚类、
  ±3s 时序平滑、按窗口重叠加权分配句子，最后按发言时长降序重排匿名编号。
- 输出与现有编辑器兼容的 payload（含逐句 int8 量化 base64 声纹向量）。
"""
from __future__ import annotations

import array
import base64
import importlib.util
import math
import os
import threading
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

try:  # 支持 python server/app.py 与 python -m server.app 两种启动方式
    from .decode_audio import DecodeError, decode_to_wav, read_wav_mono
except ImportError:  # pragma: no cover - 脚本直接运行分支
    from decode_audio import DecodeError, decode_to_wav, read_wav_mono

SAMPLE_RATE = 16000
PIPELINE_VERSION = "0.1.0"

MODEL_ALIASES = {
    "paraformer-zh": "iic/speech_seaco_paraformer_large_asr_nat-zh-cn-16k-common-vocab8404-pytorch",
    "fsmn-vad": "iic/speech_fsmn_vad_zh-cn-16k-common-pytorch",
    "ct-punc": "iic/punc_ct-transformer_cn-en-common-vocab471067-large",
    "cam++": "iic/speech_campplus_sv_zh-cn_16k-common",
}

DEFAULT_MODELS = {
    "asr": "paraformer-zh",
    "vad": "fsmn-vad",
    "punc": "ct-punc",
    "spk": "iic/speech_eres2netv2_sv_zh-cn_16k-common",
}

MODEL_WEIGHT_FILES = {
    "asr": ("model.pt",),
    "vad": ("model.pt",),
    "punc": ("model.pt",),
    "spk": ("pretrained_eres2netv2.ckpt", "model.pt"),
}

DEFAULT_SENSITIVITY = "standard"

SENSITIVITY_PRESETS: dict[str, dict[str, float | int]] = {
    "conservative": {
        "auto_max_k": 8,
        "smooth_radius": 3.0,
        "smooth_passes": 2,
        "short_turn_sec": 1.2,
        "short_turn_margin": 0.12,
        "min_cluster_ratio": 0.03,
    },
    "standard": {
        "auto_max_k": 10,
        "smooth_radius": 2.0,
        "smooth_passes": 1,
        "short_turn_sec": 1.0,
        "short_turn_margin": 0.08,
        "min_cluster_ratio": 0.02,
    },
    "sensitive": {
        "auto_max_k": 12,
        "smooth_radius": 1.0,
        "smooth_passes": 1,
        "short_turn_sec": 0.8,
        "short_turn_margin": 0.04,
        "min_cluster_ratio": 0.01,
    },
}

SENSITIVITY_LABELS = {
    "conservative": "保守",
    "standard": "标准",
    "sensitive": "敏感",
}

LogCallback = Callable[[str], None]
StageCallback = Callable[[str, str], None]
ProgressCallback = Callable[[dict[str, Any]], None]
CountProgressCallback = Callable[[int, int], None]

_MODEL_CACHE: dict[tuple[Any, ...], Any] = {}
_MODEL_LOCK = threading.Lock()
_RUNTIME_CHECK_LOCK = threading.Lock()


def make_progress(
    percent: float | int | None,
    current: int | None,
    total: int | None,
    unit: str | None,
    detail: str,
) -> dict[str, Any]:
    """构造统一进度对象；percent 不可信时为 None，不伪造百分比。"""
    return {
        "percent": percent,
        "current": current,
        "total": total,
        "unit": unit,
        "detail": detail,
    }


class PipelineError(RuntimeError):
    """流水线执行失败。"""


class NoSpeechError(PipelineError):
    """未检测到有效语音。"""


class MissingModelError(PipelineError):
    """本地模型缓存缺失。"""


def _np():
    try:
        import numpy as np
    except ImportError as exc:  # pragma: no cover - 取决于解释器
        raise PipelineError("缺少 numpy，请使用新推理 .venv 解释器运行") from exc
    return np


def _log(cb: LogCallback | None, msg: str) -> None:
    if cb is not None:
        cb(msg)


def _stage(cb: StageCallback | None, stage: str, msg: str) -> None:
    if cb is not None:
        cb(stage, msg)


def validate_k(k: Any) -> str | int:
    """校验说话人数参数：auto 或 1~8 的整数（布尔值与浮点数拒绝）。"""
    if isinstance(k, str):
        s = k.strip().lower()
        if s == "auto":
            return "auto"
        if not s.isdigit():
            raise ValueError(f"非法说话人数 k={k!r}，应为 auto 或 1~8 的整数")
        k = int(s)
    if isinstance(k, bool) or not isinstance(k, int):
        raise ValueError(f"非法说话人数 k={k!r}，应为 auto 或 1~8 的整数")
    if not 1 <= k <= 8:
        raise ValueError(f"说话人数 k={k} 超出范围，支持 auto 或 1~8（多人会议建议 2~8）")
    return k


def validate_sensitivity(value: Any) -> str:
    """校验分人灵敏度：conservative / standard / sensitive，空值默认 standard。"""
    if value is None or (isinstance(value, str) and not value.strip()):
        return DEFAULT_SENSITIVITY
    if not isinstance(value, str):
        raise ValueError(f"非法分人灵敏度 sensitivity={value!r}，支持 conservative / standard / sensitive")
    key = value.strip().lower()
    if key not in SENSITIVITY_PRESETS:
        raise ValueError(f"非法分人灵敏度 sensitivity={value!r}，支持 conservative / standard / sensitive")
    return key


def get_sensitivity_preset(sensitivity: Any) -> dict[str, float | int]:
    return dict(SENSITIVITY_PRESETS[validate_sensitivity(sensitivity)])


def configure_offline_env(cache_dir: str | Path) -> None:
    os.environ["MODELSCOPE_CACHE"] = str(Path(cache_dir).expanduser())
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["MODELSCOPE_OFFLINE"] = "1"


def canonical_model_id(model_id: str) -> str:
    return MODEL_ALIASES.get(model_id, model_id)


def resolve_model_dir(model_id: str, cache_dir: str | Path) -> Path:
    """将模型别名/ID 解析为本地缓存目录，不访问网络。"""
    root = Path(cache_dir).expanduser()
    cid = canonical_model_id(model_id)
    candidates = [root / "models" / cid, root / cid]
    if "/" in cid:
        owner, name = cid.split("/", 1)
        safe_id = cid.replace("/", "--")
        candidates.extend(
            [
                root / "models" / safe_id / "snapshots" / "master",
                root / "models" / owner / name.replace(".", "___"),
            ]
        )
    if Path(model_id).is_dir():
        candidates.insert(0, Path(model_id).expanduser())
    for cand in candidates:
        if cand.is_dir():
            return cand.resolve()
    expected = root / "models" / cid
    raise MissingModelError(f"本地模型缓存缺失：{model_id}（期望路径 {expected}）")


def check_runtime(config: dict[str, Any]) -> list[dict[str, Any]]:
    """健康检查：解释器、依赖模块、运行时目录、模型缓存与权重文件。"""
    import sys

    checks: list[dict[str, Any]] = []
    py_bin = str(config.get("pythonBin") or sys.executable)
    py_path = Path(py_bin).expanduser()
    py_ok = py_path.is_file() and os.access(py_path, os.X_OK)
    checks.append(
        {
            "name": "python",
            "ok": py_ok,
            "path": str(py_path),
            "message": f"Python {sys.version.split()[0]}" if py_ok else "解释器不存在或不可执行",
        }
    )

    for mod in ("numpy", "scipy", "sklearn", "soundfile", "funasr"):
        ok = importlib.util.find_spec(mod) is not None
        checks.append(
            {
                "name": f"module:{mod}",
                "ok": ok,
                "path": None,
                "message": "已安装" if ok else f"当前解释器缺少模块 {mod}",
            }
        )

    runtime_dir = Path(config.get("runtimeDir", "data/runtime")).expanduser()
    try:
        with _RUNTIME_CHECK_LOCK:
            runtime_dir.mkdir(parents=True, exist_ok=True)
            rt_ok = os.access(runtime_dir, os.W_OK)
        rt_msg = "目录可写" if rt_ok else "目录不可写"
    except OSError as exc:
        rt_ok, rt_msg = False, f"无法创建目录：{exc}"
    checks.append({"name": "runtime_dir", "ok": rt_ok, "path": str(runtime_dir), "message": rt_msg})

    cache_dir = Path(
        config.get("modelscopeCache", str(Path.home() / ".cache" / "modelscope"))
    ).expanduser()
    cache_ok = cache_dir.is_dir()
    checks.append(
        {
            "name": "modelscope_cache",
            "ok": cache_ok,
            "path": str(cache_dir),
            "message": "缓存目录存在" if cache_ok else "模型缓存目录不存在",
        }
    )

    models = {**DEFAULT_MODELS, **(config.get("models") or {})}
    for role in ("asr", "vad", "punc", "spk"):
        mid = models[role]
        name = f"model:{role}"
        if not cache_ok:
            checks.append(
                {
                    "name": name,
                    "ok": False,
                    "path": str(cache_dir / "models" / canonical_model_id(mid)),
                    "message": f"缓存根目录缺失，无法定位 {mid}",
                }
            )
            continue
        try:
            mdir = resolve_model_dir(mid, cache_dir)
        except MissingModelError as exc:
            checks.append(
                {
                    "name": name,
                    "ok": False,
                    "path": str(cache_dir / "models" / canonical_model_id(mid)),
                    "message": str(exc),
                }
            )
            continue
        weights = MODEL_WEIGHT_FILES[role]
        has_weight = any((mdir / w).is_file() for w in weights)
        has_cfg = (mdir / "config.yaml").is_file() or (mdir / "configuration.json").is_file()
        ok = has_weight and has_cfg
        if ok:
            msg = f"{mid} 已缓存"
        elif not has_cfg:
            msg = f"{mid} 缺少 config.yaml / configuration.json"
        else:
            msg = f"{mid} 缺少权重文件（{', '.join(weights)}）"
        checks.append({"name": name, "ok": ok, "path": str(mdir), "message": msg})
    return checks


# ---------------------------------------------------------------------------
# 纯函数：窗口规划、切片、平滑、重编号、量化与 payload 构建（可脱离模型测试）
# ---------------------------------------------------------------------------


def plan_windows(
    segments: list[dict[str, Any]],
    duration: float,
    win: float = 2.0,
    hop: float = 0.5,
    min_turn: float = 0.8,
) -> list[tuple[float, float]]:
    """按 windemb.py 规则从语音句规划滑窗（不做能量过滤）。"""
    wins: list[tuple[float, float]] = []
    for seg in segments:
        a = max(0.0, float(seg["start"]))
        b = min(float(duration), float(seg["end"]))
        if b - a < min_turn:
            continue
        if b - a <= win:
            wins.append((round(a, 4), round(b, 4)))
            continue
        s = a
        while s + win <= b + 1e-6:
            e = min(b, s + win)
            wins.append((round(s, 4), round(e, 4)))
            s += hop
    return wins


def sentence_slice(
    start: float, end: float, duration: float, min_len: float = 1.2
) -> tuple[float, float]:
    """按 emb2.py 规则为短句扩展声纹提取区间（居中扩展至 1.5s 并夹在音频内）。"""
    duration = max(0.0, float(duration))
    s = min(max(0.0, float(start)), duration)
    e = min(max(s, float(end)), duration)
    if e - s < min_len:
        mid = (s + e) / 2.0
        half = min_len / 2.0
        s = max(0.0, mid - half)
        e = min(duration, mid + half)
        if e - s < min_len:
            if s <= 0.0:
                e = min(duration, min_len)
            else:
                s = max(0.0, e - min_len)
    return s, e


def _normalize_rows(mat: Any) -> Any:
    np = _np()
    arr = np.asarray(mat, dtype=np.float32)
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    return arr / np.where(norms > 0, norms, 1.0)


def smooth_window_labels(
    labels: Any,
    times: Any,
    radius: float = 3.0,
    passes: int = 2,
    *,
    sensitivity: str | None = None,
) -> Any:
    """label_win.py 的 ±radius 秒邻域多数表决时序平滑。

    直接调用默认 radius=3.0 / passes=2 保持向后兼容；传入 sensitivity 时采用对应预设。
    """
    np = _np()
    if sensitivity is not None:
        preset = get_sensitivity_preset(sensitivity)
        radius = float(preset["smooth_radius"])
        passes = int(preset["smooth_passes"])
    cur = np.asarray(labels, dtype=int).copy()
    t = np.asarray(times, dtype=float)
    if len(cur) < 3 or len(t) != len(cur):
        return cur
    for _ in range(max(0, passes)):
        nxt = cur.copy()
        for i in range(len(cur)):
            mask = np.abs(t - t[i]) <= radius
            vals, cnt = np.unique(cur[mask], return_counts=True)
            nxt[i] = int(vals[cnt.argmax()])
        if np.array_equal(nxt, cur):
            break
        cur = nxt
    return cur


def renumber_by_talk_time(
    segments: list[dict[str, Any]], k: int
) -> tuple[list[dict[str, Any]], int]:
    """按发言时长降序将说话人重排为 0..m-1，剔除无片段的空说话人。"""
    talk = {c: 0.0 for c in range(k)}
    for seg in segments:
        sp = int(seg["speaker"])
        talk[sp] = talk.get(sp, 0.0) + max(0.0, float(seg["end"]) - float(seg["start"]))
    present = [c for c, dur in talk.items() if dur > 0]
    if not present:
        raise NoSpeechError("没有有效的说话人片段")
    order = sorted(present, key=lambda c: (-talk[c], c))
    remap = {c: i for i, c in enumerate(order)}
    for seg in segments:
        seg["speaker"] = remap[int(seg["speaker"])]
    return segments, len(order)


def quantize_embeddings(vectors: Any) -> dict[str, Any]:
    """L2 归一化后按 round(v*127) 量化为 int8 并 base64 编码（纯标准库实现）。"""
    if hasattr(vectors, "tolist"):
        vectors = vectors.tolist()
    rows = [list(row) for row in vectors]
    if not rows:
        return {"d": 0, "n": 0, "data": ""}
    dim = len(rows[0])
    if dim <= 0:
        raise ValueError("声纹向量维度必须为正数")
    buf = array.array("b")
    for row in rows:
        if len(row) != dim:
            raise ValueError("声纹向量维度不一致")
        vals = [float(v) for v in row]
        if not all(math.isfinite(v) for v in vals):
            raise ValueError("声纹向量包含非有限数值")
        norm = math.sqrt(sum(v * v for v in vals))
        scale = 127.0 / norm if norm > 0 else 0.0
        for v in vals:
            q = int(round(v * scale))
            buf.append(max(-127, min(127, q)))
    return {
        "d": dim,
        "n": len(rows),
        "data": base64.b64encode(buf.tobytes()).decode("ascii"),
    }


def build_payload(
    job_id: str,
    duration: float,
    segments: list[dict[str, Any]],
    embeddings: Any,
    audio_url: str,
    margin_thr: float | str = 0.04,
    meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """构建与编辑器兼容的标注 payload；segments 与 embeddings 同步按 start 排序。"""
    if not segments:
        raise NoSpeechError("未检测到有效语音，无法生成标注结果")
    if len(segments) != len(embeddings):
        raise ValueError(f"片段数({len(segments)})与声纹向量数({len(embeddings)})不一致")

    paired = sorted(
        zip(segments, embeddings),
        key=lambda pair: (float(pair[0]["start"]), float(pair[0]["end"])),
    )
    clean_segments: list[dict[str, Any]] = []
    clean_vectors: list[Any] = []
    for seg, vec in paired:
        start = round(max(0.0, float(seg["start"])), 3)
        end = round(max(start, float(seg["end"])), 3)
        text = str(seg["text"]).strip()
        if not text or end <= start:
            continue
        speaker = int(seg["speaker"])
        if speaker < 0:
            raise ValueError("speaker 必须为非负匿名编号")
        clean_segments.append(
            {
                "start": start,
                "end": end,
                "text": text,
                "speaker": speaker,
                "conf": round(float(seg.get("conf", 0.0)), 3),
                "margin": round(float(seg.get("margin", 0.0)), 3),
            }
        )
        clean_vectors.append(vec)

    if not clean_segments:
        raise NoSpeechError("转写结果均为空文本或零时长片段")

    speakers = sorted({s["speaker"] for s in clean_segments})
    if speakers != list(range(len(speakers))):
        raise ValueError(f"speaker 编号必须从 0 连续编号，当前为 {speakers}")

    if isinstance(margin_thr, str) and margin_thr.strip().lower() == "auto":
        margins = sorted(s["margin"] for s in clean_segments)
        idx = min(len(margins) - 1, max(0, int(round(0.10 * (len(margins) - 1)))))
        thr = round(margins[idx], 3)
    else:
        thr = round(float(margin_thr), 3)

    return {
        "jobId": job_id,
        "duration": round(float(duration), 3),
        "k": len(speakers),
        "segments": clean_segments,
        "emb": quantize_embeddings(clean_vectors),
        "marginThr": thr,
        "audioUrl": audio_url,
        "meta": {
            "pipelineVersion": PIPELINE_VERSION,
            "generatedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
            **(meta or {}),
        },
    }


# ---------------------------------------------------------------------------
# 模型加载与推理（延迟导入 funasr，全程离线）
# ---------------------------------------------------------------------------


def _model_settings(config: dict[str, Any]) -> tuple[dict[str, str], Path, str, int]:
    models = {**DEFAULT_MODELS, **(config.get("models") or {})}
    cache_dir = Path(
        config.get("modelscopeCache", str(Path.home() / ".cache" / "modelscope"))
    ).expanduser()
    device = str(config.get("device", "cpu"))
    ncpu = int(config.get("ncpu", 6))
    return models, cache_dir, device, ncpu


def _get_asr_model(config: dict[str, Any]) -> Any:
    models, cache_dir, device, ncpu = _model_settings(config)
    key = ("asr", models["asr"], models["vad"], models["punc"], str(cache_dir), device, ncpu)
    with _MODEL_LOCK:
        if key in _MODEL_CACHE:
            return _MODEL_CACHE[key]
        configure_offline_env(cache_dir)
        asr_dir = resolve_model_dir(models["asr"], cache_dir)
        vad_dir = resolve_model_dir(models["vad"], cache_dir)
        punc_dir = resolve_model_dir(models["punc"], cache_dir)
        try:
            from funasr import AutoModel
        except ImportError as exc:  # pragma: no cover - 取决于解释器
            raise PipelineError("当前解释器未安装 funasr，请使用新推理 .venv 运行") from exc
        model = AutoModel(
            model=str(asr_dir),
            vad_model=str(vad_dir),
            punc_model=str(punc_dir),
            disable_update=True,
            disable_pbar=True,
            device=device,
            ncpu=ncpu,
        )
        _MODEL_CACHE[key] = model
        return model


def _get_spk_model(config: dict[str, Any]) -> Any:
    models, cache_dir, device, ncpu = _model_settings(config)
    key = ("spk", models["spk"], str(cache_dir), device, ncpu)
    with _MODEL_LOCK:
        if key in _MODEL_CACHE:
            return _MODEL_CACHE[key]
        configure_offline_env(cache_dir)
        spk_dir = resolve_model_dir(models["spk"], cache_dir)
        try:
            from funasr import AutoModel
        except ImportError as exc:  # pragma: no cover - 取决于解释器
            raise PipelineError("当前解释器未安装 funasr，请使用新推理 .venv 运行") from exc
        # ERes2NetV2 的 configuration.json 由 ModelScope 管线注册表解析；
        # 传本地目录会被 FunASR 当作未注册模型名，传模型 ID 才能命中本地缓存与注册类型。
        model = AutoModel(
            model=canonical_model_id(models["spk"]),
            disable_update=True,
            disable_pbar=True,
            device=device,
            ncpu=ncpu,
        )
        _MODEL_CACHE[key] = model
        return model


def transcribe(
    wav_path: str | Path,
    config: dict[str, Any],
    log_cb: LogCallback | None = None,
) -> list[dict[str, Any]]:
    """FunASR Paraformer + FSMN-VAD + CT-Punc 转写，返回秒级句子列表。"""
    model = _get_asr_model(config)
    t0 = datetime.now()
    result = model.generate(
        input=str(wav_path),
        batch_size_s=300,
        sentence_timestamp=True,
        hotword=None,
    )
    _log(log_cb, f"ASR 推理耗时 {(datetime.now() - t0).total_seconds():.1f}s")
    if not result:
        return []
    item = result[0] or {}
    raw_sentences = item.get("sentence_info") or []
    sentences: list[dict[str, Any]] = []
    for s in raw_sentences:
        text = str(s.get("text", "")).strip()
        if not text:
            continue
        start_ms = float(s.get("start", 0.0))
        end_ms = float(s.get("end", start_ms))
        if end_ms <= start_ms:
            continue
        sentences.append(
            {"start": start_ms / 1000.0, "end": end_ms / 1000.0, "text": text}
        )
    sentences.sort(key=lambda x: (x["start"], x["end"]))
    return sentences


def _to_vector(raw: Any) -> Any:
    np = _np()
    if hasattr(raw, "detach"):
        raw = raw.detach().cpu().numpy()
    vec = np.asarray(raw, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(vec))
    return vec / norm if norm > 0 else vec


def extract_embeddings(
    spk_model: Any,
    audio: Any,
    sr: int,
    intervals: list[tuple[float, float]],
    batch_size: int = 32,
    log_cb: LogCallback | None = None,
    progress_cb: CountProgressCallback | None = None,
) -> Any:
    """批量提取区间声纹（每次 batch_size 个候选、模型内部 batch_size=1）。"""
    np = _np()
    total_dur = len(audio) / float(sr)
    min_samples = int(0.3 * sr)
    vectors = []
    total = len(intervals)
    if progress_cb is not None and total > 0:
        progress_cb(0, total)
    for i in range(0, total, batch_size):
        part = intervals[i : i + batch_size]
        chunks = []
        for a, b in part:
            a = min(max(0.0, a), total_dur)
            b = min(max(a, b), total_dur)
            seg = audio[int(round(a * sr)) : int(round(b * sr))]
            if len(seg) == 0:
                seg = np.zeros(min_samples, dtype=np.float32)
            elif len(seg) < min_samples:
                seg = np.pad(seg, (0, min_samples - len(seg)))
            chunks.append(np.ascontiguousarray(seg, dtype=np.float32))
        results = spk_model.generate(input=chunks, batch_size=1)
        if len(results) != len(chunks):
            raise PipelineError(
                f"声纹模型返回数量异常：期望 {len(chunks)}，实际 {len(results)}"
            )
        for res in results:
            item = res[0] if isinstance(res, (list, tuple)) else res
            if not isinstance(item, dict) or "spk_embedding" not in item:
                raise PipelineError("声纹模型未返回 spk_embedding")
            vectors.append(_to_vector(item["spk_embedding"]))
        done = min(i + batch_size, total)
        _log(log_cb, f"声纹提取进度 {done}/{total}")
        if progress_cb is not None:
            progress_cb(done, total)
    if not vectors:
        d = int(spk_model.kwargs.get("spk_embedding_dim", 192) or 192)
        return np.empty((0, d), dtype=np.float32)
    return np.stack(vectors).astype(np.float32)


def cluster_windows(
    X: Any,
    k: str | int = "auto",
    log_cb: LogCallback | None = None,
    *,
    auto_max_k: int = 8,
    min_cluster_ratio: float = 0.03,
    sensitivity: str | None = None,
) -> tuple[Any, Any, int]:
    """对单位化声纹做 spherical KMeans，auto 时基于轮廓系数在 2~auto_max_k 中择优。

    返回 (labels, centroids, effective_k)。样本不足时自动降为 k=1，绝不崩溃。
    直接调用默认 auto_max_k=8 / min_cluster_ratio=0.03 保持向后兼容。
    """
    np = _np()
    from sklearn.cluster import KMeans
    from sklearn.metrics import silhouette_score

    if sensitivity is not None:
        preset = get_sensitivity_preset(sensitivity)
        auto_max_k = int(preset["auto_max_k"])
        min_cluster_ratio = float(preset["min_cluster_ratio"])
    auto_max_k = max(2, int(auto_max_k))
    min_cluster_ratio = max(0.0, float(min_cluster_ratio))

    X = _normalize_rows(X)
    n = len(X)
    if n == 0:
        raise PipelineError("没有可用于说话人聚类的声纹样本")
    k_req = validate_k(k)
    if n == 1:
        return np.zeros(1, dtype=int), X.copy(), 1

    max_auto = 3000
    step = max(1, math.ceil(n / max_auto))
    X_sub = X[::step]

    if k_req == "auto":
        sims = X_sub @ X_sub.T
        iu = np.triu_indices(len(X_sub), 1)
        med = float(np.median(sims[iu])) if len(iu[0]) else 1.0
        if med >= 0.65:
            chosen = 1
            _log(log_cb, f"窗口声纹中位相似度 {med:.3f} >= 0.65，判定为单人")
        else:
            best: tuple[float, int] | None = None
            # silhouette_score 要求 2 <= n_labels <= n_samples - 1，每样本一类时无定义
            for cand in range(2, min(auto_max_k, len(X_sub) - 1) + 1):
                lab = KMeans(n_clusters=cand, n_init=10, random_state=0).fit_predict(X_sub)
                counts = np.bincount(lab, minlength=cand)
                n_labels = int(np.count_nonzero(counts))
                if n_labels < 2 or n_labels >= len(X_sub):
                    continue
                sil = float(silhouette_score(X_sub, lab, metric="cosine"))
                min_size = int(counts.min())
                min_req = max(2, int(min_cluster_ratio * len(X_sub))) if len(X_sub) >= 10 else 1
                score = sil if min_size >= min_req else sil - 0.25
                _log(
                    log_cb,
                    f"auto-k 候选 k={cand}: silhouette={sil:.3f}, min_cluster={min_size}",
                )
                if best is None or score > best[0]:
                    best = (score, cand)
            chosen = best[1] if best is not None else min(2, n)
            _log(log_cb, f"auto-k 选择 k={chosen}（窗口中位相似度 {med:.3f}）")
    else:
        chosen = min(int(k_req), n)

    if chosen <= 1:
        cent = _normalize_rows(X.mean(axis=0, keepdims=True))
        return np.zeros(n, dtype=int), cent, 1

    km = KMeans(n_clusters=chosen, n_init=12, random_state=0).fit(X_sub)
    labels = km.predict(X) if len(X_sub) < n else km.labels_
    centroids = _normalize_rows(np.stack([X[labels == c].mean(axis=0) for c in range(chosen)]))
    return labels.astype(int), centroids, chosen


def assign_sentences(
    segments: list[dict[str, Any]],
    X_sent: Any,
    win_intervals: list[tuple[float, float]],
    X_win: Any,
    centroids: Any,
    times: Any,
    *,
    short_turn_sec: float = 1.2,
    short_turn_margin: float = 0.12,
    sensitivity: str | None = None,
    log_cb: LogCallback | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """结合 label_win 窗口重叠加权与 diarize3 短句平滑分配说话人。

    直接调用默认 short_turn_sec=1.2 / short_turn_margin=0.12 保持向后兼容。
    """
    np = _np()
    if sensitivity is not None:
        preset = get_sensitivity_preset(sensitivity)
        short_turn_sec = float(preset["short_turn_sec"])
        short_turn_margin = float(preset["short_turn_margin"])
    X_sent = _normalize_rows(X_sent)
    n = len(segments)
    k = len(centroids)
    if n == 0:
        raise NoSpeechError("没有可分配的转写句子")
    if len(X_sent) != n:
        raise ValueError("句子声纹数量与句子数不一致")

    sent_sims = X_sent @ centroids.T  # (n, k)
    win_arr = np.asarray(win_intervals, dtype=float).reshape(-1, 2)
    win_starts = win_arr[:, 0] if len(win_arr) else np.empty(0)
    win_ends = win_arr[:, 1] if len(win_arr) else np.empty(0)
    Xw = _normalize_rows(X_win) if len(win_arr) else None

    labels = np.zeros(n, dtype=int)
    confs = np.zeros(n, dtype=float)
    margins = np.zeros(n, dtype=float)
    durations = np.zeros(n, dtype=float)

    for i, seg in enumerate(segments):
        a, b = float(seg["start"]), float(seg["end"])
        durations[i] = max(0.0, b - a)
        sc = None
        if len(win_arr) and Xw is not None and len(Xw) == len(win_arr):
            ov = np.clip(np.minimum(win_ends, b) - np.maximum(win_starts, a), 0.0, None)
            mask = ov > 0
            if np.any(mask):
                weighted = (Xw[mask] @ centroids.T) * ov[mask][:, None]
                sc = weighted.sum(axis=0) / ov[mask].sum()
        if sc is None:
            sc = sent_sims[i]
        order = np.argsort(sc)
        c = int(order[-1])
        labels[i] = c
        confs[i] = float(sc[c])
        if k > 1:
            margins[i] = float(sc[order[-1]] - sc[order[-2]])
        else:
            # 单人场景无竞争说话人，避免所有句子被误判为低置信
            margins[i] = max(0.0, confs[i])

    # diarize3：对极短且归属不明的插话按邻近句多数平滑；margin 保留声学原始歧义度供人工复核
    reassigned = 0
    if k > 1 and n >= 3 and short_turn_sec > 0 and short_turn_margin > 0:
        for i in range(n):
            if durations[i] < short_turn_sec and margins[i] < short_turn_margin:
                nb = [
                    int(labels[j])
                    for j in range(max(0, i - 2), min(n, i + 3))
                    if j != i
                ]
                if not nb:
                    continue
                vals, cnt = np.unique(nb, return_counts=True)
                top = int(vals[cnt.argmax()])
                if int(cnt.max()) >= 2 and top != int(labels[i]):
                    labels[i] = top
                    confs[i] = float(sent_sims[i, top])
                    reassigned += 1
        if reassigned:
            _log(
                log_cb,
                f"短句邻域改派 {reassigned} 句（阈值 <{short_turn_sec}s 且 margin<{short_turn_margin}）",
            )

    out: list[dict[str, Any]] = []
    for seg, c, cf, mg in zip(segments, labels, confs, margins):
        out.append(
            {
                "start": round(float(seg["start"]), 3),
                "end": round(float(seg["end"]), 3),
                "text": seg["text"],
                "speaker": int(c),
                "conf": round(float(cf), 3),
                "margin": round(float(mg), 3),
            }
        )
    return renumber_by_talk_time(out, k)


def run_pipeline(
    job_dir: str | Path,
    source_path: str | Path,
    k: str | int = "auto",
    language: str = "zh",
    start: float | None = None,
    duration: float | None = None,
    config: dict[str, Any] | None = None,
    stage_cb: StageCallback | None = None,
    log_cb: LogCallback | None = None,
    progress_cb: ProgressCallback | None = None,
    sensitivity: str = DEFAULT_SENSITIVITY,
) -> dict[str, Any]:
    """执行完整流水线：解码 -> 转写 -> 声纹预分组 -> 编辑器 payload。"""
    np = _np()
    config = config or {}
    job_dir = Path(job_dir)
    job_id = job_dir.name
    k_req = validate_k(k)
    sens_key = validate_sensitivity(sensitivity)
    sens_params = get_sensitivity_preset(sens_key)
    wav_path = job_dir / "audio16k.wav"
    _log(
        log_cb,
        f"分人灵敏度：{SENSITIVITY_LABELS[sens_key]}（{sens_key}），"
        f"平滑 ±{sens_params['smooth_radius']}s×{sens_params['smooth_passes']}，"
        f"短句 <{sens_params['short_turn_sec']}s/margin<{sens_params['short_turn_margin']}，"
        f"auto 上限 {sens_params['auto_max_k']}",
    )

    _stage(stage_cb, "decoding", "正在解码为 16kHz 单声道 WAV")

    def on_decode_progress(written: int, expected: int) -> None:
        if progress_cb is None:
            return
        pct = min(100, round(written * 100 / expected)) if expected > 0 else None
        progress_cb(make_progress(pct, written, expected, "frames", f"解码 {pct}%"))

    try:
        decode_info = decode_to_wav(
            source_path,
            wav_path,
            start=start,
            duration=duration,
            progress_cb=on_decode_progress if progress_cb is not None else None,
        )
    except DecodeError as exc:
        raise PipelineError(str(exc)) from exc
    clip_dur = float(decode_info["duration"])
    _log(
        log_cb,
        f"解码完成：{clip_dur:.2f}s（源 {decode_info['sourceSampleRate']}Hz "
        f"{decode_info['sourceChannels']}ch，起点 {decode_info['clipStart']:.2f}s）",
    )

    audio, sr = read_wav_mono(wav_path)
    if sr != SAMPLE_RATE:
        raise PipelineError(f"解码采样率异常：{sr}")
    if len(audio) < int(0.1 * sr) or float(np.max(np.abs(audio))) < 1e-4:
        raise NoSpeechError("音频过短或全为静音，无有效语音")

    _stage(stage_cb, "transcribing", "正在运行 FunASR Paraformer 转写")
    if progress_cb is not None:
        progress_cb(make_progress(None, None, None, None, "模型整体推理中，暂无可信百分比"))
    sentences = transcribe(wav_path, config, log_cb=log_cb)
    cleaned: list[dict[str, Any]] = []
    for s in sentences:
        a = min(clip_dur, max(0.0, float(s["start"])))
        b = min(clip_dur, max(a, float(s["end"])))
        text = str(s["text"]).strip()
        if text and b > a:
            cleaned.append({"start": a, "end": b, "text": text})
    if not cleaned:
        raise NoSpeechError("未检测到有效语音（转写为空）")
    _log(log_cb, f"转写完成：{len(cleaned)} 句")

    _stage(stage_cb, "diarizing", "正在提取 ERes2NetV2 声纹并预分组")
    if progress_cb is not None:
        progress_cb(make_progress(None, None, None, None, "正在准备声纹模型"))
    spk_model = _get_spk_model(config)
    win_plan = plan_windows(cleaned, clip_dur)
    active_wins = []
    for a, b in win_plan:
        seg = audio[int(round(a * sr)) : int(round(b * sr))]
        if len(seg) and float(np.sqrt(np.mean(seg * seg))) > 0.004:
            active_wins.append((a, b))
    sent_plan = [sentence_slice(s["start"], s["end"], clip_dur) for s in cleaned]

    def on_win_progress(done: int, total: int) -> None:
        if progress_cb is None:
            return
        pct = min(100, round(done * 100 / total)) if total > 0 else None
        progress_cb(make_progress(pct, done, total, "items", f"滑窗声纹 {done}/{total}"))

    def on_sent_progress(done: int, total: int) -> None:
        if progress_cb is None:
            return
        pct = min(100, round(done * 100 / total)) if total > 0 else None
        progress_cb(make_progress(pct, done, total, "items", f"逐句声纹 {done}/{total}"))

    if active_wins:
        X_win = extract_embeddings(
            spk_model,
            audio,
            sr,
            active_wins,
            log_cb=log_cb,
            progress_cb=on_win_progress if progress_cb is not None else None,
        )
        win_intervals = active_wins
    else:
        X_win = np.empty((0, 0), dtype=np.float32)
        win_intervals = []
    X_sent = extract_embeddings(
        spk_model,
        audio,
        sr,
        sent_plan,
        log_cb=log_cb,
        progress_cb=on_sent_progress if progress_cb is not None else None,
    )

    if progress_cb is not None:
        progress_cb(make_progress(None, None, None, None, "声纹聚类与片段分配中"))

    if len(X_win) >= 2:
        clust_X = X_win
        clust_times = np.array([(a + b) / 2.0 for a, b in active_wins])
    else:
        clust_X = X_sent
        clust_times = np.array([(s["start"] + s["end"]) / 2.0 for s in cleaned])
        if not active_wins:
            _log(log_cb, "有效滑窗不足，回退使用句子级声纹聚类")

    raw_labels, centroids, eff_k = cluster_windows(
        clust_X, k=k_req, log_cb=log_cb, sensitivity=sens_key
    )
    smoothed = smooth_window_labels(raw_labels, clust_times, sensitivity=sens_key)
    present = [c for c in range(eff_k) if np.any(smoothed == c)] or [0]
    remap = {c: i for i, c in enumerate(present)}
    smoothed = np.array([remap[int(c)] for c in smoothed], dtype=int)
    eff_k = len(present)
    Xw_for_cent = clust_X
    centroids = _normalize_rows(
        np.stack([Xw_for_cent[smoothed == c].mean(axis=0) for c in range(eff_k)])
    )

    segments, final_k = assign_sentences(
        cleaned,
        X_sent,
        win_intervals,
        X_win,
        centroids,
        clust_times,
        sensitivity=sens_key,
        log_cb=log_cb,
    )
    # 句子重排后说话人顺序可能变化，但逐句 emb 只需与 segments 一一对应（未改变句子顺序）
    payload = build_payload(
        job_id=job_id,
        duration=clip_dur,
        segments=segments,
        embeddings=X_sent,
        audio_url=f"media/{job_id}",
        margin_thr=config.get("marginThr", 0.04),
        meta={
            "sourceFile": source_path.name,
            "language": language,
            "requestedK": k_req,
            "sensitivity": sens_key,
            "sensitivityParams": sens_params,
            "clipStart": round(float(decode_info["clipStart"]), 3),
            "sourceSampleRate": decode_info["sourceSampleRate"],
            "models": _model_settings(config)[0],
        },
    )
    _log(
        log_cb,
        f"预分组完成：{final_k} 位说话人，{len(segments)} 句",
    )
    return payload
