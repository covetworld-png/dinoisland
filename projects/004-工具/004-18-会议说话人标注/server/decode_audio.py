"""音频解码：soundfile 流式读取并输出 16kHz 单声道 PCM16 WAV。

优先使用本机 .venv 内的 soundfile（libsndfile 原生支持 OGG/OPUS/WAV/FLAC/MP3 等），
不依赖系统 ffmpeg 或旧 PyAV 环境。支持可选 start / duration 切片与流式重采样。
"""
from __future__ import annotations

import math
from pathlib import Path
from typing import Any, Callable

TARGET_SR = 16000
DEFAULT_BLOCK_FRAMES = 65536


class DecodeError(RuntimeError):
    """音频解码或切片失败。"""


def _require_deps():
    try:
        import numpy as np
        import soundfile as sf
    except ImportError as exc:  # pragma: no cover - 取决于运行解释器
        raise DecodeError(
            "缺少 soundfile/numpy，请使用项目配置的新推理 .venv 解释器运行"
        ) from exc
    return np, sf


class StreamResampler:
    """基于 scipy.signal.resample_poly 的无相位漂移分块重采样器。

    通过保留左右滤波器上下文（ctx 为 down 的整数倍），保证跨块边界与整段
    resample_poly 的输出逐样本一致。
    """

    def __init__(self, src_sr: int, dst_sr: int = TARGET_SR):
        from scipy.signal import resample_poly

        if src_sr <= 0 or dst_sr <= 0:
            raise ValueError("采样率必须为正整数")
        self.src_sr = int(src_sr)
        self.dst_sr = int(dst_sr)
        g = math.gcd(self.src_sr, self.dst_sr)
        self.up = self.dst_sr // g
        self.down = self.src_sr // g
        self.half = 10 * max(self.up, self.down)
        self.ctx = ((self.half + self.down - 1) // self.down) * self.down
        self._resample_poly = resample_poly
        self._np = __import__("numpy")
        self.buf = self._np.empty(0, dtype=self._np.float32)
        self.start_offset = 0
        self.total_in = 0
        self.emitted = 0

    def process(self, block: Any, final: bool = False) -> Any:
        np = self._np
        if block is not None and len(block) > 0:
            block = np.asarray(block, dtype=np.float32).reshape(-1)
            self.buf = np.concatenate([self.buf, block]) if len(self.buf) else block.copy()
            self.total_in += len(block)

        if not final:
            avail = len(self.buf) - self.start_offset
            if avail < self.ctx + self.half + 1:
                return np.empty(0, dtype=np.float32)
            cut = ((avail - 1 - self.half) // self.down) * self.down
            res = self._resample_poly(self.buf, self.up, self.down)
            j0 = (self.start_offset * self.up) // self.down
            n = (cut * self.up) // self.down
            out = res[j0 : j0 + n].astype(np.float32, copy=False)
            self.start_offset += cut
            self.emitted += len(out)
            # 仅保留 ctx 个历史样本，避免长音频缓冲无限增长
            self.buf = self.buf[self.start_offset - self.ctx :].copy()
            self.start_offset = self.ctx
            return out

        if len(self.buf) == 0:
            return np.empty(0, dtype=np.float32)
        res = self._resample_poly(self.buf, self.up, self.down)
        j0 = (self.start_offset * self.up) // self.down
        expected_total = int(round(self.total_in * self.up / self.down))
        remaining = max(0, expected_total - self.emitted)
        out = res[j0 : j0 + remaining].astype(np.float32, copy=False)
        self.emitted += len(out)
        return out


def decode_to_wav(
    src: str | Path,
    dst: str | Path,
    start: float | None = None,
    duration: float | None = None,
    target_sr: int = TARGET_SR,
    block_frames: int = DEFAULT_BLOCK_FRAMES,
    progress_cb: Callable[[int, int], None] | None = None,
) -> dict[str, Any]:
    """将 src 解码为 target_sr / 单声道 / PCM16 WAV，返回解码元数据。

    Args:
        src: 源音频路径（只读）。
        dst: 输出 WAV 路径。
        start: 可选起始秒数（>= 0）。
        duration: 可选截取时长（> 0）。
        target_sr: 目标采样率，默认 16000。
        block_frames: 流式读取块大小（按源采样率帧数计）。
        progress_cb: 可选进度回调 (written_frames, expected_frames)，起始、每跨 5% 及完成时触发。
    """
    np, sf = _require_deps()
    src_path = Path(src)
    dst_path = Path(dst)
    if not src_path.is_file():
        raise DecodeError(f"源音频不存在：{src_path}")
    if start is not None and (not math.isfinite(start) or start < 0):
        raise DecodeError(f"非法切片起点 start={start!r}，必须 >= 0")
    if duration is not None and (not math.isfinite(duration) or duration <= 0):
        raise DecodeError(f"非法切片时长 duration={duration!r}，必须 > 0")
    if target_sr <= 0 or block_frames <= 0:
        raise DecodeError("采样率与块大小必须为正数")

    dst_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        snd = sf.SoundFile(str(src_path), mode="r")
    except Exception as exc:
        hint = ""
        if src_path.suffix.lower() in {".m4a", ".mp4", ".aac", ".webm", ".wma"}:
            hint = "（当前运行环境的 libsndfile 不支持该容器格式，请先转换为 WAV / OGG / FLAC / MP3）"
        raise DecodeError(f"无法读取音频 {src_path.name}：{exc}{hint}") from exc

    try:
        with snd:
            src_sr = int(snd.samplerate)
            channels = int(snd.channels)
            total_frames = int(snd.frames)
            if channels <= 0 or total_frames <= 0:
                raise DecodeError(f"音频无有效帧：{src_path.name}")

            start_frame = int(round((start or 0.0) * src_sr))
            if start_frame >= total_frames:
                raise DecodeError(
                    f"切片起点 {start:.3f}s 超出音频总时长 {total_frames / src_sr:.3f}s"
                    if start is not None
                    else "音频为空"
                )
            end_frame = total_frames
            if duration is not None:
                end_frame = min(total_frames, start_frame + int(round(duration * src_sr)))
            if end_frame <= start_frame:
                raise DecodeError("选定切片为空（时长不足 1 个采样帧）")

            resampler = None if src_sr == target_sr else StreamResampler(src_sr, target_sr)
            # 切片重采样时向两侧各多读一段上下文（左侧对齐 down 的整数倍），消除边界零填充瞬态
            seek_frame = start_frame
            read_end = end_frame
            to_drop = 0
            expected_out = end_frame - start_frame
            if resampler is not None:
                preroll = max(256, (resampler.ctx + resampler.half + 1) * 2)
                if start_frame > 0:
                    seek_frame = max(0, ((start_frame - preroll) // resampler.down) * resampler.down)
                    to_drop = ((start_frame - seek_frame) * resampler.up) // resampler.down
                read_end = min(total_frames, end_frame + preroll)
                expected_out = int(round((end_frame - start_frame) * target_sr / src_sr))
            snd.seek(seek_frame)
            remaining = read_end - seek_frame
            written = 0
            last_pct = -1

            def _report_progress(force: bool = False) -> None:
                nonlocal last_pct
                if progress_cb is None or expected_out <= 0:
                    return
                pct = min(100, int(written * 100 // expected_out))
                if force or pct >= last_pct + 5 or (pct == 100 and last_pct < 100):
                    last_pct = pct
                    progress_cb(int(written), int(expected_out))

            _report_progress(force=True)

            def _emit(buf_out: Any, pcm: Any) -> int:
                nonlocal to_drop, written
                if to_drop > 0 and len(pcm):
                    cut = min(len(pcm), to_drop)
                    pcm = pcm[cut:]
                    to_drop -= cut
                if len(pcm) and written < expected_out:
                    pcm = pcm[: expected_out - written]
                    buf_out.write(np.clip(pcm, -1.0, 1.0))
                    written += len(pcm)
                    _report_progress()
                return len(pcm)

            with sf.SoundFile(
                str(dst_path),
                mode="w",
                samplerate=target_sr,
                channels=1,
                subtype="PCM_16",
                format="WAV",
            ) as out:
                while remaining > 0 and written < expected_out:
                    want = min(block_frames, remaining)
                    block = snd.read(want, dtype="float32", always_2d=True)
                    got = block.shape[0]
                    if got == 0:
                        break
                    remaining -= got
                    mono = block.mean(axis=1) if channels > 1 else block[:, 0]
                    pcm_f = resampler.process(mono, final=False) if resampler else mono
                    _emit(out, pcm_f)
                if resampler is not None and written < expected_out:
                    _emit(out, resampler.process(None, final=True))
                out_frames = int(out.frames)
                if written < expected_out and out_frames > 0:
                    _report_progress(force=True)
    except DecodeError:
        raise
    except Exception as exc:
        raise DecodeError(f"解码 {src_path.name} 失败：{exc}") from exc

    if out_frames <= 0:
        raise DecodeError("解码后无有效音频数据")

    clip_start = start_frame / src_sr
    return {
        "path": str(dst_path),
        "sampleRate": target_sr,
        "channels": 1,
        "frames": out_frames,
        "duration": out_frames / float(target_sr),
        "sourceSampleRate": src_sr,
        "sourceChannels": channels,
        "sourceDuration": total_frames / float(src_sr),
        "clipStart": clip_start,
        "clipEnd": end_frame / float(src_sr),
    }


def read_wav_mono(wav_path: str | Path, max_seconds: float | None = None) -> tuple[Any, int]:
    """读取解码后的 16kHz 单声道 WAV 为 float32 numpy 数组（供流水线使用）。"""
    np, sf = _require_deps()
    path = Path(wav_path)
    try:
        with sf.SoundFile(str(path), mode="r") as snd:
            frames = snd.frames if max_seconds is None else min(
                snd.frames, int(round(max_seconds * snd.samplerate))
            )
            data = snd.read(frames, dtype="float32", always_2d=True)
            sr = int(snd.samplerate)
    except Exception as exc:
        raise DecodeError(f"读取 WAV 失败 {path}：{exc}") from exc
    mono = data.mean(axis=1) if data.shape[1] > 1 else data[:, 0]
    return np.ascontiguousarray(mono, dtype=np.float32), sr
