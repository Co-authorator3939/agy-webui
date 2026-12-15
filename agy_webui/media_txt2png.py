#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pure-Local Non-CDP `txt2png` 1584x1584 4-bit Grayscale Visual Compressor.

Zero Chrome / zero CDP / zero third-party deps on Windows (native GDI32 via ctypes;
optional Pillow single-channel 'L' fallback on Linux/macOS).

Physical parameters faithfully aligned with `txt2png.html`:
- Canvas: BASE_W = 1584 (33 * 48), MAX_H = 1584, GRID = 48
- Layout: PAD = 10, COL_GAP = 12, HEADER_H = 18 (aligned with VisualPack V1.2.1)
- Color: pure white #FFFFFF background, pure black #000000 text, grayscale AA only
  (strictly NO ClearType RGB subpixel fringing)
- Encoding: 4-bit Grayscale PNG (bit_depth=4, color_type=0) with PNG Sub Filter (type 1)
  + zlib level 6 (~100-180 KB per 1584x1584 dense CJK page)
- Dynamic Token Breakeven Gate: skips rendering when raw text tokens <= breakeven
  threshold (default 3,000 tok) unless `force=True`, avoiding the 1,120-tok image floor
  when compression ROI (< 2.5x) does not beat native text fidelity.
- Capability Boundary: compressed PNGs are ONLY for frontier cloud models (Gemini 4);
  local Strata MUST always receive raw text.
"""

from __future__ import annotations

import ctypes
import html
import math
import os
import re
import struct
import time
import zlib
if os.name == "nt":
    from ctypes import wintypes
else:
    wintypes = None  # type: ignore[assignment]
from pathlib import Path
from typing import Any

GRID = 48
BASE_W = 1584  # 33 * 48
MAX_H = 1584
PAD = 10
COL_GAP = 12
HEADER_H = 18
TOK_PER_IMAGE = 1120
DEFAULT_BREAKEVEN_TOKENS = 3000

_CJK_RE = re.compile(r"[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]")
_FULLWIDTH_RE = re.compile(r"[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\uFF00-\uFFEF]")
_CODE_LINE_RE = re.compile(
    r"^(\{|\[|\"[\w-]+\"\s*:|import\s|from\s|def\s|class\s|function\s|const\s|let\s|var\s|return\b|if\s*\(|for\s*\(|SELECT\s|</?[a-zA-Z]|\[?\d{4}[-/]\d{2}[-/]\d{2}|\[?\d{2}:\d{2}:\d{2})"
)
_MD_LINE_RE = re.compile(r"^([-*+]|\d+[.)]|#{1,6}\s|>\s|\|.*\|)")
_TRANSCRIPT_LINE_RE = re.compile(r"^\[\d{1,2}:\d{2}(?::\d{2})?\]\s*")
_WORD_CHAR_RE = re.compile(r"[A-Za-z0-9_.\-]")

# Precomputed 4-bit grayscale LUT matching txt2png.html:
# q = 15 if l >= 244 else (0 if l <= 12 else ((l + 8) >> 4))
_LUT_HI = bytes(
    (15 if l >= 244 else (0 if l <= 12 else min(15, (l + 8) >> 4))) << 4
    for l in range(256)
)
_LUT_LO = bytes(
    (15 if l >= 244 else (0 if l <= 12 else min(15, (l + 8) >> 4)))
    for l in range(256)
)


def estimate_text_tokens(text: str) -> int:
    if not text:
        return 0
    cjk = len(_CJK_RE.findall(text))
    return int(round(cjk * 1.35 + (len(text) - cjk) * 0.32))


def decode_html_entities(text: str) -> str:
    return html.unescape(text)


def analyze_content(raw: str, profile_override: str = "auto") -> dict[str, Any]:
    """Analyze text and pick optimal column/font/merge settings matching txt2png.html."""
    lines = raw.replace("\r\n", "\n").split("\n")
    non_empty = [ln for ln in lines if ln.strip()]
    sample = non_empty[:400]
    sample_text = "\n".join(sample)

    no_space = re.sub(r"\s+", "", sample_text)
    cjk_count = len(_CJK_RE.findall(no_space))
    cjk_ratio = (cjk_count / len(no_space)) if no_space else 0.0

    indent_lens: set[int] = set()
    has_tabs = False
    code_hits = 0
    md_hits = 0
    transcript_hits = 0
    short_hits = 0
    widths: list[int] = []

    for ln in sample:
        m = re.match(r"^([\t \u3000]+)", ln)
        if m:
            if "\t" in m.group(1):
                has_tabs = True
            indent_lens.add(len(m.group(1)))
        t = ln.strip()
        if _TRANSCRIPT_LINE_RE.match(t):
            transcript_hits += 1
        if (
            _CODE_LINE_RE.match(t)
            or re.search(r"[;{}]$", t)
            or re.search(r"=>|===|!==|\(\)\s*\{", t)
        ):
            code_hits += 1
        if _MD_LINE_RE.match(t):
            md_hits += 1
        vw = len(_FULLWIDTH_RE.sub("xx", t))
        widths.append(vw)
        if vw <= 36:
            short_hits += 1

    widths.sort()
    n = max(1, len(sample))
    p85_width = widths[int(len(widths) * 0.85)] if widths else 40
    short_ratio = short_hits / n

    prof = (profile_override or "auto").strip().lower()
    if prof == "auto":
        if transcript_hits / n >= 0.30:
            prof = "transcript"
        elif code_hits / n > 0.14 or has_tabs or (len(indent_lens) >= 2 and cjk_ratio < 0.45):
            prof = "code"
        elif md_hits / n > 0.16:
            prof = "structured_doc"
        elif cjk_ratio >= 0.32:
            prof = "cjk_prose"
        else:
            prof = "latin_prose"

    if prof == "transcript":
        is_cjk = cjk_ratio >= 0.20
        return {
            "profile": "transcript",
            "label": "逐字稿 / 字幕時間軸（緊湊排布）",
            "cols": 3 if is_cjk else 2,
            "fontSize": 16 if is_cjk else 13,
            "lineHeight": 1.12 if is_cjk else 1.15,
            "paraGap": 2,
            "stripIndent": True,
            "compactBlank": True,
            "cleanHtml": True,
            "mergePara": False,
            "isCode": False,
            "fontRole": "cjk" if is_cjk else "latin",
            "cjkRatio": round(cjk_ratio, 3),
        }
    if prof == "code":
        return {
            "profile": "code",
            "label": "程式碼 / 結構資料",
            "cols": 1 if p85_width > 96 else 2,
            "p85Width": p85_width,
            "fontSize": 14 if cjk_ratio > 0.15 else 13,
            "lineHeight": 1.15,
            "paraGap": 0,
            "stripIndent": False,
            "compactBlank": True,
            "cleanHtml": False,
            "mergePara": False,
            "isCode": True,
            "fontRole": "mono",
            "cjkRatio": round(cjk_ratio, 3),
        }
    if prof == "structured_doc":
        is_cjk = cjk_ratio >= 0.30
        return {
            "profile": "structured_doc",
            "label": "條列筆記 / Markdown",
            "cols": 3 if is_cjk else 2,
            "fontSize": 16 if is_cjk else 13,
            "lineHeight": 1.14,
            "paraGap": 3,
            "stripIndent": False,
            "compactBlank": True,
            "cleanHtml": True,
            "mergePara": False,
            "isCode": False,
            "fontRole": "cjk" if is_cjk else "latin",
            "cjkRatio": round(cjk_ratio, 3),
        }
    if prof == "cjk_prose":
        col_w = (BASE_W - PAD * 2 - COL_GAP * 2) / 3.0
        chars_per_line = max(12, int(col_w // 16))
        one_page_lines = int((MAX_H - PAD * 2 - HEADER_H) // round(16 * 1.12)) * 3
        clean_est_chars = sum(len(ln.strip()) for ln in non_empty)
        est_no = sum(max(1, math.ceil(len(ln.strip()) / chars_per_line)) for ln in non_empty)
        est_yes = math.ceil((clean_est_chars + len(non_empty) * 3) / chars_per_line)
        should_merge = (
            (short_ratio > 0.32 and math.ceil(est_yes / max(1, one_page_lines)) < math.ceil(est_no / max(1, one_page_lines)))
            or (short_ratio > 0.45 and len(raw) > 4000)
        )
        return {
            "profile": "cjk_prose",
            "label": "中文短對話（自動 ¶ 合併）" if should_merge else "中文文章 / 散文",
            "cols": 3,
            "fontSize": 16,
            "lineHeight": 1.12,
            "paraGap": 3,
            "stripIndent": len(indent_lens) <= 1,
            "compactBlank": True,
            "cleanHtml": True,
            "mergePara": should_merge,
            "isCode": False,
            "fontRole": "cjk",
            "cjkRatio": round(cjk_ratio, 3),
        }
    return {
        "profile": "latin_prose",
        "label": "英文 / 拉丁長文",
        "cols": 2,
        "fontSize": 13,
        "lineHeight": 1.15,
        "paraGap": 4,
        "stripIndent": len(indent_lens) <= 1,
        "compactBlank": True,
        "cleanHtml": True,
        "mergePara": False,
        "isCode": False,
        "fontRole": "latin",
        "cjkRatio": round(cjk_ratio, 3),
    }


def _fast_wrap_line(measure_fn, text: str, max_width: int, is_code: bool) -> list[str]:
    """Bounded binary-search line wrapper (matches txt2png.html fastWrapLine)."""
    if not text:
        return [""]
    max_chunk = max(120, math.ceil(max_width / 3))
    if len(text) <= max_chunk and measure_fn(text) <= max_width:
        return [text]

    out: list[str] = []
    pos = 0
    n = len(text)
    while pos < n:
        rest = text[pos : pos + max_chunk]
        if pos + max_chunk >= n and measure_fn(rest) <= max_width:
            out.append(rest)
            break
        lo, hi, best = 1, len(rest), 1
        while lo <= hi:
            mid = (lo + hi) >> 1
            if measure_fn(rest[:mid]) <= max_width:
                best = mid
                lo = mid + 1
            else:
                hi = mid - 1
        if not is_code and best < len(rest) and rest[best].isascii() and rest[best].isalnum():
            back = best
            limit = max(1, best - 18)
            while back > limit and _WORD_CHAR_RE.match(rest[back - 1]):
                back -= 1
            if back > limit:
                best = back
        best = max(1, best)
        out.append(rest[:best])
        pos += best
    return out


def _paginate_blocks(
    blocks: list[dict[str, Any]],
    cols: int,
    font_size: int,
    line_h: float,
    para_gap: int,
    merge_para: bool,
    elastic_tail: bool = True,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Multi-column paginator with V1.1 elastic tail absorption and 48px-grid tail height snapping."""
    y_start = PAD + HEADER_H

    def _build_flat(lh: float, pg: int) -> list[dict[str, Any]]:
        flat: list[dict[str, Any]] = []
        for blk in blocks:
            if blk["blank"]:
                flat.append({"blank": True, "h": lh * 0.55})
            else:
                lns = blk["lines"]
                last_j = len(lns) - 1
                for j, txt in enumerate(lns):
                    flat.append(
                        {
                            "blank": False,
                            "text": txt,
                            "cont": bool(blk["isCode"] and j > 0),
                            "gap": pg if (j == last_j and not merge_para) else 0,
                        }
                    )
        return flat

    def _pack_from(
        flat: list[dict[str, Any]],
        start_idx: int,
        height: int,
        lh: float,
        stop_one: bool,
    ) -> list[dict[str, Any]] | None:
        y_max = height - PAD
        pages: list[dict[str, Any]] = []
        cur: list[dict[str, Any]] = []
        col = 0
        y = float(y_start)
        page_start = start_idx
        for i in range(start_idx, len(flat)):
            it = flat[i]
            if it["blank"]:
                y += it["h"]
                if y + font_size > y_max:
                    col += 1
                    y = float(y_start)
                    if col >= cols:
                        if stop_one:
                            return None
                        pages.append({"H": height, "items": cur, "startIdx": page_start})
                        cur = []
                        col = 0
                        page_start = i + 1
                continue
            if y + font_size > y_max:
                col += 1
                y = float(y_start)
                if col >= cols:
                    if stop_one:
                        return None
                    pages.append({"H": height, "items": cur, "startIdx": page_start})
                    cur = []
                    col = 0
                    page_start = i
            cur.append({"col": col, "y": y, "text": it["text"], "cont": it["cont"]})
            y += lh + it["gap"]
        if cur:
            pages.append({"H": height, "items": cur, "startIdx": page_start})
        return pages

    base_lh = float(line_h)
    used_lh = base_lh
    used_gap = int(para_gap)
    flat = _build_flat(used_lh, used_gap)
    full_pages = _pack_from(flat, 0, MAX_H, used_lh, False) or []
    elastic_saved = 0
    elastic_note = ""

    # VisualPack V1.2.1 dynamic elastic line-height tail absorption (never shrinks fontSize; floor = 1.04x)
    if elastic_tail and len(full_pages) >= 2:
        orig_pages = len(full_pages)
        target_n = orig_pages - 1
        avg_items = sum(len(p["items"]) for p in full_pages[:-1]) / float(max(1, target_n))
        last_ratio = len(full_pages[-1]["items"]) / max(1.0, avg_items)
        tail_threshold = (
            min(0.36, 0.30 + (orig_pages - 6) * 0.01)
            if orig_pages >= 6
            else (0.28 if orig_pages >= 4 else 0.22)
        )
        if last_ratio < tail_threshold:
            min_line_h = font_size * 1.04
            gap_tries: list[int] = []
            for g in (para_gap, max(0, para_gap - 1), 0):
                if g not in gap_tries:
                    gap_tries.append(g)
            steps = max(0, int(math.floor((base_lh - min_line_h) / 0.05 + 1e-6)))
            solved = False
            for g_try in gap_tries:
                for step_i in range(steps + 1):
                    lh_try = max(min_line_h, base_lh - step_i * 0.05)
                    f_try = _build_flat(lh_try, g_try)
                    p_try = _pack_from(f_try, 0, MAX_H, lh_try, False) or []
                    if len(p_try) < orig_pages:
                        elastic_saved = orig_pages - len(p_try)
                        full_pages = p_try
                        flat = f_try
                        used_lh = lh_try
                        used_gap = g_try
                        elastic_note = (
                            f"彈性收編：{orig_pages} 頁 -> {len(p_try)} 頁"
                            f"（尾頁 {last_ratio * 100:.0f}% < 門檻 {tail_threshold * 100:.0f}%，"
                            f"行距 {base_lh:.2f}->{lh_try:.2f}px，省 ~{elastic_saved * TOK_PER_IMAGE:,} tokens）"
                        )
                        solved = True
                        break
                if solved:
                    break

    if not full_pages:
        return [], {
            "usedLineHeightPx": round(used_lh, 2),
            "usedParaGap": used_gap,
            "elasticSavedPages": 0,
            "elasticNote": "",
        }
    last_start = full_pages[-1]["startIdx"]
    result = full_pages[:-1]
    best_page = full_pages[-1]
    for h_try in range(GRID * 5, MAX_H + 1, GRID):
        res = _pack_from(flat, last_start, h_try, used_lh, True)
        if res is not None and len(res) == 1:
            best_page = res[0]
            break
    result.append(best_page)
    return result, {
        "usedLineHeightPx": round(used_lh, 2),
        "usedParaGap": used_gap,
        "elasticSavedPages": elastic_saved,
        "elasticNote": elastic_note,
    }


# ---------------------------------------------------------------------------
# Fast 4-bit Grayscale PNG Encoder (Sub Filter + zlib)
# ---------------------------------------------------------------------------

def _png_chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def encode_gray8_to_png4(width: int, height: int, gray_bytes: bytes | bytearray) -> bytes:
    """Pack 8-bit grayscale buffer into a 4-bit Grayscale PNG with Sub filter (fast C-level ops)."""
    # Even pixels -> high nibble, odd pixels -> low nibble (pad odd width with 0xFF white)
    even = gray_bytes[0::2].translate(_LUT_HI)
    odd = gray_bytes[1::2].translate(_LUT_LO)
    row_bytes = (width + 1) >> 1

    if width % 2 == 0:
        # Combine nibbles row by row via int bitwise OR (C-speed big-int OR!)
        packed = (int.from_bytes(even, "big") | int.from_bytes(odd, "big")).to_bytes(len(even), "big")
    else:
        # Handle odd width cleanly per row
        rows_out = bytearray()
        for y in range(height):
            row = gray_bytes[y * width : (y + 1) * width]
            r_even = row[0::2].translate(_LUT_HI)
            r_odd = (row[1::2] + b"\xff").translate(_LUT_LO)
            rows_out.extend(
                (int.from_bytes(r_even, "big") | int.from_bytes(r_odd, "big")).to_bytes(row_bytes, "big")
            )
        packed = bytes(rows_out)

    # PNG Sub filter (filter byte = 1) per row using C-level slicing + modular subtraction
    # Actually: for 4-bit text pages (long runs of 0xFF white), Sub filter gives huge savings.
    # Let's compute filter type 1 per row quickly via bytearray.
    out = bytearray(height * (1 + row_bytes))
    stride = 1 + row_bytes
    for y in range(height):
        src_off = y * row_bytes
        dst_off = y * stride
        row = packed[src_off : src_off + row_bytes]
        out[dst_off] = 1  # Sub filter
        # Fast diff: byte 0 = row[0], byte i = (row[i] - row[i-1]) & 0xFF
        # Using zip over memoryviews is fast; even faster with integer arithmetic? No, borrow propagates!
        # Since white-background runs are mostly 0xFF -> 0xFF (diff 0), check if row is all 0xFF!
        if row == b"\xff" * row_bytes:
            out[dst_off + 1] = 0xFF
            # remaining bytes in out are already 0!
            continue
        out[dst_off + 1] = row[0]
        # Vectorized-ish in CPython via map/bytes
        out[dst_off + 2 : dst_off + 1 + row_bytes] = bytes(
            (a - b) & 0xFF for a, b in zip(row[1:], row[:-1])
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 4, 0, 0, 0, 0)
    idat = zlib.compress(bytes(out), level=6)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )


# ---------------------------------------------------------------------------
# Backend 1: Zero-Dependency Windows Native GDI32 Renderer (ctypes)
# ---------------------------------------------------------------------------

if os.name == "nt" and wintypes is not None:
    class _BITMAPINFOHEADER(ctypes.Structure):
        _fields_ = [
            ("biSize", wintypes.DWORD),
            ("biWidth", wintypes.LONG),
            ("biHeight", wintypes.LONG),
            ("biPlanes", wintypes.WORD),
            ("biBitCount", wintypes.WORD),
            ("biCompression", wintypes.DWORD),
            ("biSizeImage", wintypes.DWORD),
            ("biXPelsPerMeter", wintypes.LONG),
            ("biYPelsPerMeter", wintypes.LONG),
            ("biClrUsed", wintypes.DWORD),
            ("biClrImportant", wintypes.DWORD),
        ]


    class _BITMAPINFO(ctypes.Structure):
        _fields_ = [
            ("bmiHeader", _BITMAPINFOHEADER),
            ("bmiColors", wintypes.DWORD * 3),
        ]


    class _SIZE(ctypes.Structure):
        _fields_ = [("cx", wintypes.LONG), ("cy", wintypes.LONG)]
else:
    _BITMAPINFOHEADER = None  # type: ignore[assignment,misc]
    _BITMAPINFO = None  # type: ignore[assignment,misc]
    _SIZE = None  # type: ignore[assignment,misc]


class _WinGdiRenderer:
    """Zero-dependency Windows GDI32 grayscale text renderer (NO ClearType RGB fringing)."""

    def __init__(self) -> None:
        if os.name != "nt" or wintypes is None:
            raise RuntimeError("Windows GDI32 renderer is only available on Windows")
        self.gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)

        self.gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
        self.gdi32.CreateCompatibleDC.restype = wintypes.HDC
        self.gdi32.DeleteDC.argtypes = [wintypes.HDC]
        self.gdi32.DeleteDC.restype = wintypes.BOOL
        self.gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
        self.gdi32.DeleteObject.restype = wintypes.BOOL
        self.gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
        self.gdi32.SelectObject.restype = wintypes.HGDIOBJ
        self.gdi32.CreateDIBSection.argtypes = [
            wintypes.HDC,
            ctypes.POINTER(_BITMAPINFO),
            wintypes.UINT,
            ctypes.POINTER(ctypes.c_void_p),
            wintypes.HANDLE,
            wintypes.DWORD,
        ]
        self.gdi32.CreateDIBSection.restype = wintypes.HBITMAP
        self.gdi32.CreateFontW.argtypes = [
            ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
            ctypes.c_int, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
            wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
            wintypes.DWORD, wintypes.LPCWSTR,
        ]
        self.gdi32.CreateFontW.restype = wintypes.HFONT
        self.gdi32.GetTextExtentPoint32W.argtypes = [
            wintypes.HDC, wintypes.LPCWSTR, ctypes.c_int, ctypes.POINTER(_SIZE)
        ]
        self.gdi32.GetTextExtentPoint32W.restype = wintypes.BOOL
        self.gdi32.TextOutW.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, wintypes.LPCWSTR, ctypes.c_int]
        self.gdi32.TextOutW.restype = wintypes.BOOL
        self.gdi32.SetTextColor.argtypes = [wintypes.HDC, wintypes.DWORD]
        self.gdi32.SetTextColor.restype = wintypes.DWORD
        self.gdi32.SetBkMode.argtypes = [wintypes.HDC, ctypes.c_int]
        self.gdi32.SetBkMode.restype = ctypes.c_int
        self.gdi32.CreatePen.argtypes = [ctypes.c_int, ctypes.c_int, wintypes.DWORD]
        self.gdi32.CreatePen.restype = wintypes.HPEN
        self.gdi32.MoveToEx.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
        self.gdi32.MoveToEx.restype = wintypes.BOOL
        self.gdi32.LineTo.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
        self.gdi32.LineTo.restype = wintypes.BOOL
        self.gdi32.GdiFlush.argtypes = []
        self.gdi32.GdiFlush.restype = wintypes.BOOL

        self.hdc = self.gdi32.CreateCompatibleDC(None)
        if not self.hdc:
            raise RuntimeError("GDI32 CreateCompatibleDC failed")
        self.gdi32.SetBkMode(self.hdc, 1)  # TRANSPARENT
        self._fonts: dict[tuple[str, int, int], wintypes.HFONT] = {}

    def close(self) -> None:
        for hf in self._fonts.values():
            self.gdi32.DeleteObject(hf)
        self._fonts.clear()
        if self.hdc:
            self.gdi32.DeleteDC(self.hdc)
            self.hdc = None

    def _get_font(self, face: str, px: int, weight: int = 400) -> wintypes.HFONT:
        key = (face, px, weight)
        if key not in self._fonts:
            # Negative height = exact pixel height; CLEARTYPE_QUALITY (5) renders crisp
            # subpixel-hinted strokes on Windows, and we extract pure luminance into 4-bit gray
            # so output PNG has zero RGB color fringing while staying razor sharp at 13-16px.
            hf = self.gdi32.CreateFontW(
                -int(px), 0, 0, 0, int(weight), 0, 0, 0,
                1,  # DEFAULT_CHARSET
                0, 0,
                5,  # CLEARTYPE_QUALITY -> converted to pure 4-bit grayscale below
                0,
                face,
            )
            if not hf:
                raise RuntimeError(f"CreateFontW failed for {face} {px}px")
            self._fonts[key] = hf
        return self._fonts[key]

    @staticmethod
    def _pick_face(role: str) -> str:
        if role == "mono":
            return "Consolas"
        if role == "latin":
            return "Arial"
        # Prefer Microsoft JhengHei / Microsoft YaHei (always present on Win10/11)
        from paths_config import win_fonts_dir
        wf = win_fonts_dir()
        if (wf / "msyh.ttc").is_file() or (wf / "msyh.ttf").is_file():
            return "Microsoft YaHei"
        return "Microsoft JhengHei"

    def select_body_font(self, role: str, font_size: int) -> str:
        face = self._pick_face(role)
        hf = self._get_font(face, font_size, 400)
        self.gdi32.SelectObject(self.hdc, hf)
        return face

    def measure_width(self, text: str) -> int:
        if not text:
            return 0
        sz = _SIZE()
        # Surrogate pairs in UTF-16: Python str len vs wchar len
        wlen = len(text.encode("utf-16-le")) // 2
        self.gdi32.GetTextExtentPoint32W(self.hdc, text, wlen, ctypes.byref(sz))
        return int(sz.cx)

    def render_page_png4(
        self,
        width: int,
        height: int,
        header_text: str,
        cols: int,
        col_w: float,
        items: list[dict[str, Any]],
        font_role: str,
        font_size: int,
        wrap_mark_w: int,
    ) -> bytes:
        bmi = _BITMAPINFO()
        bmi.bmiHeader.biSize = ctypes.sizeof(_BITMAPINFOHEADER)
        bmi.bmiHeader.biWidth = width
        bmi.bmiHeader.biHeight = -height  # top-down DIB
        bmi.bmiHeader.biPlanes = 1
        bmi.bmiHeader.biBitCount = 32
        bmi.bmiHeader.biCompression = 0  # BI_RGB

        bits_ptr = ctypes.c_void_p()
        hbmp = self.gdi32.CreateDIBSection(self.hdc, ctypes.byref(bmi), 0, ctypes.byref(bits_ptr), None, 0)
        if not hbmp or not bits_ptr.value:
            raise RuntimeError("GDI32 CreateDIBSection failed")

        old_bmp = self.gdi32.SelectObject(self.hdc, hbmp)
        try:
            buf_len = width * height * 4
            # Pure white background #FFFFFFFF
            ctypes.memset(bits_ptr.value, 0xFF, buf_len)

            # Header text
            hdr_font = self._get_font(self._pick_face("cjk"), 12, 700)
            self.gdi32.SelectObject(self.hdc, hdr_font)
            self.gdi32.SetTextColor(self.hdc, 0x00404040)
            wlen_h = len(header_text.encode("utf-16-le")) // 2
            self.gdi32.TextOutW(self.hdc, PAD, PAD, header_text, wlen_h)

            # Header divider (#D4D4D4)
            pen_hdr = self.gdi32.CreatePen(0, 1, 0x00D4D4D4)
            old_pen = self.gdi32.SelectObject(self.hdc, pen_hdr)
            y_hdr_line = PAD + HEADER_H - 3
            self.gdi32.MoveToEx(self.hdc, PAD, y_hdr_line, None)
            self.gdi32.LineTo(self.hdc, width - PAD, y_hdr_line)
            self.gdi32.SelectObject(self.hdc, old_pen)
            self.gdi32.DeleteObject(pen_hdr)

            # Column dividers (#C0C0C0)
            if cols > 1:
                pen_col = self.gdi32.CreatePen(0, 1, 0x00C0C0C0)
                old_pen = self.gdi32.SelectObject(self.hdc, pen_col)
                for i in range(1, cols):
                    x_line = round(PAD + i * col_w + (i - 0.5) * COL_GAP)
                    self.gdi32.MoveToEx(self.hdc, x_line, PAD + HEADER_H, None)
                    self.gdi32.LineTo(self.hdc, x_line, height - PAD)
                self.gdi32.SelectObject(self.hdc, old_pen)
                self.gdi32.DeleteObject(pen_col)

            # Body text
            body_font = self._get_font(self._pick_face(font_role), font_size, 400)
            self.gdi32.SelectObject(self.hdc, body_font)
            for it in items:
                x = round(PAD + it["col"] * (col_w + COL_GAP))
                y = round(it["y"])
                txt = it["text"]
                if it["cont"]:
                    self.gdi32.SetTextColor(self.hdc, 0x00555555)
                    self.gdi32.TextOutW(self.hdc, x, y, "\u00bb", 1)
                    self.gdi32.SetTextColor(self.hdc, 0x00000000)
                    wlen = len(txt.encode("utf-16-le")) // 2
                    self.gdi32.TextOutW(self.hdc, x + wrap_mark_w, y, txt, wlen)
                else:
                    self.gdi32.SetTextColor(self.hdc, 0x00000000)
                    wlen = len(txt.encode("utf-16-le")) // 2
                    self.gdi32.TextOutW(self.hdc, x, y, txt, wlen)

            self.gdi32.GdiFlush()
            # Since we used ANTIALIASED_QUALITY (pure grayscale, R==G==B), extract G channel directly at C speed!
            bgra = ctypes.string_at(bits_ptr.value, buf_len)
            gray8 = bgra[1::4]
            return encode_gray8_to_png4(width, height, gray8)
        finally:
            self.gdi32.SelectObject(self.hdc, old_bmp)
            self.gdi32.DeleteObject(hbmp)


# ---------------------------------------------------------------------------
# Backend 2: Optional Cross-Platform Pillow Single-Channel 'L' Renderer
# ---------------------------------------------------------------------------

def _find_ttf_font(role: str) -> str:
    from paths_config import find_system_font
    return find_system_font(role)


class _PillowRenderer:
    """Optional cross-platform single-channel 'L' renderer (used on Linux/macOS when Pillow installed)."""

    def __init__(self) -> None:
        from PIL import Image, ImageDraw, ImageFont  # type: ignore

        self.Image = Image
        self.ImageDraw = ImageDraw
        self.ImageFont = ImageFont
        self._font = None
        self._hdr_font = None

    def close(self) -> None:
        pass

    def select_body_font(self, role: str, font_size: int) -> str:
        fp = _find_ttf_font(role)
        self._font = self.ImageFont.truetype(fp, font_size) if fp else self.ImageFont.load_default()
        hfp = _find_ttf_font("cjk")
        self._hdr_font = self.ImageFont.truetype(hfp, 12) if hfp else self._font
        return fp or "default"

    def measure_width(self, text: str) -> int:
        if not text:
            return 0
        return int(math.ceil(self._font.getlength(text)))

    def render_page_png4(
        self,
        width: int,
        height: int,
        header_text: str,
        cols: int,
        col_w: float,
        items: list[dict[str, Any]],
        font_role: str,
        font_size: int,
        wrap_mark_w: int,
    ) -> bytes:
        img = self.Image.new("L", (width, height), 255)
        draw = self.ImageDraw.Draw(img)
        draw.text((PAD, PAD), header_text, fill=64, font=self._hdr_font)
        draw.line([(PAD, PAD + HEADER_H - 3), (width - PAD, PAD + HEADER_H - 3)], fill=212, width=1)
        for i in range(1, cols):
            x_line = round(PAD + i * col_w + (i - 0.5) * COL_GAP)
            draw.line([(x_line, PAD + HEADER_H), (x_line, height - PAD)], fill=192, width=1)
        for it in items:
            x = round(PAD + it["col"] * (col_w + COL_GAP))
            y = round(it["y"])
            if it["cont"]:
                draw.text((x, y), "\u00bb", fill=85, font=self._font)
                draw.text((x + wrap_mark_w, y), it["text"], fill=0, font=self._font)
            else:
                draw.text((x, y), it["text"], fill=0, font=self._font)
        return encode_gray8_to_png4(width, height, img.tobytes())


def _create_renderer(prefer: str = "auto") -> tuple[Any, str]:
    pref = (prefer or "auto").strip().lower()
    if pref in ("auto", "gdi") and os.name == "nt" and wintypes is not None:
        return _WinGdiRenderer(), "win32-gdi32"
    try:
        return _PillowRenderer(), "pillow-L"
    except Exception:
        if os.name == "nt" and wintypes is not None:
            return _WinGdiRenderer(), "win32-gdi32"
        raise RuntimeError("非 Windows 環境需要安裝 Pillow (`pip install pillow`) 才能進行本機 txt2png 渲染。")


# ---------------------------------------------------------------------------
# Public API: `render_text_to_png1584`
# ---------------------------------------------------------------------------

def render_text_to_png1584(
    text: str,
    out_dir: Path,
    *,
    prefix: str = "doc",
    profile: str = "auto",
    cols: int | None = None,
    font_size: int | None = None,
    line_height: float | None = None,
    merge_para: bool | None = None,
    elastic_tail: bool = True,
    breakeven_tokens: int = DEFAULT_BREAKEVEN_TOKENS,
    force: bool = False,
    backend: str = "auto",
) -> dict[str, Any]:
    """Render text into 1584x1584 4-bit grayscale PNGs with dynamic token breakeven gate."""
    t0 = time.perf_counter()
    clean_prefix = re.sub(r'[\\/:*?"<>|]+', "_", (prefix or "doc").strip()) or "doc"
    est_text_tok = estimate_text_tokens(text)

    if not text.strip():
        return {
            "ok": False,
            "skipped": True,
            "reason": "empty_text",
            "estTextTokens": 0,
        }

    if not force and breakeven_tokens > 0 and est_text_tok <= breakeven_tokens:
        return {
            "ok": True,
            "skipped": True,
            "reason": "below_breakeven",
            "estTextTokens": est_text_tok,
            "breakevenTokens": breakeven_tokens,
            "recommendation": "use_raw_text",
            "note": f"純文字僅約 {est_text_tok} tok（低於損益門檻 {breakeven_tokens} tok），直接讀純文字比轉 1,120 tok 圖片更划算！若仍需轉圖請加 --force。",
            "targetAudience": "cloud_gemini_only",
            "strataWarning": "本地模型 一律直接讀純文字，切勿餵入高密度 txt2png 圖片。",
        }

    cfg = analyze_content(text, profile_override=profile)
    if cols is not None and 1 <= int(cols) <= 4:
        cfg["cols"] = int(cols)
    if font_size is not None and 11 <= int(font_size) <= 26:
        cfg["fontSize"] = int(font_size)
    if line_height is not None and 1.05 <= float(line_height) <= 1.6:
        cfg["lineHeight"] = float(line_height)
    if merge_para is not None:
        cfg["mergePara"] = bool(merge_para)

    text_use = decode_html_entities(text) if (cfg["cleanHtml"] and not cfg["isCode"]) else text
    raw_lines = text_use.replace("\r\n", "\n").split("\n")

    processed: list[dict[str, Any]] = []
    prev_blank = True
    for ln in raw_lines:
        ln = ln.replace("\t", "  ")
        ln = re.sub(r"[\s\u3000]+$", "", ln)
        if cfg["stripIndent"]:
            ln = re.sub(r"^[\s\u3000]+", "", ln)
        if not ln.strip():
            if cfg["compactBlank"]:
                if not cfg["isCode"]:
                    continue
                if not prev_blank:
                    processed.append({"blank": True})
                    prev_blank = True
            else:
                processed.append({"blank": True})
        else:
            processed.append({"blank": False, "text": ln})
            prev_blank = False

    if cfg["mergePara"]:
        joined = " \u00b6 ".join(x["text"] for x in processed if not x["blank"])
        processed = [{"blank": False, "text": joined}]

    renderer, backend_name = _create_renderer(prefer=backend)
    try:
        font_face = renderer.select_body_font(cfg["fontRole"], cfg["fontSize"])
        wrap_mark_w = math.ceil(renderer.measure_width("\u00bb ")) if cfg["isCode"] else 0
        # V1.1 dynamic 1-vs-2 column threshold for code based on actual measured glyph width
        if cols is None and cfg["profile"] == "code" and "p85Width" in cfg:
            two_col_w = (BASE_W - PAD * 2 - COL_GAP) / 2.0
            half_char_w = max(5.0, renderer.measure_width("0123456789") / 10.0)
            two_col_cap = math.floor((two_col_w - wrap_mark_w) / half_char_w)
            two_col_threshold = max(96, round(two_col_cap * 1.04))
            cfg["cols"] = 1 if cfg["p85Width"] > two_col_threshold else 2
        col_w = (BASE_W - PAD * 2 - COL_GAP * (cfg["cols"] - 1)) / float(cfg["cols"])
        line_h = float(round(cfg["fontSize"] * cfg["lineHeight"]))
        avail_w = int(col_w - wrap_mark_w)

        blocks: list[dict[str, Any]] = []
        for item in processed:
            if item["blank"]:
                blocks.append({"blank": True})
            else:
                blocks.append(
                    {
                        "blank": False,
                        "isCode": cfg["isCode"],
                        "lines": _fast_wrap_line(renderer.measure_width, item["text"], avail_w, cfg["isCode"]),
                    }
                )

        pages, page_meta = _paginate_blocks(
            blocks,
            cfg["cols"],
            cfg["fontSize"],
            line_h,
            cfg["paraGap"],
            cfg["mergePara"],
            elastic_tail=elastic_tail,
        )
        total_pages = len(pages)
        out_dir.mkdir(parents=True, exist_ok=True)
        pad_len = 3 if total_pages >= 100 else 2

        files_out: list[dict[str, Any]] = []
        total_bytes = 0
        for idx, pg in enumerate(pages):
            hdr = f"[{clean_prefix} {idx + 1}/{total_pages}]"
            png_bytes = renderer.render_page_png4(
                width=BASE_W,
                height=pg["H"],
                header_text=hdr,
                cols=cfg["cols"],
                col_w=col_w,
                items=pg["items"],
                font_role=cfg["fontRole"],
                font_size=cfg["fontSize"],
                wrap_mark_w=wrap_mark_w,
            )
            fname = f"{clean_prefix}-{idx + 1:0{pad_len}d}.png"
            dest = out_dir / fname
            dest.write_bytes(png_bytes)
            total_bytes += len(png_bytes)
            files_out.append(
                {
                    "page": idx + 1,
                    "path": str(dest).replace("\\", "/"),
                    "width": BASE_W,
                    "height": pg["H"],
                    "format": "png(4bit-gray)",
                    "size": len(png_bytes),
                }
            )
    finally:
        renderer.close()

    elapsed_sec = round(time.perf_counter() - t0, 3)
    img_tok = total_pages * TOK_PER_IMAGE
    saved_pct = round(max(0.0, (1.0 - img_tok / max(1, est_text_tok)) * 100.0), 1)
    return {
        "ok": True,
        "skipped": False,
        "backend": backend_name,
        "fontFace": font_face,
        "profile": cfg["profile"],
        "profileLabel": cfg["label"],
        "cols": cfg["cols"],
        "fontSize": cfg["fontSize"],
        "lineHeight": cfg["lineHeight"],
        "usedLineHeightPx": page_meta["usedLineHeightPx"],
        "elasticTailSavedPages": page_meta["elasticSavedPages"],
        "elasticNote": page_meta["elasticNote"],
        "mergePara": cfg["mergePara"],
        "totalPages": total_pages,
        "totalBytes": total_bytes,
        "avgKbPerPage": round(total_bytes / max(1, total_pages) / 1024.0, 1),
        "chars": len(text),
        "estTextTokens": est_text_tok,
        "estImageTokens": img_tok,
        "savedPct": saved_pct,
        "elapsedSec": elapsed_sec,
        "targetAudience": "cloud_gemini_only",
        "strataWarning": "請將純文字交給本地模型，切勿將 1584 高密度壓縮圖送給本地小模型 OCR。",
        "files": files_out,
    }


def render_file_to_png1584(
    src_path: Path,
    out_dir: Path,
    *,
    prefix: str | None = None,
    profile: str = "auto",
    cols: int | None = None,
    font_size: int | None = None,
    line_height: float | None = None,
    merge_para: bool | None = None,
    elastic_tail: bool = True,
    breakeven_tokens: int = DEFAULT_BREAKEVEN_TOKENS,
    force: bool = False,
    backend: str = "auto",
) -> dict[str, Any]:
    raw = src_path.read_bytes()
    text = ""
    for enc in ("utf-8-sig", "utf-8", "cp950", "gb18030", "utf-16"):
        try:
            text = raw.decode(enc)
            break
        except Exception:
            continue
    if not text:
        text = raw.decode("utf-8", errors="replace")
    res = render_text_to_png1584(
        text,
        out_dir,
        prefix=prefix or src_path.stem,
        profile=profile,
        cols=cols,
        font_size=font_size,
        line_height=line_height,
        merge_para=merge_para,
        elastic_tail=elastic_tail,
        breakeven_tokens=breakeven_tokens,
        force=force,
        backend=backend,
    )
    res["source"] = str(src_path).replace("\\", "/")
    return res
