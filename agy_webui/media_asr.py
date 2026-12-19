#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Optional Local CPU ASR Engine (sherpa-onnx + Silero-VAD) & Compact Transcript Toolkit.

Design principles (Zero-Strata First & Pure Acoustic Ears):
1. Zero hard external deps: imports stdlib only at module load. `sherpa_onnx` is
   lazily imported at runtime; when absent or models are not downloaded, returns a
   clean structured fallback pointing back to `audio.m4a` (cloud Gemini safety net).
2. Zero GPU VRAM usage: runs 100% on CPU (`provider="cpu"`) with streaming 512-sample
   Silero-VAD chunking (O(1) memory even for multi-hour recordings).
3. Pure acoustic models only (no small LLM hallucination / prompt echo / repeat loops):
   - Primary default: `firered2-aed` (FireRedASR2-AED INT8, ZH+EN+dialects accuracy king)
   - Multilingual / lightweight backup: `sensevoice` (SenseVoice-Small INT8, ZH/EN/JA/KO/YUE)
   - Optional ultra-fast CTC preset: `firered2-ctc` (FireRedASR2-CTC INT8)
4. Zero `soundfile` / `numpy` dependency: decodes any video/audio via portable `ffmpeg`
   directly to 16kHz mono float32 PCM (`array('f')`).
"""

from __future__ import annotations

import array
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any

from security_utils import (
    CrossOriginAuthStripRedirectHandler,
    build_safe_child_env,
    is_ffmpeg_playlist_smuggling,
    validate_public_http_url,
)

_MAX_ASR_PCM_BYTES = 256 * 1024 * 1024  # 256 MB PCM memory cap (~66 min @ 16kHz f32)
_MAX_MODEL_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024  # 2 GB download cap

HERE = Path(__file__).resolve().parent
DEFAULT_MODELS_DIR = HERE / "data" / "asr_models"

VAD_SPEC: dict[str, Any] = {
    "id": "silero-vad",
    "filename": "silero_vad.onnx",
    "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
    "sizeMb": 0.6,
}

ASR_MODELS: dict[str, dict[str, Any]] = {
    "sensevoice": {
        "id": "sensevoice",
        "label": "SenseVoice-Small (INT8 · 預設主力 · 41× 極速＋標點 ITN · 中英日韓粵)",
        "kind": "sense_voice",
        "dirName": "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17",
        "archive": "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
        "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
        "languages": ["zh", "en", "ja", "ko", "yue"],
        "sizeMb": 156,
        "priority": 1,
    },
    "firered2-aed": {
        "id": "firered2-aed",
        "label": "FireRedASR2-AED (INT8 · 高精選配 · 中英術語精度天花板)",
        "kind": "fire_red_asr",
        "dirName": "sherpa-onnx-fire-red-asr2-zh_en-int8-2026-02-26",
        "archive": "sherpa-onnx-fire-red-asr2-zh_en-int8-2026-02-26.tar.bz2",
        "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-fire-red-asr2-zh_en-int8-2026-02-26.tar.bz2",
        "languages": ["zh", "en", "dialects"],
        "sizeMb": 800,
        "priority": 2,
    },
    "firered2-ctc": {
        "id": "firered2-ctc",
        "label": "FireRedASR2-CTC (INT8 · 實驗性純CTC)",
        "kind": "fire_red_asr_ctc",
        "dirName": "sherpa-onnx-fire-red-asr2-ctc-zh_en-int8-2026-02-25",
        "archive": "sherpa-onnx-fire-red-asr2-ctc-zh_en-int8-2026-02-25.tar.bz2",
        "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-fire-red-asr2-ctc-zh_en-int8-2026-02-25.tar.bz2",
        "languages": ["zh", "en", "dialects"],
        "sizeMb": 496,
        "priority": 3,
    },
}

_MODEL_ALIASES: dict[str, str] = {
    "firered": "firered2-aed",
    "firered2": "firered2-aed",
    "firered2-aed": "firered2-aed",
    "aed": "firered2-aed",
    "firered2-ctc": "firered2-ctc",
    "ctc": "firered2-ctc",
    "sensevoice": "sensevoice",
    "sense-voice": "sensevoice",
    "sv": "sensevoice",
    "auto": "auto",
}

_CJK_RE = re.compile(r"[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]")
_SRT_TIME_RE = re.compile(
    r"(\d{1,2}:)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,2}:)?(\d{1,2}):(\d{2})[.,](\d{1,3})"
)
_LRC_TIME_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]")
_HTML_TAG_RE = re.compile(r"<[^>]+>|\{\\[^}]*\}")
_SV_TAG_RE = re.compile(r"<\|[^|]+\|>")


def _no_window_flags() -> int:
    return int(getattr(subprocess, "CREATE_NO_WINDOW", 0))


def _format_mmss(sec: float) -> str:
    s = max(0, int(round(float(sec))))
    h = s // 3600
    m = (s % 3600) // 60
    rem = s % 60
    if h > 0:
        return f"{h}:{m:02d}:{rem:02d}"
    return f"{m:02d}:{rem:02d}"


def estimate_text_tokens(text: str) -> int:
    """Estimate LLM text tokens (consistent with txt2png.html)."""
    if not text:
        return 0
    cjk = len(_CJK_RE.findall(text))
    return int(round(cjk * 1.35 + (len(text) - cjk) * 0.32))


def _resolve_models_dir(models_dir: Path | str | None = None) -> Path:
    if models_dir:
        return Path(models_dir)
    env = (os.environ.get("AGY_ASR_MODELS_DIR") or "").strip()
    if env:
        return Path(env)
    return DEFAULT_MODELS_DIR


def _find_model_files(model_id: str, models_dir: Path) -> dict[str, Path] | None:
    spec = ASR_MODELS.get(model_id)
    if not spec:
        return None
    mdir = models_dir / spec["dirName"]
    if not mdir.is_dir():
        return None
    tokens = mdir / "tokens.txt"
    if not tokens.is_file():
        return None
    kind = spec["kind"]
    if kind == "fire_red_asr":
        enc = next((p for p in sorted(mdir.glob("encoder*.int8.onnx"))), None) or next(
            (p for p in sorted(mdir.glob("encoder*.onnx"))), None
        )
        dec = next((p for p in sorted(mdir.glob("decoder*.int8.onnx"))), None) or next(
            (p for p in sorted(mdir.glob("decoder*.onnx"))), None
        )
        if enc and dec:
            return {"dir": mdir, "encoder": enc, "decoder": dec, "tokens": tokens}
        return None
    if kind in ("sense_voice", "fire_red_asr_ctc"):
        mdl = next((p for p in sorted(mdir.glob("model*.int8.onnx"))), None) or next(
            (p for p in sorted(mdir.glob("model*.onnx"))), None
        )
        if mdl:
            return {"dir": mdir, "model": mdl, "tokens": tokens}
        return None
    return None


def _dir_size_mb(p: Path) -> float:
    if not p.exists():
        return 0.0
    if p.is_file():
        return round(p.stat().st_size / 1048576.0, 2)
    total = 0
    for f in p.rglob("*"):
        if f.is_file():
            try:
                total += f.stat().st_size
            except OSError:
                pass
    return round(total / 1048576.0, 2)


def get_asr_status(models_dir: Path | str | None = None) -> dict[str, Any]:
    """Report sherpa-onnx installation & local model availability (zero error if missing)."""
    mdir = _resolve_models_dir(models_dir)
    pkg_ok = False
    pkg_ver = ""
    try:
        import sherpa_onnx  # type: ignore

        pkg_ok = True
        pkg_ver = str(getattr(sherpa_onnx, "__version__", "unknown"))
    except Exception:
        pkg_ok = False

    vad_path = mdir / VAD_SPEC["filename"]
    vad_ok = vad_path.is_file() and vad_path.stat().st_size > 10000

    models_info: dict[str, dict[str, Any]] = {}
    installed_ids: list[str] = []
    for mid, spec in ASR_MODELS.items():
        files = _find_model_files(mid, mdir)
        ready = files is not None
        if ready:
            installed_ids.append(mid)
        models_info[mid] = {
            "id": mid,
            "label": spec["label"],
            "kind": spec["kind"],
            "languages": spec["languages"],
            "installed": ready,
            "sizeMb": _dir_size_mb(mdir / spec["dirName"]) if ready else spec["sizeMb"],
            "files": {k: str(v).replace("\\", "/") for k, v in files.items()} if files else None,
        }

    ready_any = pkg_ok and vad_ok and len(installed_ids) > 0
    return {
        "ok": True,
        "available": ready_any,
        "packageInstalled": pkg_ok,
        "packageVersion": pkg_ver,
        "cpuCount": os.cpu_count() or 4,
        "modelsDir": str(mdir).replace("\\", "/"),
        "vadInstalled": vad_ok,
        "vadPath": str(vad_path).replace("\\", "/") if vad_ok else None,
        "installedModels": installed_ids,
        "defaultModel": installed_ids[0] if installed_ids else "sensevoice",
        "models": models_info,
    }


def _download_file(url: str, dest: Path, timeout: float = 60.0, expected_sha256: str = "") -> None:
    ok_u, reason_u = validate_public_http_url(url, resolve_dns=True, allow_http=False)
    if not ok_u:
        raise RuntimeError(f"模型下載 URL 被安全規則攔截：{reason_u}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "agy-media-prep/1.0"})
    opener = urllib.request.build_opener(
        CrossOriginAuthStripRedirectHandler(validator=lambda u: validate_public_http_url(u, resolve_dns=True, allow_http=False))
    )
    hasher = hashlib.sha256()
    total = 0
    try:
        with opener.open(req, timeout=timeout) as resp, part.open("wb") as fp:
            while True:
                chunk = resp.read(512 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > _MAX_MODEL_DOWNLOAD_BYTES:
                    raise RuntimeError("模型檔案超過 2 GB 安全上限")
                hasher.update(chunk)
                fp.write(chunk)
        if expected_sha256:
            got = hasher.hexdigest().lower()
            if got != expected_sha256.strip().lower():
                raise RuntimeError(f"模型 SHA-256 校驗失敗（expected={expected_sha256[:12]} got={got[:12]}）")
        os.replace(part, dest)
    except Exception:
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass
        raise


_MAX_TAR_EXTRACT_BYTES = 2 * 1024 * 1024 * 1024  # 2 GB safety cap


def _safe_extract_tar(arc_path: Path, dest_dir: Path) -> None:
    dest_resolved = dest_dir.resolve()
    total_bytes = 0
    with tarfile.open(arc_path, "r:*") as tf:
        for member in tf.getmembers():
            if member.issym() or member.islnk() or member.isdev():
                raise RuntimeError(f"Unsafe link or special file in archive: {member.name}")
            target = (dest_resolved / member.name).resolve()
            if not target.is_relative_to(dest_resolved):
                raise RuntimeError(f"Unsafe path in archive: {member.name}")
            if member.size < 0:
                raise RuntimeError(f"Invalid member size in archive: {member.name}")
            total_bytes += member.size
            if total_bytes > _MAX_TAR_EXTRACT_BYTES:
                raise RuntimeError(f"Archive extracted size exceeds limit ({_MAX_TAR_EXTRACT_BYTES} bytes)")
        if sys.version_info >= (3, 12):
            tf.extractall(dest_resolved, filter="data")
        else:
            tf.extractall(dest_resolved)


def setup_asr_models(
    model_ids: list[str] | None = None,
    models_dir: Path | str | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Download silero_vad.onnx and requested ASR models into models_dir."""
    mdir = _resolve_models_dir(models_dir)
    mdir.mkdir(parents=True, exist_ok=True)
    targets = model_ids or ["sensevoice"]
    norm_targets: list[str] = []
    for raw in targets:
        key = _MODEL_ALIASES.get(raw.strip().lower(), raw.strip().lower())
        if key not in ASR_MODELS:
            raise ValueError(f"Unknown ASR model '{raw}'. Supported: {', '.join(ASR_MODELS.keys())}")
        if key not in norm_targets:
            norm_targets.append(key)

    actions: list[dict[str, Any]] = []
    vad_path = mdir / VAD_SPEC["filename"]
    if force or not (vad_path.is_file() and vad_path.stat().st_size > 10000):
        t0 = time.monotonic()
        _download_file(VAD_SPEC["url"], vad_path)
        actions.append({"item": "silero-vad", "status": "downloaded", "elapsedSec": round(time.monotonic() - t0, 2)})
    else:
        actions.append({"item": "silero-vad", "status": "already_installed"})

    for mid in norm_targets:
        spec = ASR_MODELS[mid]
        if not force and _find_model_files(mid, mdir) is not None:
            actions.append({"item": mid, "status": "already_installed"})
            continue
        t0 = time.monotonic()
        arc = mdir / spec["archive"]
        _download_file(spec["url"], arc, timeout=300.0)
        _safe_extract_tar(arc, mdir)
        try:
            arc.unlink()
        except OSError:
            pass
        if _find_model_files(mid, mdir) is None:
            raise RuntimeError(f"Model '{mid}' extracted but expected ONNX/tokens files not found in {mdir / spec['dirName']}")
        actions.append({"item": mid, "status": "downloaded", "elapsedSec": round(time.monotonic() - t0, 2)})

    st = get_asr_status(mdir)
    st["actions"] = actions
    return st


# ---------------------------------------------------------------------------
# Compact [MM:SS] Subtitle / Transcript Engine (`subs-compact`)
# ---------------------------------------------------------------------------

def _parse_ts_parts(h_opt: str | None, m_str: str, s_str: str, ms_str: str) -> float:
    h = int(h_opt.rstrip(":")) if h_opt else 0
    m = int(m_str)
    s = int(s_str)
    ms = int(ms_str.ljust(3, "0")[:3])
    return h * 3600.0 + m * 60.0 + s + ms / 1000.0


def _clean_caption_text(raw: str) -> str:
    txt = _SV_TAG_RE.sub("", raw)
    txt = _HTML_TAG_RE.sub("", txt)
    txt = txt.replace("\r", " ").replace("\n", " ")
    txt = re.sub(r"\s+", " ", txt).strip()
    return txt


def parse_subtitle_file(path: Path) -> list[dict[str, Any]]:
    """Parse .srt / .vtt / .lrc / ASR .json into normalized segments [{start, end, text}]."""
    raw_bytes = path.read_bytes()
    text = ""
    for enc in ("utf-8-sig", "utf-8", "cp950", "gb18030", "utf-16"):
        try:
            text = raw_bytes.decode(enc)
            break
        except Exception:
            continue
    if not text:
        text = raw_bytes.decode("utf-8", errors="replace")

    ext = path.suffix.lower()
    if ext == ".json":
        obj = json.loads(text)
        segs = obj.get("segments") if isinstance(obj, dict) else obj
        if isinstance(segs, list):
            out: list[dict[str, Any]] = []
            for s in segs:
                if not isinstance(s, dict):
                    continue
                t = _clean_caption_text(str(s.get("text") or ""))
                if t:
                    st = float(s.get("start") or 0.0)
                    en = float(s.get("end") or st)
                    out.append({"start": round(st, 2), "end": round(en, 2), "text": t})
            return out

    if ext == ".lrc":
        out = []
        for ln in text.splitlines():
            m = _LRC_TIME_RE.search(ln)
            if not m:
                continue
            st = int(m.group(1)) * 60.0 + int(m.group(2)) + (int((m.group(3) or "0").ljust(3, "0")[:3]) / 1000.0)
            body = _clean_caption_text(_LRC_TIME_RE.sub("", ln))
            if body:
                out.append({"start": round(st, 2), "end": round(st, 2), "text": body})
        return out

    # SRT / VTT block parser
    segments: list[dict[str, Any]] = []
    blocks = re.split(r"\r?\n\s*\r?\n", text.strip())
    for blk in blocks:
        lines = [ln.strip() for ln in blk.splitlines() if ln.strip()]
        if not lines:
            continue
        if lines[0].upper().startswith(("WEBVTT", "NOTE", "STYLE", "REGION")):
            continue
        time_idx = -1
        tm = None
        for i, ln in enumerate(lines[:3]):
            m = _SRT_TIME_RE.search(ln)
            if m:
                time_idx = i
                tm = m
                break
        if tm is None:
            continue
        st = _parse_ts_parts(tm.group(1), tm.group(2), tm.group(3), tm.group(4))
        en = _parse_ts_parts(tm.group(5), tm.group(6), tm.group(7), tm.group(8))
        body = _clean_caption_text(" ".join(lines[time_idx + 1 :]))
        if body:
            segments.append({"start": round(st, 2), "end": round(en, 2), "text": body})
    return segments


def _dedupe_rolling_segments(segments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Remove duplicate or rolling-prefix YouTube auto-caption fragments."""
    cleaned: list[dict[str, Any]] = []
    for seg in segments:
        txt = _clean_caption_text(str(seg.get("text") or ""))
        if not txt:
            continue
        if cleaned:
            prev = cleaned[-1]["text"]
            if txt == prev:
                cleaned[-1]["end"] = max(cleaned[-1]["end"], seg.get("end", seg["start"]))
                continue
            # Rolling caption: current line starts with previous line (within 4s)
            if (seg["start"] - cleaned[-1]["start"]) <= 4.5 and len(prev) >= 4 and txt.startswith(prev):
                cleaned[-1]["text"] = txt
                cleaned[-1]["end"] = max(cleaned[-1]["end"], seg.get("end", seg["start"]))
                continue
            # Duplicate suffix overlap
            if (seg["start"] - cleaned[-1]["end"]) <= 2.0 and prev.endswith(txt) and len(txt) <= len(prev):
                continue
        cleaned.append({"start": float(seg["start"]), "end": float(seg.get("end", seg["start"])), "text": txt})
    return cleaned


def _join_speech_fragments(parts: list[str]) -> str:
    """Join speech fragments cleanly (no awkward spaces between CJK, single space for Latin)."""
    if not parts:
        return ""
    buf = parts[0]
    for nxt in parts[1:]:
        if not nxt:
            continue
        last_ch = buf[-1]
        first_ch = nxt[0]
        both_cjk = bool(_CJK_RE.match(last_ch)) and bool(_CJK_RE.match(first_ch))
        if both_cjk:
            buf += "，" + nxt
        elif last_ch in "。！？，、；：,.!?;:":
            buf += (" " if not _CJK_RE.match(first_ch) else "") + nxt
        else:
            buf += " " + nxt
    return buf


def format_compact_transcript(
    segments: list[dict[str, Any]],
    *,
    mode: str = "compact",
    window_sec: float = 15.0,
    max_line_chars: int = 180,
) -> dict[str, Any]:
    """Turn timestamped segments into dense `[MM:SS]` lines optimized for LLM reading & txt2png."""
    deduped = _dedupe_rolling_segments(segments)
    if mode == "ultra":
        window_sec = max(window_sec, 30.0)
        max_line_chars = max(max_line_chars, 320)
    elif mode == "verbatim":
        window_sec = 0.0
        max_line_chars = 0

    lines: list[str] = []
    if not deduped:
        return {
            "text": "",
            "lineCount": 0,
            "segmentCount": 0,
            "chars": 0,
            "estTextTokens": 0,
            "recommendTxt2Png": False,
        }

    if mode == "verbatim":
        for seg in deduped:
            lines.append(f"[{_format_mmss(seg['start'])}] {seg['text']}")
    else:
        bucket_start = deduped[0]["start"]
        bucket_last_end = deduped[0]["end"]
        bucket_parts: list[str] = [deduped[0]["text"]]
        bucket_len = len(deduped[0]["text"])

        def _flush() -> None:
            if bucket_parts:
                lines.append(f"[{_format_mmss(bucket_start)}] {_join_speech_fragments(bucket_parts)}")

        for seg in deduped[1:]:
            gap = seg["start"] - bucket_last_end
            span = seg["start"] - bucket_start
            t = seg["text"]
            if (
                span >= window_sec
                or gap >= 4.0
                or (max_line_chars > 0 and bucket_len + len(t) > max_line_chars)
            ):
                _flush()
                bucket_start = seg["start"]
                bucket_parts = [t]
                bucket_len = len(t)
            else:
                bucket_parts.append(t)
                bucket_len += len(t) + 1
            bucket_last_end = max(bucket_last_end, seg["end"])
        _flush()

    compact_text = "\n".join(lines) + "\n"
    est_tok = estimate_text_tokens(compact_text)
    return {
        "text": compact_text,
        "lineCount": len(lines),
        "segmentCount": len(deduped),
        "chars": len(compact_text),
        "estTextTokens": est_tok,
        "recommendTxt2Png": est_tok >= 1500,
    }


def compact_subtitle_file(
    src_path: Path,
    out_path: Path | None = None,
    *,
    mode: str = "compact",
    window_sec: float = 15.0,
    max_line_chars: int = 180,
) -> dict[str, Any]:
    """CLI/API entry for `subs-compact`: shrink SRT/VTT/LRC/JSON into `[MM:SS]` compact transcript."""
    raw_size = src_path.stat().st_size
    raw_text = src_path.read_text(encoding="utf-8", errors="replace")
    raw_tok = estimate_text_tokens(raw_text)
    segs = parse_subtitle_file(src_path)
    res = format_compact_transcript(
        segs,
        mode=mode,
        window_sec=window_sec,
        max_line_chars=max_line_chars,
    )
    if out_path is None:
        out_path = src_path.with_name(f"{src_path.stem}_compact.txt")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(res["text"], encoding="utf-8")

    saved_pct = round(max(0.0, (1.0 - res["estTextTokens"] / max(1, raw_tok)) * 100.0), 1)
    return {
        "ok": True,
        "source": str(src_path).replace("\\", "/"),
        "path": str(out_path).replace("\\", "/"),
        "mode": mode,
        "rawBytes": raw_size,
        "rawChars": len(raw_text),
        "rawEstTokens": raw_tok,
        "segmentCount": res["segmentCount"],
        "lineCount": res["lineCount"],
        "compactChars": res["chars"],
        "estTextTokens": res["estTextTokens"],
        "savedPct": saved_pct,
        "recommendTxt2Png": res["recommendTxt2Png"],
        "preview": "\n".join(res["text"].splitlines()[:6]),
    }


# ---------------------------------------------------------------------------
# Local CPU ASR Pipeline (`video-asr`): ffmpeg PCM -> Silero-VAD -> sherpa-onnx
# ---------------------------------------------------------------------------

def _decode_audio_to_f32_pcm(ffmpeg_exe: str, media_path: Path, sample_rate: int = 16000) -> array.array:
    """Decode any audio/video to 16kHz mono float32 samples using ffmpeg pipe (zero soundfile/numpy)."""
    if is_ffmpeg_playlist_smuggling(media_path):
        raise RuntimeError("安全攔截：偵測到偽裝媒體播放清單標頭 (#EXTM3U / ffconcat)")
    cmd = [
        ffmpeg_exe,
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        str(media_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(sample_rate),
        "-f",
        "f32le",
        "-acodec",
        "pcm_f32le",
        "pipe:1",
    ]
    popen_kw: dict[str, Any] = {
        "env": build_safe_child_env(allow_agy=False, allow_gemini=False, allow_google=False),
    }
    if os.name == "nt":
        popen_kw["creationflags"] = _no_window_flags()
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        **popen_kw,
    )
    chunks: list[bytes] = []
    total_bytes = 0
    err_chunks: list[bytes] = []
    def _read_err() -> None:
        if proc.stderr is not None:
            try:
                err_chunks.append(proc.stderr.read(65536))
            except Exception:
                pass
    err_t = threading.Thread(target=_read_err, daemon=True)
    err_t.start()
    try:
        if proc.stdout is not None:
            while True:
                data = proc.stdout.read(262144)
                if not data:
                    break
                total_bytes += len(data)
                if total_bytes > _MAX_ASR_PCM_BYTES:
                    proc.kill()
                    raise RuntimeError("音訊解碼輸出超過 256 MB 記憶體上限，已中止")
                chunks.append(data)
        rc = proc.wait(timeout=600)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
        raise
    finally:
        err_t.join(timeout=1.5)
    if rc != 0:
        err = b"".join(err_chunks).decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg PCM decode failed: {err}")
    buf = b"".join(chunks)
    usable = len(buf) - (len(buf) % 4)
    samples = array.array("f")
    samples.frombytes(buf[:usable])
    if sys.byteorder != "little":
        samples.byteswap()
    return samples


def _select_model_id(requested: str, language: str, status: dict[str, Any]) -> str | None:
    installed: list[str] = status.get("installedModels") or []
    if not installed:
        return None
    req = _MODEL_ALIASES.get((requested or "auto").strip().lower(), (requested or "auto").strip().lower())
    if req != "auto":
        return req if req in installed else None
    lang = (language or "").strip().lower()
    if lang in ("ja", "jp", "ko", "kr", "yue", "cantonese") and "sensevoice" in installed:
        return "sensevoice"
    for cand in ("sensevoice", "firered2-aed", "firered2-ctc"):
        if cand in installed:
            return cand
    return installed[0]


def _build_recognizer(sherpa_onnx: Any, model_id: str, files: dict[str, Path], threads: int, language: str) -> Any:
    spec = ASR_MODELS[model_id]
    kind = spec["kind"]
    if kind == "fire_red_asr":
        return sherpa_onnx.OfflineRecognizer.from_fire_red_asr(
            encoder=str(files["encoder"]),
            decoder=str(files["decoder"]),
            tokens=str(files["tokens"]),
            num_threads=threads,
            decoding_method="greedy_search",
            debug=False,
            provider="cpu",
        )
    if kind == "fire_red_asr_ctc":
        return sherpa_onnx.OfflineRecognizer.from_fire_red_asr_ctc(
            model=str(files["model"]),
            tokens=str(files["tokens"]),
            num_threads=threads,
            decoding_method="greedy_search",
            debug=False,
            provider="cpu",
        )
    if kind == "sense_voice":
        sv_lang = (language or "").strip().lower()
        if sv_lang not in ("zh", "en", "ja", "ko", "yue"):
            sv_lang = ""
        return sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=str(files["model"]),
            tokens=str(files["tokens"]),
            num_threads=threads,
            sample_rate=16000,
            decoding_method="greedy_search",
            debug=False,
            provider="cpu",
            language=sv_lang,
            use_itn=True,
        )
    raise ValueError(f"Unsupported ASR kind: {kind}")


def transcribe_media(
    media_path: Path,
    ffmpeg_exe: str,
    *,
    out_dir: Path | None = None,
    out_txt: Path | None = None,
    model: str = "auto",
    language: str = "",
    threads: int | None = None,
    vad_threshold: float = 0.28,
    min_silence_sec: float = 0.50,
    min_speech_sec: float = 0.25,
    max_speech_sec: float = 18.0,
    compact_mode: str = "compact",
    window_sec: float = 15.0,
    models_dir: Path | str | None = None,
    save_json: bool = True,
) -> dict[str, Any]:
    """Run 100% local CPU ASR (Silero-VAD + FireRedASR2-AED / SenseVoice) with graceful fallback."""
    mdir = _resolve_models_dir(models_dir)
    status = get_asr_status(mdir)
    if not status["packageInstalled"]:
        return {
            "ok": False,
            "available": False,
            "degraded": True,
            "reason": "sherpa_onnx_not_installed",
            "fallback": "audio.m4a",
            "note": "未安裝可選套件 sherpa-onnx，已自動退化回 audio.m4a 雲端保底。",
            "installHint": "pip install sherpa-onnx",
        }
    if not status["vadInstalled"]:
        return {
            "ok": False,
            "available": False,
            "degraded": True,
            "reason": "vad_model_missing",
            "fallback": "audio.m4a",
            "note": "尚未下載 silero_vad.onnx，已自動退化回 audio.m4a 雲端保底。",
            "installHint": "python agy_webui/media_prep.py asr-setup --model firered2-aed",
        }
    chosen_id = _select_model_id(model, language, status)
    if not chosen_id:
        return {
            "ok": False,
            "available": False,
            "degraded": True,
            "reason": "asr_model_missing",
            "requestedModel": model,
            "installedModels": status["installedModels"],
            "fallback": "audio.m4a",
            "note": f"找不到已下載的 ASR 模型 '{model}'，已自動退化回 audio.m4a 雲端保底。",
            "installHint": "python agy_webui/media_prep.py asr-setup --model firered2-aed",
        }

    files = _find_model_files(chosen_id, mdir)
    assert files is not None

    import sherpa_onnx  # type: ignore

    cpu_n = os.cpu_count() or 4
    # Cap default threads at 4 (sweet spot: ~98% peak speed while leaving P-cores free for foreground apps)
    num_threads = int(threads) if threads and threads > 0 else max(2, min(4, cpu_n // 2 or 4))
    sample_rate = 16000

    t_all = time.perf_counter()
    t_dec0 = time.perf_counter()
    samples = _decode_audio_to_f32_pcm(ffmpeg_exe, media_path, sample_rate=sample_rate)
    decode_sec = round(time.perf_counter() - t_dec0, 3)
    audio_dur = round(len(samples) / float(sample_rate), 2)

    if len(samples) < 1600:
        return {
            "ok": True,
            "available": True,
            "degraded": False,
            "model": chosen_id,
            "audioDurationSec": audio_dur,
            "speechDurationSec": 0.0,
            "segmentCount": 0,
            "text": "",
            "note": "音訊過短或無有效音軌。",
        }

    t_load0 = time.perf_counter()
    vad_cfg = sherpa_onnx.VadModelConfig()
    vad_cfg.silero_vad.model = str(mdir / VAD_SPEC["filename"])
    vad_cfg.silero_vad.threshold = float(vad_threshold)
    vad_cfg.silero_vad.min_silence_duration = float(min_silence_sec)
    vad_cfg.silero_vad.min_speech_duration = float(min_speech_sec)
    vad_cfg.silero_vad.max_speech_duration = float(max_speech_sec)
    vad_cfg.silero_vad.window_size = 512
    vad_cfg.sample_rate = sample_rate
    vad_cfg.num_threads = 1
    vad_cfg.provider = "cpu"

    vad = sherpa_onnx.VoiceActivityDetector(vad_cfg, buffer_size_in_seconds=60.0)
    recognizer = _build_recognizer(sherpa_onnx, chosen_id, files, num_threads, language)
    load_sec = round(time.perf_counter() - t_load0, 3)

    t_inf0 = time.perf_counter()
    win = 512
    segments: list[dict[str, Any]] = []
    speech_samples_total = 0

    def _drain_vad() -> None:
        nonlocal speech_samples_total
        while not vad.empty():
            seg = vad.front
            if callable(seg):
                seg = seg()
            seg_samples = seg.samples
            st_sec = seg.start / float(sample_rate)
            dur_sec = len(seg_samples) / float(sample_rate)
            en_sec = st_sec + dur_sec
            vad.pop()
            if len(seg_samples) < 800:
                continue
            speech_samples_total += len(seg_samples)
            stream = recognizer.create_stream()
            stream.accept_waveform(sample_rate, seg_samples)
            recognizer.decode_stream(stream)
            txt = _clean_caption_text(str(stream.result.text or ""))
            if txt:
                segments.append(
                    {
                        "start": round(st_sec, 2),
                        "end": round(en_sec, 2),
                        "text": txt,
                    }
                )

    n_total = len(samples)
    # Check whether sherpa-onnx accepts array('f') directly or needs list[float]
    direct_array_ok = True
    pos = 0
    while pos < n_total:
        chunk = samples[pos : pos + win]
        if len(chunk) < win:
            chunk = array.array("f", chunk)
            chunk.extend([0.0] * (win - len(chunk)))
        if direct_array_ok:
            try:
                vad.accept_waveform(chunk)
            except TypeError:
                direct_array_ok = False
                vad.accept_waveform(chunk.tolist())
        else:
            vad.accept_waveform(chunk.tolist())
        pos += win
        if not vad.empty():
            _drain_vad()

    vad.flush()
    _drain_vad()

    infer_sec = round(time.perf_counter() - t_inf0, 3)
    total_sec = round(time.perf_counter() - t_all, 3)
    speech_dur = round(speech_samples_total / float(sample_rate), 2)
    rtf = round(infer_sec / max(0.01, audio_dur), 4)
    speedup = round(audio_dur / max(0.01, infer_sec), 2)

    compact = format_compact_transcript(
        segments,
        mode=compact_mode,
        window_sec=window_sec,
    )

    if out_txt is None:
        base_dir = out_dir if out_dir is not None else media_path.parent
        base_dir.mkdir(parents=True, exist_ok=True)
        out_txt = base_dir / f"{media_path.stem}_asr_{chosen_id}.txt"
    else:
        out_txt.parent.mkdir(parents=True, exist_ok=True)

    out_txt.write_text(compact["text"], encoding="utf-8")

    json_path: Path | None = None
    if save_json:
        json_path = out_txt.with_suffix(".json")
        json_payload = {
            "source": str(media_path).replace("\\", "/"),
            "model": chosen_id,
            "audioDurationSec": audio_dur,
            "speechDurationSec": speech_dur,
            "threads": num_threads,
            "decodeSec": decode_sec,
            "loadSec": load_sec,
            "inferSec": infer_sec,
            "totalSec": total_sec,
            "rtf": rtf,
            "speedup": speedup,
            "segments": segments,
        }
        json_path.write_text(json.dumps(json_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    audio_cloud_tok = int(round(audio_dur * 32))
    text_tok = compact["estTextTokens"]
    saved_vs_audio = round(max(0.0, (1.0 - text_tok / max(1, audio_cloud_tok)) * 100.0), 1)

    return {
        "ok": True,
        "available": True,
        "degraded": False,
        "source": str(media_path).replace("\\", "/"),
        "model": chosen_id,
        "modelLabel": ASR_MODELS[chosen_id]["label"],
        "provider": "cpu",
        "threads": num_threads,
        "audioDurationSec": audio_dur,
        "speechDurationSec": speech_dur,
        "speechRatio": round(speech_dur / max(0.01, audio_dur), 3),
        "segmentCount": len(segments),
        "lineCount": compact["lineCount"],
        "chars": compact["chars"],
        "estTextTokens": text_tok,
        "audioCloudTokens": audio_cloud_tok,
        "savedVsAudioPct": saved_vs_audio,
        "recommendTxt2Png": compact["recommendTxt2Png"],
        "decodeSec": decode_sec,
        "loadSec": load_sec,
        "inferSec": infer_sec,
        "totalSec": total_sec,
        "rtf": rtf,
        "speedup": speedup,
        "transcriptPath": str(out_txt).replace("\\", "/"),
        "segmentsJsonPath": str(json_path).replace("\\", "/") if json_path else None,
        "preview": "\n".join(compact["text"].splitlines()[:6]),
    }
