"""Cancellable single-concurrency background video-preprocessing queue for AGY WebUI.

Runs media_prep.py subcommands (video-pack -> optional CPU ASR -> optional 1584 txt2png)
strictly ONE video at a time (FIFO queue) so CPU ASR stays in the 4-thread P-core sweet
spot without contending with concurrent jobs. Each stage runs as an isolated child process
so users can inspect live progress and interrupt/restart any queued or running job instantly.

Zero-Strata First: runs 100% locally on CPU without touching the 本地 GPU or requiring Strata.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from security_utils import build_safe_child_env


SAFE_SID_RE = re.compile(r"[^A-Za-z0-9_-]+")
ALLOWED_MODES = {"pack", "sheet_only", "raw"}
ALLOWED_ASR_MODELS = {"sensevoice", "firered2-aed", "auto", "none"}
ALLOWED_OCR_MODES = {"fast", "balanced", "none"}

ASR_LABELS = {
    "sensevoice": "SenseVoice-Small (41x)",
    "firered2-aed": "FireRedASR2-AED (高精度)",
    "auto": "自動選擇",
    "none": "關閉聽寫",
}

OCR_LABELS = {
    "fast": "PP-OCRv6 極速 (tiny+tiny)",
    "balanced": "PP-OCRv6 細字 (tiny+small)",
    "none": "關閉 OCR",
}


def _popen_kwargs() -> dict[str, Any]:
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {}


def _estimate_text_tokens(text: str) -> int:
    if not text:
        return 0
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    other = len(text) - cjk
    return max(1, int(round(cjk * 0.7 + other * 0.3)))


def _estimate_prep_stage_secs(
    duration_sec: float,
    width: int,
    height: int,
    mode: str,
    asr_model: str,
    has_subtitles: bool,
    enable_txt2png: bool,
    ocr_mode: str = "fast",
) -> tuple[float, float, float]:
    """Conservative CPU wall-clock estimate (sheet_sec, asr_ocr_sec, txt2png_sec) for UI ETA hints."""
    if mode == "raw":
        return (0.0, 0.0, 0.0)
    dur = max(0.0, float(duration_sec or 0.0))
    long_edge = max(int(width or 0), int(height or 0))
    res_mult = 1.45 if long_edge >= 3840 else (1.15 if long_edge >= 1920 else 1.0)
    est_sheet = round((1.8 + dur * 0.012) * res_mult, 1) if dur > 0 else 3.0

    est_asr = 0.0
    if mode == "pack" and not has_subtitles and asr_model != "none":
        if dur <= 0:
            est_asr = 6.0 if asr_model == "firered2-aed" else 4.0
        elif asr_model == "firered2-aed":
            est_asr = round(3.5 + dur / 10.0, 1)
        elif asr_model == "sensevoice":
            est_asr = round(2.5 + dur / 32.0, 1)
        else:
            est_asr = round(3.0 + dur / 24.0, 1)

    est_ocr = 0.0
    if mode == "pack" and ocr_mode in ("fast", "balanced"):
        if dur <= 0:
            est_ocr = 9.0 if ocr_mode == "balanced" else 6.0
        else:
            est_ocr = round((3.0 + min(dur, 600.0) * (0.022 if ocr_mode == "balanced" else 0.014)), 1)

    est_stage2 = round(max(est_asr, est_ocr) + (1.5 if (est_asr > 0 and est_ocr > 0) else 0.0), 1)
    est_t2p = 1.0 if (mode == "pack" and enable_txt2png and dur >= 600.0) else 0.0
    return (est_sheet, est_stage2, est_t2p)


@dataclass
class VideoPrepJob:
    job_id: str
    session_id: str
    video_path: str
    video_name: str
    mode: str  # "pack" | "sheet_only" | "raw"
    asr_model: str  # "sensevoice" | "firered2-aed" | "auto" | "none"
    enable_txt2png: bool
    out_dir: str
    ocr_mode: str = "fast"  # "fast" | "balanced" | "none"
    status: str = "queued"  # "queued" | "running" | "ready" | "cancelled" | "error"
    stage: str = "queued"  # "queued" | "sheet" | "asr" | "txt2png" | "done" | "raw_only" | "cancelled" | "error"
    stage_label: str = "排隊等待中…"
    queue_pos: int = 0
    progress: int = 5
    created_at: float = field(default_factory=time.time)
    started_at: float = 0.0
    stage_started_at: float = 0.0
    finished_at: float = 0.0
    error: str = ""
    asr_warning: str = ""

    # Outputs (filled progressively as stages complete)
    duration_sec: float = 0.0
    width: int = 0
    height: int = 0
    has_subtitles: bool = False
    est_sheet_sec: float = 0.0
    est_asr_sec: float = 0.0
    est_txt2png_sec: float = 0.0
    est_total_sec: float = 0.0
    est_raw_tokens: int = 0
    est_prep_tokens: int = 0
    saved_pct: int = 0
    overview_path: str = ""
    overview_grid: str = ""
    audio_path: str = ""
    subtitle_srt_path: str = ""
    transcript_path: str = ""
    transcript_source: str = ""  # "embedded" | "sensevoice" | "firered2-aed" | ""
    transcript_chars: int = 0
    transcript_est_tokens: int = 0
    transcript_snippet: str = ""
    asr_elapsed_sec: float = 0.0
    ocr_path: str = ""
    ocr_label: str = ""
    ocr_chars: int = 0
    ocr_est_tokens: int = 0
    ocr_elapsed_sec: float = 0.0
    ocr_in_img: bool = False
    ocr_skipped: bool = False
    ocr_skipped_reason: str = ""
    ocr_snippet: str = ""
    ocr_warning: str = ""
    txt2png_pages: list[str] = field(default_factory=list)
    txt2png_skipped_reason: str = ""

    # Runtime cancellation state (never serialized)
    _cancel_event: threading.Event = field(default_factory=threading.Event, repr=False)
    _procs: set[subprocess.Popen[bytes]] = field(default_factory=set, repr=False)
    _proc_lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def _refresh_eta(self) -> None:
        s1, s2, s3 = _estimate_prep_stage_secs(
            self.duration_sec,
            self.width,
            self.height,
            self.mode,
            self.asr_model,
            self.has_subtitles,
            self.enable_txt2png,
            self.ocr_mode,
        )
        self.est_sheet_sec = s1
        self.est_asr_sec = s2
        self.est_txt2png_sec = s3
        self.est_total_sec = round(s1 + s2 + s3, 1)

    def _calc_est_remaining(self, now: float) -> float:
        if self.status in ("ready", "cancelled", "error"):
            return 0.0
        if self.status == "queued":
            return round(max(0.0, self.est_total_sec), 1)
        stage_elapsed = max(0.0, now - self.stage_started_at) if self.stage_started_at > 0 else 0.0
        if self.stage == "sheet":
            rem = max(0.0, self.est_sheet_sec - stage_elapsed) + self.est_asr_sec + self.est_txt2png_sec
        elif self.stage == "asr":
            rem = max(0.0, self.est_asr_sec - stage_elapsed) + self.est_txt2png_sec
        elif self.stage == "txt2png":
            rem = max(0.0, self.est_txt2png_sec - stage_elapsed)
        else:
            rem = 0.0
        return round(max(0.0, rem), 1)

    def snapshot(self) -> dict[str, Any]:
        now = time.time()
        if self.started_at > 0:
            end_t = self.finished_at if self.finished_at > 0 else now
            elapsed = round(max(0.0, end_t - self.started_at), 1)
        else:
            elapsed = 0.0
        return {
            "jobId": self.job_id,
            "sessionId": self.session_id,
            "videoPath": self.video_path,
            "videoName": self.video_name,
            "mode": self.mode,
            "asrModel": self.asr_model,
            "ocrMode": self.ocr_mode,
            "enableTxt2png": self.enable_txt2png,
            "outDir": self.out_dir,
            "status": self.status,
            "stage": self.stage,
            "stageLabel": self.stage_label,
            "queuePos": self.queue_pos,
            "progress": self.progress,
            "elapsedSec": elapsed,
            "estTotalSec": round(self.est_total_sec, 1),
            "estRemainingSec": self._calc_est_remaining(now),
            "error": self.error,
            "asrWarning": self.asr_warning,
            "durationSec": self.duration_sec,
            "width": self.width,
            "height": self.height,
            "estRawTokens": self.est_raw_tokens,
            "estPrepTokens": self.est_prep_tokens,
            "savedPct": self.saved_pct,
            "overviewPath": self.overview_path,
            "overviewGrid": self.overview_grid,
            "audioPath": self.audio_path,
            "subtitleSrtPath": self.subtitle_srt_path,
            "transcriptPath": self.transcript_path,
            "transcriptSource": self.transcript_source,
            "transcriptChars": self.transcript_chars,
            "transcriptEstTokens": self.transcript_est_tokens,
            "transcriptSnippet": self.transcript_snippet,
            "asrElapsedSec": self.asr_elapsed_sec,
            "ocrPath": self.ocr_path,
            "ocrLabel": self.ocr_label,
            "ocrChars": self.ocr_chars,
            "ocrEstTokens": self.ocr_est_tokens,
            "ocrElapsedSec": self.ocr_elapsed_sec,
            "ocrInImg": self.ocr_in_img,
            "ocrSkipped": self.ocr_skipped,
            "ocrSkippedReason": self.ocr_skipped_reason,
            "ocrSnippet": self.ocr_snippet,
            "ocrWarning": self.ocr_warning,
            "txt2pngPages": list(self.txt2png_pages),
            "txt2pngCount": len(self.txt2png_pages),
            "txt2pngSkippedReason": self.txt2png_skipped_reason,
        }


class VideoPrepJobManager:
    """Strict single-concurrency FIFO queue manager for video preprocessing jobs."""

    def __init__(
        self,
        uploads_root: Path,
        broadcast_fn: Callable[[str, dict[str, Any]], None],
        media_prep_script: Path,
        pool_changed_fn: Callable[[], None] | None = None,
    ) -> None:
        self.uploads_root = Path(uploads_root)
        self._broadcast = broadcast_fn
        self.media_prep_script = Path(media_prep_script)
        self._pool_changed_fn = pool_changed_fn
        self._cond = threading.Condition()
        self._jobs: dict[str, VideoPrepJob] = {}
        self._job_order: list[str] = []
        self._queue: deque[VideoPrepJob] = deque()
        self._active_job: VideoPrepJob | None = None
        self._worker = threading.Thread(target=self._worker_loop, daemon=True, name="vprep-single-worker")
        self._worker.start()

    def _notify_pool_changed(self) -> None:
        if self._pool_changed_fn:
            try:
                self._pool_changed_fn()
            except Exception:
                pass

    def get_active_summary(self) -> dict[str, Any]:
        with self._cond:
            active = self._active_job.snapshot() if self._active_job is not None else None
            queued = [j.snapshot() for j in self._queue]
        return {"active": active, "queued": queued}

    def _emit(self, job: VideoPrepJob) -> None:
        try:
            self._broadcast("video_prep_update", job.snapshot())
        except Exception:
            pass

    def _refresh_queue_positions_locked(self) -> list[VideoPrepJob]:
        changed: list[VideoPrepJob] = []
        for idx, qjob in enumerate(self._queue, 1):
            new_lbl = f"排隊等待中（第 {idx} 順位）…"
            if qjob.queue_pos != idx or qjob.stage_label != new_lbl:
                qjob.queue_pos = idx
                qjob.stage_label = new_lbl
                changed.append(qjob)
        return changed

    def _worker_loop(self) -> None:
        while True:
            job: VideoPrepJob | None = None
            shifted: list[VideoPrepJob] = []
            with self._cond:
                while not self._queue:
                    self._cond.wait()
                job = self._queue.popleft()
                if job._cancel_event.is_set() or job.status == "cancelled":
                    shifted = self._refresh_queue_positions_locked()
                    job = None
                else:
                    self._active_job = job
                    job.queue_pos = 0
                    job.status = "running"
                    job.started_at = time.time()
                    shifted = self._refresh_queue_positions_locked()

            for qj in shifted:
                self._emit(qj)
            if job is None:
                continue

            self._notify_pool_changed()
            try:
                self._run_pipeline(job)
            finally:
                with self._cond:
                    if self._active_job is job:
                        self._active_job = None
                    shifted2 = self._refresh_queue_positions_locked()
                for qj in shifted2:
                    self._emit(qj)
                self._notify_pool_changed()

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._cond:
            job = self._jobs.get(str(job_id or "").strip())
        return job.snapshot() if job else None

    def _cleanup_job_dir(self, job: VideoPrepJob) -> bool:
        """Safely delete ONLY this job's _vprep/<jobId> directory. Never touches _blobs/ originals."""
        raw_out = str(job.out_dir or "").strip()
        if not raw_out:
            return False
        try:
            raw_path = Path(raw_out)
            if raw_path.is_symlink():
                return False
            out_dir = raw_path.resolve()
            root = self.uploads_root.resolve()
            if not out_dir.is_relative_to(root):
                return False
            if out_dir.parent.name != "_vprep" or not out_dir.name.startswith("vp_"):
                return False
            if "_blobs" in out_dir.parts:
                return False
            if not out_dir.exists():
                return True
        except Exception:
            return False

        for attempt in range(4):
            try:
                if not out_dir.exists():
                    return True
                if raw_path.is_symlink() or out_dir.is_symlink():
                    return False
                if not out_dir.resolve().is_relative_to(root):
                    return False
                shutil.rmtree(out_dir)
                return True
            except Exception:
                if attempt < 3:
                    time.sleep(0.08 * (attempt + 1))
        return not out_dir.exists()

    def cancel_job(self, job_id: str, *, cleanup: bool = True) -> bool:
        jid = str(job_id or "").strip()
        if not jid:
            return False
        shifted: list[VideoPrepJob] = []
        with self._cond:
            job = self._jobs.get(jid)
            if job is None:
                return False
            job._cancel_event.set()
            # If waiting in FIFO queue, remove immediately
            if job in self._queue:
                try:
                    self._queue.remove(job)
                except ValueError:
                    pass
                shifted = self._refresh_queue_positions_locked()
            with job._proc_lock:
                procs = list(job._procs)

        for proc in procs:
            if proc is not None and proc.poll() is None:
                try:
                    if os.name == "nt":
                        tk_kw: dict[str, Any] = {
                            "stdout": subprocess.DEVNULL,
                            "stderr": subprocess.DEVNULL,
                            "timeout": 4.0,
                            "env": build_safe_child_env(allow_agy=False, allow_gemini=False, allow_google=False),
                            "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0),
                        }
                        try:
                            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], **tk_kw)
                        except Exception:
                            proc.kill()
                        try:
                            proc.wait(timeout=1.5)
                        except Exception:
                            pass
                    else:
                        proc.terminate()
                        try:
                            proc.wait(timeout=1.2)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            try:
                                proc.wait(timeout=1.0)
                            except Exception:
                                pass
                except Exception:
                    pass

        if cleanup:
            self._cleanup_job_dir(job)

        if job.status in ("queued", "running", "ready", "error"):
            job.status = "cancelled"
            job.stage = "cancelled"
            job.queue_pos = 0
            job.stage_label = "已取消（已清理暫存）" if cleanup else "已取消"
            job.finished_at = time.time()
            self._emit(job)
        for qj in shifted:
            self._emit(qj)
        return True

    def start_job(
        self,
        session_id: str,
        video_path: Path,
        *,
        mode: str = "pack",
        asr_model: str = "sensevoice",
        ocr_mode: str = "fast",
        enable_txt2png: bool = True,
        cancel_job_id: str = "",
        duration_sec: float = 0.0,
        width: int = 0,
        height: int = 0,
        has_subtitles: bool = False,
    ) -> dict[str, Any]:
        if cancel_job_id:
            self.cancel_job(cancel_job_id)

        mode_clean = str(mode or "pack").strip().lower()
        if mode_clean not in ALLOWED_MODES:
            mode_clean = "pack"
        asr_clean = str(asr_model or "sensevoice").strip().lower()
        if asr_clean not in ALLOWED_ASR_MODELS:
            asr_clean = "sensevoice"
        ocr_clean = str(ocr_mode or "fast").strip().lower()
        if ocr_clean not in ALLOWED_OCR_MODES:
            ocr_clean = "fast"

        vp = Path(video_path).resolve()
        if not vp.is_file():
            raise FileNotFoundError(f"找不到影片檔案：{vp.name}")

        safe_sid = SAFE_SID_RE.sub("_", str(session_id or "shared").strip())[:64] or "shared"
        job_id = f"vp_{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}"
        root = self.uploads_root.resolve()
        raw_out_dir = self.uploads_root / safe_sid / "_vprep" / job_id
        out_dir = raw_out_dir.resolve()
        if raw_out_dir.is_symlink() or not out_dir.is_relative_to(root):
            raise ValueError("無效的影片預處理輸出目錄")

        job = VideoPrepJob(
            job_id=job_id,
            session_id=safe_sid,
            video_path=str(vp).replace("\\", "/"),
            video_name=vp.name,
            mode=mode_clean,
            asr_model=asr_clean,
            ocr_mode=ocr_clean,
            enable_txt2png=bool(enable_txt2png),
            out_dir=str(out_dir).replace("\\", "/"),
            duration_sec=max(0.0, float(duration_sec or 0.0)),
            width=max(0, int(width or 0)),
            height=max(0, int(height or 0)),
            has_subtitles=bool(has_subtitles),
        )
        job._refresh_eta()

        with self._cond:
            self._jobs[job_id] = job
            self._job_order.append(job_id)
            while len(self._job_order) > 120:
                old_id = self._job_order.pop(0)
                old_job = self._jobs.get(old_id)
                if old_job and old_job.status not in ("queued", "running"):
                    self._jobs.pop(old_id, None)

            if mode_clean == "raw":
                job.status = "ready"
                job.stage = "raw_only"
                job.stage_label = "僅原檔落地（送出後交由 AI 決定）"
                job.progress = 100
                job.started_at = time.time()
                job.finished_at = job.started_at
            else:
                if raw_out_dir.is_symlink() or not out_dir.resolve().is_relative_to(root):
                    raise ValueError("無效的影片預處理輸出目錄")
                out_dir.mkdir(parents=True, exist_ok=True)
                self._queue.append(job)
                if self._active_job is not None or len(self._queue) > 1:
                    pos = len(self._queue)
                    job.status = "queued"
                    job.stage = "queued"
                    job.queue_pos = pos
                    job.stage_label = f"排隊等待中（第 {pos} 順位）…"
                    job.progress = 6
                else:
                    job.status = "queued"
                    job.stage = "queued"
                    job.queue_pos = 0
                    job.stage_label = "準備預處理…"
                    job.progress = 10
                self._cond.notify()

        self._emit(job)
        return job.snapshot()

    def _run_subcmd(self, job: VideoPrepJob, cli_args: list[str], timeout_sec: float = 900.0) -> dict[str, Any]:
        """Run media_prep.py subcommand in a cancellable child process and parse JSON output."""
        if job._cancel_event.is_set():
            raise InterruptedError("cancelled")

        cmd = [sys.executable, str(self.media_prep_script), *cli_args]
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            **_popen_kwargs(),
        )
        with job._proc_lock:
            job._procs.add(proc)

        out_chunks: list[bytes] = []
        err_chunks: list[bytes] = []

        def _drain(stream: Any, bucket: list[bytes]) -> None:
            if stream is None:
                return
            try:
                while True:
                    chunk = stream.read(65536)
                    if not chunk:
                        break
                    bucket.append(chunk)
            except Exception:
                pass

        t_out = threading.Thread(target=_drain, args=(proc.stdout, out_chunks), daemon=True)
        t_err = threading.Thread(target=_drain, args=(proc.stderr, err_chunks), daemon=True)
        t_out.start()
        t_err.start()

        deadline = time.monotonic() + timeout_sec
        try:
            while proc.poll() is None:
                if job._cancel_event.is_set():
                    try:
                        proc.terminate()
                        proc.wait(timeout=1.2)
                    except Exception:
                        try:
                            proc.kill()
                        except Exception:
                            pass
                    raise InterruptedError("cancelled")
                if time.monotonic() > deadline:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                    raise TimeoutError(f"子任務逾時 ({int(timeout_sec)}s)")
                time.sleep(0.08)
        finally:
            with job._proc_lock:
                job._procs.discard(proc)
            t_out.join(timeout=1.5)
            t_err.join(timeout=1.5)

        if job._cancel_event.is_set():
            raise InterruptedError("cancelled")

        raw_out = b"".join(out_chunks).decode("utf-8", errors="replace").strip()
        raw_err = b"".join(err_chunks).decode("utf-8", errors="replace").strip()

        parsed: dict[str, Any] | None = None
        if raw_out:
            try:
                parsed = json.loads(raw_out)
            except Exception:
                idx = raw_out.find("{")
                if idx >= 0:
                    try:
                        parsed = json.loads(raw_out[idx:])
                    except Exception:
                        parsed = None

        if isinstance(parsed, dict):
            return parsed
        if proc.returncode != 0:
            msg = raw_err[-240:] if raw_err else f"exit code {proc.returncode}"
            raise RuntimeError(msg)
        return {"ok": False, "error": raw_err[-200:] or "未回傳有效 JSON"}

    def _run_pipeline(self, job: VideoPrepJob) -> None:
        try:
            # Stage 1: adaptive overview sheet (4x3 landscape / 6x2 portrait) + subtitles + light audio
            job.stage = "sheet"
            job.stage_started_at = time.time()
            job.stage_label = "正在切總覽畫面與檢查字幕…"
            job.progress = 20
            self._emit(job)

            pack_res = self._run_subcmd(
                job,
                ["video-pack", job.video_path, "--out-dir", job.out_dir],
                timeout_sec=180.0,
            )
            if not pack_res.get("ok"):
                raise RuntimeError(str(pack_res.get("error") or "產出總覽圖失敗"))

            probe = pack_res.get("probe") or {}
            job.duration_sec = float(probe.get("durationSec") or 0.0)
            job.width = int(probe.get("width") or 0)
            job.height = int(probe.get("height") or 0)
            job.est_raw_tokens = int(probe.get("estTokens") or 0)

            ov_obj = pack_res.get("overview")
            ov = str((ov_obj.get("path") if isinstance(ov_obj, dict) else ov_obj) or pack_res.get("overviewPath") or "")
            if ov and Path(ov).is_file():
                job.overview_path = ov.replace("\\", "/")
            if isinstance(ov_obj, dict) and ov_obj.get("grid"):
                job.overview_grid = str(ov_obj.get("grid"))
            aud_obj = pack_res.get("audio")
            aud = str((aud_obj.get("path") if isinstance(aud_obj, dict) else aud_obj) or pack_res.get("audioPath") or "")
            if aud and Path(aud).is_file():
                job.audio_path = aud.replace("\\", "/")
            sub_obj = pack_res.get("subtitles")
            sub_srt = str((sub_obj.get("path") if isinstance(sub_obj, dict) else sub_obj) or pack_res.get("subtitlePath") or "")
            if sub_srt and Path(sub_srt).is_file():
                job.subtitle_srt_path = sub_srt.replace("\\", "/")
            subc_obj = pack_res.get("subtitlesCompact")
            sub_compact = str((subc_obj.get("path") if isinstance(subc_obj, dict) else subc_obj) or pack_res.get("subtitleCompactPath") or "")
            if sub_compact and Path(sub_compact).is_file():
                job.transcript_path = sub_compact.replace("\\", "/")
                job.transcript_source = "embedded"
            job.has_subtitles = bool(job.transcript_path)
            job._refresh_eta()

            # Emit immediately so thumbnail & overview become visible within ~2s!
            job.progress = 45 if job.mode == "pack" else 90
            self._emit(job)

            # Stage 2: Parallel pure-CPU ASR (when no embedded subtitles) + RapidOCR PP-OCRv6
            need_asr = bool(job.mode == "pack" and not job.transcript_path and job.asr_model != "none")
            need_ocr = bool(job.mode == "pack" and job.ocr_mode in ("fast", "balanced"))
            ocr_text = ""

            if need_asr or need_ocr:
                job.stage = "asr"
                job.stage_started_at = time.time()
                if need_asr and need_ocr:
                    lbl = ASR_LABELS.get(job.asr_model, job.asr_model)
                    job.stage_label = f"CPU 雙軌並跑：{lbl} ＋ 畫面 OCR…"
                elif need_asr:
                    lbl = ASR_LABELS.get(job.asr_model, job.asr_model)
                    job.stage_label = f"本地 CPU 聽寫中（{lbl}）…"
                else:
                    olbl = OCR_LABELS.get(job.ocr_mode, job.ocr_mode)
                    job.stage_label = f"本地 CPU 畫面 OCR 校正中（{olbl}）…"
                job.progress = 55
                self._emit(job)

                def _do_asr() -> tuple[dict[str, Any], float]:
                    t_a = time.monotonic()
                    res = self._run_subcmd(
                        job,
                        [
                            "video-asr",
                            job.video_path,
                            "--model",
                            job.asr_model,
                            "--out-dir",
                            job.out_dir,
                        ],
                        timeout_sec=1200.0,
                    )
                    return res, round(time.monotonic() - t_a, 1)

                def _do_ocr() -> tuple[dict[str, Any], float]:
                    t_o = time.monotonic()
                    res = self._run_subcmd(
                        job,
                        [
                            "video-ocr",
                            job.video_path,
                            "--mode",
                            job.ocr_mode,
                            "--duration",
                            f"{job.duration_sec:.2f}",
                            "--out-dir",
                            job.out_dir,
                        ],
                        timeout_sec=300.0,
                    )
                    return res, round(time.monotonic() - t_o, 1)

                asr_res: dict[str, Any] | None = None
                ocr_res: dict[str, Any] | None = None
                with ThreadPoolExecutor(max_workers=2) as ex:
                    fut_asr = ex.submit(_do_asr) if need_asr else None
                    fut_ocr = ex.submit(_do_ocr) if need_ocr else None
                    if fut_asr is not None:
                        asr_res, job.asr_elapsed_sec = fut_asr.result()
                    if fut_ocr is not None:
                        try:
                            ocr_res, job.ocr_elapsed_sec = fut_ocr.result()
                        except InterruptedError:
                            raise
                        except Exception as o_exc:
                            ocr_res = {"ok": False, "error": str(o_exc)[:120]}

                if asr_res is not None:
                    if asr_res.get("ok"):
                        tpath = str(asr_res.get("outPath") or asr_res.get("transcriptPath") or "")
                        if tpath and Path(tpath).is_file():
                            job.transcript_path = tpath.replace("\\", "/")
                            job.transcript_source = str(asr_res.get("model") or job.asr_model)
                    else:
                        err_txt = str(asr_res.get("error") or asr_res.get("reason") or "本地聽寫不可用")
                        if "sherpa" in err_txt.lower() or "model" in err_txt.lower() or "未安裝" in err_txt:
                            job.asr_warning = "未安裝本地聽寫模型，已保留總覽圖與音軌"
                        else:
                            job.asr_warning = f"本地聽寫略過：{err_txt[:80]}"

                if ocr_res is not None:
                    job.ocr_label = str(ocr_res.get("label") or OCR_LABELS.get(job.ocr_mode, ""))
                    if ocr_res.get("elapsedSec"):
                        job.ocr_elapsed_sec = float(ocr_res.get("elapsedSec") or job.ocr_elapsed_sec)
                    if ocr_res.get("ok") and not ocr_res.get("skipped"):
                        opath = str(ocr_res.get("outPath") or "")
                        ocr_text = str(ocr_res.get("text") or "").strip()
                        if opath and Path(opath).is_file():
                            job.ocr_path = opath.replace("\\", "/")
                            if not ocr_text:
                                try:
                                    ocr_text = Path(opath).read_text(encoding="utf-8", errors="replace").strip()
                                except Exception:
                                    pass
                        job.ocr_chars = len(ocr_text)
                        job.ocr_est_tokens = int(ocr_res.get("estTokens") or _estimate_text_tokens(ocr_text))
                        job.ocr_snippet = ocr_text[:360]
                    elif ocr_res.get("ok") and ocr_res.get("skipped"):
                        job.ocr_skipped = True
                        job.ocr_skipped_reason = str(ocr_res.get("skippedReason") or "低文字自動省略")
                    else:
                        o_err = str(ocr_res.get("error") or ocr_res.get("skippedReason") or "畫面 OCR 不可用")
                        job.ocr_warning = f"畫面 OCR 略過：{o_err[:72]}"

            # Load transcript stats & snippet if we have one
            t_body = ""
            if job.transcript_path and Path(job.transcript_path).is_file():
                try:
                    t_body = Path(job.transcript_path).read_text(encoding="utf-8", errors="replace").strip()
                    job.transcript_chars = len(t_body)
                    job.transcript_est_tokens = _estimate_text_tokens(t_body)
                    job.transcript_snippet = t_body[:500]
                except Exception:
                    pass

            # Stage 3: Optional pure-local 1584 4-bit grayscale visual compression (cloud Gemini 4 only)
            # When OCR text exists alongside a long transcript, fold OCR glossary into the PNG -> 0 extra tokens!
            if job.mode == "pack" and job.enable_txt2png and job.transcript_path:
                job.stage = "txt2png"
                job.stage_started_at = time.time()
                job.stage_label = "壓縮成省額度逐字稿圖…"
                job.progress = 86
                self._emit(job)

                t2p_src = job.transcript_path
                folded_ocr = False
                if ocr_text and t_body:
                    try:
                        merged_path = Path(job.out_dir) / "_transcript_with_ocr.txt"
                        merged_body = (
                            t_body
                            + "\n\n=== 畫面 OCR 專有名詞與章節標題校正（與語音衝突時以畫面拼字為準）===\n"
                            + ocr_text
                            + "\n"
                        )
                        merged_path.write_text(merged_body, encoding="utf-8")
                        t2p_src = str(merged_path).replace("\\", "/")
                        folded_ocr = True
                    except Exception:
                        t2p_src = job.transcript_path
                        folded_ocr = False

                t2p_res = self._run_subcmd(
                    job,
                    [
                        "txt2png",
                        t2p_src,
                        "--out-dir",
                        job.out_dir,
                        "--profile",
                        "transcript",
                        "--prefix",
                        "transcript_img",
                    ],
                    timeout_sec=60.0,
                )
                if t2p_res.get("ok") and not t2p_res.get("skipped"):
                    raw_files = t2p_res.get("files") or t2p_res.get("pages") or []
                    pages: list[str] = []
                    for item in raw_files:
                        p_str = str(item.get("path") if isinstance(item, dict) else item or "")
                        if p_str and Path(p_str).is_file():
                            pages.append(p_str.replace("\\", "/"))
                    job.txt2png_pages = pages
                    if pages and folded_ocr:
                        job.ocr_in_img = True
                elif t2p_res.get("ok") and t2p_res.get("skipped"):
                    job.txt2png_skipped_reason = "逐字稿較短，直接附純文字更省額度"

            # Finalize token savings estimate
            prep_tok = 1120 if job.overview_path else 0
            if job.txt2png_pages:
                prep_tok += len(job.txt2png_pages) * 1120
            elif job.transcript_est_tokens > 0:
                prep_tok += job.transcript_est_tokens
            if job.ocr_est_tokens > 0 and not job.ocr_in_img:
                prep_tok += job.ocr_est_tokens
            job.est_prep_tokens = prep_tok
            if job.est_raw_tokens > 0 and prep_tok > 0 and prep_tok < job.est_raw_tokens:
                job.saved_pct = int(round((1.0 - prep_tok / job.est_raw_tokens) * 100))
            else:
                job.saved_pct = 0

            if job._cancel_event.is_set():
                raise InterruptedError("cancelled")

            job.status = "ready"
            job.stage = "done"
            job.progress = 100
            job.stage_label = "預處理完成"
            job.finished_at = time.time()
            self._emit(job)
        except InterruptedError:
            # Re-clean after child process handles are guaranteed closed on Windows
            self._cleanup_job_dir(job)
            job.status = "cancelled"
            job.stage = "cancelled"
            job.stage_label = "已取消（已清理暫存）"
            job.finished_at = time.time()
            self._emit(job)
        except Exception as exc:
            job.status = "error"
            job.stage = "error"
            job.error = str(exc)[:220]
            job.stage_label = f"預處理失敗：{job.error[:40]}"
            job.finished_at = time.time()
            self._emit(job)
