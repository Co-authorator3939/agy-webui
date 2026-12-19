"""Zero-false-positive Orphan Blob Garbage Collector for AGY WebUI (`uploads/_blobs/`).

Protects original uploaded files (e.g. `.mp4` / `.png` / `.pdf`) referenced by ANY
living session, local chat, chatroom, memory/persona archive, report, or `_vprep/`
pack. A blob is ONLY eligible for deletion when ALL of the following hold:

1. Its path strictly resides inside `<uploads_root>/_blobs/` and matches `<16-hex><.ext>`.
2. Its 16-hex content hash is NOT referenced anywhere across:
   - Cloud AGY transcripts (`~/.gemini/antigravity-cli/brain/*/transcript*.jsonl`)
   - Local Strata chats (`data/local_chats/*.json`)
   - Cat-house chatrooms (`data/chatrooms/**/*.{json,jsonl}`)
   - Memory, personas, reports, scratchpads, schedules, sessions_meta
   - Existing `_vprep/*/meta.json` packs
   - Active in-flight `extra_live_hashes` (optional caller-supplied set)
3. Its modification time (`mtime`) is older than `min_age_days` (default: 7 days).
4. At least one reference source was readable (Fail-Closed: if session roots are
   unreadable/empty, refuse to delete unless `allow_empty_sources=True` in tests).

Defaults to `dry_run=True` so callers can always preview before deleting.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Iterable

from paths_config import APP_DIR as HERE, BRAIN_DIR as DEFAULT_BRAIN_DIR, DATA_DIR as DEFAULT_DATA_DIR

# Strict filename check for deduplicated blobs: 16 lowercase hex chars + optional safe ext
BLOB_FILE_RE = re.compile(r"^([0-9a-f]{16})(\.[a-z0-9]{1,12})?$")
# Conservative reference matchers (either `_blobs/<hash>` or standalone `<hash>.<ext>`)
REF_PATTERNS = (
    re.compile(r"_blobs[/\\]+([0-9a-f]{16})\b", re.IGNORECASE),
    re.compile(r"\b([0-9a-f]{16})\.[a-z0-9]{2,8}\b", re.IGNORECASE),
)

_CHUNK_BYTES = 1024 * 1024  # 1 MB streaming chunks with overlap so hashes never split across boundary
_OVERLAP_CHARS = 64


def _scan_file_for_hashes(path: Path, candidate_hashes: set[str], found: set[str]) -> bool:
    """Stream-scan a text/JSON/JSONL file and add any matching candidate blob hashes into `found`."""
    if not candidate_hashes or candidate_hashes.issubset(found):
        return True
    try:
        with path.open("r", encoding="utf-8", errors="ignore") as f:
            tail = ""
            while True:
                chunk = f.read(_CHUNK_BYTES)
                if not chunk:
                    break
                buf = tail + chunk
                for pat in REF_PATTERNS:
                    for m in pat.finditer(buf):
                        h = m.group(1).lower()
                        if h in candidate_hashes:
                            found.add(h)
                if candidate_hashes.issubset(found):
                    return True
                tail = buf[-_OVERLAP_CHARS:] if len(buf) > _OVERLAP_CHARS else buf
        return True
    except OSError:
        return False


def _iter_reference_files(data_dir: Path, brain_dir: Path | None) -> tuple[list[Path], bool]:
    """Return `(reference_files, had_source_error)` for all stores that can reference `uploads/_blobs/<hash>`."""
    files: list[Path] = []
    had_error = False

    # 1. Cloud AGY conversation transcripts
    if brain_dir is not None and brain_dir.is_dir():
        try:
            for conv_dir in brain_dir.iterdir():
                if conv_dir.is_symlink() or not conv_dir.is_dir():
                    continue
                logs_dir = conv_dir / ".system_generated" / "logs"
                if not logs_dir.is_dir():
                    continue
                for fname in ("transcript.jsonl", "transcript_full.jsonl"):
                    fp = logs_dir / fname
                    if fp.is_file() and not fp.is_symlink():
                        files.append(fp)
        except OSError:
            had_error = True

    # 2. Local Strata chats & Claude Code chats
    for chat_dir_name in ("local_chats", "claude_chats"):
        cdir = data_dir / chat_dir_name
        if cdir.is_dir():
            try:
                for fp in cdir.glob("*.json"):
                    if fp.is_file() and not fp.is_symlink():
                        files.append(fp)
            except OSError:
                had_error = True

    # 3. Multi-agent chatrooms & DMs
    chatrooms = data_dir / "chatrooms"
    if chatrooms.is_dir():
        try:
            for pat in ("*.json", "*.jsonl"):
                for fp in chatrooms.rglob(pat):
                    if fp.is_file() and not fp.is_symlink():
                        files.append(fp)
        except OSError:
            had_error = True

    # 4. Memory, personas, reports, scratchpads, pinned messages, handoff_requests
    for sub_name in ("memory", "personas", "reports", "scratchpads", "pinned", "handoff_requests"):
        sub_dir = data_dir / sub_name
        if not sub_dir.is_dir():
            continue
        try:
            for fp in sub_dir.rglob("*"):
                if fp.is_file() and not fp.is_symlink() and fp.suffix.lower() in (".json", ".jsonl", ".md", ".txt"):
                    files.append(fp)
        except OSError:
            had_error = True

    # 5. Top-level metadata files
    for meta_name in ("sessions_meta.json", "schedules.json", "profile.json"):
        fp = data_dir / meta_name
        if fp.is_file() and not fp.is_symlink():
            files.append(fp)

    # 6. Retained _vprep packs (each meta.json points to its source _blobs/<hash>.mp4)
    uploads_dir = data_dir / "uploads"
    if uploads_dir.is_dir():
        try:
            for sid_dir in uploads_dir.iterdir():
                if sid_dir.is_symlink() or not sid_dir.is_dir() or sid_dir.name == "_blobs":
                    continue
                vp_root = sid_dir / "_vprep"
                if not vp_root.is_dir():
                    continue
                for meta_fp in vp_root.glob("*/meta.json"):
                    if meta_fp.is_file() and not meta_fp.is_symlink():
                        files.append(meta_fp)
        except OSError:
            had_error = True

    return files, had_error


def run_blob_gc(
    *,
    data_dir: Path | None = None,
    brain_dir: Path | None = None,
    min_age_days: float = 7.0,
    apply: bool = False,
    extra_live_hashes: Iterable[str] | None = None,
    allow_empty_sources: bool = False,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Scan `uploads/_blobs/` and optionally delete unreferenced blobs older than `min_age_days`."""
    d_root = Path(data_dir or DEFAULT_DATA_DIR).resolve()
    b_root = Path(brain_dir).resolve() if brain_dir is not None else DEFAULT_BRAIN_DIR
    blobs_dir = (d_root / "uploads" / "_blobs").resolve()
    now = float(now_ts) if now_ts is not None else time.time()
    min_age_sec = max(0.0, float(min_age_days)) * 86400.0

    if not blobs_dir.is_dir():
        return {
            "ok": True,
            "dryRun": not apply,
            "blobsDir": str(blobs_dir).replace("\\", "/"),
            "minAgeDays": round(float(min_age_days), 2),
            "scannedSources": 0,
            "totalBlobs": 0,
            "referencedCount": 0,
            "protectedRecentCount": 0,
            "orphanCount": 0,
            "deletedCount": 0,
            "reclaimableBytes": 0,
            "reclaimedBytes": 0,
            "orphans": [],
        }

    # Enumerate valid blob files only (ignore .part / .tmp / subdirectories)
    blobs: list[dict[str, Any]] = []
    candidate_hashes: set[str] = set()
    for entry in sorted(blobs_dir.iterdir(), key=lambda p: p.name):
        if entry.is_symlink() or not entry.is_file():
            continue
        m = BLOB_FILE_RE.match(entry.name)
        if not m:
            continue
        resolved = entry.resolve()
        if resolved.parent != blobs_dir:
            continue
        try:
            st = resolved.stat()
        except OSError:
            continue
        h = m.group(1).lower()
        candidate_hashes.add(h)
        blobs.append(
            {
                "name": resolved.name,
                "path": resolved,
                "hash": h,
                "bytes": int(st.st_size),
                "mtime": float(st.st_mtime),
                "ageDays": round(max(0.0, (now - st.st_mtime) / 86400.0), 2),
            }
        )

    referenced: set[str] = set()
    if extra_live_hashes:
        for h in extra_live_hashes:
            hs = str(h or "").strip().lower()
            if len(hs) == 16:
                referenced.add(hs)

    scanned_sources = 0
    ref_files, had_source_error = _iter_reference_files(d_root, b_root)
    for src_path in ref_files:
        if _scan_file_for_hashes(src_path, candidate_hashes, referenced):
            scanned_sources += 1
        else:
            had_source_error = True

    # Fail-Closed guard: if any source failed to scan or zero reference sources were found, refuse to delete
    aborted_reason = ""
    if had_source_error:
        aborted_reason = "reference_source_read_error"
    elif scanned_sources == 0 and not allow_empty_sources:
        aborted_reason = "no_reference_sources_found"

    referenced_items: list[dict[str, Any]] = []
    recent_items: list[dict[str, Any]] = []
    orphan_items: list[dict[str, Any]] = []

    for b in blobs:
        if b["hash"] in referenced:
            referenced_items.append(b)
        elif (now - b["mtime"]) < min_age_sec:
            recent_items.append(b)
        else:
            orphan_items.append(b)

    deleted_count = 0
    reclaimed_bytes = 0
    deleted_names: list[str] = []
    errors: list[str] = []

    if apply and not aborted_reason:
        for b in orphan_items:
            target: Path = b["path"]
            try:
                # Re-verify strict path containment immediately before unlink
                if target.resolve().parent != blobs_dir or not BLOB_FILE_RE.match(target.name):
                    continue
                target.unlink()
                deleted_count += 1
                reclaimed_bytes += b["bytes"]
                deleted_names.append(b["name"])
            except OSError as exc:
                errors.append(f"{b['name']}: {exc}")

    reclaimable_bytes = sum(b["bytes"] for b in orphan_items)

    return {
        "ok": not bool(aborted_reason) if apply else True,
        "dryRun": not apply,
        "abortedReason": aborted_reason,
        "blobsDir": str(blobs_dir).replace("\\", "/"),
        "minAgeDays": round(float(min_age_days), 2),
        "scannedSources": scanned_sources,
        "totalBlobs": len(blobs),
        "totalBytes": sum(b["bytes"] for b in blobs),
        "referencedCount": len(referenced_items),
        "protectedRecentCount": len(recent_items),
        "orphanCount": len(orphan_items),
        "reclaimableBytes": reclaimable_bytes,
        "reclaimableMB": round(reclaimable_bytes / (1024 * 1024), 2),
        "deletedCount": deleted_count,
        "reclaimedBytes": reclaimed_bytes,
        "reclaimedMB": round(reclaimed_bytes / (1024 * 1024), 2),
        "deletedNames": deleted_names,
        "errors": errors,
        "orphans": [
            {
                "name": b["name"],
                "hash": b["hash"],
                "bytes": b["bytes"],
                "ageDays": b["ageDays"],
            }
            for b in orphan_items
        ],
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Safe orphan blob garbage collector for AGY WebUI uploads/_blobs/ (dry-run by default)"
    )
    ap.add_argument("--data-dir", default=None, help="Path to agy_webui/data (default: auto)")
    ap.add_argument("--brain-dir", default=None, help="Path to ~/.gemini/antigravity-cli/brain (default: auto)")
    ap.add_argument("--min-age-days", type=float, default=7.0, help="Protect blobs newer than N days (default: 7)")
    ap.add_argument("--apply", action="store_true", help="Actually delete eligible orphan blobs (default: dry-run preview)")
    args = ap.parse_args(argv)

    res = run_blob_gc(
        data_dir=Path(args.data_dir) if args.data_dir else None,
        brain_dir=Path(args.brain_dir) if args.brain_dir else None,
        min_age_days=args.min_age_days,
        apply=args.apply,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
