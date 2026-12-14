#!/usr/bin/env python3
"""不经过 HTTP，直接对本地音频执行同一流水线并生成 ready/failed 任务。

示例：
  /Users/robo/Documents/deepseek-harness/default-workspace/.venv/bin/python \
    scripts/preload_job.py --audio /Users/robo/Downloads/1797230333.ogg \
    --start 600 --duration 180 --k auto
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT / "server"))

import app as backend  # noqa: E402
import funasr_pipeline  # noqa: E402


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="本地音频预加载转写与说话人预分组")
    parser.add_argument("--audio", required=True, help="本地音频文件路径（只读，不修改源文件）")
    parser.add_argument("--start", type=float, default=None, help="可选起始秒数（>= 0）")
    parser.add_argument("--duration", type=float, default=None, help="可选截取时长（> 0 秒）")
    parser.add_argument("--k", default="auto", help="说话人数：auto 或 1~8（默认 auto）")
    parser.add_argument(
        "--sensitivity",
        default="standard",
        help="分人灵敏度：conservative / standard / sensitive（默认 standard）",
    )
    parser.add_argument("--language", default="zh", help="语言标记，默认 zh")
    parser.add_argument("--config", default=None, help="可选配置文件路径")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    audio_path = Path(args.audio).expanduser().resolve()
    if not audio_path.is_file():
        print(f"错误：音频文件不存在：{audio_path}", file=sys.stderr)
        return 2
    if args.start is not None and args.start < 0:
        print("错误：--start 必须 >= 0", file=sys.stderr)
        return 2
    if args.duration is not None and args.duration <= 0:
        print("错误：--duration 必须 > 0", file=sys.stderr)
        return 2
    try:
        k_val = funasr_pipeline.validate_k(args.k)
        sens_key = funasr_pipeline.validate_sensitivity(args.sensitivity)
        filename, ext = backend.sanitize_upload_name(audio_path.name)
        cfg = backend.load_config(args.config, project_root=PROJECT_ROOT)
    except (backend.JobError, ValueError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 2

    failed = [c for c in funasr_pipeline.check_runtime(cfg) if not c.get("ok")]
    if failed:
        print("错误：运行环境或本地模型缓存缺失：", file=sys.stderr)
        for c in failed:
            print(f"  - {c['name']}: {c['message']} ({c.get('path') or '-'})", file=sys.stderr)
        return 2

    store = backend.JobStore(cfg["runtimeDir"])
    job = store.create_job(
        filename=filename,
        source_ext=ext,
        k=k_val,
        language=args.language,
        start=args.start,
        duration=args.duration,
        sensitivity=sens_key,
    )
    job_id = job["jobId"]
    jdir = store.job_dir(job_id)
    dst = jdir / job["sourceFile"]
    try:
        shutil.copyfile(audio_path, dst)
        store.update(job_id, sizeBytes=dst.stat().st_size)
    except OSError as exc:
        store.discard(job_id)
        print(f"错误：复制音频失败：{exc}", file=sys.stderr)
        return 1

    print(f"已创建任务 {job_id}", flush=True)
    print(f"  源文件：{audio_path}", flush=True)
    print(
        f"  参数：k={k_val}, sensitivity={sens_key}, language={args.language}, "
        f"start={args.start}, duration={args.duration}",
        flush=True,
    )

    t0 = time.monotonic()

    def on_event(kind: str, message: str) -> None:
        prefix = "" if kind == "stage" else "  "
        print(f"[{time.monotonic() - t0:6.1f}s] {prefix}{message}", flush=True)

    final = backend.execute_job(store, job_id, cfg, on_event=on_event)
    elapsed = round(time.monotonic() - t0, 2)
    summary = {
        **store.public(final),
        "elapsedSec": elapsed,
        "jobDir": str(jdir),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
    return 0 if final.get("status") == "ready" else 1


if __name__ == "__main__":
    raise SystemExit(main())
