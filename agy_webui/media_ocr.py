"""Local pure-CPU video frame OCR module (RapidOCR PP-OCRv6 + dHash=12 + v3 condenser).

Runs 100% on CPU (0 GPU VRAM) in parallel with SenseVoice ASR to capture on-screen
technical terms, GitHub paths, version numbers, and chapter headings that audio ASR
often misses or mishears, while staying under a tight <=450 token budget.

Condenser v3 features:
- Spatial-grid static watermark removal (immune to OCR spelling jitter).
- Everyday English stopword & phrase filtering.
- Fuzzy tech-term deduplication + technical-term scoring.
- 60-second time-bucket Round-Robin sampling for full-video coverage.
"""

from __future__ import annotations

import difflib
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from security_utils import build_safe_child_env, is_ffmpeg_playlist_smuggling


OCR_TOKEN_BUDGET = 450
OCR_DHASH_THRESH = 12
OCR_MODES: dict[str, tuple[str, str, str, str]] = {
    "fast": ("PP-OCRv6", "tiny", "tiny", "PP-OCRv6 極速 (tiny+tiny)"),
    "balanced": ("PP-OCRv6", "tiny", "small", "PP-OCRv6 細字 (tiny+small)"),
}

_OCR_TECH_TERM_RE = re.compile(r"[A-Za-z][A-Za-z0-9_./\-]{1,}(?:[\s._/\-][A-Za-z0-9_./\-]+){0,2}")
_OCR_NOISE_RE = re.compile(r"^[\W\d_]+$")
_OCR_WATERMARK_RE = re.compile(
    r"^(?:bilibili|bilibiti|lilibili|rec|ep\.?\s*\w+)$",
    re.I,
)
_EN_COMMON_STOPWORDS = frozenset({
    "the", "and", "for", "with", "from", "this", "that", "you", "your", "are", "was", "were",
    "not", "com", "www", "http", "https", "bilibili", "rec", "is", "it", "its", "be", "to",
    "in", "on", "at", "of", "by", "as", "or", "an", "if", "so", "do", "no", "up", "out", "we",
    "he", "she", "they", "them", "our", "my", "me", "can", "will", "would", "could", "should",
    "has", "have", "had", "now", "new", "all", "one", "two", "more", "most", "just", "only",
    "into", "over", "each", "also", "then", "than", "when", "what", "where", "which", "who",
    "how", "why", "here", "there", "about", "after", "before", "today", "hello", "ask", "come",
    "came", "used", "using", "use", "make", "made", "get", "got", "see", "look", "looks",
    "feels", "feel", "slow", "fast", "good", "bad", "big", "small", "things", "thing", "work",
    "works", "working", "worked", "way", "time", "day", "folder", "chat", "ongoing", "thread",
    "open", "view", "changes", "search", "answer", "computer", "environment", "contest",
    "conversation", "project", "projects", "like", "need", "want", "know", "think", "say",
    "said", "still", "even", "very", "much", "many", "some", "any", "other", "another",
})
def _popen_kwargs() -> dict[str, Any]:
    return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {}


def has_rapidocr() -> bool:
    try:
        import rapidocr  # noqa: F401
        return True
    except Exception:
        return False


def _fmt_ts(sec: float) -> str:
    s = max(0, int(round(sec)))
    h, rem = divmod(s, 3600)
    m, sec_i = divmod(rem, 60)
    return f"{h:02d}:{m:02d}:{sec_i:02d}" if h > 0 else f"{m:02d}:{sec_i:02d}"


def _estimate_text_tokens(text: str) -> int:
    if not text:
        return 0
    cjk = sum(
        1 for ch in text
        if "\u4e00" <= ch <= "\u9fff" or "\u3000" <= ch <= "\u303f" or "\uff00" <= ch <= "\uffef"
    )
    other = len(text) - cjk
    return max(1, int(round(cjk * 0.72 + other * 0.30)))


def _dhash64_file(img_path: Path) -> int:
    from PIL import Image

    with Image.open(img_path) as im:
        g = im.convert("L").resize((9, 8), Image.Resampling.BILINEAR)
        px = list(g.get_flattened_data() if hasattr(g, "get_flattened_data") else g.getdata())
    bits = 0
    for row in range(8):
        off = row * 9
        for col in range(8):
            bits = (bits << 1) | (1 if px[off + col] > px[off + col + 1] else 0)
    return bits


def _is_everyday_en_phrase(tok: str) -> bool:
    words = [w for w in re.split(r"[\s._/\-]+", tok) if w]
    if not words:
        return True
    lows = [w.lower() for w in words]
    if len(words) == 1:
        return lows[0] in _EN_COMMON_STOPWORDS
    # Drop everyday English snippets with >=2 common stopwords (e.g. "you look into", "in a thread")
    stop_cnt = sum(1 for w in lows if w in _EN_COMMON_STOPWORDS)
    if stop_cnt >= 2 or stop_cnt == len(words):
        return True
    # Drop pure lowercase multi-word phrases unless they contain slash/version/digits
    if all(w.islower() for w in words) and not re.search(r"[/\d]", tok) and stop_cnt >= 1:
        return True
    return False


def _score_tech_term(tok: str, count: int) -> tuple[int, int, int, int]:
    has_path = 1 if ("/" in tok and len(tok) >= 4) else 0
    has_ver = 1 if re.search(r"\d+\.\d+|\b\d+[A-Za-z]\b|[A-Za-z]\d", tok) else 0
    # Rare/proper nouns: CamelCase, TitleCase, ALLCAPS tech acronyms, or rare lowercase single word
    is_rare_single = 1 if (" " not in tok and len(tok) >= 4 and tok.lower() not in _EN_COMMON_STOPWORDS) else 0
    has_cap = 1 if any(c.isupper() for c in tok) else 0
    return (has_path * 3 + has_ver * 2 + is_rare_single + has_cap, min(count, 6), len(tok), 1)


def _round_robin_pick(
    candidates: list[dict[str, Any]],
    score_fn,
    fmt_fn,
    budget: int,
    bucket_sec: float = 60.0,
) -> list[dict[str, Any]]:
    buckets: dict[int, list[dict[str, Any]]] = {}
    for c in candidates:
        b = int(float(c.get("first_ts", 0.0)) // bucket_sec)
        buckets.setdefault(b, []).append(c)
    for b in buckets:
        buckets[b].sort(key=score_fn, reverse=True)
    b_keys = sorted(buckets.keys())
    picked: list[dict[str, Any]] = []
    used = 0
    while b_keys:
        next_keys: list[int] = []
        progressed = False
        for b in b_keys:
            q = buckets[b]
            while q:
                cand = q.pop(0)
                t = _estimate_text_tokens(fmt_fn(cand))
                if used + t <= budget:
                    picked.append(cand)
                    used += t
                    progressed = True
                    break
            if q:
                next_keys.append(b)
        if not progressed:
            break
        b_keys = next_keys
    return picked


def condense_ocr_items(
    items: list[dict[str, Any]],
    n_kept: int,
    budget: int = OCR_TOKEN_BUDGET,
    wm_cells: set[tuple[int, int]] | None = None,
) -> tuple[str, int]:
    """Two-tier OCR condenser v3:
    0) Spatial-grid static watermark removal (immune to OCR spelling jitter).
    1) Compact fuzzy-deduped tech-term glossary with stopword filtering & 60s Round-Robin.
    2) Timeline large headings / key cards with 60s time-bucket Round-Robin.
    """
    wm = wm_cells or set()
    cleaned = [
        it for it in items
        if (it.get("cell") not in wm)
        and not (it["count"] >= max(10, int(max(1, n_kept) * 0.20)) and len(it["text"]) <= 22)
    ]
    if len(cleaned) < 5:
        return "", 0

    # Tier 1: Extract & fuzzy-dedup tech terms across entire video
    raw_terms: list[dict[str, Any]] = []
    for it in cleaned:
        for m in _OCR_TECH_TERM_RE.finditer(it["text"]):
            tok = m.group(0).strip(" ._-:/")
            if len(tok) < 3 or tok.isdigit() or _is_everyday_en_phrase(tok):
                continue
            low = tok.lower()
            merged = None
            for rt in raw_terms:
                rlow = rt["low"]
                if rlow == low or (
                    abs(len(rlow) - len(low)) <= 3
                    and difflib.SequenceMatcher(None, rlow, low).ratio() >= 0.80
                ):
                    merged = rt
                    break
            if merged:
                merged["count"] += it["count"]
                merged["first_ts"] = min(merged["first_ts"], it["first_ts"])
                if (it["count"] > merged["best_cnt"]) or (
                    it["count"] == merged["best_cnt"] and len(tok) > len(merged["tok"])
                ):
                    merged["tok"] = tok
                    merged["low"] = low
                    merged["best_cnt"] = it["count"]
            else:
                raw_terms.append({
                    "tok": tok,
                    "low": low,
                    "count": it["count"],
                    "best_cnt": it["count"],
                    "first_ts": it["first_ts"],
                })

    term_budget = min(175, int(budget * 0.40))
    picked_terms = _round_robin_pick(
        raw_terms,
        score_fn=lambda x: _score_tech_term(x["tok"], x["count"]),
        fmt_fn=lambda x: x["tok"] + "、",
        budget=term_budget,
        bucket_sec=60.0,
    )
    picked_terms.sort(key=lambda x: x["first_ts"])

    parts: list[str] = []
    used = 0
    if picked_terms:
        glossary = "畫面專有名詞與路徑：" + "、".join(x["tok"] for x in picked_terms)
        parts.append(glossary)
        used += _estimate_text_tokens(glossary)

    # Tier 2: Timeline large headings / key cards via 60s Round-Robin
    rem_budget = max(140, budget - used)
    picked_heads = _round_robin_pick(
        list(cleaned),
        score_fn=lambda x: (
            1 if x["max_h"] >= 22 else 0,
            1 if x["has_path_or_ver"] else 0,
            min(x["count"], 4),
            len(x["text"]) <= 34,
        ),
        fmt_fn=lambda x: f"[{_fmt_ts(x['first_ts'])}] {x['text']}",
        budget=rem_budget,
        bucket_sec=60.0,
    )
    picked_heads.sort(key=lambda x: x["first_ts"])
    if picked_heads:
        parts.append("\n".join(f"[{_fmt_ts(x['first_ts'])}] {x['text']}" for x in picked_heads))

    out = "\n".join(parts).strip()
    return out, _estimate_text_tokens(out)


def extract_video_ocr(
    video_path: Path,
    ffmpeg: str,
    *,
    out_dir: Path | None = None,
    out_txt: Path | None = None,
    mode: str = "fast",
    duration: float = 0.0,
    threads: int = 2,
    budget: int = OCR_TOKEN_BUDGET,
) -> dict[str, Any]:
    """Run dHash-deduplicated RapidOCR PP-OCRv6 over a video and write condensed glossary."""
    mode_clean = str(mode or "fast").strip().lower()
    if mode_clean == "none" or mode_clean not in OCR_MODES:
        return {
            "ok": True,
            "mode": "none",
            "label": "",
            "skipped": True,
            "skippedReason": "已關閉畫面 OCR",
            "outPath": "",
            "text": "",
            "estTokens": 0,
            "elapsedSec": 0.0,
            "framesTotal": 0,
            "framesKept": 0,
            "itemCount": 0,
        }
    if not has_rapidocr():
        return {
            "ok": False,
            "mode": mode_clean,
            "label": OCR_MODES[mode_clean][3],
            "skipped": True,
            "skippedReason": "未安裝 rapidocr",
            "error": "未安裝 rapidocr 套件",
            "outPath": "",
            "text": "",
            "estTokens": 0,
            "elapsedSec": 0.0,
        }

    src = Path(video_path).resolve()
    if not src.is_file():
        return {"ok": False, "error": f"找不到影片檔案：{src}"}

    t0 = time.monotonic()
    ver, det_t, rec_t, label = OCR_MODES[mode_clean]

    from rapidocr import ModelType, OCRVersion, RapidOCR

    engine = RapidOCR(
        params={
            "Global.use_cls": False,
            "EngineConfig.onnxruntime.intra_op_num_threads": max(1, int(threads)),
            "Det.ocr_version": OCRVersion(ver),
            "Det.model_type": ModelType(det_t),
            "Det.lang_type": "ch",
            "Rec.ocr_version": OCRVersion(ver),
            "Rec.model_type": ModelType(rec_t),
            "Rec.lang_type": "ch",
        }
    )

    eff_step = max(2.0, float(duration or 0.0) / 180.0) if duration and duration > 0 else 2.0
    fps = 1.0 / eff_step
    items: list[dict[str, Any]] = []
    frames_total = 0
    frames_kept = 0

    if is_ffmpeg_playlist_smuggling(src):
        return {
            "ok": False,
            "mode": mode_clean,
            "label": label,
            "error": "安全攔截：偵測到偽裝媒體播放清單標頭 (#EXTM3U / ffconcat)",
            "elapsedSec": round(time.monotonic() - t0, 1),
        }

    with tempfile.TemporaryDirectory(prefix="agy_ocr_") as tmp:
        tmp_dir = Path(tmp)
        cmd = [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-protocol_whitelist", "file,pipe",
            "-i", str(src),
            "-frames:v", "360",
            "-vf", f"fps={fps:.5f},scale='min(854,iw)':-2:flags=bilinear",
            "-q:v", "4",
            str(tmp_dir / "f_%04d.jpg"),
        ]
        res_ff = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=150,
            env=build_safe_child_env(allow_agy=False, allow_gemini=False, allow_google=False),
            **_popen_kwargs(),
        )
        if res_ff.returncode != 0:
            return {
                "ok": False,
                "mode": mode_clean,
                "label": label,
                "error": "ffmpeg 抽幀失敗",
                "elapsedSec": round(time.monotonic() - t0, 1),
            }

        raw_frames = sorted(tmp_dir.glob("f_*.jpg"))
        frames_total = len(raw_frames)
        kept: list[tuple[float, Path]] = []
        last_h: int | None = None
        for idx, fp in enumerate(raw_frames):
            h = _dhash64_file(fp)
            if last_h is None or (last_h ^ h).bit_count() > OCR_DHASH_THRESH:
                kept.append((idx * eff_step, fp))
                last_h = h
        frames_kept = len(kept)
        fw, fh = 854.0, 480.0
        if kept:
            try:
                from PIL import Image
                with Image.open(kept[0][1]) as _im0:
                    fw, fh = float(_im0.width or 854), float(_im0.height or 480)
            except Exception:
                pass
        if fw > fh * 1.15:
            gx, gy = 16, 9
        elif fh > fw * 1.15:
            gx, gy = 9, 16
        else:
            gx, gy = 12, 12
        cell_frame_hits: dict[tuple[int, int], int] = {}

        for ts, fp in kept:
            res = engine(str(fp))
            txts = getattr(res, "txts", None) or []
            scores = getattr(res, "scores", None) or []
            boxes = getattr(res, "boxes", None)
            if boxes is None:
                boxes = [None] * len(txts)
            frame_cells: set[tuple[int, int]] = set()
            for txt, sc, box in zip(txts, scores, boxes):
                s = re.sub(r"\s+", " ", str(txt or "")).strip()
                if len(s) < 2 or float(sc or 0.0) < 0.70 or _OCR_NOISE_RE.match(s) or _OCR_WATERMARK_RE.match(s):
                    continue
                box_h = 0.0
                cell = (-1, -1)
                if box is not None:
                    try:
                        xs = [float(pt[0]) for pt in box]
                        ys = [float(pt[1]) for pt in box]
                        box_h = max(ys) - min(ys)
                        cx = ((max(xs) + min(xs)) / 2.0) / max(1.0, fw)
                        cy = ((max(ys) + min(ys)) / 2.0) / max(1.0, fh)
                        cell = (min(gx - 1, max(0, int(cx * gx))), min(gy - 1, max(0, int(cy * gy))))
                        frame_cells.add(cell)
                    except Exception:
                        box_h = 0.0
                s_low = s.lower()
                matched = None
                for it in items:
                    it_low = it["text"].lower()
                    if it_low == s_low or (
                        abs(len(it_low) - len(s_low)) <= 4
                        and difflib.SequenceMatcher(None, it_low, s_low).ratio() >= 0.85
                    ):
                        matched = it
                        break
                if matched:
                    matched["count"] += 1
                    matched["max_h"] = max(matched["max_h"], box_h)
                    if len(s) > len(matched["text"]):
                        matched["text"] = s
                else:
                    items.append({
                        "text": s,
                        "first_ts": ts,
                        "count": 1,
                        "max_h": box_h,
                        "cell": cell,
                        "has_path_or_ver": bool(re.search(r"[/._]\w|\d+\.\d+", s)),
                    })
            for c in frame_cells:
                cell_frame_hits[c] = cell_frame_hits.get(c, 0) + 1

        wm_thresh = max(6, int(max(1, frames_kept) * 0.20))
        cx_top_band = max(2, gx // 4)
        cx_bot_band = max(2, gx // 5)
        wm_cells = {
            c for c, cnt in cell_frame_hits.items()
            if cnt >= wm_thresh and (
                c[1] == 0
                or (c[1] <= 1 and (c[0] < cx_top_band or c[0] >= gx - cx_top_band))
                or (c[1] >= gy - 1 and (c[0] < cx_bot_band or c[0] >= gx - cx_bot_band))
            )
        }

    out_block, out_tok = condense_ocr_items(items, frames_kept, budget=budget, wm_cells=wm_cells)
    elapsed = round(time.monotonic() - t0, 1)

    if not out_block:
        return {
            "ok": True,
            "mode": mode_clean,
            "label": label,
            "skipped": True,
            "skippedReason": "低文字自動省略",
            "outPath": "",
            "text": "",
            "estTokens": 0,
            "chars": 0,
            "elapsedSec": elapsed,
            "framesTotal": frames_total,
            "framesKept": frames_kept,
            "itemCount": len(items),
            "wmCellsCount": len(wm_cells),
        }

    saved_path = ""
    dest: Path | None = None
    if out_txt is not None:
        dest = Path(out_txt).resolve()
    elif out_dir is not None:
        dest = (Path(out_dir).resolve() / "ocr_glossary.txt")
    if dest is not None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(out_block + "\n", encoding="utf-8")
        saved_path = str(dest).replace("\\", "/")

    return {
        "ok": True,
        "mode": mode_clean,
        "label": label,
        "skipped": False,
        "skippedReason": "",
        "outPath": saved_path,
        "text": out_block,
        "estTokens": out_tok,
        "chars": len(out_block),
        "elapsedSec": elapsed,
        "framesTotal": frames_total,
        "framesKept": frames_kept,
        "itemCount": len(items),
        "wmCellsCount": len(wm_cells),
    }
