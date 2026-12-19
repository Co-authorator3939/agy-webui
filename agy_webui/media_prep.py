#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Zero-dependency Media & Document Pre-Processing Toolkit for AGY WebUI.

Pure Python 3.12 stdlib (optional portable `ffmpeg`/`ffprobe` or Windows
`System.Drawing` fallback). Serves two roles:
1. Imported by `server.py` for zero-tool upload probing & AGY CLI Default
   token-budget estimation (Image 1,120 / PDF 560 / Video 70+32/s / Audio 32/s).
2. Run directly by AI agents as a one-liner CLI to slice tall images, build
   video contact sheets, grab high-res 1,120-tok frames, extract audio/clips,
   extract images from image-only PDFs (`img2pdf_studio` JPEG & 4-bit PNG4),
   or split massive prose/novel files on chapter/paragraph boundaries.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import json
import math
import mimetypes
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zlib
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from security_utils import build_safe_child_env, is_ffmpeg_playlist_smuggling  # noqa: E402

_MAX_PDF_DECOMP_BYTES = 32 * 1024 * 1024  # 32 MB decompressed PDF stream safety cap


def _clean_media_env() -> dict[str, str]:
    return build_safe_child_env(allow_agy=False, allow_gemini=False, allow_google=False, allow_anthropic=False)


def _safe_zlib_decompress(data: bytes, wbits: int | None = None) -> bytes:
    dobj = zlib.decompressobj() if wbits is None else zlib.decompressobj(wbits)
    out = dobj.decompress(data, _MAX_PDF_DECOMP_BYTES + 1)
    if len(out) > _MAX_PDF_DECOMP_BYTES or dobj.unconsumed_tail:
        raise ValueError("PDF FlateDecode stream exceeded 32 MB safety cap")
    tail = dobj.flush()
    if len(out) + len(tail) > _MAX_PDF_DECOMP_BYTES:
        raise ValueError("PDF FlateDecode stream exceeded 32 MB safety cap")
    return out + tail

# Verified AGY CLI `Default` media-resolution token budgets (Gemini 3/4)
TOK_PER_IMAGE_DEFAULT = 1120       # Default = High (~2.58 MP)
TOK_PER_PDF_PAGE_DEFAULT = 560     # Default = Medium (half of single image!)
TOK_PER_VIDEO_FRAME_DEFAULT = 70   # Default = Low (1 fps)
TOK_PER_VIDEO_FRAME_HIGH = 280     # High (AI Studio only; reference)
TOK_PER_AUDIO_SEC = 32             # Fixed audio token rate

IMG_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff"}
VID_EXTS = {".mp4", ".mkv", ".mov", ".webm", ".avi", ".m4v", ".flv", ".wmv", ".ts"}
AUD_EXTS = {".mp3", ".wav", ".m4a", ".flac", ".ogg", ".opus", ".aac", ".wma"}
CODE_EXTS = {
    ".py", ".js", ".ts", ".tsx", ".jsx", ".html", ".htm", ".css", ".scss",
    ".json", ".jsonl", ".yaml", ".yml", ".toml", ".xml", ".sql", ".sh", ".ps1",
    ".bat", ".cmd", ".c", ".cpp", ".h", ".hpp", ".go", ".rs", ".java", ".kt",
    ".cs", ".php", ".rb", ".csv", ".tsv", ".log", ".ini", ".cfg", ".conf",
}
PROSE_EXTS = {".txt", ".md", ".markdown", ".rst", ".srt", ".vtt", ".lrc"}

_TOOL_CACHE: dict[tuple[str, tuple[str, ...]], tuple[str, float]] = {}


def _no_window_flags() -> int:
    return int(getattr(subprocess, "CREATE_NO_WINDOW", 0))


def _popen_kwargs(*, with_env: bool = True) -> dict[str, Any]:
    kw: dict[str, Any] = {}
    if with_env:
        kw["env"] = _clean_media_env()
    if os.name == "nt":
        kw["creationflags"] = _no_window_flags()
    return kw


def find_ffmpeg_tool(tool: str = "ffprobe", extra_roots: list[str | Path] | None = None) -> str:
    """Locate system or trusted-bundled `ffprobe`/`ffmpeg` (never hijacked by untrusted workspace/media dirs)."""
    del extra_roots  # signature kept for backward compatibility; untrusted dirs are intentionally ignored
    exe = f"{tool}.exe" if os.name == "nt" else tool
    cache_key = (tool, ())
    cached = _TOOL_CACHE.get(cache_key)
    if cached:
        path_s, ts = cached
        if path_s and Path(path_s).is_file():
            return path_s
        if not path_s and (time.time() - ts) < 15.0:
            return ""

    def _store(val: str) -> str:
        _TOOL_CACHE[cache_key] = (val, time.time())
        return val

    def _check_dir(d: Path) -> str:
        if not d.is_dir():
            return ""
        for sub in (d / exe, d / "bin" / exe):
            if sub.is_file():
                return str(sub)
        try:
            for child in d.iterdir():
                if child.is_dir() and not child.name.startswith("."):
                    for sub in (child / exe, child / "bin" / exe):
                        if sub.is_file():
                            return str(sub)
        except Exception:
            pass
        return ""

    # 1. Explicit env overrides
    for env_key in (f"{tool.upper()}_PATH", "FFMPEG_DIR"):
        raw = (os.environ.get(env_key) or "").strip()
        if not raw:
            continue
        p = Path(raw)
        if p.is_file():
            if p.name.lower() == exe.lower():
                return _store(str(p))
            sib = p.parent / exe
            if sib.is_file():
                return _store(str(sib))
        elif p.is_dir():
            hit = _check_dir(p)
            if hit:
                return _store(hit)

    # 2. System PATH (trusted system install checked BEFORE portable folders)
    for name in (exe, tool):
        found = shutil.which(name)
        if found:
            return _store(found)

    # 3. Trusted bundled `agy_webui/tools/` folder only
    tools_dir = HERE / "tools"
    if tools_dir.is_dir():
        if (tools_dir / exe).is_file():
            return _store(str(tools_dir / exe))
        try:
            for child in tools_dir.iterdir():
                if child.is_dir() and child.name.lower().startswith("ffmpeg"):
                    hit = _check_dir(child)
                    if hit:
                        return _store(hit)
        except Exception:
            pass

    return _store("")


def probe_image_dims(path: Path) -> tuple[int, int]:
    """Pure-stdlib width/height parser for PNG, JPEG, GIF, WEBP, BMP."""
    try:
        with path.open("rb") as f:
            head = f.read(65536)
    except Exception:
        return 0, 0
    if len(head) < 16:
        return 0, 0
    # PNG
    if head[:8] == b"\x89PNG\r\n\x1a\n" and len(head) >= 24:
        w, h = struct.unpack(">II", head[16:24])
        return int(w), int(h)
    # GIF
    if head[:6] in (b"GIF87a", b"GIF89a") and len(head) >= 10:
        w, h = struct.unpack("<HH", head[6:10])
        return int(w), int(h)
    # BMP
    if head[:2] == b"BM" and len(head) >= 26:
        w, h = struct.unpack("<ii", head[18:26])
        return abs(int(w)), abs(int(h))
    # WEBP
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP" and len(head) >= 30:
        chunk = head[12:16]
        if chunk == b"VP8X" and len(head) >= 30:
            w = 1 + int.from_bytes(head[24:27], "little")
            h = 1 + int.from_bytes(head[27:30], "little")
            return w, h
        if chunk == b"VP8 " and len(head) >= 30:
            w, h = struct.unpack("<HH", head[26:30])
            return int(w & 0x3FFF), int(h & 0x3FFF)
        if chunk == b"VP8L" and len(head) >= 25:
            b0, b1, b2, b3 = head[21], head[22], head[23], head[24]
            w = 1 + (((b1 & 0x3F) << 8) | b0)
            h = 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6))
            return int(w), int(h)
    # JPEG (scan SOF markers)
    if head[:2] == b"\xff\xd8":
        i = 2
        n = len(head)
        while i + 4 < n:
            if head[i] != 0xFF:
                i += 1
                continue
            while i < n and head[i] == 0xFF:
                i += 1
            if i >= n:
                break
            marker = head[i]
            i += 1
            if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
                continue
            if i + 2 > n:
                break
            seg_len = struct.unpack(">H", head[i : i + 2])[0]
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                if i + 7 <= n:
                    h, w = struct.unpack(">HH", head[i + 3 : i + 7])
                    return int(w), int(h)
                break
            if seg_len < 2:
                break
            i += seg_len
    return 0, 0


def probe_pdf_info(path: Path) -> dict[str, Any]:
    """Pure-stdlib PDF page count & image-only/mixed/text classification."""
    out: dict[str, Any] = {}
    try:
        size = path.stat().st_size
        scan_cap = 16 * 1024 * 1024
        sample = path.read_bytes()[: min(size, scan_cap)]
        pages = len(re.findall(rb"/Type\s*/Page\b", sample))
        img_objs = len(re.findall(rb"/Subtype\s*/Image\b", sample))
        font_objs = len(re.findall(rb"/Type\s*/Font\b|/Font\s*<<|/BaseFont\b", sample))
        if pages > 0:
            out["estPages"] = pages
            out["pagesPartial"] = size > scan_cap
            out["estTokens"] = pages * TOK_PER_PDF_PAGE_DEFAULT
            out["imageObjects"] = img_objs
            out["fontObjects"] = font_objs
            if img_objs >= max(1, int(pages * 0.7)) and font_objs == 0:
                out["pdfType"] = "image_only"
            elif img_objs > 0 and font_objs > 0:
                out["pdfType"] = "mixed"
            elif font_objs > 0:
                out["pdfType"] = "text"
            else:
                out["pdfType"] = "unknown"
    except Exception:
        pass
    return out


def probe_file(
    dest: Path | str,
    mime_type: str = "",
    extra_roots: list[str | Path] | None = None,
) -> dict[str, Any]:
    """Zero-dependency file probe with AGY CLI `Default` media-resolution token estimates."""
    p = Path(dest)
    ext = p.suffix.lower()
    size = p.stat().st_size if p.exists() else 0
    mtype = (mime_type or mimetypes.guess_type(str(p))[0] or "").lower()
    info: dict[str, Any] = {"category": "other", "size": size, "ext": ext}

    if ext in IMG_EXTS or mtype.startswith("image/"):
        info["category"] = "image"
        info["estTokens"] = TOK_PER_IMAGE_DEFAULT
        w, h = probe_image_dims(p)
        if w > 0 and h > 0:
            info["width"] = w
            info["height"] = h
            info["megapixels"] = round((w * h) / 1_000_000.0, 2)
            aspect = max(w / h, h / w)
            info["aspectRatio"] = round(aspect, 2)
            info["orientation"] = "tall" if h > w else ("wide" if w > h else "square")
            long_edge = max(w, h)
            if long_edge > 3072:
                est_slices = max(2, math.ceil(long_edge / 2200))
                info["estSlices"] = est_slices
                info["estSliceTokens"] = est_slices * TOK_PER_IMAGE_DEFAULT
        return info

    if ext in VID_EXTS or ext in AUD_EXTS or mtype.startswith("video/") or mtype.startswith("audio/"):
        is_vid = ext in VID_EXTS or mtype.startswith("video/")
        info["category"] = "video" if is_vid else "audio"
        ffprobe = find_ffmpeg_tool("ffprobe", extra_roots=extra_roots)
        ffmpeg_bin = find_ffmpeg_tool("ffmpeg", extra_roots=extra_roots)
        if ffmpeg_bin:
            info["ffmpegPath"] = ffmpeg_bin.replace("\\", "/")
        if is_ffmpeg_playlist_smuggling(p):
            info["blocked"] = "playlist_smuggling"
            info["probeError"] = "安全攔截：偵測到偽裝媒體播放清單標頭 (#EXTM3U / ffconcat)"
            return info
        if ffprobe:
            try:
                proc = subprocess.run(
                    [
                        ffprobe,
                        "-v", "quiet",
                        "-protocol_whitelist", "file,pipe",
                        "-print_format", "json",
                        "-show_format", "-show_streams",
                        str(p),
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=5.0,
                    **_popen_kwargs(),
                )
                if proc.returncode == 0 and proc.stdout.strip():
                    meta = json.loads(proc.stdout)
                    fmt = meta.get("format") or {}
                    dur = float(fmt.get("duration") or 0)
                    if dur > 0:
                        info["durationSec"] = round(dur, 1)
                    br = float(fmt.get("bit_rate") or 0)
                    if br > 0:
                        info["bitrateKbps"] = int(round(br / 1000.0))
                    sub_streams: list[dict[str, Any]] = []
                    sub_ord = 0
                    text_sub_codecs = {
                        "subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text",
                        "ttml", "sami", "microdvd", "jacosub", "mpl2", "realtext",
                        "stl", "subviewer", "subviewer1", "vplayer",
                    }
                    for st in meta.get("streams") or []:
                        ctype = st.get("codec_type")
                        if ctype == "video" and not info.get("width"):
                            info["width"] = int(st.get("width") or 0)
                            info["height"] = int(st.get("height") or 0)
                            info["videoCodec"] = str(st.get("codec_name") or "")
                            fr = str(st.get("avg_frame_rate") or st.get("r_frame_rate") or "")
                            if "/" in fr:
                                num, den = fr.split("/", 1)
                                if float(den or 0) > 0:
                                    info["fps"] = round(float(num) / float(den), 2)
                        elif ctype == "audio" and not info.get("hasAudio"):
                            info["hasAudio"] = True
                            info["audioCodec"] = str(st.get("codec_name") or "")
                            if st.get("sample_rate"):
                                info["sampleRate"] = int(st.get("sample_rate"))
                        elif ctype == "subtitle":
                            codec_n = str(st.get("codec_name") or "").lower()
                            tags = st.get("tags") if isinstance(st.get("tags"), dict) else {}
                            sub_streams.append(
                                {
                                    "subIndex": sub_ord,
                                    "streamIndex": int(st.get("index") or 0),
                                    "codec": codec_n,
                                    "lang": str(tags.get("language") or ""),
                                    "title": str(tags.get("title") or ""),
                                    "textBased": codec_n in text_sub_codecs,
                                }
                            )
                            sub_ord += 1
                    if sub_streams:
                        info["hasSubtitles"] = True
                        info["subtitleCount"] = len(sub_streams)
                        info["hasTextSubtitles"] = any(s["textBased"] for s in sub_streams)
                        info["subtitleStreams"] = sub_streams
                    info["probedBy"] = "ffprobe"
            except Exception:
                pass
        dur = float(info.get("durationSec") or 0)
        if dur > 0:
            if is_vid:
                aud_rate = TOK_PER_AUDIO_SEC if info.get("hasAudio", True) else 0
                info["estTokens"] = max(1, int(round(dur * (TOK_PER_VIDEO_FRAME_DEFAULT + aud_rate))))
                info["estTokensAudioOnly"] = max(1, int(round(dur * TOK_PER_AUDIO_SEC)))
            else:
                info["estTokens"] = max(1, int(round(dur * TOK_PER_AUDIO_SEC)))
        return info

    if ext == ".pdf" or mtype == "application/pdf":
        info["category"] = "pdf"
        info.update(probe_pdf_info(p))
        return info

    if ext in CODE_EXTS or ext in PROSE_EXTS or mtype.startswith("text/"):
        is_code = ext in CODE_EXTS
        info["category"] = "code" if is_code else "prose"
        try:
            scan_limit = 6 * 1024 * 1024
            raw_bytes = p.read_bytes()[:scan_limit]
            partial = size > scan_limit
            enc = "utf-8"
            text = ""
            if raw_bytes.startswith(b"\xef\xbb\xbf"):
                enc = "utf-8-sig"
                text = raw_bytes.decode("utf-8-sig", errors="replace")
            else:
                try:
                    text = raw_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    for cand in ("cp950", "gb18030", "utf-16"):
                        try:
                            text = raw_bytes.decode(cand)
                            enc = cand
                            break
                        except Exception:
                            continue
                    if not text:
                        enc = "utf-8(lossy)"
                        text = raw_bytes.decode("utf-8", errors="replace")
            scale = (size / len(raw_bytes)) if (partial and len(raw_bytes) > 0) else 1.0
            lines_cnt = int(round((text.count("\n") + 1) * scale))
            chars_cnt = int(round(len(text) * scale))
            cjk_cnt = sum(1 for ch in text[:200_000] if "\u4e00" <= ch <= "\u9fff")
            cjk_ratio = cjk_cnt / max(1, min(len(text), 200_000))
            est_cjk = int(chars_cnt * cjk_ratio)
            est_other = max(0, chars_cnt - est_cjk)
            est_tokens = max(1, int(est_cjk * 0.8 + est_other / 3.5))
            head_lines = [ln.strip() for ln in text[:1500].splitlines() if ln.strip()][:2]
            head_preview = " / ".join(head_lines)[:110]
            info.update(
                {
                    "encoding": enc,
                    "lines": lines_cnt,
                    "chars": chars_cnt,
                    "estTokens": est_tokens,
                    "partialEstimate": partial,
                    "headPreview": head_preview,
                }
            )
        except Exception:
            pass
        return info

    return info


# ---------------------------------------------------------------------------
# Pure-stdlib PNG encoder (supports 4-bit Gray, 8-bit Gray, 8-bit RGB)
# Used to extract `img2pdf_studio` (`png4` FlateDecode) pages losslessly!
# ---------------------------------------------------------------------------

def _png_chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def encode_raw_to_png(width: int, height: int, bit_depth: int, color_type: int, raw_rows: bytes) -> bytes:
    """Encode raw unpacked scanlines (no filter byte) into a valid PNG byte stream."""
    if color_type == 0:
        channels = 1
    elif color_type == 2:
        channels = 3
    elif color_type == 6:
        channels = 4
    else:
        raise ValueError(f"Unsupported PNG color_type={color_type}")
    row_bytes = (width * channels * bit_depth + 7) // 8
    expected = row_bytes * height
    if len(raw_rows) < expected:
        raw_rows = raw_rows + b"\x00" * (expected - len(raw_rows))
    filtered = bytearray()
    for y in range(height):
        filtered.append(0)  # Filter type 0 (None)
        start = y * row_bytes
        filtered.extend(raw_rows[start : start + row_bytes])
    ihdr = struct.pack(">IIBBBBB", width, height, bit_depth, color_type, 0, 0, 0)
    idat = zlib.compress(bytes(filtered), level=6)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )


def _parse_page_range(spec: str | None, total: int) -> set[int]:
    if not spec:
        return set(range(1, total + 1))
    wanted: set[int] = set()
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            lo = max(1, int(a.strip()))
            hi = min(total, int(b.strip()))
            wanted.update(range(lo, hi + 1))
        else:
            idx = int(part)
            if 1 <= idx <= total:
                wanted.add(idx)
    return wanted


def extract_pdf_images(
    pdf_path: Path,
    out_dir: Path,
    pages_spec: str | None = None,
    compact_orphan: bool = True,
) -> dict[str, Any]:
    """Extract embedded JPEG (/DCTDecode) and raw/4-bit/8-bit FlateDecode images from a PDF."""
    data = pdf_path.read_bytes()
    out_dir.mkdir(parents=True, exist_ok=True)
    # Match PDF stream objects with an image dictionary
    obj_re = re.compile(rb"<<((?:(?!>>\s*stream).)*?/Subtype\s*/Image.*?)>>\s*stream\r?\n", re.S)
    matches = list(obj_re.finditer(data))
    total = len(matches)
    wanted = _parse_page_range(pages_spec, total)
    extracted: list[dict[str, Any]] = []
    skipped = 0

    for idx, m in enumerate(matches, 1):
        if idx not in wanted:
            continue
        dict_bytes = m.group(1)
        stream_start = m.end()
        len_m = re.search(rb"/Length\s+(\d+)\b", dict_bytes)
        if len_m:
            stream_len = int(len_m.group(1))
            stream_data = data[stream_start : stream_start + stream_len]
        else:
            end_pos = data.find(b"endstream", stream_start)
            if end_pos < 0:
                skipped += 1
                continue
            stream_data = data[stream_start:end_pos].rstrip(b"\r\n")

        w_m = re.search(rb"/Width\s+(\d+)", dict_bytes)
        h_m = re.search(rb"/Height\s+(\d+)", dict_bytes)
        bpc_m = re.search(rb"/BitsPerComponent\s+(\d+)", dict_bytes)
        w = int(w_m.group(1)) if w_m else 0
        h = int(h_m.group(1)) if h_m else 0
        bpc = int(bpc_m.group(1)) if bpc_m else 8

        is_dct = bool(re.search(rb"/DCTDecode\b", dict_bytes))
        is_flate = bool(re.search(rb"/FlateDecode\b", dict_bytes))

        if is_dct:
            # Trim any trailing whitespace after JPEG EOI if present
            eoi = stream_data.rfind(b"\xff\xd9")
            jpg = stream_data[: eoi + 2] if eoi > 0 else stream_data
            dest = out_dir / f"page_{idx:03d}.jpg"
            dest.write_bytes(jpg)
            extracted.append({"index": idx, "path": str(dest).replace("\\", "/"), "width": w, "height": h, "format": "jpeg", "size": len(jpg)})
        elif is_flate and w > 0 and h > 0:
            try:
                raw = _safe_zlib_decompress(stream_data)
            except Exception:
                try:
                    raw = _safe_zlib_decompress(stream_data, -zlib.MAX_WBITS)
                except Exception:
                    skipped += 1
                    continue
            if re.search(rb"/DeviceGray\b", dict_bytes) and bpc in (1, 2, 4, 8):
                png = encode_raw_to_png(w, h, bpc, 0, raw)
            elif re.search(rb"/DeviceRGB\b", dict_bytes) and bpc == 8:
                png = encode_raw_to_png(w, h, 8, 2, raw)
            else:
                skipped += 1
                continue
            dest = out_dir / f"page_{idx:03d}.png"
            dest.write_bytes(png)
            extracted.append({"index": idx, "path": str(dest).replace("\\", "/"), "width": w, "height": h, "format": f"png({bpc}bit)", "size": len(png)})
        else:
            skipped += 1

    compact_info: dict[str, Any] = {
        "blankPagesDropped": [],
        "mergedOrphanTails": [],
        "savedImages": 0,
        "estTokensSaved": 0,
    }
    if compact_orphan and len(extracted) >= 2:
        ffmpeg = find_ffmpeg_tool("ffmpeg", extra_roots=[pdf_path.parent, out_dir, Path.cwd()])
        if ffmpeg:
            compact_info = _compact_image_sequence_v12(extracted, ffmpeg)

    return {
        "ok": True,
        "totalImageObjects": total,
        "extractedCount": len(extracted),
        "skippedCount": skipped,
        "blankPagesDropped": compact_info["blankPagesDropped"],
        "mergedOrphanTails": compact_info["mergedOrphanTails"],
        "estTokensSaved": compact_info["estTokensSaved"],
        "estTokensTotal": len(extracted) * TOK_PER_IMAGE_DEFAULT,
        "files": extracted,
    }


# ---------------------------------------------------------------------------
# Video helpers (portable ffmpeg) + optional 0-quota local Strata triage
# ---------------------------------------------------------------------------

_CROP_PRESETS: dict[str, tuple[float, float, float, float]] = {
    "tl": (0.0, 0.0, 0.55, 0.55),
    "tr": (0.45, 0.0, 0.55, 0.55),
    "bl": (0.0, 0.45, 0.55, 0.55),
    "br": (0.45, 0.45, 0.55, 0.55),
    "center": (0.225, 0.225, 0.55, 0.55),
    "top": (0.0, 0.0, 1.0, 0.55),
    "bottom": (0.0, 0.45, 1.0, 0.55),
    "left": (0.0, 0.0, 0.55, 1.0),
    "right": (0.45, 0.0, 0.55, 1.0),
}

_THINK_BLOCK_RE = re.compile(r"<think>[\s\S]*?</think>", re.IGNORECASE)


def _require_ffmpeg(extra_roots: list[str | Path] | None = None) -> str:
    exe = find_ffmpeg_tool("ffmpeg", extra_roots=extra_roots)
    if not exe:
        raise RuntimeError("找不到 ffmpeg，請將 Portable ffmpeg 解壓至 agy_webui/tools/ 或 Workspace 根目錄。")
    return exe


def _parse_timestamp(raw: str | float | int) -> float:
    """Parse seconds or HH:MM:SS / MM:SS(.ms) into float seconds."""
    if isinstance(raw, (int, float)):
        return max(0.0, float(raw))
    s = str(raw).strip()
    if not s:
        raise ValueError("空白時間戳")
    if ":" not in s:
        return max(0.0, float(s))
    parts = [float(p) for p in s.split(":")]
    if len(parts) == 2:
        return max(0.0, parts[0] * 60.0 + parts[1])
    if len(parts) == 3:
        return max(0.0, parts[0] * 3600.0 + parts[1] * 60.0 + parts[2])
    raise ValueError(f"不支援的時間戳格式: {raw}")


def _format_ts(sec: float, subsec: bool = False) -> str:
    s = max(0.0, float(sec))
    total_i = int(s)
    h = total_i // 3600
    m = (total_i % 3600) // 60
    rem = s - (h * 3600 + m * 60)
    if subsec:
        if h > 0:
            return f"{h}:{m:02d}:{rem:04.1f}"
        return f"{m:02d}:{rem:04.1f}"
    sec_i = int(round(s))
    h2 = sec_i // 3600
    m2 = (sec_i % 3600) // 60
    s2 = sec_i % 60
    if h2 > 0:
        return f"{h2}:{m2:02d}:{s2:02d}"
    return f"{m2:02d}:{s2:02d}"


def _find_monospace_font() -> str:
    from paths_config import find_system_font
    return find_system_font("mono", bold=True)


def _drawtext_label_filter(label: str, font_path: str, fontsize: int = 22, *, in_header: bool = False) -> str:
    esc_text = (
        label.replace("\\", "\\\\")
        .replace(":", "\\:")
        .replace("'", "\\'")
        .replace("%", "\\%")
    )
    parts: list[str] = []
    if font_path:
        esc_font = font_path.replace("\\", "/").replace(":", "\\:")
        parts.append(f"fontfile='{esc_font}'")
    if in_header:
        parts.extend(
            [
                f"text='{esc_text}'",
                f"fontsize={max(12, int(fontsize))}",
                "fontcolor=white",
                "x=8",
                "y=4",
            ]
        )
    else:
        parts.extend(
            [
                f"text='{esc_text}'",
                f"fontsize={max(12, int(fontsize))}",
                "fontcolor=white",
                "x=8",
                "y=8",
                "box=1",
                "boxcolor=black@0.75",
                "boxborderw=5",
            ]
        )
    return "drawtext=" + ":".join(parts)


def _parse_crop_spec(crop: str | None) -> tuple[float, float, float, float] | None:
    if not crop:
        return None
    s = crop.strip().lower()
    if not s:
        return None
    if s in _CROP_PRESETS:
        return _CROP_PRESETS[s]
    parts = [p.strip() for p in s.split(",")]
    if len(parts) != 4:
        raise ValueError(
            f"無效的 --crop 格式 '{crop}'；請使用預設值 ({'/'.join(_CROP_PRESETS)}) 或正規化座標 x,y,w,h (0..1)"
        )
    x, y, w, h = (float(p) for p in parts)
    x = max(0.0, min(0.98, x))
    y = max(0.0, min(0.98, y))
    w = max(0.02, min(1.0 - x, w))
    h = max(0.02, min(1.0 - y, h))
    return (round(x, 4), round(y, 4), round(w, 4), round(h, 4))


def _extract_stamped_tile(
    ffmpeg: str,
    video_path: Path,
    at_sec: float,
    dest_path: Path,
    tile_width: int,
    label: str,
    font_path: str,
) -> bool:
    """Fast-seek extract a single resized + top-bar timestamp-stamped tile PNG."""
    fontsize = max(14, min(28, int(tile_width * 0.048)))
    pad_h = max(22, fontsize + 8)
    scale_f = f"scale={tile_width}:-2:flags=lanczos"
    vf_with_ts = (
        f"{scale_f},pad=iw:ih+{pad_h}:0:{pad_h}:color=#111111,"
        f"{_drawtext_label_filter(label, font_path, fontsize, in_header=True)}"
    )
    for vf in (vf_with_ts, scale_f):
        cmd = [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-ss", f"{max(0.0, at_sec):.3f}",
            "-protocol_whitelist", "file,pipe",
            "-i", str(video_path),
            "-frames:v", "1",
            "-vf", vf,
            str(dest_path),
        ]
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            **_popen_kwargs(),
        )
        if proc.returncode == 0 and dest_path.is_file() and dest_path.stat().st_size > 0:
            return True
    return False


def _assemble_tile_sheet(
    ffmpeg: str,
    tile_paths: list[Path],
    out_path: Path,
    cols: int,
    rows: int,
) -> tuple[int, int]:
    """Assemble pre-extracted uniform-sized tile PNGs into one contact sheet."""
    if not tile_paths:
        raise RuntimeError("沒有可用關鍵幀可拼圖")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if len(tile_paths) == 1:
        shutil.copyfile(tile_paths[0], out_path)
        return probe_image_dims(out_path)
    eff_cols = max(1, min(cols, len(tile_paths)))
    eff_rows = max(1, min(rows, math.ceil(len(tile_paths) / eff_cols)))
    # Copy/sequence inputs cleanly into a contiguous seq_%03d.png pattern in same temp dir
    seq_dir = tile_paths[0].parent / f"seq_{out_path.stem}"
    seq_dir.mkdir(parents=True, exist_ok=True)
    for idx, tp in enumerate(tile_paths, 1):
        shutil.copyfile(tp, seq_dir / f"t_{idx:03d}.png")
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-framerate", "1",
        "-protocol_whitelist", "file,pipe",
        "-i", str(seq_dir / "t_%03d.png"),
        "-frames:v", "1",
        "-vf", f"tile={eff_cols}x{eff_rows}:padding=4:margin=4:color=black",
        str(out_path),
    ]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
        **_popen_kwargs(),
    )
    if proc.returncode != 0 or not out_path.is_file():
        raise RuntimeError(f"ffmpeg tile assembly failed: {proc.stderr.strip()}")
    return probe_image_dims(out_path)


def _detect_scene_cuts(
    ffmpeg: str,
    video_path: Path,
    start_sec: float,
    end_sec: float,
    threshold: float = 6.0,
    min_gap: float = 1.5,
    scan_fps: float = 2.0,
) -> list[dict[str, float]]:
    """Fast low-res RGB scene-change scan via ffmpeg `select` (`lavfi.scene_score`) + NMS deduplication."""
    win_dur = max(0.5, end_sec - start_sec)
    thresh_ratio = max(0.005, min(1.0, float(threshold) / 100.0))
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error",
        "-ss", f"{max(0.0, start_sec):.3f}",
        "-t", f"{win_dur:.3f}",
        "-protocol_whitelist", "file,pipe",
        "-i", str(video_path),
        "-an", "-sn",
        "-vf", f"fps={scan_fps:.3f},scale=320:-2,format=rgb24,select='gte(scene,0)',metadata=mode=print:file=-",
        "-f", "null", "-",
    ]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
        **_popen_kwargs(),
    )
    raw_cuts: list[dict[str, float]] = []
    cur_pts = 0.0
    for ln in (proc.stdout or "").splitlines():
        s = ln.strip()
        if "pts_time:" in s:
            m = re.search(r"pts_time:([0-9.]+)", s)
            if m:
                cur_pts = float(m.group(1))
        elif s.startswith("lavfi.scene_score="):
            try:
                sc_ratio = float(s.split("=", 1)[1])
            except ValueError:
                continue
            if sc_ratio >= thresh_ratio:
                abs_t = min(max(start_sec, start_sec + cur_pts), max(start_sec, end_sec - 0.1))
                raw_cuts.append({"timeSec": round(abs_t, 2), "score": round(sc_ratio * 100.0, 2)})

    # NMS cluster within min_gap: keep highest-score cut per transition cluster
    raw_cuts.sort(key=lambda c: c["timeSec"])
    deduped: list[dict[str, float]] = []
    for c in raw_cuts:
        if not deduped or (c["timeSec"] - deduped[-1]["timeSec"]) >= min_gap:
            deduped.append(c)
        elif c["score"] > deduped[-1]["score"]:
            deduped[-1] = c

    # Apply +0.25s post-cut settle offset to avoid half-faded transition frames
    settled: list[dict[str, float]] = []
    first_t = min(start_sec + 0.25, max(start_sec, end_sec - 0.1))
    settled.append({"timeSec": round(first_t, 2), "score": 100.0, "anchor": 1.0})
    for c in deduped:
        st = min(c["timeSec"] + 0.25, max(start_sec, end_sec - 0.1))
        if (st - settled[-1]["timeSec"]) >= max(0.6, min_gap * 0.65):
            settled.append({"timeSec": round(st, 2), "score": c["score"]})
    return settled


def extract_video_subtitles(
    video_path: Path,
    out_path: Path,
    stream_index: int | None = None,
) -> dict[str, Any]:
    """Extract embedded soft text subtitle track to UTF-8 SRT (0 vision tokens)."""
    ffmpeg = _require_ffmpeg([video_path.parent, Path.cwd()])
    info = probe_file(video_path, extra_roots=[video_path.parent, Path.cwd()])
    subs = [s for s in (info.get("subtitleStreams") or []) if s.get("textBased")]
    if not subs:
        return {
            "ok": False,
            "hasTextSubtitles": False,
            "reason": "影片未包含文字型內嵌軟字幕軌",
            "subtitleStreams": info.get("subtitleStreams") or [],
        }

    chosen = subs[0]
    if stream_index is not None:
        matched = [s for s in subs if int(s.get("subIndex", -1)) == int(stream_index)]
        if matched:
            chosen = matched[0]
    else:
        for s in subs:
            lang = str(s.get("lang") or "").lower()
            if lang.startswith(("zh", "chi", "zho", "cmn")):
                chosen = s
                break

    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-protocol_whitelist", "file,pipe",
        "-i", str(video_path),
        "-map", f"0:s:{int(chosen['subIndex'])}",
        "-c:s", "srt",
        str(out_path),
    ]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
        **_popen_kwargs(),
    )
    if proc.returncode != 0 or not out_path.is_file():
        raise RuntimeError(f"ffmpeg video-subs failed: {proc.stderr.strip()}")
    text = out_path.read_text(encoding="utf-8", errors="replace")
    plain_lines = [
        ln.strip() for ln in text.splitlines()
        if ln.strip() and not ln.strip().isdigit() and "-->" not in ln
    ]
    return {
        "ok": True,
        "path": str(out_path).replace("\\", "/"),
        "stream": chosen,
        "chars": len(text),
        "cueLines": len(plain_lines),
        "preview": " / ".join(plain_lines[:5])[:220],
    }


def _resolve_adaptive_sheet_layout(
    video_w: int,
    video_h: int,
    cols: int | None = None,
    rows: int | None = None,
    tile_width: int | None = None,
) -> tuple[int, int, int, str]:
    """Choose Gemini-4-friendly (<= 1584px) contact-sheet grid & tile width by aspect ratio.

    - Landscape / square (w >= h): 4x3 grid, tile_width=390 -> 1580px wide (4*390 + 5*4 pad/margin).
    - Portrait (h > w, e.g. 9:16 Shorts/Reels): 6x2 grid, tile_width=252 -> 1540x908px.
      Extra-tall portrait videos are clamped so total sheet height stays <= 1584px.
    Explicit caller values override the automatic defaults.
    """
    is_portrait = video_h > video_w > 0
    orientation = "portrait" if is_portrait else "landscape"

    eff_cols = int(cols) if (cols is not None and int(cols) > 0) else (6 if is_portrait else 4)
    eff_rows = int(rows) if (rows is not None and int(rows) > 0) else (2 if is_portrait else 3)

    if tile_width is not None and int(tile_width) > 0:
        eff_tw = max(96, int(tile_width))
    else:
        # Fit total width within 1584px (accounting for 4px padding + 4px outer margin)
        max_w_per_tile = (1584 - (eff_cols + 1) * 4) // max(1, eff_cols)
        eff_tw = max(120, (max_w_per_tile // 2) * 2)
        if video_w > 0 and video_h > 0:
            max_h_per_tile = (1584 - (eff_rows + 1) * 4) / max(1, eff_rows)
            est_h = eff_tw * (video_h / video_w)
            if est_h > max_h_per_tile:
                clamped_w = int(max_h_per_tile * (video_w / video_h))
                eff_tw = max(120, (clamped_w // 2) * 2)

    return eff_cols, eff_rows, eff_tw, orientation


def make_video_sheet(
    video_path: Path,
    out_path: Path,
    cols: int | None = None,
    rows: int | None = None,
    tile_width: int | None = None,
    mode: str = "uniform",
    start_sec: float = 0.0,
    end_sec: float | None = None,
    threshold: float = 6.0,
    min_gap: float = 1.5,
    max_sheets: int = 2,
    stamp_timestamps: bool = True,
) -> dict[str, Any]:
    """Generate timestamp-stamped contact-sheet PNG(s) in `uniform` or `scene` dedup mode."""
    ffmpeg = _require_ffmpeg([video_path.parent, Path.cwd()])
    info = probe_file(video_path, extra_roots=[video_path.parent, Path.cwd()])
    dur = float(info.get("durationSec") or 0)
    vid_w = int(info.get("width") or 0)
    vid_h = int(info.get("height") or 0)
    eff_cols_cfg, eff_rows_cfg, eff_tile_w, orientation = _resolve_adaptive_sheet_layout(
        vid_w, vid_h, cols=cols, rows=rows, tile_width=tile_width
    )
    cols = eff_cols_cfg
    rows = eff_rows_cfg
    tile_width = eff_tile_w

    win_start = max(0.0, float(start_sec or 0.0))
    win_end = float(end_sec) if (end_sec is not None and end_sec > win_start) else (dur if dur > 0 else win_start + 1.0)
    if dur > 0:
        win_end = min(dur, win_end)
        win_start = min(win_start, max(0.0, dur - 0.1))
    win_dur = max(0.1, win_end - win_start)

    per_sheet = max(1, cols * rows)
    mode_norm = (mode or "uniform").strip().lower()
    if mode_norm not in ("uniform", "scene"):
        raise ValueError(f"不支援的 mode='{mode}'（請選 uniform 或 scene）")

    font_path = _find_monospace_font() if stamp_timestamps else ""
    scene_details: list[dict[str, float]] = []

    if mode_norm == "scene":
        detected = _detect_scene_cuts(
            ffmpeg,
            video_path,
            start_sec=win_start,
            end_sec=win_end,
            threshold=threshold,
            min_gap=min_gap,
        )
        max_frames = max(1, per_sheet * max(1, max_sheets))
        if len(detected) > max_frames:
            # Always keep opening anchor, then pick highest-score transitions up to budget
            anchor = detected[0]
            rest = sorted(detected[1:], key=lambda c: c.get("score", 0.0), reverse=True)[: max_frames - 1]
            selected = sorted([anchor] + rest, key=lambda c: c["timeSec"])
        else:
            selected = detected
        scene_details = selected
        timestamps = [c["timeSec"] for c in selected]
    else:
        if win_dur > 0.4:
            step = win_dur / per_sheet
            timestamps = [
                round(min(max(win_start, win_end - 0.08), win_start + (i + 0.5) * step), 2)
                for i in range(per_sheet)
            ]
        else:
            timestamps = [round(win_start, 2)]

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheets_out: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory(prefix="agy_sheet_") as td:
        tmp_dir = Path(td)
        chunks = [timestamps[i : i + per_sheet] for i in range(0, len(timestamps), per_sheet)]
        for s_idx, chunk in enumerate(chunks, 1):
            tile_paths: list[Path] = []
            valid_ts: list[float] = []
            for f_idx, t_sec in enumerate(chunk, 1):
                tp = tmp_dir / f"s{s_idx:02d}_f{f_idx:03d}.png"
                label = _format_ts(t_sec, subsec=False) if stamp_timestamps else ""
                ok = _extract_stamped_tile(ffmpeg, video_path, t_sec, tp, tile_width, label, font_path)
                if ok:
                    tile_paths.append(tp)
                    valid_ts.append(t_sec)
            if not tile_paths:
                continue
            if len(chunks) == 1:
                dest = out_path
            else:
                dest = out_path.with_name(f"{out_path.stem}_p{s_idx:02d}{out_path.suffix or '.png'}")
            eff_cols = max(1, min(cols, len(tile_paths)))
            eff_rows = max(1, min(rows, math.ceil(len(tile_paths) / eff_cols)))
            w, h = _assemble_tile_sheet(ffmpeg, tile_paths, dest, eff_cols, eff_rows)
            sheets_out.append(
                {
                    "index": s_idx,
                    "path": str(dest).replace("\\", "/"),
                    "width": w,
                    "height": h,
                    "grid": f"{eff_cols}x{eff_rows}",
                    "framesCount": len(valid_ts),
                    "timestampsSec": valid_ts,
                    "timestampsLabel": [_format_ts(t) for t in valid_ts],
                    "estTokens": TOK_PER_IMAGE_DEFAULT,
                }
            )

    if not sheets_out:
        raise RuntimeError("video-sheet 未能抽出任何關鍵幀")

    first = sheets_out[0]
    res: dict[str, Any] = {
        "ok": True,
        "mode": mode_norm,
        "path": first["path"],
        "width": first["width"],
        "height": first["height"],
        "grid": first["grid"],
        "orientation": orientation,
        "tileWidth": tile_width,
        "durationSec": dur,
        "windowSec": [round(win_start, 2), round(win_end, 2)],
        "timestampsSec": [t for sh in sheets_out for t in sh["timestampsSec"]],
        "approxTimestampsSec": [t for sh in sheets_out for t in sh["timestampsSec"]],
        "sheetsCount": len(sheets_out),
        "sheets": sheets_out,
        "estTokens": len(sheets_out) * TOK_PER_IMAGE_DEFAULT,
    }
    if mode_norm == "scene":
        res["sceneThreshold"] = threshold
        res["minGapSec"] = min_gap
        res["detectedScenes"] = scene_details
    return res


def make_video_burst(
    video_path: Path,
    start_sec: float,
    duration_sec: float,
    out_path: Path,
    cols: int = 4,
    rows: int = 3,
    tile_width: int = 480,
) -> dict[str, Any]:
    """Extract a high-frequency comic-strip burst PNG (sub-second timestamps, 1,120 tok) for fast motion."""
    ffmpeg = _require_ffmpeg([video_path.parent, Path.cwd()])
    info = probe_file(video_path, extra_roots=[video_path.parent, Path.cwd()])
    dur = float(info.get("durationSec") or 0)
    win_start = max(0.0, float(start_sec))
    win_dur = max(0.3, float(duration_sec))
    if dur > 0:
        win_start = min(win_start, max(0.0, dur - 0.2))
        win_dur = min(win_dur, max(0.2, dur - win_start))

    total_frames = max(2, cols * rows)
    # Evenly sample across [win_start, win_start + win_dur] inclusive of motion progression
    timestamps = [
        round(min(win_start + win_dur - 0.03, win_start + (i * win_dur / max(1, total_frames - 1))), 2)
        for i in range(total_frames)
    ]
    font_path = _find_monospace_font()
    out_path.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="agy_burst_") as td:
        tmp_dir = Path(td)
        # Single fast sequential decode over the short burst window (accurate for rapid motion)
        raw_pat = tmp_dir / "raw_%03d.png"
        fps_val = total_frames / max(win_dur, 0.25)
        cmd_dec = [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-ss", f"{win_start:.3f}",
            "-t", f"{win_dur:.3f}",
            "-protocol_whitelist", "file,pipe",
            "-i", str(video_path),
            "-vf", f"fps={fps_val:.4f},scale={tile_width}:-2:flags=lanczos",
            "-frames:v", str(total_frames),
            str(raw_pat),
        ]
        proc = subprocess.run(
            cmd_dec,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            **_popen_kwargs(),
        )
        raw_files = sorted(tmp_dir.glob("raw_*.png"))
        if proc.returncode != 0 or not raw_files:
            raise RuntimeError(f"ffmpeg video-burst decode failed: {proc.stderr.strip()}")

        stamped: list[Path] = []
        actual_ts: list[float] = []
        n_got = len(raw_files)
        fontsize = max(16, min(30, int(tile_width * 0.052)))
        for idx, rf in enumerate(raw_files):
            t_est = round(win_start + (idx + 0.5) * (win_dur / max(1, n_got)), 2)
            label = _format_ts(t_est, subsec=True)
            sp = tmp_dir / f"st_{idx + 1:03d}.png"
            vf_ts = _drawtext_label_filter(label, font_path, fontsize)
            p2 = subprocess.run(
                [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-i", str(rf), "-frames:v", "1", "-vf", vf_ts, str(sp)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=20,
                **_popen_kwargs(),
            )
            if p2.returncode == 0 and sp.is_file():
                stamped.append(sp)
            else:
                stamped.append(rf)
            actual_ts.append(t_est)

        eff_cols = max(1, min(cols, len(stamped)))
        eff_rows = max(1, min(rows, math.ceil(len(stamped) / eff_cols)))
        w, h = _assemble_tile_sheet(ffmpeg, stamped, out_path, eff_cols, eff_rows)

    return {
        "ok": True,
        "path": str(out_path).replace("\\", "/"),
        "startSec": round(win_start, 2),
        "durationSec": round(win_dur, 2),
        "effectiveFps": round(len(actual_ts) / max(win_dur, 0.1), 2),
        "grid": f"{eff_cols}x{eff_rows}",
        "framesCount": len(actual_ts),
        "timestampsSec": actual_ts,
        "timestampsLabel": [_format_ts(t, subsec=True) for t in actual_ts],
        "width": w,
        "height": h,
        "estTokens": TOK_PER_IMAGE_DEFAULT,
    }


def grab_video_frame(
    video_path: Path,
    at_spec: float | str,
    out_path: Path | None = None,
    max_width: int = 1920,
    crop: str | None = None,
    out_dir: Path | None = None,
) -> dict[str, Any]:
    """Grab one or multiple crisp static PNG frames with optional 1:1 `--crop` zoom (1,120 tok/frame!)."""
    ffmpeg = _require_ffmpeg([video_path.parent, Path.cwd()])
    crop_box = _parse_crop_spec(crop)

    if isinstance(at_spec, (int, float)):
        at_list = [max(0.0, float(at_spec))]
    else:
        raw_items = [p.strip() for p in str(at_spec).split(",") if p.strip()]
        if not raw_items:
            raise ValueError("--at 不可為空")
        at_list = [_parse_timestamp(p) for p in raw_items]

    vf_parts: list[str] = []
    if crop_box is not None:
        cx, cy, cw, ch = crop_box
        vf_parts.append(
            f"crop=max(2\\,floor(iw*{cw:.4f}/2)*2):max(2\\,floor(ih*{ch:.4f}/2)*2):floor(iw*{cx:.4f}):floor(ih*{cy:.4f})"
        )
    vf_parts.append(f"scale='min({int(max_width)},iw)':-2:flags=lanczos")
    vf = ",".join(vf_parts)

    def _grab_one(t_sec: float, dest: Path) -> dict[str, Any]:
        dest.parent.mkdir(parents=True, exist_ok=True)
        cmd = [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-ss", f"{max(0.0, t_sec):.3f}",
            "-protocol_whitelist", "file,pipe",
            "-i", str(video_path),
            "-frames:v", "1",
            "-vf", vf,
            str(dest),
        ]
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            **_popen_kwargs(),
        )
        if proc.returncode != 0 or not dest.is_file():
            raise RuntimeError(f"ffmpeg video-frame failed at {t_sec}s: {proc.stderr.strip()}")
        w, h = probe_image_dims(dest)
        item: dict[str, Any] = {
            "path": str(dest).replace("\\", "/"),
            "atSec": round(t_sec, 2),
            "atLabel": _format_ts(t_sec, subsec=(t_sec % 1 != 0)),
            "width": w,
            "height": h,
            "estTokens": TOK_PER_IMAGE_DEFAULT,
        }
        if crop_box is not None:
            item["crop"] = crop
            item["cropBox"] = list(crop_box)
        return item

    # Single-timestamp backward-compatible mode
    if len(at_list) == 1 and out_path is not None:
        one = _grab_one(at_list[0], out_path)
        one["ok"] = True
        return one

    # Multi-timestamp batch mode
    results: list[dict[str, Any]] = []
    for idx, t_sec in enumerate(at_list, 1):
        ts_tag = _format_ts(t_sec).replace(":", "-")
        if out_dir is not None:
            dest = out_dir / f"frame_{idx:02d}_{ts_tag}.png"
        elif out_path is not None:
            dest = out_path.with_name(f"{out_path.stem}_{idx:02d}_{ts_tag}{out_path.suffix or '.png'}")
        else:
            raise ValueError("多時間點抽幀需提供 --out 或 --out-dir")
        results.append(_grab_one(t_sec, dest))

    return {
        "ok": True,
        "count": len(results),
        "estTokensTotal": len(results) * TOK_PER_IMAGE_DEFAULT,
        "crop": crop or None,
        "files": results,
    }


def _load_local_strata_config() -> dict[str, Any]:
    """Read local Strata provider & blackout windows from `agy_webui/data/` (zero hardcoded IPs)."""
    data_dir = HERE / "data"
    cfg: dict[str, Any] = {
        "configured": False,
        "enabled": False,
        "rootUrl": "",
        "v1Url": "",
        "model": "",
        "apiKey": "",
        "blackoutWindows": [],
    }
    lp_path = data_dir / "local_provider.json"
    if lp_path.is_file():
        try:
            raw = json.loads(lp_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                raw_url = str(raw.get("baseUrl") or "").strip().rstrip("/")
                if raw_url:
                    root = raw_url[:-3].rstrip("/") if raw_url.lower().endswith("/v1") else raw_url
                    cfg["rootUrl"] = root
                    cfg["v1Url"] = f"{root}/v1"
                    cfg["configured"] = True
                cfg["enabled"] = bool(raw.get("enabled", True))
                cfg["model"] = str(raw.get("model") or "").strip()
                cfg["apiKey"] = str(raw.get("apiKey") or "").strip()
        except Exception:
            pass

    prof_path = data_dir / "profile.json"
    if prof_path.is_file():
        try:
            prof = json.loads(prof_path.read_text(encoding="utf-8"))
            if isinstance(prof, dict):
                if not cfg["configured"] and prof.get("localLlmBaseUrl"):
                    raw_url = str(prof["localLlmBaseUrl"]).strip().rstrip("/")
                    root = raw_url[:-3].rstrip("/") if raw_url.lower().endswith("/v1") else raw_url
                    cfg["rootUrl"] = root
                    cfg["v1Url"] = f"{root}/v1"
                    cfg["configured"] = bool(prof.get("modules", {}).get("localLlm", False))
                wins = prof.get("blackoutWindows")
                if isinstance(wins, list):
                    cfg["blackoutWindows"] = wins
        except Exception:
            pass
    return cfg


def _check_local_blackout(windows: list[Any]) -> tuple[bool, str]:
    now = dt.datetime.now()
    cur = now.hour * 60 + now.minute
    for item in windows:
        if not isinstance(item, dict):
            continue
        s = item.get("start")
        e = item.get("end")
        if not (isinstance(s, (list, tuple)) and len(s) == 2 and isinstance(e, (list, tuple)) and len(e) == 2):
            continue
        try:
            s_min = int(s[0]) * 60 + int(s[1])
            e_min = int(e[0]) * 60 + int(e[1])
        except (TypeError, ValueError):
            continue
        if s_min <= cur < e_min:
            label = str(item.get("label") or "排程保留窗")
            return True, f"{int(s[0]):02d}:{int(s[1]):02d}-{int(e[0]):02d}:{int(e[1]):02d} ({label})"
    return False, ""


def triage_video_with_strata(
    target_path: Path,
    question: str = "",
    effort: str = "off",
    wait_sec: float = 6.0,
    force_during_blackout: bool = False,
) -> dict[str, Any]:
    """Call a fresh, zero-history 256K local Strata VLM (0 Google quota) for rapid video triage.

    Accepts either a `video-pack` output directory (reads `overview.png`, `meta.json`, `subtitles.srt`)
    or a single overview PNG image path. No blackout lockout; queues naturally on local llama-server
    (gracefully skips if offline or unconfigured).
    """
    _ = force_during_blackout  # Deprecated no-op (blackout lockout removed)
    cfg = _load_local_strata_config()
    if not cfg["configured"] or not cfg["enabled"] or not cfg["rootUrl"]:
        return {
            "ok": False,
            "skipped": True,
            "reason": "not_configured",
            "note": "未設定或未啟用本地模型，已自動略過 0 額度快速分診。",
        }

    hdrs = {"Content-Type": "application/json", "Accept": "application/json", "User-Agent": "AGY-MediaPrep/1.0"}
    if cfg["apiKey"]:
        hdrs["Authorization"] = f"Bearer {cfg['apiKey']}"

    # Resolve image(s), metadata & optional subtitle excerpt
    img_paths: list[Path] = []
    meta_summary = ""
    sub_excerpt = ""
    if target_path.is_dir():
        ov = target_path / "overview.png"
        if ov.is_file():
            img_paths.append(ov)
        else:
            img_paths.extend(sorted(target_path.glob("*.png"))[:2])
        meta_p = target_path / "meta.json"
        if meta_p.is_file():
            try:
                m = json.loads(meta_p.read_text(encoding="utf-8"))
                probe = m.get("probe") or {}
                ts_lbls = (m.get("overview") or {}).get("timestampsLabel") or []
                meta_summary = (
                    f"片長={probe.get('durationSec')}s, 解析度={probe.get('width')}x{probe.get('height')}, "
                    f"fps={probe.get('fps')}, 音軌={probe.get('hasAudio')}, 軟字幕={probe.get('hasTextSubtitles')}\n"
                    f"總覽雪碧圖格子時間戳(由左至右、由上至下): {', '.join(ts_lbls)}"
                )
            except Exception:
                pass
        sub_p = target_path / "subtitles.srt"
        if sub_p.is_file():
            raw_sub = sub_p.read_text(encoding="utf-8", errors="replace")
            plain = [ln.strip() for ln in raw_sub.splitlines() if ln.strip() and not ln.strip().isdigit()]
            sub_excerpt = "\n".join(plain)[:4000]
    elif target_path.is_file():
        img_paths.append(target_path)
    else:
        raise FileNotFoundError(f"找不到分診目標: {target_path}")

    if not img_paths:
        return {"ok": False, "skipped": True, "reason": "no_image", "note": "目標資料夾內無可分診的雪碧圖。"}

    # Live /slots yield guard (plus auto-detect active model from /health if unset)
    root = cfg["rootUrl"]
    model = cfg["model"]
    if not model:
        try:
            with urllib.request.urlopen(urllib.request.Request(f"{root}/health", headers=hdrs), timeout=2.5) as r:
                h = json.loads(r.read(16384).decode("utf-8", errors="replace"))
                model = str(h.get("model") or "")
        except Exception:
            pass
    if not model:
        model = "local-model"

    deadline = time.monotonic() + max(0.0, float(wait_sec))
    while True:
        try:
            with urllib.request.urlopen(urllib.request.Request(f"{root}/slots", headers=hdrs), timeout=2.5) as r:
                slots = json.loads(r.read(32768).decode("utf-8", errors="replace"))
            busy = isinstance(slots, list) and any(bool(s.get("is_processing")) for s in slots)
        except Exception as exc:
            return {
                "ok": False,
                "skipped": True,
                "reason": "offline",
                "note": f"本地模型 無法連線 ({exc})，已自動交回主模型處理。",
            }
        if not busy:
            break
        if time.monotonic() >= deadline:
            return {
                "ok": False,
                "skipped": True,
                "reason": "busy",
                "note": "本地模型 `/slots` 忙碌中，已禮讓未插隊；主模型可直接檢視 overview.png。",
            }
        time.sleep(1.5)

    prompt_lines = [
        "你是一個獨立空白上下文的影片快速分診助手。請仔細檢視這張帶時間戳的影片總覽雪碧圖（以及附帶資訊），為後續主模型給出精簡、客觀的初步判斷，嚴禁編造看不清的細節。",
    ]
    if meta_summary:
        prompt_lines.append(f"\n【影片規格】\n{meta_summary}")
    if sub_excerpt:
        prompt_lines.append(f"\n【內嵌軟字幕摘錄】\n{sub_excerpt}")
    if question.strip():
        prompt_lines.append(f"\n【使用者想關注的問題】\n{question.strip()}")
    prompt_lines.append(
        "\n請只輸出一個合法 JSON 物件（不要多餘前言），格式如下：\n"
        '{"videoType":"簡報/螢幕錄製/動態實拍/訪談解說/遊戲實況/動畫/混合",'
        '"summary":"1-2句繁體中文總覽影片核心內容",'
        '"visualMotion":"static|hybrid|dynamic",'
        '"recommendedTools":["從 video-sheet --mode scene / video-burst / video-frame --crop / video-clip / read audio.m4a 中挑最合適的1-3項並寫明建議秒數區間"],'
        '"watchPoints":[{"time":"mm:ss","reason":"為何值得主模型放大或精看"}]}'
    )

    content_parts: list[dict[str, Any]] = []
    for ip in img_paths[:2]:
        mime = mimetypes.guess_type(str(ip))[0] or "image/png"
        b64 = base64.b64encode(ip.read_bytes()).decode("ascii")
        content_parts.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}})
    content_parts.append({"type": "text", "text": "\n".join(prompt_lines)})

    eff = (effort or "off").strip().lower()
    payload: dict[str, Any] = {
        "model": model,
        "messages": [{"role": "user", "content": content_parts}],
        "temperature": 0.2,
        "max_tokens": 2048 if eff == "off" else 6144,
        "stream": False,
    }
    if eff in ("off", "low", "medium", "high"):
        payload["reasoning_effort"] = eff

    t0 = time.monotonic()
    try:
        req = urllib.request.Request(
            f"{cfg['v1Url']}/chat/completions",
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers=hdrs,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=90.0) as resp:
            body = json.loads(resp.read().decode("utf-8", errors="replace"))
    except Exception as exc:
        return {
            "ok": False,
            "skipped": True,
            "reason": "request_error",
            "note": f"本地模型 分診請求失敗 ({exc})，已自動交回主模型處理。",
        }

    elapsed = round(max(0.05, time.monotonic() - t0), 2)
    choice = (body.get("choices") or [{}])[0]
    raw_txt = str((choice.get("message") or {}).get("content") or "")
    clean_txt = _THINK_BLOCK_RE.sub("", raw_txt).strip()
    usage = body.get("usage") or {}

    parsed: dict[str, Any] | None = None
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", clean_txt)
    cand_json = fenced.group(1).strip() if fenced else clean_txt
    try:
        obj = json.loads(cand_json)
        if isinstance(obj, dict):
            parsed = obj
    except Exception:
        m_brace = re.search(r"\{[\s\S]*\}", cand_json)
        if m_brace:
            try:
                obj = json.loads(m_brace.group(0))
                if isinstance(obj, dict):
                    parsed = obj
            except Exception:
                pass

    ptok = int(usage.get("prompt_tokens") or 0)
    det = usage.get("prompt_tokens_details") or {}
    timings = body.get("timings") or {}
    ctok_cache = min(ptok, max(0, int(det.get("cached_tokens") or timings.get("cache_n") or 0)))
    ctok = int(usage.get("completion_tokens") or 0)
    if ptok > 0 or ctok > 0:
        try:
            ulog = (HERE / "data" / "local_3090_usage.jsonl")
            ulog.parent.mkdir(parents=True, exist_ok=True)
            rec = {
                "ts": round(time.time(), 3),
                "source": "media_triage",
                "label": "🎞️ 本地 GPU 看圖／影片分診",
                "model": str(body.get("model") or model)[:120],
                "promptTokens": max(0, ptok),
                "cachedTokens": ctok_cache,
                "completionTokens": max(0, ctok),
                "elapsedSec": elapsed,
            }
            with ulog.open("a", encoding="utf-8") as fp:
                fp.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
        except Exception:
            pass

    return {
        "ok": True,
        "skipped": False,
        "model": model,
        "effort": eff,
        "elapsedSec": elapsed,
        "promptTokens": ptok,
        "completionTokens": ctok,
        "cloudTokensUsed": 0,
        "analysis": parsed if parsed is not None else {"rawText": clean_txt},
    }


def make_video_pack(
    video_path: Path,
    out_dir: Path,
    cols: int | None = None,
    rows: int | None = None,
    tile_width: int | None = None,
    extract_audio: bool = True,
    run_triage: bool = False,
    question: str = "",
    force_during_blackout: bool = False,
    run_asr: bool = False,
    asr_model: str = "auto",
    asr_lang: str = "",
    run_txt2png: bool = False,
) -> dict[str, Any]:
    """One-shot Round-1 unbiased recon pack: overview.png + subtitles + audio (+ optional local CPU ASR / txt2png / 0-quota Strata triage)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    probe = probe_file(video_path, extra_roots=[video_path.parent, Path.cwd()])

    overview_path = out_dir / "overview.png"
    overview = make_video_sheet(
        video_path,
        overview_path,
        cols=cols,
        rows=rows,
        tile_width=tile_width,
        mode="uniform",
        stamp_timestamps=True,
    )
    overview_summary = {
        "path": overview["path"],
        "grid": overview["grid"],
        "orientation": overview.get("orientation", "landscape"),
        "tileWidth": overview.get("tileWidth", 0),
        "width": overview["width"],
        "height": overview["height"],
        "timestampsSec": overview["timestampsSec"],
        "timestampsLabel": overview["sheets"][0]["timestampsLabel"],
        "estTokens": overview["estTokens"],
    }

    subs_info: dict[str, Any] | None = None
    compact_info: dict[str, Any] | None = None
    if probe.get("hasTextSubtitles"):
        try:
            subs_info = extract_video_subtitles(video_path, out_dir / "subtitles.srt")
            if subs_info and subs_info.get("ok"):
                import media_asr
                compact_info = media_asr.compact_subtitle_file(
                    out_dir / "subtitles.srt",
                    out_dir / "subtitles_compact.txt",
                )
        except Exception as exc:
            subs_info = {"ok": False, "error": str(exc)}

    audio_info: dict[str, Any] | None = None
    if extract_audio and probe.get("hasAudio"):
        try:
            audio_info = extract_video_audio(video_path, out_dir / "audio.m4a")
        except Exception as exc:
            audio_info = {"ok": False, "error": str(exc)}

    asr_info: dict[str, Any] | None = None
    if run_asr and probe.get("hasAudio") and not (subs_info and subs_info.get("ok")):
        try:
            import media_asr
            ffmpeg = _require_ffmpeg([video_path.parent, Path.cwd()])
            asr_src = (out_dir / "audio.m4a") if (audio_info and audio_info.get("ok")) else video_path
            asr_info = media_asr.transcribe_media(
                asr_src,
                ffmpeg,
                out_txt=out_dir / "transcript_compact.txt",
                model=asr_model,
                language=asr_lang,
            )
        except Exception as exc:
            asr_info = {"ok": False, "degraded": True, "fallback": "audio.m4a", "error": str(exc)}

    txt2png_info: dict[str, Any] | None = None
    if run_txt2png:
        cand_txt: Path | None = None
        if compact_info and compact_info.get("ok"):
            cand_txt = Path(compact_info["path"])
        elif asr_info and asr_info.get("ok") and asr_info.get("transcriptPath"):
            cand_txt = Path(asr_info["transcriptPath"])
        if cand_txt and cand_txt.is_file():
            try:
                import media_txt2png
                txt2png_info = media_txt2png.render_file_to_png1584(
                    cand_txt,
                    out_dir / "txt2png",
                    prefix=video_path.stem[:32] or "transcript",
                )
            except Exception as exc:
                txt2png_info = {"ok": False, "error": str(exc)}

    meta: dict[str, Any] = {
        "ok": True,
        "video": str(video_path).replace("\\", "/"),
        "outDir": str(out_dir).replace("\\", "/"),
        "probe": probe,
        "overview": overview_summary,
        "subtitles": subs_info,
        "subtitlesCompact": compact_info,
        "audio": audio_info,
        "asr": asr_info,
        "txt2png": txt2png_info,
        "nextStepHints": [
            "簡報/教學換頁去重: video-sheet --mode scene --out <dir>/scenes.png",
            "高速連續動作拆解: video-burst --start <秒> --duration <秒> --out <dir>/burst.png",
            "1:1 局部顯微鏡看小字: video-frame --at <秒1,秒2> --crop <tl|tr|bl|br|center|x,y,w,h> --out <dir>/zoom.png",
            "純 CPU 本地語音轉精簡逐字稿 (0顯存): video-asr <video> --out <dir>/transcript.txt [--txt2png]",
            "長逐字稿 1584 灰階壓縮圖 (僅給雲端 Gemini 4): txt2png <transcript.txt> --out-dir <dir>/txt2png",
            "關鍵區段動態+音畫同步直看: video-clip --start <秒> --duration <秒> --out <dir>/clip.mp4",
        ],
    }
    meta_path = out_dir / "meta.json"
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if run_triage:
        triage = triage_video_with_strata(
            out_dir,
            question=question,
            effort="off",
            force_during_blackout=force_during_blackout,
        )
        meta["triage"] = triage
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    meta["metaPath"] = str(meta_path).replace("\\", "/")
    return meta


def cut_video_clip(
    video_path: Path,
    start_sec: float,
    duration_sec: float,
    out_path: Path,
    width: int = 720,
    fps: float = 1.0,
    keep_audio: bool = True,
) -> dict[str, Any]:
    """Extract a lightweight downscaled/low-fps MP4 segment for minimal-token viewing."""
    ffmpeg = _require_ffmpeg([video_path.parent, Path.cwd()])
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-ss", f"{max(0.0, start_sec):.2f}",
        "-t", f"{max(1.0, duration_sec):.2f}",
        "-protocol_whitelist", "file,pipe",
        "-i", str(video_path),
        "-vf", f"fps={fps},scale='min({width},iw)':-2:flags=lanczos",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p",
    ]
    if keep_audio:
        cmd += ["-c:a", "aac", "-b:a", "64k", "-ac", "1"]
    else:
        cmd += ["-an"]
    cmd.append(str(out_path))
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, **_popen_kwargs())
    if proc.returncode != 0 or not out_path.is_file():
        raise RuntimeError(f"ffmpeg video-clip failed: {proc.stderr.strip()}")
    est_tok = int(round(duration_sec * (TOK_PER_VIDEO_FRAME_DEFAULT + (TOK_PER_AUDIO_SEC if keep_audio else 0))))
    return {
        "ok": True,
        "path": str(out_path).replace("\\", "/"),
        "startSec": start_sec,
        "durationSec": duration_sec,
        "size": out_path.stat().st_size,
        "estTokens": est_tok,
    }


def extract_video_audio(video_path: Path, out_path: Path) -> dict[str, Any]:
    """Extract lightweight mono audio track (~1.9K tokens/min)."""
    ffmpeg = _require_ffmpeg([video_path.parent, Path.cwd()])
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-protocol_whitelist", "file,pipe",
        "-i", str(video_path),
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "aac", "-b:a", "48k",
        str(out_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=90, **_popen_kwargs())
    if proc.returncode != 0 or not out_path.is_file():
        raise RuntimeError(f"ffmpeg video-audio failed: {proc.stderr.strip()}")
    info = probe_file(out_path)
    return {
        "ok": True,
        "path": str(out_path).replace("\\", "/"),
        "size": out_path.stat().st_size,
        "durationSec": info.get("durationSec"),
        "estTokens": info.get("estTokens"),
    }


# ---------------------------------------------------------------------------
# Image slicing / resizing (ffmpeg primary, Windows System.Drawing fallback)
# ---------------------------------------------------------------------------

def _probe_image_gray_buffer(
    ffmpeg: str,
    img_path: Path,
    w: int,
    h: int,
    max_scan_w: int = 640,
    max_scan_h: int = 16000,
) -> tuple[int, int, bytes] | None:
    """Decode a lightweight 8-bit grayscale scan buffer via ffmpeg (zero Python deps)."""
    if not ffmpeg or w <= 0 or h <= 0:
        return None
    scale = min(1.0, max_scan_w / float(w), max_scan_h / float(h))
    sw = max(1, int(round(w * scale)))
    sh = max(1, int(round(h * scale)))
    cmd = [
        ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        str(img_path),
        "-frames:v",
        "1",
        "-vf",
        f"scale={sw}:{sh}:flags=area,format=gray",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "pipe:1",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=30, **_popen_kwargs())
        if proc.returncode != 0 or len(proc.stdout) != sw * sh:
            return None
        return sw, sh, proc.stdout
    except Exception:
        return None


def _detect_horizontal_bounds(
    gray: bytes,
    sw: int,
    sh: int,
    orig_w: int,
) -> tuple[int, int]:
    """Detect non-margin content bounds (sx, crop_w) in original image coords (V1.1 autoTrim)."""
    if sw < 32 or sh < 16 or orig_w < 400:
        return 0, orig_w
    y_min = int(sh * 0.04)
    y_max = max(y_min + 1, int(math.ceil(sh * 0.96)))
    span = y_max - y_min
    strips = min(16, max(3, int(math.ceil(span / 400.0))))
    strip_h = min(40, max(8, span // (strips * 2) if strips > 0 else 16))
    # Estimate background luminance from left/right top corners
    bg_samples = [gray[0], gray[sw - 1], gray[(sh - 1) * sw], gray[sh * sw - 1]]
    bg_samples.sort()
    bg = (bg_samples[1] + bg_samples[2]) // 2

    col_hit = [0] * sw
    total_rows = 0
    for s in range(strips):
        sy = min(y_max - strip_h, y_min + int((s + 0.5) * (span / strips) - strip_h / 2.0))
        sy = max(0, sy)
        for y in range(sy, min(sh, sy + strip_h), 2):
            total_rows += 1
            row = gray[y * sw : (y + 1) * sw]
            for x in range(sw):
                if abs(row[x] - bg) > 16:
                    col_hit[x] += 1

    thresh = max(2, int(total_rows * 0.015))
    left = 0
    right = sw - 1
    while left < sw // 2 and col_hit[left] < thresh:
        left += 1
    while right > sw // 2 and col_hit[right] < thresh:
        right -= 1

    scale_x = sw / float(orig_w)
    x0 = max(0, int(math.floor(left / scale_x)) - 24)
    x1 = min(orig_w, int(math.ceil((right + 1) / scale_x)) + 24)
    if (x1 - x0) <= orig_w * 0.90 and (x1 - x0) >= 340:
        return x0, x1 - x0
    return 0, orig_w


def _find_best_cut_y(
    gray: bytes,
    sw: int,
    sh: int,
    orig_w: int,
    orig_h: int,
    sx: int,
    crop_w: int,
    target_y: int,
    min_y: int,
    max_y: int,
) -> tuple[int, bool]:
    """Find lowest horizontal edge-energy scanline near target_y to avoid slicing through text (V1.1 smartCut)."""
    scale_x = sw / float(orig_w)
    scale_y = sh / float(orig_h)
    x_s0 = max(0, min(sw - 2, int(math.floor(sx * scale_x))))
    x_s1 = max(x_s0 + 2, min(sw, int(math.ceil((sx + crop_w) * scale_x))))
    span_x = x_s1 - x_s0

    y0 = max(0, min(sh - 1, int(math.floor(min_y * scale_y))))
    y1 = max(y0 + 1, min(sh - 1, int(math.ceil(max_y * scale_y))))
    band_h = y1 - y0 + 1
    if band_h < 3:
        return min(max_y, max(min_y, target_y)), False

    row_energy = [0.0] * band_h
    for idx in range(band_h):
        r_off = (y0 + idx) * sw
        row = gray[r_off + x_s0 : r_off + x_s1]
        prev = row[0]
        min_l = prev
        max_l = prev
        edge_sum = 0
        for v in row[1:]:
            d = v - prev
            edge_sum += -d if d < 0 else d
            if v < min_l:
                min_l = v
            elif v > max_l:
                max_l = v
            prev = v
        row_energy[idx] = (edge_sum / float(span_x)) + (max_l - min_l) * 0.03

    target_ys = target_y * scale_y
    best_idx = max(1, min(band_h - 2, int(round(target_ys - y0))))
    best_score = float("inf")
    best_raw = float("inf")
    for idx in range(1, band_h - 1):
        raw = (row_energy[idx - 1] + row_energy[idx] * 2.0 + row_energy[idx + 1]) * 0.25
        orig_cand = (y0 + idx) / scale_y
        score = raw + abs(orig_cand - target_y) * 0.008
        if score < best_score:
            best_score = score
            best_raw = raw
            best_idx = idx

    best_orig_y = int(round((y0 + best_idx) / scale_y))
    best_orig_y = max(min_y, min(max_y, best_orig_y))
    return best_orig_y, (best_raw < 2.2)


# ---------------------------------------------------------------------------
# VisualPack V1.2.1 Ink Coverage & Tight-Ink-Box Orphan Tail Compaction
# ---------------------------------------------------------------------------

ORPHAN_INK_PCT_THRESHOLD = 1.2   # V1.2.1: < 1.2% ink coverage => orphan tail page
BLANK_INK_PCT_THRESHOLD = 0.08   # < 0.08% => visually blank page (safe to drop directly)
MAX_MERGED_TAIL_RATIO = 0.32     # V1.2.1: cap stitched tail height <= 32% of prev page to prevent blur


def _bg_luminance_from_corners(gray: bytes, sw: int, sh: int) -> int:
    """Estimate background luminance from the 4 corners (median of 4 samples)."""
    if sw <= 0 or sh <= 0 or len(gray) < sw * sh:
        return 255
    samples = [gray[0], gray[sw - 1], gray[(sh - 1) * sw], gray[sh * sw - 1]]
    samples.sort()
    return (samples[1] + samples[2]) // 2


def _measure_ink_coverage_pct(
    ffmpeg: str,
    img_path: Path,
    w: int,
    h: int,
    ink_delta: int = 12,
) -> float | None:
    """VisualPack V1.2.1 measureInkCoveragePct: 256px scan estimating non-background ink %."""
    if not ffmpeg or w <= 0 or h <= 0 or not img_path.is_file():
        return None
    sw = min(256, max(16, w))
    sh = max(32, min(256, int(round(sw * h / float(max(1, w))))))
    buf = _probe_image_gray_buffer(ffmpeg, img_path, w, h, max_scan_w=sw, max_scan_h=sh)
    if buf is None:
        return None
    bw, bh, gray = buf
    total = bw * bh
    if total <= 0:
        return None
    bg = _bg_luminance_from_corners(gray, bw, bh)
    ink = 0
    for v in gray:
        d = v - bg
        if d < 0:
            d = -d
        if d > ink_delta:
            ink += 1
    return round((ink / float(total)) * 100.0, 3)


def _detect_tight_ink_box(
    ffmpeg: str,
    img_path: Path,
    w: int,
    h: int,
    pad: int = 10,
    ink_delta: int = 11,
) -> tuple[int, int, int, int] | None:
    """VisualPack V1.2.1 detectTightInkBox: 512px scan returning (sx, sy, sw, sh) in original coords."""
    if not ffmpeg or w <= 0 or h <= 0 or not img_path.is_file():
        return None
    buf = _probe_image_gray_buffer(ffmpeg, img_path, w, h, max_scan_w=512, max_scan_h=512)
    if buf is None:
        return None
    bw, bh, gray = buf
    if bw <= 0 or bh <= 0:
        return None
    bg = _bg_luminance_from_corners(gray, bw, bh)
    min_x, min_y = bw, bh
    max_x, max_y = -1, -1
    for y in range(bh):
        row_off = y * bw
        row = gray[row_off : row_off + bw]
        for x, v in enumerate(row):
            d = v - bg
            if d < 0:
                d = -d
            if d > ink_delta:
                if x < min_x:
                    min_x = x
                if x > max_x:
                    max_x = x
                if y < min_y:
                    min_y = y
                if y > max_y:
                    max_y = y
    if max_x < min_x or max_y < min_y:
        return None
    scale_x = bw / float(w)
    scale_y = bh / float(h)
    sx = max(0, int(math.floor(min_x / scale_x)) - pad)
    sy = max(0, int(math.floor(min_y / scale_y)) - pad)
    ex = min(w, int(math.ceil((max_x + 1) / scale_x)) + pad)
    ey = min(h, int(math.ceil((max_y + 1) / scale_y)) + pad)
    crop_w = max(16, min(w - sx, ex - sx))
    crop_h = max(16, min(h - sy, ey - sy))
    return sx, sy, crop_w, crop_h


def _stitch_tail_onto_prev(
    ffmpeg: str,
    prev_path: Path,
    tail_path: Path,
    prev_w: int,
    tail_box: tuple[int, int, int, int],
    scaled_tail_w: int,
    scaled_tail_h: int,
) -> tuple[bool, int, int]:
    """Losslessly append cropped tight ink box from tail_path onto bottom of prev_path via ffmpeg (aspect-ratio preserved)."""
    sx, sy, sw, sh = tail_box
    tmp_out = prev_path.with_name(prev_path.stem + "_v12merged.png")
    pad_x = max(0, (prev_w - scaled_tail_w) // 2)
    # 1. Crop tight ink strip and aspect-preserving scale to (scaled_tail_w x scaled_tail_h)
    # 2. Pad horizontally with white to prev_w, add 2px soft divider + 6px breathing top gap, vstack
    fc = (
        f"[0:v]format=rgba[top];"
        f"color=c=0xCBD5E1FF:s={prev_w}x2:d=1,format=rgba[sep];"
        f"[1:v]crop={sw}:{sh}:{sx}:{sy},scale={scaled_tail_w}:{scaled_tail_h}:flags=lanczos,"
        f"pad={prev_w}:{scaled_tail_h + 8}:{pad_x}:8:color=0xFFFFFFFF,format=rgba[bot];"
        f"[top][sep][bot]vstack=inputs=3[out]"
    )
    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        str(prev_path),
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        str(tail_path),
        "-filter_complex",
        fc,
        "-map",
        "[out]",
        "-frames:v",
        "1",
        str(tmp_out),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=45, **_popen_kwargs())
        if proc.returncode != 0 or not tmp_out.is_file():
            try:
                tmp_out.unlink(missing_ok=True)
            except Exception:
                pass
            return False, 0, 0
        # Replace prev_path (keep PNG if prev was jpg -> write alongside or replace extension cleanly)
        if prev_path.suffix.lower() == ".png":
            tmp_out.replace(prev_path)
            final_path = prev_path
        else:
            final_path = prev_path.with_suffix(".png")
            tmp_out.replace(final_path)
            try:
                prev_path.unlink(missing_ok=True)
            except Exception:
                pass
        nw, nh = probe_image_dims(final_path)
        return True, nw, nh
    except Exception:
        try:
            tmp_out.unlink(missing_ok=True)
        except Exception:
            pass
        return False, 0, 0


def _compact_image_sequence_v12(
    files: list[dict[str, Any]],
    ffmpeg: str | None,
    *,
    orphan_ink_pct: float = ORPHAN_INK_PCT_THRESHOLD,
    blank_ink_pct: float = BLANK_INK_PCT_THRESHOLD,
    max_tail_ratio: float = MAX_MERGED_TAIL_RATIO,
) -> dict[str, Any]:
    """VisualPack V1.2.1 post-pass: drop blank pages (<0.08% ink) and stitch orphan tail pages (<1.2% ink) onto previous page."""
    dropped_blanks: list[dict[str, Any]] = []
    merged_tails: list[dict[str, Any]] = []
    if not ffmpeg or len(files) < 2:
        return {
            "blankPagesDropped": dropped_blanks,
            "mergedOrphanTails": merged_tails,
            "savedImages": 0,
            "estTokensSaved": 0,
        }

    # 1. Drop visually blank pages (< 0.08% ink) anywhere in multi-page outputs (never drop last remaining page)
    kept: list[dict[str, Any]] = []
    for item in files:
        p = Path(str(item.get("path") or ""))
        iw = int(item.get("width") or 0)
        ih = int(item.get("height") or 0)
        if iw <= 0 or ih <= 0:
            iw, ih = probe_image_dims(p)
        ink_pct = _measure_ink_coverage_pct(ffmpeg, p, iw, ih)
        if ink_pct is not None:
            item["inkCoveragePct"] = ink_pct
        if ink_pct is not None and ink_pct < blank_ink_pct and (len(kept) > 0 or len(files) - len(dropped_blanks) > 1):
            try:
                p.unlink(missing_ok=True)
            except Exception:
                pass
            dropped_blanks.append({"path": p.name, "inkCoveragePct": ink_pct})
            continue
        kept.append(item)

    if kept:
        files[:] = kept

    # 2. Stitch sparse orphan tail page (< 1.2% ink) tightly onto previous page (up to 32% prev height)
    while len(files) >= 2:
        tail = files[-1]
        prev = files[-2]
        tail_p = Path(str(tail.get("path") or ""))
        prev_p = Path(str(prev.get("path") or ""))
        tw = int(tail.get("width") or 0)
        th = int(tail.get("height") or 0)
        pw = int(prev.get("width") or 0)
        ph = int(prev.get("height") or 0)
        if tw <= 0 or th <= 0:
            tw, th = probe_image_dims(tail_p)
        if pw <= 0 or ph <= 0:
            pw, ph = probe_image_dims(prev_p)
        ink_pct = tail.get("inkCoveragePct")
        if ink_pct is None:
            ink_pct = _measure_ink_coverage_pct(ffmpeg, tail_p, tw, th)
        if ink_pct is None or ink_pct >= orphan_ink_pct:
            break
        box = _detect_tight_ink_box(ffmpeg, tail_p, tw, th)
        if box is None:
            # Effectively blank
            try:
                tail_p.unlink(missing_ok=True)
            except Exception:
                pass
            dropped_blanks.append({"path": tail_p.name, "inkCoveragePct": ink_pct})
            files.pop()
            continue
        _sx, _sy, bw, bh = box
        # Strict aspect-ratio preserving scale (never distort narrow text strips or upscale > 1.25x)
        scale_to_prev = min(1.25, pw / float(max(1, bw)))
        scaled_w = max(16, min(pw, int(round(bw * scale_to_prev))))
        scaled_h = max(16, int(round(bh * scale_to_prev)))
        max_allow_h = max(48, int(round(ph * max_tail_ratio)))
        if scaled_h > max_allow_h:
            break
        ok, nw, nh = _stitch_tail_onto_prev(ffmpeg, prev_p, tail_p, pw, box, scaled_w, scaled_h)
        if not ok:
            break
        new_prev_path = prev_p if prev_p.suffix.lower() == ".png" else prev_p.with_suffix(".png")
        prev["path"] = str(new_prev_path).replace("\\", "/")
        prev["width"] = nw
        prev["height"] = nh
        prev["mergedTailCount"] = int(prev.get("mergedTailCount") or 0) + 1
        try:
            prev["size"] = new_prev_path.stat().st_size
        except Exception:
            pass
        try:
            tail_p.unlink(missing_ok=True)
        except Exception:
            pass
        merged_tails.append({
            "tailFile": tail_p.name,
            "intoFile": new_prev_path.name,
            "inkCoveragePct": ink_pct,
            "tightBox": list(box),
            "stitchedHeight": scaled_h,
        })
        files.pop()

    saved = len(dropped_blanks) + len(merged_tails)
    return {
        "blankPagesDropped": dropped_blanks,
        "mergedOrphanTails": merged_tails,
        "savedImages": saved,
        "estTokensSaved": saved * TOK_PER_IMAGE_DEFAULT,
    }


def slice_image(
    img_path: Path,
    out_dir: Path,
    max_height: int = 2200,
    max_width: int = 2048,
    overlap: int = 120,
    auto_trim: bool = True,
    smart_cut: bool = True,
    absorb_tail: bool = True,
    compact_orphan: bool = True,
) -> dict[str, Any]:
    """Slice an ultra-tall (or wide) image into AGY-optimal ~1,120-tok tiles (VisualPack V1.2.1)."""
    w, h = probe_image_dims(img_path)
    if w <= 0 or h <= 0:
        raise RuntimeError(f"無法讀取圖片尺寸: {img_path}")
    out_dir.mkdir(parents=True, exist_ok=True)
    ffmpeg = find_ffmpeg_tool("ffmpeg", extra_roots=[img_path.parent, Path.cwd()])

    sx = 0
    crop_w = w
    smart_cut_applied = False
    tail_absorbed = False
    gray_info: tuple[int, int, bytes] | None = None
    if ffmpeg and (auto_trim or (smart_cut and h > max_height)):
        gray_info = _probe_image_gray_buffer(ffmpeg, img_path, w, h)
        if gray_info is not None and auto_trim:
            sw, sh, gray = gray_info
            sx, crop_w = _detect_horizontal_bounds(gray, sw, sh, w)

    ranges: list[tuple[int, int]] = []
    if h <= max_height:
        ranges.append((0, h))
    elif gray_info is not None and smart_cut:
        sw, sh, gray = gray_info
        cur_y = 0
        search_r = min(220, max(60, int(max_height * 0.16)))
        while cur_y < h:
            if h - cur_y <= max_height:
                ranges.append((cur_y, h - cur_y))
                break
            target_y = cur_y + max_height
            min_y = max(cur_y + 256, target_y - search_r)
            max_y = min(h - 1, target_y + min(120, search_r // 2))
            cut_y, is_clean = _find_best_cut_y(gray, sw, sh, w, h, sx, crop_w, target_y, min_y, max_y)
            seg_h = max(80, cut_y - cur_y)
            ranges.append((cur_y, seg_h))
            smart_cut_applied = True
            # VisualPack V1.2.1: clean low-energy cut needs 0px overlap; noisy cut keeps small overlap
            eff_overlap = 0 if is_clean else max(0, min(overlap, 24) if overlap >= 24 else overlap)
            next_y = max(cur_y + 80, cut_y - eff_overlap)
            if next_y <= cur_y:
                break
            cur_y = next_y
    else:
        step = max(256, max_height - max(0, overlap))
        y = 0
        while y < h:
            ch = min(max_height, h - y)
            ranges.append((y, ch))
            if y + ch >= h:
                break
            y += step

    # V1.1 orphan tail segment absorption (avoids burning an extra 1,120-tok tile for a tiny bottom sliver)
    if absorb_tail and len(ranges) >= 2:
        last_y, last_h = ranges[-1]
        if last_h < max_height * 0.28:
            prev_y, _prev_h = ranges[-2]
            ranges[-2] = (prev_y, (last_y + last_h) - prev_y)
            ranges.pop()
            tail_absorbed = True

    files: list[dict[str, Any]] = []
    if ffmpeg:
        for idx, (y0, ch) in enumerate(ranges, 1):
            dest = out_dir / f"{img_path.stem}_part{idx:02d}.png"
            vf = f"crop={crop_w}:{ch}:{sx}:{y0}"
            if crop_w > max_width:
                vf += f",scale={max_width}:-2:flags=lanczos"
            cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-i", str(img_path), "-frames:v", "1", "-vf", vf, str(dest)]
            proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=45, **_popen_kwargs())
            if proc.returncode != 0 or not dest.is_file():
                raise RuntimeError(f"ffmpeg img-slice failed on part {idx}: {proc.stderr.strip()}")
            pw, ph = probe_image_dims(dest)
            files.append({"part": idx, "path": str(dest).replace("\\", "/"), "y": y0, "width": pw, "height": ph})
    elif os.name == "nt":
        # Pure built-in Windows .NET System.Drawing fallback (zero external deps!)
        specs_json = json.dumps([{"idx": i, "y": y0, "h": ch} for i, (y0, ch) in enumerate(ranges, 1)])
        ps_env = _clean_media_env()
        ps_env.update({
            "AGY_SRC_PATH": str(img_path),
            "AGY_OUT_DIR": str(out_dir),
            "AGY_STEM": str(img_path.stem),
            "AGY_SPECS_JSON": specs_json,
            "AGY_MAX_W": str(int(max_width)),
            "AGY_SX": str(int(sx)),
            "AGY_CW": str(int(crop_w)),
        })
        ps = (
            "Add-Type -AssemblyName System.Drawing; "
            "$src = [System.Drawing.Image]::FromFile($env:AGY_SRC_PATH); "
            "$specs = $env:AGY_SPECS_JSON | ConvertFrom-Json; "
            "$outDir = $env:AGY_OUT_DIR; "
            "$stem = $env:AGY_STEM; "
            "$maxW = [int]$env:AGY_MAX_W; "
            "$sx = [int]$env:AGY_SX; $cw = [int]$env:AGY_CW; "
            "foreach ($s in $specs) { "
            "  $tw = [Math]::Min($cw, $maxW); "
            "  $scale = $tw / [double]$cw; "
            "  $th = [Math]::Max(1, [int][Math]::Round($s.h * $scale)); "
            "  $bmp = New-Object System.Drawing.Bitmap($tw, $th); "
            "  $g = [System.Drawing.Graphics]::FromImage($bmp); "
            "  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; "
            "  $dstRect = New-Object System.Drawing.Rectangle(0, 0, $tw, $th); "
            "  $srcRect = New-Object System.Drawing.Rectangle($sx, [int]$s.y, $cw, [int]$s.h); "
            "  $g.DrawImage($src, $dstRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel); "
            "  $outPath = Join-Path $outDir ('{0}_part{1:D2}.png' -f $stem, [int]$s.idx); "
            "  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png); "
            "  $g.Dispose(); $bmp.Dispose(); "
            "} $src.Dispose();"
        )
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
            env=ps_env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            **_popen_kwargs(with_env=False),
        )
        if proc.returncode != 0:
            raise RuntimeError(f"PowerShell System.Drawing img-slice failed: {proc.stderr.strip()}")
        for idx, (y0, _ch) in enumerate(ranges, 1):
            dest = out_dir / f"{img_path.stem}_part{idx:02d}.png"
            pw, ph = probe_image_dims(dest)
            files.append({"part": idx, "path": str(dest).replace("\\", "/"), "y": y0, "width": pw, "height": ph})
    else:
        raise RuntimeError("需要 ffmpeg 才能切割圖片。")

    compact_info: dict[str, Any] = {
        "blankPagesDropped": [],
        "mergedOrphanTails": [],
        "savedImages": 0,
        "estTokensSaved": 0,
    }
    if compact_orphan and ffmpeg and len(files) >= 2:
        compact_info = _compact_image_sequence_v12(files, ffmpeg)

    return {
        "ok": True,
        "source": {"width": w, "height": h},
        "cropX": sx,
        "cropWidth": crop_w,
        "trimmed": (sx > 0 or crop_w < w),
        "smartCutApplied": smart_cut_applied,
        "tailAbsorbed": tail_absorbed,
        "blankPagesDropped": compact_info["blankPagesDropped"],
        "mergedOrphanTails": compact_info["mergedOrphanTails"],
        "estTokensSaved": compact_info["estTokensSaved"],
        "parts": len(files),
        "estTokensTotal": len(files) * TOK_PER_IMAGE_DEFAULT,
        "files": files,
    }


def resize_image(img_path: Path, out_path: Path, max_edge: int = 1280) -> dict[str, Any]:
    """Resize an oversized image cleanly so longest edge <= max_edge."""
    w, h = probe_image_dims(img_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg = find_ffmpeg_tool("ffmpeg", extra_roots=[img_path.parent, Path.cwd()])
    if ffmpeg:
        vf = f"scale='if(gte(iw,ih),min({max_edge},iw),-2)':'if(gte(iw,ih),-2,min({max_edge},ih))':flags=lanczos"
        cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-i", str(img_path), "-frames:v", "1", "-vf", vf, str(out_path)]
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=45, **_popen_kwargs())
        if proc.returncode != 0 or not out_path.is_file():
            raise RuntimeError(f"ffmpeg img-resize failed: {proc.stderr.strip()}")
    elif os.name == "nt":
        ps_env = _clean_media_env()
        ps_env.update({
            "AGY_SRC_PATH": str(img_path),
            "AGY_DST_PATH": str(out_path),
            "AGY_MAX_EDGE": str(int(max_edge)),
        })
        ps = (
            "Add-Type -AssemblyName System.Drawing; "
            "$src = [System.Drawing.Image]::FromFile($env:AGY_SRC_PATH); "
            "$maxE = [int]$env:AGY_MAX_EDGE; "
            "$ratio = [Math]::Min(1.0, $maxE / [double][Math]::Max($src.Width, $src.Height)); "
            "$tw = [Math]::Max(1, [int][Math]::Round($src.Width * $ratio)); "
            "$th = [Math]::Max(1, [int][Math]::Round($src.Height * $ratio)); "
            "$bmp = New-Object System.Drawing.Bitmap($tw, $th); "
            "$g = [System.Drawing.Graphics]::FromImage($bmp); "
            "$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; "
            "$g.DrawImage($src, 0, 0, $tw, $th); "
            "$bmp.Save($env:AGY_DST_PATH, [System.Drawing.Imaging.ImageFormat]::Png); "
            "$g.Dispose(); $bmp.Dispose(); $src.Dispose();"
        )
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
            env=ps_env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=45,
            **_popen_kwargs(with_env=False),
        )
        if proc.returncode != 0 or not out_path.is_file():
            raise RuntimeError(f"PowerShell System.Drawing img-resize failed: {proc.stderr.strip()}")
    else:
        raise RuntimeError("需要 ffmpeg 才能縮放圖片。")
    nw, nh = probe_image_dims(out_path)
    return {
        "ok": True,
        "path": str(out_path).replace("\\", "/"),
        "source": {"width": w, "height": h},
        "resized": {"width": nw, "height": nh},
        "size": out_path.stat().st_size,
        "estTokens": TOK_PER_IMAGE_DEFAULT,
    }


# ---------------------------------------------------------------------------
# Smart prose / novel / large text splitter + chapter TOC generator
# ---------------------------------------------------------------------------

_CHAPTER_RE = re.compile(
    r"^\s*(?:第[0-9零一二三四五六七八九十百千萬兩]+[章卷節回話部幕篇集]|Chapter\s+\d+|#{1,3}\s+\S).{0,60}$",
    re.IGNORECASE,
)


def split_large_text(txt_path: Path, out_dir: Path, chunk_chars: int = 25000) -> dict[str, Any]:
    """Split a massive text/novel file cleanly at line/chapter boundaries + build TOC."""
    raw = txt_path.read_bytes()
    text = ""
    enc = "utf-8"
    for cand in ("utf-8-sig", "utf-8", "cp950", "gb18030", "utf-16"):
        try:
            text = raw.decode(cand)
            enc = cand
            break
        except Exception:
            continue
    if not text:
        enc = "utf-8(lossy)"
        text = raw.decode("utf-8", errors="replace")

    lines = text.splitlines(keepends=True)
    toc: list[dict[str, Any]] = []
    for ln_no, ln in enumerate(lines, 1):
        s = ln.strip()
        if s and _CHAPTER_RE.match(s):
            toc.append({"line": ln_no, "title": s[:80]})

    out_dir.mkdir(parents=True, exist_ok=True)
    chunks: list[dict[str, Any]] = []
    buf: list[str] = []
    buf_chars = 0
    start_line = 1
    part = 1

    def _flush(end_line: int) -> None:
        nonlocal buf, buf_chars, start_line, part
        if not buf:
            return
        body = "".join(buf)
        dest = out_dir / f"{txt_path.stem}_chunk{part:03d}{txt_path.suffix or '.txt'}"
        dest.write_text(body, encoding="utf-8")
        chunks.append(
            {
                "part": part,
                "path": str(dest).replace("\\", "/"),
                "lines": f"{start_line}-{end_line}",
                "chars": len(body),
            }
        )
        part += 1
        buf = []
        buf_chars = 0
        start_line = end_line + 1

    for idx, ln in enumerate(lines, 1):
        # Prefer flushing right before a chapter heading once chunk is >= 60% full
        if buf and buf_chars >= int(chunk_chars * 0.6) and _CHAPTER_RE.match(ln.strip()):
            _flush(idx - 1)
        buf.append(ln)
        buf_chars += len(ln)
        if buf_chars >= chunk_chars:
            _flush(idx)
    _flush(len(lines))

    toc_path = out_dir / f"{txt_path.stem}_TOC.txt"
    toc_lines = [f"# TOC for {txt_path.name} ({len(lines)} lines, {len(text)} chars, {len(chunks)} chunks)"]
    for item in toc[:300]:
        toc_lines.append(f"L{item['line']}: {item['title']}")
    toc_path.write_text("\n".join(toc_lines) + "\n", encoding="utf-8")

    return {
        "ok": True,
        "encoding": enc,
        "totalLines": len(lines),
        "totalChars": len(text),
        "tocCount": len(toc),
        "tocPath": str(toc_path).replace("\\", "/"),
        "chunksCount": len(chunks),
        "chunks": chunks,
    }


def _build_cli() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description="AGY WebUI zero-dependency media & document prep toolkit")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_probe = sub.add_parser("probe", help="Probe file specs & AGY Default token estimate")
    p_probe.add_argument("file")

    p_vp = sub.add_parser("video-pack", help="Round-1 recon pack: timestamped overview.png + subtitles + audio (+ optional 0-quota Strata triage)")
    p_vp.add_argument("video")
    p_vp.add_argument("--out-dir", required=True)
    p_vp.add_argument("--cols", type=int, default=None, help="Grid columns (default: auto 4 for landscape, 6 for portrait)")
    p_vp.add_argument("--rows", type=int, default=None, help="Grid rows (default: auto 3 for landscape, 2 for portrait)")
    p_vp.add_argument("--tile-width", type=int, default=None, help="Tile width in px (default: auto <=1584px sheet alignment)")
    p_vp.add_argument("--no-audio", action="store_true")
    p_vp.add_argument("--triage", action="store_true", help="Call fresh 256K local Strata (0 cloud quota) for rapid visual+subtitle triage")
    p_vp.add_argument("--asr", action="store_true", help="Run optional local CPU ASR (sherpa-onnx) if no embedded subtitles exist")
    p_vp.add_argument("--asr-model", default="auto", help="ASR model: auto | firered2-aed | sensevoice | firered2-ctc")
    p_vp.add_argument("--asr-lang", default="", help="Optional language hint for ASR (e.g. zh, en, ja, ko, yue)")
    p_vp.add_argument("--txt2png", action="store_true", help="Also compress long transcript to 1584x1584 4-bit PNG (cloud Gemini 4 only)")
    p_vp.add_argument("--question", default="", help="Optional user focus question for Strata triage")
    p_vp.add_argument("--force-during-blackout", action="store_true")

    p_vt = sub.add_parser("video-triage", help="Run 0-quota fresh 256K local Strata triage on a video-pack dir or overview PNG")
    p_vt.add_argument("target", help="Path to video-pack directory or overview PNG")
    p_vt.add_argument("--question", default="")
    p_vt.add_argument("--effort", default="off", choices=["off", "low", "medium"])
    p_vt.add_argument("--wait-sec", type=float, default=6.0)
    p_vt.add_argument("--force-during-blackout", action="store_true")

    p_vs = sub.add_parser("video-sheet", help="Create timestamped keyframe contact-sheet PNG(s) (uniform or scene dedup)")
    p_vs.add_argument("video")
    p_vs.add_argument("--out", required=True)
    p_vs.add_argument("--cols", type=int, default=None, help="Grid columns (default: auto 4 for landscape, 6 for portrait)")
    p_vs.add_argument("--rows", type=int, default=None, help="Grid rows (default: auto 3 for landscape, 2 for portrait)")
    p_vs.add_argument("--tile-width", type=int, default=None, help="Tile width in px (default: auto <=1584px sheet alignment)")
    p_vs.add_argument("--mode", default="uniform", choices=["uniform", "scene"])
    p_vs.add_argument("--start", default="0")
    p_vs.add_argument("--end", default=None)
    p_vs.add_argument("--threshold", type=float, default=6.0, help="Scene-cut threshold (0-100) for --mode scene")
    p_vs.add_argument("--min-gap", type=float, default=1.5, help="Min seconds between scene cuts")
    p_vs.add_argument("--max-sheets", type=int, default=2)
    p_vs.add_argument("--no-stamp", action="store_true", help="Disable timestamp overlay on tiles")

    p_vb = sub.add_parser("video-burst", help="High-frequency action-strip PNG (sub-second timestamps, 1,120 tok total)")
    p_vb.add_argument("video")
    p_vb.add_argument("--start", required=True, help="Start time in sec or MM:SS")
    p_vb.add_argument("--duration", type=float, default=4.0, help="Burst window seconds (e.g. 2-10s)")
    p_vb.add_argument("--out", required=True)
    p_vb.add_argument("--cols", type=int, default=4)
    p_vb.add_argument("--rows", type=int, default=3)
    p_vb.add_argument("--tile-width", type=int, default=480)

    p_vf = sub.add_parser("video-frame", help="Extract crisp PNG frame(s) with optional 1:1 --crop zoom (1,120 tok clarity)")
    p_vf.add_argument("video")
    p_vf.add_argument("--at", required=True, help="Single or comma-separated timestamps, e.g. 12.5 or 00:15,01:20")
    p_vf.add_argument("--out", default=None)
    p_vf.add_argument("--out-dir", default=None)
    p_vf.add_argument("--max-width", type=int, default=1920)
    p_vf.add_argument("--crop", default=None, help="Preset (tl/tr/bl/br/center/top/bottom/left/right) or normalized x,y,w,h")

    p_vc = sub.add_parser("video-clip", help="Cut & downscale lightweight MP4 segment")
    p_vc.add_argument("video")
    p_vc.add_argument("--start", default="0")
    p_vc.add_argument("--duration", type=float, required=True)
    p_vc.add_argument("--out", required=True)
    p_vc.add_argument("--width", type=int, default=720)
    p_vc.add_argument("--fps", type=float, default=1.0)
    p_vc.add_argument("--no-audio", action="store_true")

    p_va = sub.add_parser("video-audio", help="Extract lightweight mono audio track")
    p_va.add_argument("video")
    p_va.add_argument("--out", required=True)

    p_vsub = sub.add_parser("video-subs", help="Extract embedded soft text subtitle track to UTF-8 SRT")
    p_vsub.add_argument("video")
    p_vsub.add_argument("--out", required=True)
    p_vsub.add_argument("--stream", type=int, default=None, help="Optional subtitle stream ordinal (0-based)")

    p_is = sub.add_parser("img-slice", help="Slice ultra-tall/oversized image into AGY-optimal PNG tiles (VisualPack V1.2.1)")
    p_is.add_argument("image")
    p_is.add_argument("--out-dir", required=True)
    p_is.add_argument("--max-height", type=int, default=2200)
    p_is.add_argument("--max-width", type=int, default=2048)
    p_is.add_argument("--overlap", type=int, default=120)
    p_is.add_argument("--no-trim", action="store_true", help="Disable horizontal blank-margin auto-trim")
    p_is.add_argument("--no-smart-cut", action="store_true", help="Disable low-energy anti-text-slice cut search")
    p_is.add_argument("--no-absorb-tail", action="store_true", help="Disable short bottom tail absorption")
    p_is.add_argument("--no-orphan-compact", action="store_true", help="Disable V1.2.1 blank-page drop & orphan tail stitching")

    p_ir = sub.add_parser("img-resize", help="Downscale oversized image cleanly")
    p_ir.add_argument("image")
    p_ir.add_argument("--out", required=True)
    p_ir.add_argument("--max-edge", type=int, default=1280)

    p_pe = sub.add_parser("pdf-extract", help="Extract full-res images from image-only PDFs (JPEG & 4-bit PNG4, V1.2.1 orphan compact)")
    p_pe.add_argument("pdf")
    p_pe.add_argument("--out-dir", required=True)
    p_pe.add_argument("--pages", default=None, help="e.g. '1-5' or '1,3,5'")
    p_pe.add_argument("--no-orphan-compact", action="store_true", help="Disable V1.2.1 blank-page drop & orphan tail stitching")

    p_ts = sub.add_parser("text-split", help="Split massive text/novel file on chapter/line boundaries")
    p_ts.add_argument("file")
    p_ts.add_argument("--out-dir", required=True)
    p_ts.add_argument("--chunk-chars", type=int, default=25000)

    p_as = sub.add_parser("asr-status", help="Inspect optional local CPU sherpa-onnx ASR & model status")
    p_as.add_argument("--models-dir", default=None)

    p_aset = sub.add_parser("asr-setup", help="Download Silero-VAD and local CPU ASR model(s)")
    p_aset.add_argument("--model", action="append", dest="models", default=None, help="Model ID (repeatable): firered2-aed | sensevoice | firered2-ctc")
    p_aset.add_argument("--models-dir", default=None)
    p_aset.add_argument("--force", action="store_true")

    p_vasr = sub.add_parser("video-asr", help="Local CPU ASR (Silero-VAD + FireRedASR2-AED / SenseVoice) -> compact [MM:SS] transcript")
    p_vasr.add_argument("media", help="Path to video or audio file")
    p_vasr.add_argument("--out", default=None, help="Output compact transcript .txt path")
    p_vasr.add_argument("--out-dir", default=None, help="Output directory (used if --out omitted)")
    p_vasr.add_argument("--model", default="auto", help="auto | firered2-aed | sensevoice | firered2-ctc")
    p_vasr.add_argument("--lang", default="", help="Optional language hint: zh | en | ja | ko | yue")
    p_vasr.add_argument("--threads", type=int, default=None, help="CPU threads (default auto)")
    p_vasr.add_argument("--mode", default="compact", choices=["compact", "ultra", "verbatim"])
    p_vasr.add_argument("--window-sec", type=float, default=15.0)
    p_vasr.add_argument("--models-dir", default=None)
    p_vasr.add_argument("--txt2png", action="store_true", help="Also render 1584 4-bit PNG if above token breakeven (cloud Gemini 4 only)")
    p_vasr.add_argument("--no-json", action="store_true", help="Skip writing raw segments .json")

    p_vocr = sub.add_parser("video-ocr", help="Local CPU RapidOCR PP-OCRv6 (dHash=12 + 2-tier condenser) -> compact ocr_glossary.txt")
    p_vocr.add_argument("media", help="Path to video file")
    p_vocr.add_argument("--out", default=None, help="Output OCR glossary .txt path")
    p_vocr.add_argument("--out-dir", default=None, help="Output directory (used if --out omitted)")
    p_vocr.add_argument("--mode", default="fast", choices=["fast", "balanced", "none"])
    p_vocr.add_argument("--duration", type=float, default=0.0, help="Optional known duration in seconds")
    p_vocr.add_argument("--threads", type=int, default=2, help="CPU threads (default 2)")

    p_sc = sub.add_parser("subs-compact", help="Compact .srt/.vtt/.lrc/.json into dense [MM:SS] transcript")
    p_sc.add_argument("file")
    p_sc.add_argument("--out", default=None)
    p_sc.add_argument("--mode", default="compact", choices=["compact", "ultra", "verbatim"])
    p_sc.add_argument("--window-sec", type=float, default=15.0)
    p_sc.add_argument("--max-line-chars", type=int, default=180)
    p_sc.add_argument("--txt2png", action="store_true", help="Also render 1584 4-bit PNG if above token breakeven")

    p_t2p = sub.add_parser("txt2png", help="Pure-local non-CDP 1584x1584 4-bit grayscale PNG visual compressor (cloud Gemini 4 only)")
    p_t2p.add_argument("file", help="Path to .txt/.md/.log/code/transcript file")
    p_t2p.add_argument("--out-dir", required=True)
    p_t2p.add_argument("--prefix", default=None)
    p_t2p.add_argument("--profile", default="auto", choices=["auto", "transcript", "cjk_prose", "latin_prose", "structured_doc", "code"])
    p_t2p.add_argument("--cols", type=int, default=None)
    p_t2p.add_argument("--font-size", type=int, default=None)
    p_t2p.add_argument("--line-height", type=float, default=None)
    p_t2p.add_argument("--merge-para", action="store_true", default=None)
    p_t2p.add_argument("--no-elastic-tail", action="store_true", help="Disable V1.2.1 elastic line-height tail page absorption")
    p_t2p.add_argument("--breakeven", type=int, default=3000, help="Skip PNG when text tokens <= breakeven unless --force")
    p_t2p.add_argument("--force", action="store_true", help="Force render even below token breakeven")
    p_t2p.add_argument("--backend", default="auto", choices=["auto", "gdi", "pillow"])

    p_gc = sub.add_parser("blob-gc", help="Safe orphan GC for uploads/_blobs/ (dry-run by default; 7-day grace window)")
    p_gc.add_argument("--data-dir", default=None, help="Path to agy_webui/data (default: auto)")
    p_gc.add_argument("--brain-dir", default=None, help="Path to brain transcripts dir (default: auto)")
    p_gc.add_argument("--min-age-days", type=float, default=7.0, help="Keep blobs newer than N days (default: 7)")
    p_gc.add_argument("--apply", action="store_true", help="Actually delete eligible orphan blobs")

    return ap


def main(argv: list[str] | None = None) -> int:
    ap = _build_cli()
    args = ap.parse_args(argv)
    try:
        if args.cmd == "probe":
            res = probe_file(Path(args.file), extra_roots=[Path.cwd()])
        elif args.cmd == "video-pack":
            res = make_video_pack(
                Path(args.video),
                Path(args.out_dir),
                cols=args.cols,
                rows=args.rows,
                tile_width=args.tile_width,
                extract_audio=not args.no_audio,
                run_triage=args.triage,
                question=args.question,
                force_during_blackout=args.force_during_blackout,
                run_asr=args.asr,
                asr_model=args.asr_model,
                asr_lang=args.asr_lang,
                run_txt2png=args.txt2png,
            )
        elif args.cmd == "video-triage":
            res = triage_video_with_strata(
                Path(args.target),
                question=args.question,
                effort=args.effort,
                wait_sec=args.wait_sec,
                force_during_blackout=args.force_during_blackout,
            )
        elif args.cmd == "video-sheet":
            res = make_video_sheet(
                Path(args.video),
                Path(args.out),
                cols=args.cols,
                rows=args.rows,
                tile_width=args.tile_width,
                mode=args.mode,
                start_sec=_parse_timestamp(args.start),
                end_sec=_parse_timestamp(args.end) if args.end is not None else None,
                threshold=args.threshold,
                min_gap=args.min_gap,
                max_sheets=args.max_sheets,
                stamp_timestamps=not args.no_stamp,
            )
        elif args.cmd == "video-burst":
            res = make_video_burst(
                Path(args.video),
                _parse_timestamp(args.start),
                args.duration,
                Path(args.out),
                cols=args.cols,
                rows=args.rows,
                tile_width=args.tile_width,
            )
        elif args.cmd == "video-frame":
            res = grab_video_frame(
                Path(args.video),
                args.at,
                out_path=Path(args.out) if args.out else None,
                max_width=args.max_width,
                crop=args.crop,
                out_dir=Path(args.out_dir) if args.out_dir else None,
            )
        elif args.cmd == "video-clip":
            res = cut_video_clip(
                Path(args.video),
                _parse_timestamp(args.start),
                args.duration,
                Path(args.out),
                width=args.width,
                fps=args.fps,
                keep_audio=not args.no_audio,
            )
        elif args.cmd == "video-audio":
            res = extract_video_audio(Path(args.video), Path(args.out))
        elif args.cmd == "video-subs":
            res = extract_video_subtitles(Path(args.video), Path(args.out), stream_index=args.stream)
        elif args.cmd == "img-slice":
            res = slice_image(
                Path(args.image),
                Path(args.out_dir),
                max_height=args.max_height,
                max_width=args.max_width,
                overlap=args.overlap,
                auto_trim=not args.no_trim,
                smart_cut=not args.no_smart_cut,
                absorb_tail=not args.no_absorb_tail,
                compact_orphan=not args.no_orphan_compact,
            )
        elif args.cmd == "img-resize":
            res = resize_image(Path(args.image), Path(args.out), max_edge=args.max_edge)
        elif args.cmd == "pdf-extract":
            res = extract_pdf_images(
                Path(args.pdf),
                Path(args.out_dir),
                pages_spec=args.pages,
                compact_orphan=not args.no_orphan_compact,
            )
        elif args.cmd == "text-split":
            res = split_large_text(Path(args.file), Path(args.out_dir), chunk_chars=args.chunk_chars)
        elif args.cmd == "asr-status":
            import media_asr
            res = media_asr.get_asr_status(models_dir=args.models_dir)
        elif args.cmd == "asr-setup":
            import media_asr
            res = media_asr.setup_asr_models(model_ids=args.models, models_dir=args.models_dir, force=args.force)
        elif args.cmd == "video-asr":
            import media_asr
            ffmpeg = _require_ffmpeg([Path(args.media).parent, Path.cwd()])
            res = media_asr.transcribe_media(
                Path(args.media),
                ffmpeg,
                out_dir=Path(args.out_dir) if args.out_dir else None,
                out_txt=Path(args.out) if args.out else None,
                model=args.model,
                language=args.lang,
                threads=args.threads,
                compact_mode=args.mode,
                window_sec=args.window_sec,
                models_dir=args.models_dir,
                save_json=not args.no_json,
            )
            if args.txt2png and res.get("ok") and res.get("transcriptPath"):
                import media_txt2png
                tpath = Path(res["transcriptPath"])
                res["txt2png"] = media_txt2png.render_file_to_png1584(
                    tpath,
                    tpath.parent / f"{tpath.stem}_png1584",
                    prefix=Path(args.media).stem[:32] or "transcript",
                )
        elif args.cmd == "video-ocr":
            import media_ocr
            ffmpeg = _require_ffmpeg([Path(args.media).parent, Path.cwd()])
            dur = float(args.duration or 0.0)
            if dur <= 0:
                try:
                    info = probe_file(Path(args.media), extra_roots=[Path(args.media).parent, Path.cwd()])
                    dur = float(info.get("durationSec") or 0.0)
                except Exception:
                    dur = 0.0
            res = media_ocr.extract_video_ocr(
                Path(args.media),
                ffmpeg,
                out_dir=Path(args.out_dir) if args.out_dir else None,
                out_txt=Path(args.out) if args.out else None,
                mode=args.mode,
                duration=dur,
                threads=args.threads,
            )
        elif args.cmd == "subs-compact":
            import media_asr
            res = media_asr.compact_subtitle_file(
                Path(args.file),
                Path(args.out) if args.out else None,
                mode=args.mode,
                window_sec=args.window_sec,
                max_line_chars=args.max_line_chars,
            )
            if args.txt2png and res.get("ok") and res.get("path"):
                import media_txt2png
                cpath = Path(res["path"])
                res["txt2png"] = media_txt2png.render_file_to_png1584(
                    cpath,
                    cpath.parent / f"{cpath.stem}_png1584",
                    prefix=Path(args.file).stem[:32] or "subs",
                )
        elif args.cmd == "txt2png":
            import media_txt2png
            res = media_txt2png.render_file_to_png1584(
                Path(args.file),
                Path(args.out_dir),
                prefix=args.prefix,
                profile=args.profile,
                cols=args.cols,
                font_size=args.font_size,
                line_height=args.line_height,
                merge_para=args.merge_para,
                elastic_tail=not args.no_elastic_tail,
                breakeven_tokens=args.breakeven,
                force=args.force,
                backend=args.backend,
            )
        elif args.cmd == "blob-gc":
            import blob_gc
            res = blob_gc.run_blob_gc(
                data_dir=Path(args.data_dir) if args.data_dir else None,
                brain_dir=Path(args.brain_dir) if args.brain_dir else None,
                min_age_days=args.min_age_days,
                apply=args.apply,
            )
        else:
            raise ValueError(f"Unknown cmd: {args.cmd}")
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
