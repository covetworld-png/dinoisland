"""本地会议说话人标注 HTTP 服务（仅 Python 标准库，监听 127.0.0.1）。

路由：
  GET  /api/health
  GET  /api/jobs
  POST /api/jobs?k=auto&language=zh[&start=秒][&duration=秒]
  GET  /api/jobs/<id>
  GET  /api/jobs/<id>/result
  GET  /media/<id>
  GET  /editor/<id>
  GET  / 及静态资源（css/ js/ web/ assets/）
"""
from __future__ import annotations

import argparse
import copy
import ipaddress
import json
import mimetypes
import os
import queue
import re
import shutil
import signal
import socket
import sys
import threading
import time
import urllib.parse
import uuid
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, BinaryIO, Callable

PROJECT_ROOT = Path(__file__).resolve().parent.parent

try:  # 支持脚本与模块两种运行方式
    from . import funasr_pipeline
except ImportError:  # pragma: no cover
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import funasr_pipeline  # type: ignore

DEFAULT_CONFIG: dict[str, Any] = {
    "host": "127.0.0.1",
    "extraHosts": [],
    "port": 8765,
    "pythonBin": "/Users/robo/Documents/deepseek-harness/default-workspace/.venv/bin/python",
    "modelscopeCache": "/Users/robo/Documents/deepseek-harness/default-workspace/work/ms_cache",
    "runtimeDir": "data/runtime",
    "device": "cpu",
    "ncpu": 6,
    "marginThr": 0.04,
    "maxUploadBytes": 2 * 1024 * 1024 * 1024,
    "models": copy.deepcopy(funasr_pipeline.DEFAULT_MODELS),
}

ACTIVE_STATUSES = {"queued", "decoding", "transcribing", "diarizing"}
JOB_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
STATIC_FILES = {"index.html", "favicon.ico"}
STATIC_DIRS = {"css", "js", "web", "assets"}
ALLOWED_AUDIO_EXTS = {
    ".ogg",
    ".opus",
    ".wav",
    ".mp3",
    ".m4a",
    ".flac",
    ".aac",
    ".webm",
    ".mp4",
    ".aif",
    ".aiff",
    ".au",
    ".caf",
}
UPLOAD_CHUNK = 1024 * 1024
MAX_LOG_LINES = 200

MIME_OVERRIDES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wav": "audio/wav",
    ".svg": "image/svg+xml",
}


class JobError(ValueError):
    """任务参数或状态错误。"""


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="milliseconds")


def _parse_iso(value: Any) -> datetime | None:
    if not value or not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        return None


def _elapsed_seconds(start_iso: Any, end_iso: Any = None) -> float | None:
    """计算秒数差；end_iso 为空时取当前时间。缺失或非法时间返回 None。"""
    start_dt = _parse_iso(start_iso)
    if start_dt is None:
        return None
    end_dt = (_parse_iso(end_iso) if end_iso else None) or datetime.now().astimezone()
    if start_dt.tzinfo is None:
        start_dt = start_dt.astimezone()
    if end_dt.tzinfo is None:
        end_dt = end_dt.astimezone()
    return max(0.0, (end_dt - start_dt).total_seconds())


def _stage_initial_progress(stage: str) -> dict[str, Any] | None:
    if stage == "decoding":
        return funasr_pipeline.make_progress(0, 0, None, "frames", "解码 0%")
    if stage == "transcribing":
        return funasr_pipeline.make_progress(None, None, None, None, "模型整体推理中，暂无可信百分比")
    if stage == "diarizing":
        return funasr_pipeline.make_progress(None, None, None, None, "正在准备声纹预分组")
    return None


def atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def load_config(path: str | Path | None = None, project_root: Path = PROJECT_ROOT) -> dict[str, Any]:
    """加载配置：显式参数 > MEETING_CONFIG > config.json > config.example.json > 内置默认。"""
    cfg = copy.deepcopy(DEFAULT_CONFIG)
    chosen: Path | None = None
    if path:
        chosen = Path(path).expanduser()
        if not chosen.is_file():
            raise JobError(f"配置文件不存在：{chosen}")
    elif os.environ.get("MEETING_CONFIG"):
        chosen = Path(os.environ["MEETING_CONFIG"]).expanduser()
        if not chosen.is_file():
            raise JobError(f"MEETING_CONFIG 指向的配置不存在：{chosen}")
    else:
        for cand in (project_root / "config.json", project_root / "config.example.json"):
            if cand.is_file():
                chosen = cand
                break
    if chosen is not None:
        try:
            loaded = json.loads(chosen.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise JobError(f"配置文件解析失败 {chosen}：{exc}") from exc
        if not isinstance(loaded, dict):
            raise JobError(f"配置文件顶层必须是 JSON 对象：{chosen}")
        for key, val in loaded.items():
            if key == "models" and isinstance(val, dict):
                cfg["models"].update(val)
            else:
                cfg[key] = val

    rt = Path(cfg.get("runtimeDir", "data/runtime")).expanduser()
    if not rt.is_absolute():
        rt = project_root / rt
    cfg["runtimeDir"] = str(rt.resolve())
    cfg["port"] = int(cfg.get("port", 8765))
    cfg["maxUploadBytes"] = int(cfg.get("maxUploadBytes", DEFAULT_CONFIG["maxUploadBytes"]))
    cfg["extraHosts"] = validate_extra_hosts(cfg.get("extraHosts"))
    return cfg


def validate_bind_host(host: Any, *, allow_private: bool = False) -> str:
    """校验监听 IP：主 host 仅允许回环；extraHosts 允许回环或 RFC1918/ULA 私网 IP。

    显式拒绝空字符串、非法 IP 与通配地址（0.0.0.0 / ::）。
    注意 Python 3.12 中 0.0.0.0 与 :: 的 is_private 为 True，必须先拒绝 is_unspecified。
    """
    if not isinstance(host, str) or not host.strip():
        raise JobError("监听地址必须为非空 IP 字符串")
    h = host.strip()
    try:
        ip = ipaddress.ip_address(h)
    except ValueError as exc:
        raise JobError(f"非法监听 IP 地址：{host!r}") from exc
    if ip.is_unspecified:
        raise JobError(f"安全约束：禁止监听通配地址 {h}（0.0.0.0 / ::）")
    if ip.is_loopback:
        return str(ip)
    if allow_private and ip.is_private:
        return str(ip)
    if allow_private:
        raise JobError(f"安全约束：extraHosts 仅允许回环或私网 IP（RFC1918/ULA），拒绝 {h}")
    raise JobError(f"安全约束：主 host 仅允许监听回环地址（127.0.0.1），拒绝 {h}")


def validate_extra_hosts(raw: Any) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise JobError("extraHosts 必须是 IP 字符串列表")
    result: list[str] = []
    for item in raw:
        h = validate_bind_host(item, allow_private=True)
        if h not in result:
            result.append(h)
    return result


def is_valid_job_id(job_id: str) -> bool:
    return bool(JOB_ID_RE.fullmatch(job_id or ""))


def sanitize_upload_name(raw: str | None) -> tuple[str, str]:
    """解码 encodeURIComponent 文件名，剥离路径成分并校验音频扩展名。"""
    text = raw or "audio.wav"
    try:
        decoded = urllib.parse.unquote(text, errors="strict")
    except (UnicodeDecodeError, ValueError):
        decoded = text
    if "\x00" in decoded:
        raise JobError("文件名包含非法空字符")
    name = os.path.basename(decoded.replace("\\", "/")).strip()
    if name in ("", ".", ".."):
        name = "audio.wav"
    ext = Path(name).suffix.lower()
    if not ext:
        ext = ".wav"
        name = f"{name}.wav"
    if ext not in ALLOWED_AUDIO_EXTS:
        raise JobError(f"不支持的音频格式 {ext}，支持：{', '.join(sorted(ALLOWED_AUDIO_EXTS))}")
    return name[:200], ext


def safe_static_path(root: Path, url_path: str) -> Path | None:
    """将 URL 路径映射为项目内白名单静态文件，拒绝路径穿越与敏感目录。"""
    try:
        decoded = urllib.parse.unquote(url_path, errors="strict")
    except (UnicodeDecodeError, ValueError):
        return None
    if "\x00" in decoded or "\\" in decoded:
        return None
    rel = decoded.lstrip("/")
    if not rel or rel.endswith("/"):
        rel = f"{rel}index.html"
    parts = Path(rel).parts
    if any(p in ("", ".", "..") or p.startswith(".") for p in parts):
        return None
    if parts[0] not in STATIC_DIRS and rel not in STATIC_FILES:
        return None
    root_resolved = root.resolve()
    target = (root_resolved / rel).resolve()
    try:
        target.relative_to(root_resolved)
    except ValueError:
        return None
    return target


class JobStore:
    """基于 data/runtime/<jobId>/job.json 的持久化任务仓库（线程安全、原子写入）。"""

    def __init__(self, runtime_dir: str | Path):
        self.runtime_dir = Path(runtime_dir).expanduser().resolve()
        self.runtime_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._load_existing()

    def _load_existing(self) -> None:
        for child in sorted(self.runtime_dir.iterdir()):
            if not child.is_dir() or not is_valid_job_id(child.name):
                continue
            job_file = child / "job.json"
            if not job_file.is_file():
                continue
            try:
                job = json.loads(job_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(job, dict) or job.get("jobId") != child.name:
                continue
            status = job.get("status")
            changed = False
            if status in ACTIVE_STATUSES:
                stage = job.get("stage") or status
                job["status"] = "failed"
                job["stage"] = stage
                job["error"] = f"服务重启导致任务在 {stage} 阶段中断，请重新创建任务"
                job["message"] = "任务已中断"
                job["finishedAt"] = now_iso()
                changed = True
            elif status == "ready":
                if not (child / "result.json").is_file() or not (child / "audio16k.wav").is_file():
                    job["status"] = "failed"
                    job["error"] = "标注结果或播放音频文件缺失"
                    job["message"] = "结果文件缺失"
                    job["finishedAt"] = job.get("finishedAt") or now_iso()
                    changed = True
            if changed:
                job["updatedAt"] = now_iso()
                self._write_job(job)
            self._jobs[child.name] = job

    def job_dir(self, job_id: str) -> Path:
        if not is_valid_job_id(job_id):
            raise JobError(f"非法任务 ID：{job_id!r}")
        path = (self.runtime_dir / job_id).resolve()
        try:
            path.relative_to(self.runtime_dir)
        except ValueError as exc:
            raise JobError(f"非法任务路径：{job_id!r}") from exc
        return path

    def _write_job(self, job: dict[str, Any]) -> None:
        atomic_write_json(self.job_dir(job["jobId"]) / "job.json", job)

    def create_job(
        self,
        filename: str,
        source_ext: str,
        k: str | int = "auto",
        language: str = "zh",
        start: float | None = None,
        duration: float | None = None,
        sensitivity: str = funasr_pipeline.DEFAULT_SENSITIVITY,
    ) -> dict[str, Any]:
        k_val = funasr_pipeline.validate_k(k)
        sens_key = funasr_pipeline.validate_sensitivity(sensitivity)
        if start is not None and (not (start >= 0) or start == float("inf")):
            raise JobError("start 必须为 >= 0 的有限秒数")
        if duration is not None and (not (duration > 0) or duration == float("inf")):
            raise JobError("duration 必须为 > 0 的有限秒数")
        if not language or not re.fullmatch(r"[A-Za-z-]{1,16}", language):
            raise JobError(f"非法语言参数：{language!r}")

        with self._lock:
            ts = datetime.now().strftime("%Y%m%d-%H%M%S")
            job_id = f"{ts}-{uuid.uuid4().hex[:6]}"
            jdir = self.job_dir(job_id)
            jdir.mkdir(parents=True, exist_ok=False)
            now = now_iso()
            job = {
                "jobId": job_id,
                "status": "queued",
                "stage": "queued",
                "message": "已接收音频，等待处理",
                "filename": filename,
                "sourceFile": f"source{source_ext}",
                "sizeBytes": 0,
                "duration": None,
                "k": k_val,
                "speakerCount": None,
                "params": {
                    "k": k_val,
                    "language": language,
                    "start": start,
                    "duration": duration,
                    "sensitivity": sens_key,
                },
                "error": None,
                "createdAt": now,
                "updatedAt": now,
                "startedAt": None,
                "finishedAt": None,
                "stageStartedAt": now,
                "progress": None,
                "logs": [],
            }
            self._write_job(job)
            self._jobs[job_id] = job
            return copy.deepcopy(job)

    def discard(self, job_id: str) -> None:
        """清理上传未完成的临时任务目录（仅限 runtime_dir 内当前 jobId）。"""
        with self._lock:
            jdir = self.job_dir(job_id)
            self._jobs.pop(job_id, None)
            if jdir.is_dir() and jdir.parent == self.runtime_dir:
                shutil.rmtree(jdir, ignore_errors=True)

    def get(self, job_id: str) -> dict[str, Any] | None:
        if not is_valid_job_id(job_id):
            return None
        with self._lock:
            job = self._jobs.get(job_id)
            return copy.deepcopy(job) if job is not None else None

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            jobs = sorted(
                self._jobs.values(),
                key=lambda j: (j.get("createdAt", ""), j.get("jobId", "")),
                reverse=True,
            )
            return copy.deepcopy(jobs)

    def update(self, job_id: str, **fields: Any) -> dict[str, Any]:
        with self._lock:
            if job_id not in self._jobs:
                raise JobError(f"任务不存在：{job_id}")
            job = self._jobs[job_id]
            now = now_iso()
            new_stage = fields.get("stage")
            if new_stage is not None and new_stage != job.get("stage"):
                fields.setdefault("stageStartedAt", now)
                if "progress" not in fields:
                    fields["progress"] = None
            job.update(fields)
            job["updatedAt"] = now
            self._write_job(job)
            return copy.deepcopy(job)

    def append_log(self, job_id: str, message: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            logs = job.setdefault("logs", [])
            logs.append(f"[{datetime.now().strftime('%H:%M:%S')}] {message}")
            if len(logs) > MAX_LOG_LINES:
                del logs[: len(logs) - MAX_LOG_LINES]
            job["updatedAt"] = now_iso()
            self._write_job(job)

    @staticmethod
    def public(job: dict[str, Any]) -> dict[str, Any]:
        job_id = job["jobId"]
        status = job.get("status")
        started_at = job.get("startedAt")
        finished_at = job.get("finishedAt")
        stage_started_at = job.get("stageStartedAt")
        elapsed = _elapsed_seconds(started_at, finished_at) if started_at else None
        stage_elapsed = _elapsed_seconds(stage_started_at, finished_at) if stage_started_at else None
        progress = copy.deepcopy(job.get("progress"))

        eta: float | None = None
        if (
            status not in ("ready", "failed")
            and finished_at is None
            and isinstance(progress, dict)
            and stage_elapsed is not None
        ):
            pct = progress.get("percent")
            if isinstance(pct, (int, float)) and not isinstance(pct, bool) and 0 < pct < 100:
                eta = round(stage_elapsed * (100.0 - pct) / pct, 1)

        logs = job.get("logs") or []
        last_log = logs[-1] if logs else None
        return {
            "jobId": job_id,
            "status": status,
            "stage": job.get("stage"),
            "message": job.get("message"),
            "filename": job.get("filename"),
            "duration": job.get("duration"),
            "k": job.get("speakerCount") if status == "ready" else job.get("k"),
            "requestedK": job.get("k"),
            "speakerCount": job.get("speakerCount"),
            "sensitivity": (job.get("params") or {}).get("sensitivity"),
            "error": job.get("error"),
            "editorUrl": f"editor/{job_id}",
            "resultUrl": f"api/jobs/{job_id}/result",
            "audioUrl": f"media/{job_id}",
            "createdAt": job.get("createdAt"),
            "updatedAt": job.get("updatedAt"),
            "startedAt": started_at,
            "finishedAt": finished_at,
            "elapsedSec": round(elapsed, 2) if elapsed is not None else None,
            "stageElapsedSec": round(stage_elapsed, 2) if stage_elapsed is not None else None,
            "progress": progress,
            "etaSec": eta,
            "lastLog": last_log,
        }


def execute_job(
    store: JobStore,
    job_id: str,
    config: dict[str, Any],
    on_event: Callable[[str, str], None] | None = None,
) -> dict[str, Any]:
    """执行单个任务（HTTP 后台 worker 与 scripts/preload_job.py 共用）。"""
    job = store.get(job_id)
    if job is None:
        raise JobError(f"任务不存在：{job_id}")
    jdir = store.job_dir(job_id)
    source_path = jdir / job["sourceFile"]
    params = job.get("params", {})

    store.update(job_id, startedAt=now_iso(), finishedAt=None)

    def on_stage(stage: str, message: str) -> None:
        store.update(
            job_id,
            status=stage,
            stage=stage,
            message=message,
            progress=_stage_initial_progress(stage),
        )
        store.append_log(job_id, message)
        if on_event is not None:
            on_event("stage", f"({stage}) {message}")

    def on_log(message: str) -> None:
        store.append_log(job_id, message)
        if on_event is not None:
            on_event("log", message)

    def on_progress(progress: dict[str, Any]) -> None:
        store.update(job_id, progress=progress)
        if on_event is not None:
            on_event("progress", str(progress.get("detail", "")))

    try:
        if not source_path.is_file():
            raise JobError(f"源音频文件缺失：{source_path.name}")
        payload = funasr_pipeline.run_pipeline(
            job_dir=jdir,
            source_path=source_path,
            k=params.get("k", "auto"),
            language=params.get("language", "zh"),
            start=params.get("start"),
            duration=params.get("duration"),
            config=config,
            stage_cb=on_stage,
            log_cb=on_log,
            progress_cb=on_progress,
            sensitivity=params.get("sensitivity") or funasr_pipeline.DEFAULT_SENSITIVITY,
        )
        payload.setdefault("meta", {})["filename"] = job.get("filename")
        atomic_write_json(jdir / "result.json", payload)
        return store.update(
            job_id,
            status="ready",
            stage="ready",
            message=f"处理完成：{len(payload['segments'])} 句，{payload['k']} 位说话人",
            duration=payload["duration"],
            speakerCount=payload["k"],
            error=None,
            finishedAt=now_iso(),
            progress=funasr_pipeline.make_progress(100, None, None, None, "处理完成"),
        )
    except Exception as exc:
        current = store.get(job_id) or {}
        stage = current.get("stage") or "queued"
        msg = str(exc).strip() or exc.__class__.__name__
        store.append_log(job_id, f"失败（{stage}）：{msg}")
        return store.update(
            job_id,
            status="failed",
            stage=stage,
            error=msg,
            message=f"处理失败（{stage}）",
            finishedAt=now_iso(),
        )


class JobRunner:
    """单后台线程 FIFO 队列：避免多个 FunASR 模型并发争抢 CPU 与内存。"""

    def __init__(self, store: JobStore, config: dict[str, Any]):
        self.store = store
        self.config = config
        self._queue: queue.Queue[str] = queue.Queue()
        self._thread = threading.Thread(target=self._loop, name="job-runner", daemon=True)
        self._started = False

    def start(self) -> None:
        if not self._started:
            self._started = True
            self._thread.start()

    def submit(self, job_id: str) -> None:
        self._queue.put(job_id)

    def _loop(self) -> None:
        while True:
            job_id = self._queue.get()
            try:
                execute_job(self.store, job_id, self.config)
            except Exception as exc:  # pragma: no cover - 兜底保护 worker 不退出
                print(f"[job-runner] 未捕获异常 {job_id}: {exc}", file=sys.stderr, flush=True)
            finally:
                self._queue.task_done()


class MeetingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        config: dict[str, Any],
        store: JobStore,
        runner: JobRunner,
        project_root: Path = PROJECT_ROOT,
        health_checker: Callable[[dict[str, Any]], list[dict[str, Any]]] | None = None,
        quiet: bool = False,
    ):
        self.extra_servers: list[MeetingHTTPServer] = []
        self._extra_threads: list[threading.Thread] = []
        self._serving = threading.Event()
        self.warnings: list[str] = []
        if ":" in server_address[0]:
            self.address_family = socket.AF_INET6
        super().__init__(server_address, RequestHandler)
        self.config = config
        self.store = store
        self.runner = runner
        self.project_root = project_root
        self.health_checker = health_checker or funasr_pipeline.check_runtime
        self.quiet = quiet

    def serve_forever(self, poll_interval: float = 0.5) -> None:
        self._serving.set()
        try:
            super().serve_forever(poll_interval=poll_interval)
        finally:
            self._serving.clear()

    def add_extra_listener(self, host: str, port: int) -> MeetingHTTPServer | None:
        """在同一端口为私网/回环地址启动额外 HTTP 服务；地址不可用时告警并跳过。"""
        h = validate_bind_host(host, allow_private=True)
        try:
            srv = MeetingHTTPServer(
                (h, port),
                self.config,
                self.store,
                self.runner,
                project_root=self.project_root,
                health_checker=self.health_checker,
                quiet=self.quiet,
            )
        except OSError as exc:
            msg = f"额外监听地址 {h}:{port} 不可用（{exc}），已跳过；其余监听继续运行"
            self.warnings.append(msg)
            print(f"警告：{msg}", file=sys.stderr, flush=True)
            return None
        self.extra_servers.append(srv)
        t = threading.Thread(
            target=self._serve_extra,
            args=(srv,),
            name=f"http-extra-{h}-{srv.server_address[1]}",
            daemon=True,
        )
        self._extra_threads.append(t)
        t.start()
        return srv

    @staticmethod
    def _serve_extra(srv: MeetingHTTPServer) -> None:
        try:
            srv.serve_forever(poll_interval=0.3)
        except Exception as exc:  # pragma: no cover - 后台服务异常退出记录
            print(
                f"错误：额外监听 {srv.server_address} 异常退出：{exc}",
                file=sys.stderr,
                flush=True,
            )

    def shutdown(self) -> None:
        for srv in list(self.extra_servers):
            srv.shutdown()
        # BaseServer.__init__ 未置位 __is_shut_down：未运行 serve_forever 时调用 super().shutdown() 会死锁
        if self._serving.is_set():
            super().shutdown()

    def shutdown_all(self) -> None:
        self.shutdown()

    def server_close(self) -> None:
        for srv in list(getattr(self, "extra_servers", [])):
            srv.server_close()
        super().server_close()

    def server_close_all(self) -> None:
        self.server_close()


class RequestHandler(BaseHTTPRequestHandler):
    server: MeetingHTTPServer
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        if not self.server.quiet:
            sys.stderr.write(
                f"[{datetime.now().strftime('%H:%M:%S')}] {self.address_string()} {fmt % args}\n"
            )

    # ------------------------------------------------------------------
    # 响应辅助
    # ------------------------------------------------------------------
    def _send_json(self, status: int, payload: dict[str, Any], head_only: bool = False) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def _send_error(self, code: int, message: str, **extra: Any) -> None:
        self._send_json(code, {"error": message, **extra})

    def _serve_file(
        self,
        path: Path,
        content_type: str | None = None,
        head_only: bool = False,
        allow_range: bool = False,
        not_found_msg: str = "文件不存在",
    ) -> None:
        if not path.is_file():
            self._send_error(HTTPStatus.NOT_FOUND, not_found_msg)
            return
        try:
            size = path.stat().st_size
            f = open(path, "rb")
        except OSError as exc:
            self._send_error(HTTPStatus.INTERNAL_SERVER_ERROR, f"读取文件失败：{exc}")
            return

        ctype = (
            content_type
            or MIME_OVERRIDES.get(path.suffix.lower())
            or mimetypes.guess_type(str(path))[0]
            or "application/octet-stream"
        )
        status = HTTPStatus.OK
        start, end = 0, max(0, size - 1)
        range_header = self.headers.get("Range") if allow_range else None

        with f:
            if range_header:
                if not range_header.startswith("bytes=") or "," in range_header:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                spec = range_header[6:].strip()
                m = re.fullmatch(r"(\d*)-(\d*)", spec)
                if not m or (not m.group(1) and not m.group(2)) or size == 0:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if not m.group(1):  # 后缀范围 bytes=-N
                    suffix = int(m.group(2))
                    if suffix <= 0:
                        self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                        self.send_header("Content-Range", f"bytes */{size}")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    start = max(0, size - suffix)
                    end = size - 1
                else:
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else size - 1
                    end = min(end, size - 1)
                if start >= size or start > end:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = HTTPStatus.PARTIAL_CONTENT

            length = end - start + 1 if size > 0 else 0
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(length))
            self.send_header("X-Content-Type-Options", "nosniff")
            if allow_range:
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Cache-Control", "no-cache")
                if status == HTTPStatus.PARTIAL_CONTENT:
                    self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            else:
                self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            if head_only or length == 0:
                return
            try:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                # 浏览器拖动音频进度条时会主动断开旧连接，属正常现象
                pass

    # ------------------------------------------------------------------
    # 路由分发
    # ------------------------------------------------------------------
    def do_GET(self) -> None:  # noqa: N802
        self._dispatch(head_only=False)

    def do_HEAD(self) -> None:  # noqa: N802
        self._dispatch(head_only=True)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/api/jobs":
            self._handle_create_job(urllib.parse.parse_qs(parsed.query))
        else:
            self._send_error(HTTPStatus.NOT_FOUND, "接口不存在")

    def _dispatch(self, head_only: bool) -> None:
        try:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            if path == "/api/health":
                checks = self.server.health_checker(self.server.config)
                safe_cfg = {
                    k: self.server.config.get(k)
                    for k in (
                        "host",
                        "extraHosts",
                        "port",
                        "pythonBin",
                        "modelscopeCache",
                        "runtimeDir",
                        "device",
                        "ncpu",
                        "marginThr",
                        "maxUploadBytes",
                        "models",
                    )
                }
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": all(c.get("ok") for c in checks),
                        "checks": checks,
                        "config": safe_cfg,
                    },
                    head_only=head_only,
                )
                return
            if path == "/api/jobs":
                jobs = [self.server.store.public(j) for j in self.server.store.list()]
                self._send_json(HTTPStatus.OK, {"jobs": jobs}, head_only=head_only)
                return

            m = re.fullmatch(r"/api/jobs/([^/]+)/result", path)
            if m:
                self._handle_result(m.group(1), head_only)
                return
            m = re.fullmatch(r"/api/jobs/([^/]+)", path)
            if m:
                self._handle_job_status(m.group(1), head_only)
                return
            m = re.fullmatch(r"/media/([^/]+)", path)
            if m:
                self._handle_media(m.group(1), head_only)
                return
            m = re.fullmatch(r"/editor/([^/]+)", path)
            if m:
                self._handle_editor(m.group(1), head_only)
                return
            if path.startswith(("/api/", "/media/", "/editor/")):
                self._send_error(HTTPStatus.NOT_FOUND, "资源不存在")
                return

            static_path = safe_static_path(self.server.project_root, path)
            if static_path is None:
                self._send_error(HTTPStatus.NOT_FOUND, "页面或静态资源不存在")
                return
            self._serve_file(
                static_path, head_only=head_only, not_found_msg="页面或静态资源不存在"
            )
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # pragma: no cover - 防止单请求异常拖垮服务
            try:
                self._send_error(HTTPStatus.INTERNAL_SERVER_ERROR, f"服务器内部错误：{exc}")
            except Exception:
                pass

    # ------------------------------------------------------------------
    # API 处理
    # ------------------------------------------------------------------
    def _handle_job_status(self, job_id: str, head_only: bool) -> None:
        if not is_valid_job_id(job_id):
            self._send_error(HTTPStatus.BAD_REQUEST, "非法任务 ID")
            return
        job = self.server.store.get(job_id)
        if job is None:
            self._send_error(HTTPStatus.NOT_FOUND, "任务不存在")
            return
        self._send_json(HTTPStatus.OK, self.server.store.public(job), head_only=head_only)

    def _handle_result(self, job_id: str, head_only: bool) -> None:
        if not is_valid_job_id(job_id):
            self._send_error(HTTPStatus.BAD_REQUEST, "非法任务 ID")
            return
        job = self.server.store.get(job_id)
        if job is None:
            self._send_error(HTTPStatus.NOT_FOUND, "任务不存在")
            return
        if job.get("status") != "ready":
            self._send_error(
                HTTPStatus.CONFLICT,
                "任务尚未完成",
                status=job.get("status"),
                stage=job.get("stage"),
                taskError=job.get("error"),
            )
            return
        result_file = self.server.store.job_dir(job_id) / "result.json"
        if not result_file.is_file():
            self._send_error(HTTPStatus.NOT_FOUND, "标注结果文件缺失")
            return
        try:
            payload = json.loads(result_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            self._send_error(HTTPStatus.INTERNAL_SERVER_ERROR, f"结果文件损坏：{exc}")
            return
        if isinstance(payload, dict):
            # 统一覆盖为相对路径，兼容旧任务落盘的 /media/... 在 /mj/ 子路径反代下解析
            payload["jobId"] = job_id
            payload["audioUrl"] = f"media/{job_id}"
        self._send_json(HTTPStatus.OK, payload, head_only=head_only)

    def _handle_media(self, job_id: str, head_only: bool) -> None:
        if not is_valid_job_id(job_id):
            self._send_error(HTTPStatus.BAD_REQUEST, "非法任务 ID")
            return
        if self.server.store.get(job_id) is None:
            self._send_error(HTTPStatus.NOT_FOUND, "任务不存在")
            return
        wav_path = self.server.store.job_dir(job_id) / "audio16k.wav"
        self._serve_file(
            wav_path,
            content_type="audio/wav",
            head_only=head_only,
            allow_range=True,
            not_found_msg="播放音频尚未生成或不存在",
        )

    def _handle_editor(self, job_id: str, head_only: bool) -> None:
        if not is_valid_job_id(job_id):
            self._send_error(HTTPStatus.BAD_REQUEST, "非法任务 ID")
            return
        if self.server.store.get(job_id) is None:
            self._send_error(HTTPStatus.NOT_FOUND, "任务不存在")
            return
        editor_file = self.server.project_root / "web" / "editor.html"
        self._serve_file(
            editor_file,
            content_type="text/html; charset=utf-8",
            head_only=head_only,
            not_found_msg="标注页 web/editor.html 尚未就绪",
        )

    def _handle_create_job(self, query: dict[str, list[str]]) -> None:
        k_raw = query.get("k", ["auto"])[0]
        language = query.get("language", ["zh"])[0].strip() or "zh"
        sensitivity_raw = query.get("sensitivity", [funasr_pipeline.DEFAULT_SENSITIVITY])[0]
        try:
            k_val = funasr_pipeline.validate_k(k_raw)
            sens_key = funasr_pipeline.validate_sensitivity(sensitivity_raw)
            start = self._parse_optional_float(query.get("start", [None])[0], "start", minimum=0.0)
            duration = self._parse_optional_float(
                query.get("duration", [None])[0], "duration", minimum=0.0, strict_min=True
            )
            filename, ext = sanitize_upload_name(self.headers.get("X-Filename"))
        except (JobError, ValueError) as exc:
            self._send_error(HTTPStatus.BAD_REQUEST, str(exc))
            return

        failed_checks = [
            c for c in self.server.health_checker(self.server.config) if not c.get("ok")
        ]
        if failed_checks:
            self.close_connection = True
            self._send_error(
                HTTPStatus.SERVICE_UNAVAILABLE,
                "运行环境或本地模型缓存缺失，无法创建任务",
                missing=failed_checks,
            )
            return

        cl_header = self.headers.get("Content-Length")
        if cl_header is None:
            self.close_connection = True
            self._send_error(HTTPStatus.LENGTH_REQUIRED, "缺少 Content-Length")
            return
        try:
            content_length = int(cl_header)
        except ValueError:
            self.close_connection = True
            self._send_error(HTTPStatus.BAD_REQUEST, "非法 Content-Length")
            return
        if content_length <= 0:
            self.close_connection = True
            self._send_error(HTTPStatus.BAD_REQUEST, "音频内容为空")
            return
        max_bytes = int(self.server.config.get("maxUploadBytes", DEFAULT_CONFIG["maxUploadBytes"]))
        if content_length > max_bytes:
            self.close_connection = True
            self._send_error(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                f"音频超过大小限制（{content_length} > {max_bytes} 字节）",
            )
            return

        try:
            job = self.server.store.create_job(
                filename=filename,
                source_ext=ext,
                k=k_val,
                language=language,
                start=start,
                duration=duration,
                sensitivity=sens_key,
            )
        except (JobError, ValueError) as exc:
            self._send_error(HTTPStatus.BAD_REQUEST, str(exc))
            return

        job_id = job["jobId"]
        jdir = self.server.store.job_dir(job_id)
        part_path = jdir / f".upload{ext}.part"
        final_path = jdir / f"source{ext}"
        written = 0
        try:
            with open(part_path, "wb") as out:
                remaining = content_length
                while remaining > 0:
                    chunk = self.rfile.read(min(UPLOAD_CHUNK, remaining))
                    if not chunk:
                        raise JobError("上传中断：请求体长度不足")
                    out.write(chunk)
                    written += len(chunk)
                    remaining -= len(chunk)
            os.replace(part_path, final_path)
            self.server.store.update(job_id, sizeBytes=written)
        except Exception as exc:
            self.server.store.discard(job_id)
            self._send_error(HTTPStatus.BAD_REQUEST, f"音频保存失败：{exc}")
            return

        self.server.runner.submit(job_id)
        self._send_json(HTTPStatus.ACCEPTED, {"jobId": job_id, "status": "queued"})

    @staticmethod
    def _parse_optional_float(
        raw: str | None, name: str, minimum: float, strict_min: bool = False
    ) -> float | None:
        if raw is None or raw == "":
            return None
        try:
            val = float(raw)
        except ValueError as exc:
            raise JobError(f"{name} 必须是数字") from exc
        if val != val or val in (float("inf"), float("-inf")):
            raise JobError(f"{name} 必须是有限数字")
        if (strict_min and val <= minimum) or (not strict_min and val < minimum):
            op = ">" if strict_min else ">="
            raise JobError(f"{name} 必须 {op} {minimum}")
        return val


def create_server(
    config: dict[str, Any],
    store: JobStore | None = None,
    runner: JobRunner | None = None,
    host: str | None = None,
    port: int | None = None,
    project_root: Path = PROJECT_ROOT,
    health_checker: Callable[[dict[str, Any]], list[dict[str, Any]]] | None = None,
    quiet: bool = False,
    extra_hosts: list[str] | None = None,
) -> MeetingHTTPServer:
    cfg = copy.deepcopy(config)
    bind_host = validate_bind_host(host or str(cfg.get("host", "127.0.0.1")), allow_private=False)
    extras = validate_extra_hosts(cfg.get("extraHosts") if extra_hosts is None else extra_hosts)
    bind_port = int(cfg.get("port", 8765) if port is None else port)
    job_store = store or JobStore(cfg["runtimeDir"])
    job_runner = runner or JobRunner(job_store, cfg)
    httpd = MeetingHTTPServer(
        (bind_host, bind_port),
        cfg,
        job_store,
        job_runner,
        project_root=project_root,
        health_checker=health_checker,
        quiet=quiet,
    )
    # 指定固定端口时共享同一端口；port=0（测试）时各自分配独立临时端口，避免回环地址冲突
    extra_port = bind_port if bind_port > 0 else 0
    for extra_host in extras:
        if bind_port > 0 and extra_host == bind_host:
            continue
        httpd.add_extra_listener(extra_host, extra_port)
    return httpd


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="本地会议说话人标注服务")
    parser.add_argument("--config", help="配置文件路径（默认读取项目 config.json / config.example.json）")
    parser.add_argument("--host", help="监听地址（仅允许 127.0.0.1 等回环地址）")
    parser.add_argument("--port", type=int, help="监听端口，默认 8765")
    args = parser.parse_args(argv)

    try:
        cfg = load_config(args.config)
        httpd = create_server(cfg, host=args.host, port=args.port)
    except (JobError, OSError) as exc:
        print(f"启动失败：{exc}", file=sys.stderr)
        return 1

    httpd.runner.start()
    host, port = httpd.server_address[:2]
    checks = httpd.health_checker(cfg)
    bad = [c for c in checks if not c.get("ok")]
    print(f"会议说话人标注服务已启动：http://{host}:{port}/", flush=True)
    for srv in httpd.extra_servers:
        eh, ep = srv.server_address[:2]
        print(f"额外私网监听已启动：http://{eh}:{ep}/（共享同一任务队列）", flush=True)
    print(f"运行时目录：{cfg['runtimeDir']}", flush=True)
    if bad:
        print("环境检查存在缺失项（可在 /api/health 查看）：", file=sys.stderr, flush=True)
        for c in bad:
            print(f"  - {c['name']}: {c['message']} ({c.get('path') or '-'})", file=sys.stderr, flush=True)

    def _stop(signum: int, _frame: Any) -> None:
        print(f"\n收到信号 {signum}，正在关闭服务...", flush=True)
        threading.Thread(target=httpd.shutdown_all, daemon=True).start()

    signal.signal(signal.SIGINT, _stop)
    signal.signal(signal.SIGTERM, _stop)
    exit_code = 0
    try:
        httpd.serve_forever(poll_interval=0.3)
    except Exception as exc:
        print(f"错误：主 HTTP 服务异常退出：{exc}", file=sys.stderr, flush=True)
        exit_code = 1
    finally:
        httpd.shutdown_all()
        httpd.server_close_all()
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
