"""004-18 会议说话人标注后端单元测试（不加载模型、不访问网络）。

运行方式：
  /Users/robo/Documents/deepseek-harness/default-workspace/.venv/bin/python \
    -B -m unittest discover -s tests -v
"""
from __future__ import annotations

import base64
import http.client
import json
import math
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
import wave
from pathlib import Path
from unittest import mock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT / "server"))

import app as backend  # noqa: E402
import decode_audio  # noqa: E402
import funasr_pipeline as fp  # noqa: E402


def write_pcm16_wav(
    path: Path,
    sr: int,
    channels: int,
    duration: float,
    freq: float = 440.0,
    phase_offset: float = 0.0,
) -> None:
    import numpy as np

    n = int(round(sr * duration))
    t = phase_offset + np.arange(n, dtype=np.float64) / sr
    if channels == 1:
        data = (0.5 * np.sin(2 * math.pi * freq * t))[:, None]
    else:
        left = 0.5 * np.sin(2 * math.pi * freq * t)
        right = 0.3 * np.sin(2 * math.pi * (freq * 2) * t)
        data = np.stack([left, right], axis=1)
    pcm = np.clip(np.round(data * 32767.0), -32768, 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


class DecodeAudioTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_stereo_24k_resample_and_slice(self) -> None:
        src = self.root / "stereo24k.wav"
        dst = self.root / "out" / "audio16k.wav"
        write_pcm16_wav(src, sr=24000, channels=2, duration=1.5, freq=440.0)

        info = decode_audio.decode_to_wav(src, dst, start=0.25, duration=0.5)
        self.assertEqual(info["sampleRate"], 16000)
        self.assertEqual(info["channels"], 1)
        self.assertEqual(info["sourceSampleRate"], 24000)
        self.assertEqual(info["sourceChannels"], 2)
        self.assertEqual(info["frames"], 8000)
        self.assertAlmostEqual(info["duration"], 0.5, places=4)
        self.assertAlmostEqual(info["clipStart"], 0.25, places=4)

        import soundfile as sf

        audio, sr = sf.read(str(dst), dtype="float32")
        self.assertEqual(sr, 16000)
        self.assertEqual(len(audio), 8000)
        self.assertLess(float(abs(audio).max()), 0.51)

        # 与整段解码后取相同位置对比，验证切片相位与重采样连续性
        full_dst = self.root / "full16k.wav"
        decode_audio.decode_to_wav(src, full_dst)
        full, _ = sf.read(str(full_dst), dtype="float32")
        offset = int(round(0.25 * 16000))
        ref = full[offset : offset + 8000]
        self.assertLess(float(abs(audio - ref).max()), 2e-4)

    def test_stream_resampler_matches_oneshot_44k1(self) -> None:
        import numpy as np
        from scipy.signal import resample_poly

        rng = np.random.default_rng(42)
        t = np.arange(44100, dtype=np.float64) / 44100.0
        sig = (0.4 * np.sin(2 * math.pi * 330 * t) + 0.05 * rng.standard_normal(len(t))).astype(
            np.float32
        )
        expected = resample_poly(sig, 160, 441).astype(np.float32)

        rs = decode_audio.StreamResampler(44100, 16000)
        pieces = []
        pos = 0
        for size in (1000, 3333, 7777, 64, 12000, 20000):
            pieces.append(rs.process(sig[pos : pos + size], final=False))
            pos += size
        pieces.append(rs.process(sig[pos:], final=False))
        pieces.append(rs.process(None, final=True))
        got = np.concatenate(pieces)
        self.assertEqual(len(got), len(expected))
        self.assertLess(float(abs(got - expected).max()), 1e-5)

    def test_ogg_opus_roundtrip(self) -> None:
        import numpy as np
        import soundfile as sf

        src = self.root / "tone.ogg"
        dst = self.root / "tone16k.wav"
        sr = 16000
        t = np.arange(sr, dtype=np.float32) / sr
        stereo = np.stack([0.4 * np.sin(2 * math.pi * 300 * t), 0.2 * np.sin(2 * math.pi * 600 * t)], axis=1)
        try:
            sf.write(str(src), stereo, sr, format="OGG", subtype="OPUS")
        except sf.LibsndfileError:
            self.skipTest("当前 libsndfile 不支持编码 OPUS")
        info = decode_audio.decode_to_wav(src, dst)
        self.assertEqual(info["sourceSampleRate"], 16000)
        self.assertEqual(info["sourceChannels"], 2)
        self.assertAlmostEqual(info["duration"], 1.0, delta=0.02)

    def test_decode_errors(self) -> None:
        with self.assertRaises(decode_audio.DecodeError):
            decode_audio.decode_to_wav(self.root / "missing.wav", self.root / "o.wav")

        bad = self.root / "bad.ogg"
        bad.write_bytes(b"not an audio file")
        with self.assertRaises(decode_audio.DecodeError):
            decode_audio.decode_to_wav(bad, self.root / "o.wav")

        src = self.root / "short.wav"
        write_pcm16_wav(src, sr=16000, channels=1, duration=0.5)
        with self.assertRaises(decode_audio.DecodeError):
            decode_audio.decode_to_wav(src, self.root / "o.wav", start=1.0)
        with self.assertRaises(decode_audio.DecodeError):
            decode_audio.decode_to_wav(src, self.root / "o.wav", duration=0)
        with self.assertRaises(decode_audio.DecodeError):
            decode_audio.decode_to_wav(src, self.root / "o.wav", start=-0.1)


class PayloadTests(unittest.TestCase):
    def test_quantize_embeddings(self) -> None:
        vecs = [[3.0, 4.0], [-1.0, 0.0], [0.0, 0.0]]
        emb = fp.quantize_embeddings(vecs)
        self.assertEqual(emb["d"], 2)
        self.assertEqual(emb["n"], 3)
        raw = base64.b64decode(emb["data"])
        self.assertEqual(len(raw), 6)
        signed = [b - 256 if b > 127 else b for b in raw]
        self.assertEqual(signed, [76, 102, -127, 0, 0, 0])

    def test_build_payload_structure_and_sorting(self) -> None:
        segs = [
            {"start": 2.0, "end": 3.0, "text": "第二句", "speaker": 0, "conf": 0.9, "margin": 0.3},
            {"start": 0.5, "end": 1.5, "text": "第一句", "speaker": 1, "conf": 0.8, "margin": 0.02},
        ]
        vecs = [[0.0, 1.0], [1.0, 0.0]]
        payload = fp.build_payload(
            job_id="job-1",
            duration=3.5,
            segments=segs,
            embeddings=vecs,
            audio_url="media/job-1",
            margin_thr=0.04,
            meta={"language": "zh"},
        )
        self.assertEqual(
            set(payload.keys()),
            {"jobId", "duration", "k", "segments", "emb", "marginThr", "audioUrl", "meta"},
        )
        self.assertEqual(payload["jobId"], "job-1")
        self.assertEqual(payload["k"], 2)
        self.assertEqual(payload["marginThr"], 0.04)
        self.assertEqual(payload["audioUrl"], "media/job-1")
        self.assertEqual([s["start"] for s in payload["segments"]], [0.5, 2.0])
        for s in payload["segments"]:
            self.assertEqual(set(s.keys()), {"start", "end", "text", "speaker", "conf", "margin"})
        # 第一句应对应 [1.0, 0.0] -> [127, 0]
        raw = base64.b64decode(payload["emb"]["data"])
        self.assertEqual([b - 256 if b > 127 else b for b in raw[:2]], [127, 0])
        # 必须可 JSON 序列化
        json.dumps(payload, ensure_ascii=False)

    def test_build_payload_rejects_invalid(self) -> None:
        with self.assertRaises(fp.NoSpeechError):
            fp.build_payload("j", 1.0, [], [], "media/j")
        with self.assertRaises(ValueError):
            fp.build_payload(
                "j",
                1.0,
                [{"start": 0, "end": 1, "text": "a", "speaker": 0}],
                [],
                "media/j",
            )
        with self.assertRaises(ValueError):
            fp.build_payload(
                "j",
                1.0,
                [{"start": 0, "end": 1, "text": "a", "speaker": 2}],
                [[1.0, 0.0]],
                "media/j",
            )


class DiarizationBoundaryTests(unittest.TestCase):
    def test_validate_k(self) -> None:
        self.assertEqual(fp.validate_k("auto"), "auto")
        self.assertEqual(fp.validate_k("3"), 3)
        for ok in (1, 2, 8):
            self.assertEqual(fp.validate_k(ok), ok)
        for bad in (0, 9, -1, "abc", "", 1.5, True, None, "0"):
            with self.assertRaises(ValueError, msg=f"k={bad!r}"):
                fp.validate_k(bad)

    def test_plan_windows_and_sentence_slice(self) -> None:
        segs = [
            {"start": 0.0, "end": 0.5},  # < 0.8s 跳过
            {"start": 1.0, "end": 2.5},  # 1.5s 单窗
            {"start": 3.0, "end": 7.0},  # 4.0s -> 5 个 2s 窗
        ]
        wins = fp.plan_windows(segs, duration=10.0)
        self.assertEqual(wins[0], (1.0, 2.5))
        self.assertEqual(len(wins), 6)
        self.assertEqual(wins[-1], (5.0, 7.0))

        s, e = fp.sentence_slice(0.1, 0.4, duration=10.0)
        self.assertEqual(s, 0.0)
        self.assertAlmostEqual(e - s, 1.2, places=4)
        s2, e2 = fp.sentence_slice(9.8, 9.95, duration=10.0)
        self.assertEqual(e2, 10.0)
        self.assertAlmostEqual(e2 - s2, 1.2, places=4)

    def test_cluster_auto_forced_and_fewer_samples(self) -> None:
        np = fp._np()
        rng = np.random.default_rng(7)
        c1 = np.tile(np.array([1.0] + [0.0] * 15, dtype=np.float32), (12, 1))
        c2 = np.tile(np.array([0.0, 1.0] + [0.0] * 14, dtype=np.float32), (12, 1))
        X = np.concatenate([c1, c2]) + 0.03 * rng.standard_normal((24, 16)).astype(np.float32)

        _, _, k_auto = fp.cluster_windows(X, k="auto")
        self.assertEqual(k_auto, 2)
        lab3, cent3, k3 = fp.cluster_windows(X, k=3)
        self.assertEqual(k3, 3)
        self.assertEqual(cent3.shape, (3, 16))
        self.assertEqual(len(lab3), 24)

        # 片段数少于指定说话人数时自动降低，不触发 sklearn 崩溃
        _, _, k_clamped = fp.cluster_windows(X[:4], k=8)
        self.assertLessEqual(k_clamped, 4)
        self.assertGreaterEqual(k_clamped, 1)

        # 单样本直接返回 k=1
        lab1, cent1, k1 = fp.cluster_windows(X[:1], k=5)
        self.assertEqual(k1, 1)
        self.assertEqual(lab1.tolist(), [0])
        self.assertEqual(cent1.shape, (1, 16))

    def test_auto_single_speaker(self) -> None:
        np = fp._np()
        rng = np.random.default_rng(3)
        base = np.array([1.0] + [0.0] * 15, dtype=np.float32)
        X = base + 0.02 * rng.standard_normal((20, 16)).astype(np.float32)
        _, _, k = fp.cluster_windows(X, k="auto")
        self.assertEqual(k, 1)

    def test_assign_sentences_single_and_renumber(self) -> None:
        np = fp._np()
        # 单人短片段：margin 不应全部低于阈值
        segs1 = [{"start": 0.0, "end": 0.4, "text": "喂"}]
        out1, k1 = fp.assign_sentences(segs1, np.array([[1.0, 0.0]]), [], np.empty((0, 0)), np.array([[1.0, 0.0]]), np.array([0.2]))
        self.assertEqual(k1, 1)
        self.assertEqual(out1[0]["speaker"], 0)
        self.assertGreaterEqual(out1[0]["margin"], 0.04)

        # 两人：说话人 1 发言更久，应重排为 0 号
        cents = np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32)
        segs = [
            {"start": 0.0, "end": 0.5, "text": "短"},
            {"start": 1.0, "end": 4.0, "text": "长"},
            {"start": 4.2, "end": 7.5, "text": "长2"},
        ]
        Xs = np.array([[1.0, 0.0], [0.0, 1.0], [0.0, 1.0]], dtype=np.float32)
        out, k = fp.assign_sentences(segs, Xs, [], np.empty((0, 0)), cents, np.array([0.25, 2.5, 5.8]))
        self.assertEqual(k, 2)
        self.assertEqual([s["speaker"] for s in out], [1, 0, 0])
        self.assertTrue(all(s["margin"] > 0.5 for s in out))

    def test_smooth_window_labels(self) -> None:
        np = fp._np()
        labels = np.array([0, 0, 1, 0, 0])
        times = np.arange(5, dtype=float)
        smoothed = fp.smooth_window_labels(labels, times, radius=1.5, passes=2)
        self.assertEqual(smoothed.tolist(), [0, 0, 0, 0, 0])


class JobStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.rt = Path(self.tmp.name) / "runtime"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_create_update_and_public(self) -> None:
        store = backend.JobStore(self.rt)
        job = store.create_job("会议.wav", ".wav", k="auto", start=1.0, duration=2.0)
        jid = job["jobId"]
        self.assertTrue((self.rt / jid / "job.json").is_file())
        self.assertEqual(job["status"], "queued")
        store.update(jid, status="transcribing", stage="transcribing", duration=2.0)
        pub = store.public(store.get(jid))
        self.assertEqual(
            set(pub.keys()),
            {
                "jobId", "status", "stage", "message", "filename", "duration",
                "k", "requestedK", "speakerCount", "error", "editorUrl",
                "resultUrl", "audioUrl", "createdAt", "updatedAt",
                "startedAt", "finishedAt", "elapsedSec", "stageElapsedSec",
                "progress", "etaSec", "lastLog", "sensitivity",
            },
        )
        self.assertEqual(pub["k"], "auto")
        self.assertEqual(pub["sensitivity"], "standard")
        self.assertEqual(pub["editorUrl"], f"editor/{jid}")
        self.assertEqual(pub["resultUrl"], f"api/jobs/{jid}/result")
        self.assertEqual(pub["audioUrl"], f"media/{jid}")
        self.assertEqual(len(store.list()), 1)

    def test_restart_marks_interrupted_failed(self) -> None:
        store = backend.JobStore(self.rt)
        j1 = store.create_job("a.wav", ".wav")["jobId"]
        store.update(j1, status="decoding", stage="decoding")
        j2 = store.create_job("b.wav", ".wav")["jobId"]
        j3 = store.create_job("c.wav", ".wav")["jobId"]
        store.update(j3, status="ready", stage="ready", speakerCount=2)

        reopened = backend.JobStore(self.rt)
        r1 = reopened.get(j1)
        self.assertEqual(r1["status"], "failed")
        self.assertEqual(r1["stage"], "decoding")
        self.assertIn("重启", r1["error"])
        self.assertEqual(reopened.get(j2)["status"], "failed")
        # ready 但结果/音频缺失，不得伪造成功
        r3 = reopened.get(j3)
        self.assertEqual(r3["status"], "failed")

        # 补齐结果与音频后保持 ready
        backend.atomic_write_json(self.rt / j3 / "result.json", {"jobId": j3})
        (self.rt / j3 / "audio16k.wav").write_bytes(b"RIFF")
        store.update(j3, status="ready")
        self.assertEqual(backend.JobStore(self.rt).get(j3)["status"], "ready")

    def test_invalid_ids_and_upload_names(self) -> None:
        store = backend.JobStore(self.rt)
        for bad in ("../etc", "a/b", "..", "", ".hidden", "a b"):
            self.assertIsNone(store.get(bad))
            with self.assertRaises(backend.JobError):
                store.job_dir(bad)

        name, ext = backend.sanitize_upload_name(urllib.parse.quote("会议 录音.OGG"))
        self.assertEqual(name, "会议 录音.OGG")
        self.assertEqual(ext, ".ogg")
        name2, _ = backend.sanitize_upload_name("../../etc/passwd.wav")
        self.assertEqual(name2, "passwd.wav")
        name3, _ = backend.sanitize_upload_name("..\\..\\win\\a.mp3")
        self.assertEqual(name3, "a.mp3")
        with self.assertRaises(backend.JobError):
            backend.sanitize_upload_name("evil.html")

    def test_safe_static_path(self) -> None:
        root = Path(self.tmp.name) / "static"
        (root / "css").mkdir(parents=True)
        (root / "css" / "app.css").write_text("body{}")
        (root / "index.html").write_text("ok")
        self.assertEqual(backend.safe_static_path(root, "/"), (root / "index.html").resolve())
        self.assertEqual(
            backend.safe_static_path(root, "/css/app.css"), (root / "css" / "app.css").resolve()
        )
        for bad in (
            "/../AGENTS.md",
            "/%2e%2e/%2e%2e/etc/passwd",
            "/..%2fAGENTS.md",
            "/config.json",
            "/server/app.py",
            "/data/runtime/x/job.json",
            "/.git/config",
            "/css/../../server/app.py",
            "/%00.html",
        ):
            self.assertIsNone(backend.safe_static_path(root, bad), msg=bad)


class HttpApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.rt = root / "runtime"
        self.static = root / "static"
        (self.static / "css").mkdir(parents=True)
        (self.static / "web").mkdir(parents=True)
        (self.static / "index.html").write_text("<html>index</html>", encoding="utf-8")
        (self.static / "css" / "app.css").write_text("body{color:#000}", encoding="utf-8")
        (self.static / "web" / "editor.html").write_text("<html>editor</html>", encoding="utf-8")

        self.cfg = backend.load_config(project_root=PROJECT_ROOT)
        self.cfg["runtimeDir"] = str(self.rt)
        self.cfg["modelscopeCache"] = str(root / "empty_cache")
        self.cfg["maxUploadBytes"] = 1024 * 1024
        self.cfg["extraHosts"] = []

        self.server = backend.create_server(
            self.cfg,
            host="127.0.0.1",
            port=0,
            project_root=self.static,
            health_checker=lambda _cfg: [{"name": "mock", "ok": True, "path": None, "message": "ok"}],
            quiet=True,
        )
        self.server.runner.start()
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.tmp.cleanup()

    def request(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            data = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, hdrs, data
        finally:
            conn.close()

    def wait_done(self, job_id: str, timeout: float = 4.0) -> dict:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            st, _, raw = self.request("GET", f"/api/jobs/{job_id}")
            self.assertEqual(st, 200)
            job = json.loads(raw)
            if job["status"] in ("ready", "failed"):
                return job
            time.sleep(0.03)
        self.fail(f"任务 {job_id} 超时未结束")

    def test_health_and_missing_models_gate(self) -> None:
        st, _, raw = self.request("GET", "/api/health")
        self.assertEqual(st, 200)
        body = json.loads(raw)
        self.assertTrue(body["ok"])
        self.assertIn("checks", body)
        self.assertIn("config", body)
        self.assertNotIn("token", raw.decode("utf-8").lower())

        # 使用真实 check_runtime 检查空缓存：健康检查不通过且创建任务返回 503 与缺失路径
        self.server.health_checker = fp.check_runtime
        st, _, raw = self.request("GET", "/api/health")
        body = json.loads(raw)
        self.assertFalse(body["ok"])
        names = {c["name"] for c in body["checks"] if not c["ok"]}
        self.assertTrue({"model:asr", "model:vad", "model:punc", "model:spk"}.issubset(names))

        st, _, raw = self.request(
            "POST",
            "/api/jobs?k=auto&language=zh",
            body=b"RIFF....",
            headers={"Content-Length": "8", "X-Filename": "a.wav"},
        )
        self.assertEqual(st, 503)
        err = json.loads(raw)
        self.assertIn("missing", err)
        self.assertTrue(any("期望路径" in m["message"] or m["path"] for m in err["missing"]))
        self.assertEqual(json.loads(self.request("GET", "/api/jobs")[2])["jobs"], [])

    def test_upload_to_ready_flow_and_media_range(self) -> None:
        import numpy as np
        import soundfile as sf

        def fake_pipeline(
            job_dir, source_path, k, language, start, duration, config,
            stage_cb, log_cb, progress_cb=None, sensitivity="standard",
        ):
            stage_cb("decoding", "fake decode")
            decode_audio.decode_to_wav(
                source_path,
                Path(job_dir) / "audio16k.wav",
                progress_cb=(
                    lambda w, e: progress_cb(
                        fp.make_progress(round(w * 100 / e), w, e, "frames", f"解码 {round(w * 100 / e)}%")
                    )
                ) if progress_cb else None,
            )
            stage_cb("transcribing", "fake asr")
            if progress_cb:
                progress_cb(fp.make_progress(None, None, None, None, "模型整体推理中，暂无可信百分比"))
            stage_cb("diarizing", "fake spk")
            if progress_cb:
                progress_cb(fp.make_progress(50, 1, 2, "items", "滑窗声纹 1/2"))
            log_cb("fake done")
            sr = 16000
            audio, _ = sf.read(str(Path(job_dir) / "audio16k.wav"), dtype="float32")
            segs = [
                {"start": 0.0, "end": 0.1, "text": "你好", "speaker": 1, "conf": 0.9, "margin": 0.4},
                {"start": 0.12, "end": 0.25, "text": "世界", "speaker": 0, "conf": 0.8, "margin": 0.02},
            ]
            vecs = np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32)
            return fp.build_payload(
                job_id=Path(job_dir).name,
                duration=len(audio) / sr,
                segments=segs,
                embeddings=vecs,
                audio_url=f"media/{Path(job_dir).name}",
                margin_thr=0.04,
            )

        pcm_src = Path(self.tmp.name) / "in.wav"
        write_pcm16_wav(pcm_src, sr=16000, channels=1, duration=0.3)
        raw_audio = pcm_src.read_bytes()
        fname = urllib.parse.quote("测试 会议.wav")

        with mock.patch.object(backend.funasr_pipeline, "run_pipeline", side_effect=fake_pipeline):
            st, _, raw = self.request(
                "POST",
                "/api/jobs?k=auto&language=zh",
                body=raw_audio,
                headers={"Content-Length": str(len(raw_audio)), "X-Filename": fname},
            )
            self.assertEqual(st, 202)
            created = json.loads(raw)
            jid = created["jobId"]
            self.assertEqual(created["status"], "queued")
            self.assertTrue((self.rt / jid / "source.wav").is_file())

            # 未完成前 result 返回 409
            st, _, _ = self.request("GET", f"/api/jobs/{jid}/result")
            self.assertEqual(st, 409)

            job = self.wait_done(jid)
            self.assertEqual(job["status"], "ready", msg=job.get("error"))
            self.assertEqual(job["filename"], "测试 会议.wav")
            self.assertEqual(job["k"], 2)
            self.assertAlmostEqual(job["duration"], 0.3, places=3)
            self.assertIsNotNone(job["startedAt"])
            self.assertIsNotNone(job["finishedAt"])
            self.assertIsNotNone(job["elapsedSec"])
            self.assertEqual(job["progress"]["percent"], 100)
            self.assertEqual(job["progress"]["detail"], "处理完成")
            self.assertIsNone(job["etaSec"])
            self.assertIn("fake done", job["lastLog"])

            st, hdrs, raw = self.request("GET", f"/api/jobs/{jid}/result")
            self.assertEqual(st, 200)
            payload = json.loads(raw)
            self.assertEqual(payload["jobId"], jid)
            self.assertEqual(payload["audioUrl"], f"media/{jid}")
            self.assertEqual(job["editorUrl"], f"editor/{jid}")
            self.assertEqual(job["resultUrl"], f"api/jobs/{jid}/result")
            self.assertEqual(job["audioUrl"], f"media/{jid}")
            self.assertEqual(len(payload["segments"]), 2)
            self.assertEqual(payload["emb"]["n"], 2)

            st, hdrs, wav = self.request("GET", f"/media/{jid}")
            self.assertEqual(st, 200)
            self.assertEqual(hdrs["content-type"], "audio/wav")
            self.assertEqual(hdrs["accept-ranges"], "bytes")
            self.assertEqual(len(wav), int(hdrs["content-length"]))

            st, hdrs, part = self.request("GET", f"/media/{jid}", headers={"Range": "bytes=0-43"})
            self.assertEqual(st, 206)
            self.assertEqual(len(part), 44)
            self.assertEqual(part, wav[:44])
            self.assertEqual(hdrs["content-range"], f"bytes 0-43/{len(wav)}")

            st, _, _ = self.request("GET", f"/media/{jid}", headers={"Range": "bytes=99999999-"})
            self.assertEqual(st, 416)

            st, hdrs, html = self.request("GET", f"/editor/{jid}")
            self.assertEqual(st, 200)
            self.assertIn("text/html", hdrs["content-type"])
            self.assertIn(b"editor", html)

            st, _, raw = self.request("GET", "/api/jobs")
            jobs = json.loads(raw)["jobs"]
            self.assertEqual(len(jobs), 1)
            self.assertEqual(jobs[0]["jobId"], jid)

    def test_no_speech_failure_recorded(self) -> None:
        def fail_pipeline(*args, stage_cb=None, **kwargs):
            stage_cb("transcribing", "ASR 中")
            raise fp.NoSpeechError("未检测到有效语音")

        pcm_src = Path(self.tmp.name) / "silent.wav"
        write_pcm16_wav(pcm_src, sr=16000, channels=1, duration=0.2)
        raw_audio = pcm_src.read_bytes()
        with mock.patch.object(backend.funasr_pipeline, "run_pipeline", side_effect=fail_pipeline):
            st, _, raw = self.request(
                "POST",
                "/api/jobs",
                body=raw_audio,
                headers={"Content-Length": str(len(raw_audio)), "X-Filename": "s.wav"},
            )
            self.assertEqual(st, 202)
            jid = json.loads(raw)["jobId"]
            job = self.wait_done(jid)
            self.assertEqual(job["status"], "failed")
            self.assertEqual(job["stage"], "transcribing")
            self.assertIn("未检测到有效语音", job["error"])

    def test_upload_validation(self) -> None:
        for qs in ("k=0", "k=9", "k=abc", "start=-1", "duration=0", "start=nan"):
            st, _, _ = self.request(
                "POST", f"/api/jobs?{qs}", body=b"x", headers={"Content-Length": "1", "X-Filename": "a.wav"}
            )
            self.assertEqual(st, 400, msg=qs)
        # 原生 socket 请求（http.client 会自动为 bytes body 补 Content-Length）
        import socket

        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as sock:
            sock.sendall(b"POST /api/jobs HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Filename: a.wav\r\n\r\n")
            resp = sock.recv(4096).decode("latin-1")
        self.assertIn(" 411 ", resp.splitlines()[0])
        st, _, _ = self.request(
            "POST", "/api/jobs", body=b"", headers={"Content-Length": "0", "X-Filename": "a.wav"}
        )
        self.assertEqual(st, 400)
        st, _, _ = self.request(
            "POST", "/api/jobs", body=b"<html>", headers={"Content-Length": "6", "X-Filename": "a.html"}
        )
        self.assertEqual(st, 400)
        st, _, _ = self.request(
            "POST", "/api/jobs", body=b"", headers={"Content-Length": "99999999", "X-Filename": "a.wav"}
        )
        self.assertEqual(st, 413)

    def test_http_path_traversal_blocked(self) -> None:
        for p in (
            "/../../etc/passwd",
            "/%2e%2e/%2e%2e/etc/passwd",
            "/..%2f..%2fetc%2fpasswd",
            "/config.json",
            "/config.example.json",
            "/server/app.py",
            "/data/runtime/x/job.json",
            "/.git/config",
            "/api/jobs/..%2f..%2fetc",
            "/api/jobs/..",
            "/media/..%2f..%2fetc%2fpasswd",
            "/media/nonexistent",
            "/editor/nonexistent",
        ):
            st, _, _ = self.request("GET", p)
            self.assertIn(st, (400, 404), msg=f"{p} -> {st}")

    def test_static_and_non_loopback_guard(self) -> None:
        st, _, raw = self.request("GET", "/")
        self.assertEqual(st, 200)
        self.assertIn(b"index", raw)
        st, _, _ = self.request("GET", "/css/app.css")
        self.assertEqual(st, 200)
        with self.assertRaises(backend.JobError):
            backend.create_server(self.cfg, host="0.0.0.0", port=0, project_root=self.static)


class ModelReferenceTests(unittest.TestCase):
    def test_spk_model_uses_registered_model_id(self) -> None:
        import types

        model_id = "iic/speech_eres2netv2_sv_zh-cn_16k-common"
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            model_dir = (
                cache
                / "models"
                / "iic--speech_eres2netv2_sv_zh-cn_16k-common"
                / "snapshots"
                / "master"
            )
            model_dir.mkdir(parents=True)
            (model_dir / "configuration.json").write_text("{}", encoding="utf-8")
            (model_dir / "pretrained_eres2netv2.ckpt").write_bytes(b"test")
            calls: list[dict] = []

            class FakeAutoModel:
                def __init__(self, **kwargs):
                    calls.append(kwargs)

            fp._MODEL_CACHE.clear()
            fake_module = types.SimpleNamespace(AutoModel=FakeAutoModel)
            with mock.patch.dict(sys.modules, {"funasr": fake_module}):
                fp._get_spk_model(
                    {
                        "modelscopeCache": str(cache),
                        "models": {"spk": model_id},
                        "device": "cpu",
                        "ncpu": 1,
                    }
                )
            self.assertEqual(calls[0]["model"], model_id)

    def test_extract_embeddings_accepts_funasr_dict_results(self) -> None:
        import numpy as np

        class FakeSpkModel:
            def generate(self, input, batch_size=1):
                return [
                    {"spk_embedding": np.ones((1, 4), dtype=np.float32)}
                    for _ in input
                ]

        vectors = fp.extract_embeddings(
            FakeSpkModel(),
            np.ones(32000, dtype=np.float32),
            16000,
            [(0.0, 1.0), (1.0, 2.0)],
        )
        self.assertEqual(vectors.shape, (2, 4))
        self.assertTrue(np.allclose(vectors, 0.5))


class ProgressAndTimingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_decode_progress_callback_every_5pct_and_final(self) -> None:
        src = self.root / "ten_sec.wav"
        dst = self.root / "out.wav"
        write_pcm16_wav(src, sr=16000, channels=1, duration=10.0)
        calls: list[tuple[int, int]] = []
        info = decode_audio.decode_to_wav(
            src, dst, block_frames=16000, progress_cb=lambda w, e: calls.append((w, e))
        )
        expected = 160000
        self.assertEqual(calls[0], (0, expected))
        self.assertEqual(calls[-1], (expected, expected))
        self.assertEqual(len(calls), 11)  # 0%, 10%, ..., 100%
        self.assertEqual([w for w, _ in calls], [i * 16000 for i in range(11)])
        self.assertEqual(info["frames"], expected)

        # 默认块大小下回调次数稀疏（最多约 21 次），避免长音频频繁写盘
        calls_default: list[tuple[int, int]] = []
        decode_audio.decode_to_wav(src, dst, progress_cb=lambda w, e: calls_default.append((w, e)))
        self.assertLessEqual(len(calls_default), 21)
        self.assertEqual(calls_default[-1], (expected, expected))

    def test_decode_progress_with_slice(self) -> None:
        src = self.root / "slice.wav"
        dst = self.root / "slice_out.wav"
        write_pcm16_wav(src, sr=16000, channels=1, duration=6.0)
        calls: list[tuple[int, int]] = []
        decode_audio.decode_to_wav(
            src, dst, start=1.0, duration=2.0, block_frames=8000,
            progress_cb=lambda w, e: calls.append((w, e)),
        )
        self.assertEqual(calls[0], (0, 32000))
        self.assertEqual(calls[-1], (32000, 32000))

    def test_extract_embeddings_progress(self) -> None:
        np = fp._np()

        class FakeSpk:
            def generate(self, input, batch_size=1):
                return [{"spk_embedding": np.ones((1, 4), dtype=np.float32)} for _ in input]

        intervals = [(float(i), float(i) + 0.8) for i in range(70)]
        calls: list[tuple[int, int]] = []
        vecs = fp.extract_embeddings(
            FakeSpk(),
            np.ones(80 * 16000, dtype=np.float32),
            16000,
            intervals,
            batch_size=32,
            progress_cb=lambda d, t: calls.append((d, t)),
        )
        self.assertEqual(vecs.shape, (70, 4))
        self.assertEqual(calls, [(0, 70), (32, 70), (64, 70), (70, 70)])

    def test_public_elapsed_stage_elapsed_and_eta(self) -> None:
        from datetime import datetime, timedelta

        now = datetime.now().astimezone()
        started = (now - timedelta(seconds=30)).isoformat(timespec="milliseconds")
        stage_started = (now - timedelta(seconds=10)).isoformat(timespec="milliseconds")
        job = {
            "jobId": "j-eta",
            "status": "diarizing",
            "stage": "diarizing",
            "startedAt": started,
            "stageStartedAt": stage_started,
            "finishedAt": None,
            "progress": {
                "percent": 25,
                "current": 32,
                "total": 128,
                "unit": "items",
                "detail": "滑窗声纹 32/128",
            },
            "logs": ["[01:00:00] 滑窗声纹 32/128"],
        }
        pub = backend.JobStore.public(job)
        self.assertAlmostEqual(pub["elapsedSec"], 30.0, delta=1.5)
        self.assertAlmostEqual(pub["stageElapsedSec"], 10.0, delta=1.5)
        # eta = stageElapsedSec * (100 - 25) / 25 = stageElapsedSec * 3
        self.assertAlmostEqual(pub["etaSec"], round(pub["stageElapsedSec"] * 3, 1), delta=0.2)
        self.assertEqual(pub["lastLog"], "[01:00:00] 滑窗声纹 32/128")

        # percent 为 None / 0 / 100 时 eta 均为 None
        for pct in (None, 0, 100):
            job["progress"] = {"percent": pct, "current": None, "total": None, "unit": None, "detail": "x"}
            self.assertIsNone(backend.JobStore.public(job)["etaSec"])

        # 不可信百分比的转写阶段
        job["status"] = "transcribing"
        job["stage"] = "transcribing"
        job["progress"] = fp.make_progress(None, None, None, None, "模型整体推理中，暂无可信百分比")
        pub_asr = backend.JobStore.public(job)
        self.assertIsNone(pub_asr["progress"]["percent"])
        self.assertIsNone(pub_asr["etaSec"])
        self.assertEqual(pub_asr["progress"]["detail"], "模型整体推理中，暂无可信百分比")

    def test_public_terminal_and_legacy_jobs(self) -> None:
        from datetime import datetime, timedelta

        now = datetime.now().astimezone()
        started = (now - timedelta(seconds=50)).isoformat(timespec="milliseconds")
        finished = (now - timedelta(seconds=8)).isoformat(timespec="milliseconds")
        stage_started = (now - timedelta(seconds=20)).isoformat(timespec="milliseconds")

        ready_job = {
            "jobId": "j-ready",
            "status": "ready",
            "stage": "ready",
            "startedAt": started,
            "stageStartedAt": finished,
            "finishedAt": finished,
            "progress": fp.make_progress(100, None, None, None, "处理完成"),
        }
        pub = backend.JobStore.public(ready_job)
        self.assertAlmostEqual(pub["elapsedSec"], 42.0, delta=0.05)
        self.assertEqual(pub["stageElapsedSec"], 0.0)
        self.assertIsNone(pub["etaSec"])
        self.assertIsNone(pub["lastLog"])

        # 失败任务保留最后进度，但 eta 必须为 None，耗时停止增长
        failed_job = {
            "jobId": "j-fail",
            "status": "failed",
            "stage": "diarizing",
            "startedAt": started,
            "stageStartedAt": stage_started,
            "finishedAt": finished,
            "progress": fp.make_progress(45, 45, 100, "items", "滑窗声纹 45/100"),
        }
        pub_f = backend.JobStore.public(failed_job)
        self.assertAlmostEqual(pub_f["elapsedSec"], 42.0, delta=0.05)
        self.assertAlmostEqual(pub_f["stageElapsedSec"], 12.0, delta=0.05)
        self.assertEqual(pub_f["progress"]["percent"], 45)
        self.assertIsNone(pub_f["etaSec"])

        # 旧版 job.json 无新增字段时不报错、不编造数据
        legacy = {"jobId": "j-old", "status": "ready", "stage": "ready"}
        pub_old = backend.JobStore.public(legacy)
        self.assertIsNone(pub_old["startedAt"])
        self.assertIsNone(pub_old["finishedAt"])
        self.assertIsNone(pub_old["elapsedSec"])
        self.assertIsNone(pub_old["stageElapsedSec"])
        self.assertIsNone(pub_old["progress"])
        self.assertIsNone(pub_old["etaSec"])
        self.assertIsNone(pub_old["lastLog"])

    def test_execute_job_stage_switch_and_failure_preserves_progress(self) -> None:
        rt = self.root / "runtime"
        store = backend.JobStore(rt)
        job = store.create_job("a.wav", ".wav")
        jid = job["jobId"]
        write_pcm16_wav(rt / jid / "source.wav", sr=16000, channels=1, duration=0.2)

        def fake_run(
            job_dir, source_path, k, language, start, duration, config,
            stage_cb, log_cb, progress_cb, sensitivity="standard",
        ):
            stage_cb("decoding", "解码中")
            progress_cb(fp.make_progress(40, 6400, 16000, "frames", "解码 40%"))
            mid = store.get(jid)
            self.assertEqual(mid["progress"]["percent"], 40)
            time.sleep(0.005)

            stage_cb("transcribing", "转写中")
            asr = store.get(jid)
            self.assertNotEqual(asr["stageStartedAt"], mid["stageStartedAt"])
            self.assertIsNone(asr["progress"]["percent"])
            self.assertEqual(asr["progress"]["detail"], "模型整体推理中，暂无可信百分比")
            time.sleep(0.005)

            stage_cb("diarizing", "声纹中")
            progress_cb(fp.make_progress(50, 1, 2, "items", "滑窗声纹 1/2"))
            raise fp.PipelineError("模拟声纹失败")

        with mock.patch.object(backend.funasr_pipeline, "run_pipeline", side_effect=fake_run):
            res = backend.execute_job(store, jid, {})

        self.assertEqual(res["status"], "failed")
        self.assertEqual(res["stage"], "diarizing")
        self.assertIsNotNone(res["startedAt"])
        self.assertIsNotNone(res["finishedAt"])
        self.assertEqual(res["progress"]["percent"], 50)
        pub = store.public(res)
        self.assertIsNone(pub["etaSec"])
        self.assertGreaterEqual(pub["elapsedSec"], 0.0)
        self.assertIn("模拟声纹失败", pub["lastLog"])

    def test_restart_interrupted_job_records_finished_at(self) -> None:
        rt = self.root / "runtime_restart"
        store = backend.JobStore(rt)
        jid = store.create_job("a.wav", ".wav")["jobId"]
        store.update(jid, status="transcribing", stage="transcribing", startedAt=backend.now_iso())
        reopened = backend.JobStore(rt)
        job = reopened.get(jid)
        self.assertEqual(job["status"], "failed")
        self.assertIsNotNone(job["finishedAt"])
        self.assertIsNotNone(reopened.public(job)["elapsedSec"])

    def test_run_pipeline_progress_wiring(self) -> None:
        np = fp._np()
        src = self.root / "meeting.wav"
        write_pcm16_wav(src, sr=16000, channels=2, duration=4.2, freq=300.0)
        job_dir = self.root / "job_wire"
        job_dir.mkdir()

        class FakeSpk:
            kwargs = {"spk_embedding_dim": 4}

            def generate(self, input, batch_size=1):
                out = []
                for idx, _ in enumerate(input):
                    v = np.zeros(4, dtype=np.float32)
                    v[idx % 2] = 1.0
                    out.append({"spk_embedding": v.reshape(1, 4)})
                return out

        stages: list[str] = []
        events: list[dict] = []
        fake_sents = [
            {"start": 0.0, "end": 2.0, "text": "甲说话"},
            {"start": 2.1, "end": 4.1, "text": "乙说话"},
        ]
        with (
            mock.patch.object(fp, "transcribe", return_value=fake_sents),
            mock.patch.object(fp, "_get_spk_model", return_value=FakeSpk()),
        ):
            payload = fp.run_pipeline(
                job_dir,
                src,
                k="auto",
                stage_cb=lambda s, _m: stages.append(s),
                progress_cb=lambda p: events.append(p),
            )

        self.assertEqual(stages, ["decoding", "transcribing", "diarizing"])
        self.assertEqual(payload["k"], 2)
        self.assertEqual(len(payload["segments"]), 2)

        decode_events = [e for e in events if e["unit"] == "frames"]
        self.assertTrue(decode_events)
        self.assertTrue(all(e["detail"].startswith("解码 ") for e in decode_events))
        self.assertEqual(decode_events[-1]["percent"], 100)
        self.assertEqual(decode_events[-1]["current"], decode_events[-1]["total"])

        asr_events = [e for e in events if e["detail"] == "模型整体推理中，暂无可信百分比"]
        self.assertEqual(len(asr_events), 1)
        self.assertIsNone(asr_events[0]["percent"])

        win_details = [e["detail"] for e in events if e["unit"] == "items" and e["detail"].startswith("滑窗声纹")]
        sent_details = [e["detail"] for e in events if e["unit"] == "items" and e["detail"].startswith("逐句声纹")]
        self.assertEqual(win_details, ["滑窗声纹 0/2", "滑窗声纹 2/2"])
        self.assertEqual(sent_details, ["逐句声纹 0/2", "逐句声纹 2/2"])


class SensitivityTests(unittest.TestCase):
    def test_presets_exact_values(self) -> None:
        self.assertEqual(
            fp.SENSITIVITY_PRESETS,
            {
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
            },
        )

    def test_validate_sensitivity(self) -> None:
        self.assertEqual(fp.validate_sensitivity(None), "standard")
        self.assertEqual(fp.validate_sensitivity(""), "standard")
        self.assertEqual(fp.validate_sensitivity("Sensitive"), "sensitive")
        for key in ("conservative", "standard", "sensitive"):
            self.assertEqual(fp.validate_sensitivity(key), key)
        for bad in ("aggressive", "high", "0", 123, True, [], {}):
            with self.assertRaises(ValueError, msg=f"sensitivity={bad!r}"):
                fp.validate_sensitivity(bad)

    def test_backward_compatible_defaults_and_auto_max_k(self) -> None:
        np = fp._np()
        # smooth_window_labels 不传 sensitivity 时保持 radius=3.0 / passes=2
        labels = np.array([0, 0, 1, 0, 0, 0])
        times = np.arange(6, dtype=float)
        self.assertEqual(
            fp.smooth_window_labels(labels, times).tolist(),
            fp.smooth_window_labels(labels, times, radius=3.0, passes=2).tolist(),
        )

        # 10 个明显分离的说话人簇：conservative 上限 8，standard/sensitive 可达 10
        rng = np.random.default_rng(11)
        blocks = []
        for spk in range(10):
            base = np.zeros(16, dtype=np.float32)
            base[spk] = 1.0
            blocks.append(base + 0.02 * rng.standard_normal((5, 16)).astype(np.float32))
        X = np.concatenate(blocks)
        _, _, k_cons = fp.cluster_windows(X, k="auto", sensitivity="conservative")
        _, _, k_std = fp.cluster_windows(X, k="auto", sensitivity="standard")
        _, _, k_sens = fp.cluster_windows(X, k="auto", sensitivity="sensitive")
        self.assertLessEqual(k_cons, 8)
        self.assertEqual(k_std, 10)
        self.assertEqual(k_sens, 10)

    def test_sensitive_reassigns_fewer_short_interjections_than_conservative(self) -> None:
        np = fp._np()
        cents = np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32)
        # 单位化后 sc=[0.666, 0.746]，argmax=1 且 margin≈0.080（介于 0.04 与 0.12 之间）
        ambig = np.array([0.5, 0.56], dtype=np.float32)
        ambig /= np.linalg.norm(ambig)
        segs = [
            {"start": 0.0, "end": 3.0, "text": "甲长句1"},
            {"start": 3.05, "end": 3.65, "text": "乙插话1"},
            {"start": 3.70, "end": 4.30, "text": "乙插话2"},
            {"start": 4.35, "end": 4.95, "text": "乙插话3"},
            {"start": 5.0, "end": 9.0, "text": "甲长句2"},
        ]
        Xs = np.stack([cents[0], ambig, ambig, ambig, cents[0]])
        empty_w = np.empty((0, 0), dtype=np.float32)
        times = np.array([(s["start"] + s["end"]) / 2 for s in segs])

        out_cons, k_cons = fp.assign_sentences(
            [dict(s) for s in segs], Xs, [], empty_w, cents, times, sensitivity="conservative"
        )
        out_sens, k_sens = fp.assign_sentences(
            [dict(s) for s in segs], Xs, [], empty_w, cents, times, sensitivity="sensitive"
        )
        self.assertEqual(k_cons, 2)
        self.assertEqual(k_sens, 2)
        cons_b = sum(1 for s in out_cons if s["speaker"] == 1)
        sens_b = sum(1 for s in out_sens if s["speaker"] == 1)
        self.assertEqual(cons_b, 1)  # 3 句短插话被吞掉 2 句
        self.assertEqual(sens_b, 3)  # 敏感档全部保留为说话人 1
        self.assertGreater(sens_b, cons_b)
        # 保留的歧义短句 margin 仍为原始声学值，供人工复核
        self.assertTrue(all(0.04 <= s["margin"] < 0.12 for s in out_sens if s["speaker"] == 1))

        # 0.9s 且 margin<0.04 的短句：保守档（<1.2s）改派，敏感档（<0.8s）不改派
        near_tie = np.array([0.5, 0.51], dtype=np.float32)
        near_tie /= np.linalg.norm(near_tie)
        segs2 = [
            {"start": 0.0, "end": 3.0, "text": "甲1"},
            {"start": 3.1, "end": 4.0, "text": "乙0.9s"},
            {"start": 4.1, "end": 5.0, "text": "乙0.9s-2"},
            {"start": 5.1, "end": 6.0, "text": "乙0.9s-3"},
            {"start": 6.1, "end": 9.1, "text": "甲2"},
        ]
        Xs2 = np.stack([cents[0], near_tie, near_tie, near_tie, cents[0]])
        times2 = np.array([(s["start"] + s["end"]) / 2 for s in segs2])
        c2, _ = fp.assign_sentences([dict(s) for s in segs2], Xs2, [], empty_w, cents, times2, sensitivity="conservative")
        s2, _ = fp.assign_sentences([dict(s) for s in segs2], Xs2, [], empty_w, cents, times2, sensitivity="sensitive")
        self.assertGreater(
            sum(1 for s in s2 if s["speaker"] == 1),
            sum(1 for s in c2 if s["speaker"] == 1),
        )

    def test_http_sensitivity_validation_and_persistence(self) -> None:
        import http.client
        import threading

        with tempfile.TemporaryDirectory() as tmp:
            cfg = backend.load_config(project_root=PROJECT_ROOT)
            cfg["runtimeDir"] = str(Path(tmp) / "rt")
            cfg["extraHosts"] = []
            server = backend.create_server(
                cfg,
                host="127.0.0.1",
                port=0,
                health_checker=lambda _c: [{"name": "mock", "ok": True, "path": None, "message": "ok"}],
                quiet=True,
            )
            server.runner.start()
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()

            def post(qs: str) -> tuple[int, dict]:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    conn.request(
                        "POST",
                        "/api/jobs" + qs,
                        body=b"RIFF",
                        headers={"Content-Length": "4", "X-Filename": "a.wav"},
                    )
                    r = conn.getresponse()
                    return r.status, json.loads(r.read())
                finally:
                    conn.close()

            def get(jid: str) -> dict:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    conn.request("GET", f"/api/jobs/{jid}")
                    r = conn.getresponse()
                    return json.loads(r.read())
                finally:
                    conn.close()

            try:
                for bad_qs in ("?sensitivity=aggressive", "?sensitivity=high", "?sensitivity=123"):
                    st, body = post(bad_qs)
                    self.assertEqual(st, 400, msg=bad_qs)
                    self.assertIn("sensitivity", body["error"])

                with mock.patch.object(
                    backend.funasr_pipeline, "run_pipeline", side_effect=fp.NoSpeechError("test stop")
                ) as m_run:
                    st, body = post("")
                    self.assertEqual(st, 202)
                    jid_def = body["jobId"]
                    self.assertEqual(get(jid_def)["sensitivity"], "standard")

                    st, body = post("?k=auto&language=zh&sensitivity=sensitive")
                    self.assertEqual(st, 202)
                    jid_sens = body["jobId"]
                    pub = get(jid_sens)
                    self.assertEqual(pub["sensitivity"], "sensitive")
                    saved = json.loads((Path(tmp) / "rt" / jid_sens / "job.json").read_text(encoding="utf-8"))
                    self.assertEqual(saved["params"]["sensitivity"], "sensitive")

                    deadline = time.monotonic() + 3
                    while time.monotonic() < deadline:
                        if get(jid_def)["status"] == "failed" and get(jid_sens)["status"] == "failed":
                            break
                        time.sleep(0.02)
                    passed = [call.kwargs.get("sensitivity") for call in m_run.call_args_list]
                    self.assertEqual(passed, ["standard", "sensitive"])
            finally:
                server.shutdown()
                server.server_close()
                t.join(timeout=3)

    def test_run_pipeline_records_sensitivity_meta(self) -> None:
        np = fp._np()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "m.wav"
            write_pcm16_wav(src, sr=16000, channels=1, duration=4.2, freq=300.0)

            class FakeSpk:
                kwargs = {"spk_embedding_dim": 4}

                def generate(self, input, batch_size=1):
                    out = []
                    for idx, _ in enumerate(input):
                        v = np.zeros(4, dtype=np.float32)
                        v[idx % 2] = 1.0
                        out.append({"spk_embedding": v.reshape(1, 4)})
                    return out

            fake_sents = [
                {"start": 0.0, "end": 2.0, "text": "甲"},
                {"start": 2.1, "end": 4.1, "text": "乙"},
            ]
            with (
                mock.patch.object(fp, "transcribe", return_value=fake_sents),
                mock.patch.object(fp, "_get_spk_model", return_value=FakeSpk()),
            ):
                d1 = root / "j1"
                d1.mkdir()
                p_def = fp.run_pipeline(d1, src)
                self.assertEqual(p_def["meta"]["sensitivity"], "standard")
                self.assertEqual(p_def["meta"]["sensitivityParams"], fp.SENSITIVITY_PRESETS["standard"])

                d2 = root / "j2"
                d2.mkdir()
                p_sens = fp.run_pipeline(d2, src, sensitivity="sensitive")
                self.assertEqual(p_sens["meta"]["sensitivity"], "sensitive")
                self.assertEqual(p_sens["meta"]["sensitivityParams"], fp.SENSITIVITY_PRESETS["sensitive"])

    def test_preload_cli_sensitivity(self) -> None:
        import importlib.util

        script = PROJECT_ROOT / "scripts" / "preload_job.py"
        spec = importlib.util.spec_from_file_location("preload_job", script)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        ns = mod.parse_args(["--audio", "/tmp/a.wav", "--sensitivity", "sensitive"])
        self.assertEqual(ns.sensitivity, "sensitive")
        ns_def = mod.parse_args(["--audio", "/tmp/a.wav"])
        self.assertEqual(ns_def.sensitivity, "standard")


class SubpathAndExtraHostsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.cfg = backend.load_config(project_root=PROJECT_ROOT)
        self.cfg["runtimeDir"] = str(self.root / "runtime")
        self.cfg["extraHosts"] = []
        self.servers: list[backend.MeetingHTTPServer] = []

    def tearDown(self) -> None:
        for srv in self.servers:
            srv.shutdown_all()
            srv.server_close_all()
        self.tmp.cleanup()

    def _make_server(self, cfg: dict | None = None, **kwargs) -> backend.MeetingHTTPServer:
        kwargs.setdefault("host", "127.0.0.1")
        kwargs.setdefault("port", 0)
        srv = backend.create_server(
            cfg or self.cfg,
            health_checker=lambda _c: [{"name": "mock", "ok": True, "path": None, "message": "ok"}],
            quiet=True,
            **kwargs,
        )
        self.servers.append(srv)
        return srv

    @staticmethod
    def _get(port: int, path: str) -> tuple[int, dict]:
        import http.client

        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request("GET", path)
            r = conn.getresponse()
            return r.status, json.loads(r.read())
        finally:
            conn.close()

    def test_result_rewrites_legacy_absolute_urls(self) -> None:
        store = backend.JobStore(self.cfg["runtimeDir"])
        job = store.create_job("old.ogg", ".ogg")
        jid = job["jobId"]
        jdir = store.job_dir(jid)
        (jdir / "audio16k.wav").write_bytes(b"RIFF")
        legacy_payload = {
            "jobId": "stale-id",
            "duration": 10.0,
            "k": 2,
            "segments": [{"start": 0.0, "end": 1.0, "text": "旧数据", "speaker": 0, "conf": 0.9, "margin": 0.5}],
            "emb": {"d": 2, "n": 1, "data": "f4EA"},
            "marginThr": 0.04,
            "audioUrl": f"/media/{jid}",
            "meta": {},
        }
        backend.atomic_write_json(jdir / "result.json", legacy_payload)
        store.update(jid, status="ready", stage="ready")

        srv = self._make_server(store=store)
        srv.runner.start()
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        port = srv.server_address[1]

        st, payload = self._get(port, f"/api/jobs/{jid}/result")
        self.assertEqual(st, 200)
        self.assertEqual(payload["jobId"], jid)
        self.assertEqual(payload["audioUrl"], f"media/{jid}")
        self.assertFalse(payload["audioUrl"].startswith("/"))

        st, pub = self._get(port, f"/api/jobs/{jid}")
        self.assertEqual(st, 200)
        self.assertEqual(pub["editorUrl"], f"editor/{jid}")
        self.assertEqual(pub["resultUrl"], f"api/jobs/{jid}/result")
        self.assertEqual(pub["audioUrl"], f"media/{jid}")
        # 磁盘文件不被改写，仅响应动态覆盖
        on_disk = json.loads((jdir / "result.json").read_text(encoding="utf-8"))
        self.assertEqual(on_disk["audioUrl"], f"/media/{jid}")

    def test_extra_hosts_validation(self) -> None:
        for bad in ("0.0.0.0", "::", "", "   ", "8.8.8.8", "1.1.1.1", "100.64.0.1", "localhost", "bad-ip"):
            with self.assertRaises(backend.JobError, msg=f"extraHosts={bad!r}"):
                backend.validate_extra_hosts([bad])
        for bad_main in ("0.0.0.0", "::", "10.241.11.11", "192.168.1.5", "8.8.8.8"):
            with self.assertRaises(backend.JobError, msg=f"host={bad_main!r}"):
                backend.validate_bind_host(bad_main, allow_private=False)

        ok = backend.validate_extra_hosts(["10.241.11.11", "192.168.1.10", "172.16.0.5", "127.0.0.1", "fd00::1"])
        self.assertEqual(ok, ["10.241.11.11", "192.168.1.10", "172.16.0.5", "127.0.0.1", "fd00::1"])
        with self.assertRaises(backend.JobError):
            backend.validate_extra_hosts("10.241.11.11")

        # 主 host 即使是私网地址也拒绝，extraHosts 中的 0.0.0.0 在 create_server 同样拒绝
        with self.assertRaises(backend.JobError):
            self._make_server(host="10.241.11.11")
        bad_cfg = {**self.cfg, "extraHosts": ["0.0.0.0"]}
        with self.assertRaises(backend.JobError):
            self._make_server(cfg=bad_cfg)

    def test_unavailable_extra_host_warns_and_continues(self) -> None:
        import socket

        real_bind = socket.socket.bind

        def fake_bind(sock_self, address):
            if address[0] == "10.241.11.11":
                raise OSError(49, "Can't assign requested address")
            return real_bind(sock_self, address)

        cfg = {**self.cfg, "extraHosts": ["10.241.11.11"]}
        with mock.patch.object(socket.socket, "bind", fake_bind):
            srv = self._make_server(cfg=cfg)
        self.assertEqual(srv.extra_servers, [])
        self.assertEqual(len(srv.warnings), 1)
        self.assertIn("10.241.11.11", srv.warnings[0])

        srv.runner.start()
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        st, health = self._get(srv.server_address[1], "/api/health")
        self.assertEqual(st, 200)
        self.assertTrue(health["ok"])
        self.assertEqual(health["config"]["extraHosts"], ["10.241.11.11"])

    def test_dual_listeners_share_store_and_runner(self) -> None:
        cfg = {**self.cfg, "extraHosts": ["127.0.0.1"]}
        srv = self._make_server(cfg=cfg)
        self.assertEqual(len(srv.extra_servers), 1)
        extra = srv.extra_servers[0]
        self.assertIs(extra.store, srv.store)
        self.assertIs(extra.runner, srv.runner)
        self.assertNotEqual(extra.server_address[1], srv.server_address[1])

        srv.runner.start()
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        p_main = srv.server_address[1]
        p_extra = extra.server_address[1]

        st1, h1 = self._get(p_main, "/api/health")
        st2, h2 = self._get(p_extra, "/api/health")
        self.assertEqual((st1, st2), (200, 200))
        self.assertTrue(h1["ok"] and h2["ok"])

        # 在额外 listener 上创建任务，主 listener 立即可见（共享 JobStore）
        job = extra.store.create_job("via_extra.wav", ".wav", sensitivity="sensitive")
        st_main, list_main = self._get(p_main, "/api/jobs")
        st_extra, list_extra = self._get(p_extra, "/api/jobs")
        self.assertEqual((st_main, st_extra), (200, 200))
        self.assertEqual([j["jobId"] for j in list_main["jobs"]], [job["jobId"]])
        self.assertEqual(list_main, list_extra)

        # 统一关闭后两个端口均停止监听
        srv.shutdown_all()
        srv.server_close_all()
        for p in (p_main, p_extra):
            with self.assertRaises(OSError):
                self._get(p, "/api/health")


if __name__ == "__main__":
    unittest.main()
