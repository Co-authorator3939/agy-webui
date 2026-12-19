# -*- coding: utf-8 -*-
"""Zero-dependency personal/environment profile loader for AGY WebUI.

Separates private/host-specific settings (LAN IP, external bridges, GPU blackout
windows, CDP port) in `data/profile.json` from the shareable upstream source code.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import threading
from pathlib import Path
from typing import Any

from security_utils import atomic_write_text

_PROFILE_WRITE_LOCK = threading.RLock()

# Core built-in UX (quoteAnnotator, chatRuler, emojiPicker) are always-on with zero external deps.
# Optional modules below are user-selectable based on workflow and external tool availability.
DEFAULT_MODULES: dict[str, bool] = {
    # Zero-external-dependency built-in extensions
    "analytics": True,
    "bgTasksDock": True,
    "handoffQueue": False,
    "memory": False,
    "scheduler": False,
    "ops": False,
    # External tool / local model modules (require tools not bundled in Windows / share zip)
    "videoPrep": False,
    "localLlm": False,
    "localExplain": False,
    # Multi-agent rooms & persona interaction modules
    "personas": False,
    "chatrooms": False,
    "chatDock": False,
}

FULL_MODULES: dict[str, bool] = {k: True for k in DEFAULT_MODULES}

VALID_THEMES = ("neutral", "cat_studio")

from paths_config import DEFAULT_CDP_PORT, DEFAULT_LOCAL_LLM_BASE_URL

DEFAULT_PROFILE: dict[str, Any] = {
    "schemaVersion": 1,
    "uiTheme": "neutral",
    "modules": dict(DEFAULT_MODULES),
    "localLlmName": "本地 OpenAI v1 模型",
    "localLlmBaseUrl": DEFAULT_LOCAL_LLM_BASE_URL,
    "cdpPort": DEFAULT_CDP_PORT,
    "dshBridgeName": "跨機橋接服務（選配）",
    "dshBridgeUrl": "",
    "blackoutWindows": [],
}


def normalize_modules(raw: Any, fallback: dict[str, bool] | None = None) -> dict[str, bool]:
    """Return a clean boolean map for all known optional UI modules.

    Backward-compatibility: existing profiles that enabled `localLlm` or `chatrooms`
    prior to v0.10.1 automatically inherit `localExplain` / `chatDock` until explicitly toggled.
    """
    base = dict(DEFAULT_MODULES if fallback is None else fallback)
    if isinstance(raw, dict):
        for k in DEFAULT_MODULES:
            if k in raw:
                base[k] = bool(raw[k])
        if "localExplain" not in raw and base.get("localLlm"):
            base["localExplain"] = True
        if "chatDock" not in raw and base.get("chatrooms"):
            base["chatDock"] = True
    return base


def _resolve_data_dir(data_dir: Path | str | None = None) -> Path:
    """Resolve active data directory: explicit arg > `AGY_DATA_DIR` env > `agy_webui/data`."""
    if data_dir is not None:
        return Path(data_dir)
    env_dir = os.environ.get("AGY_DATA_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    return Path(__file__).resolve().parent / "data"


def _backup_corrupted_profile(prof_path: Path) -> None:
    """Back up a corrupted/invalid `profile.json` to `profile.json.bak` before falling back."""
    try:
        if prof_path.is_file():
            bak_path = prof_path.with_suffix(".json.bak")
            shutil.copy2(prof_path, bak_path)
    except Exception:
        pass


def load_profile(data_dir: Path | str | None = None) -> dict[str, Any]:
    """Load merged runtime profile from `data_dir/profile.json` (falls back to neutral defaults)."""
    merged: dict[str, Any] = dict(DEFAULT_PROFILE)
    merged["blackoutWindows"] = []
    merged["modules"] = dict(DEFAULT_MODULES)
    base = _resolve_data_dir(data_dir)
    prof_path = base / "profile.json"
    has_custom = prof_path.is_file()
    if has_custom:
        try:
            raw = json.loads(prof_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                raw_mods = raw.get("modules") if isinstance(raw.get("modules"), dict) else None
                for k, v in raw.items():
                    if k == "modules":
                        merged["modules"] = normalize_modules(v)
                    elif k == "uiTheme":
                        merged["uiTheme"] = v if v in VALID_THEMES else "neutral"
                    else:
                        merged[k] = v
                # Backward-compat for existing custom profiles upgrading from <=v0.9:
                # if `videoPrep` was never explicitly set, auto-enable when host already has ffmpeg
                # and user already uses advanced modules (stays False for clean share-pack defaults).
                if (
                    raw_mods is not None
                    and "videoPrep" not in raw_mods
                    and any(merged["modules"].get(k) for k in ("memory", "ops", "localLlm"))
                ):
                    try:
                        if detect_external_deps(base).get("ffmpegReady"):
                            merged["modules"]["videoPrep"] = True
                    except Exception:
                        pass
            else:
                _backup_corrupted_profile(prof_path)
                has_custom = False
        except Exception:
            _backup_corrupted_profile(prof_path)
            has_custom = False
    merged["hasCustomProfile"] = has_custom
    return merged


def save_profile_ui(
    patch: dict[str, Any],
    data_dir: Path | str | None = None,
) -> dict[str, Any]:
    """Persist `uiTheme` and/or `modules` toggles into `data_dir/profile.json` atomically.

    Preserves all existing host-specific fields (LAN URL, blackout windows, CDP port, etc.).
    """
    base = _resolve_data_dir(data_dir)
    base.mkdir(parents=True, exist_ok=True)
    prof_path = base / "profile.json"

    with _PROFILE_WRITE_LOCK:
        existing: dict[str, Any] = {}
        if prof_path.is_file():
            try:
                raw = json.loads(prof_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    existing = raw
                else:
                    _backup_corrupted_profile(prof_path)
                    existing = {}
            except Exception:
                _backup_corrupted_profile(prof_path)
                existing = {}

        if "schemaVersion" not in existing:
            existing["schemaVersion"] = 1

        if isinstance(patch, dict):
            if "uiTheme" in patch and patch["uiTheme"] in VALID_THEMES:
                existing["uiTheme"] = patch["uiTheme"]
            if isinstance(patch.get("modules"), dict):
                cur_mods = dict(load_profile(base)["modules"])
                for k in DEFAULT_MODULES:
                    if k in patch["modules"]:
                        cur_mods[k] = bool(patch["modules"][k])
                existing["modules"] = cur_mods

        atomic_write_text(
            prof_path,
            json.dumps(existing, ensure_ascii=False, indent=2) + "\n",
            secret=False,
        )
        return load_profile(base)


def normalize_blackout_windows(raw_list: Any) -> list[dict[str, Any]]:
    """Normalize blackout window entries into `{start:(h,m), end:(h,m), kind, label}`."""
    out: list[dict[str, Any]] = []
    if not isinstance(raw_list, list):
        return out
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        s = item.get("start")
        e = item.get("end")
        if not (isinstance(s, (list, tuple)) and len(s) == 2 and isinstance(e, (list, tuple)) and len(e) == 2):
            continue
        try:
            sh, sm = int(s[0]), int(s[1])
            eh, em = int(e[0]), int(e[1])
        except (TypeError, ValueError):
            continue
        out.append(
            {
                "start": (sh, sm),
                "end": (eh, em),
                "kind": str(item.get("kind") or "external"),
                "label": str(item.get("label") or "排程保留窗"),
            }
        )
    return out


def _probe_portable_exe(tool: str, extra_dirs: list[Path]) -> str:
    """Fast (<2ms) stdlib-only check for system PATH or local portable tool binary."""
    exe = f"{tool}.exe" if os.name == "nt" else tool
    for env_key in (f"{tool.upper()}_PATH", "FFMPEG_DIR"):
        if tool not in ("ffmpeg", "ffprobe") and env_key == "FFMPEG_DIR":
            continue
        raw = (os.environ.get(env_key) or "").strip()
        if not raw:
            continue
        p = Path(raw)
        if p.is_file() and p.name.lower() == exe.lower():
            return str(p)
        if p.is_dir():
            for sub in (p / exe, p / "bin" / exe):
                if sub.is_file():
                    return str(sub)
    hit = shutil.which(tool) or shutil.which(exe)
    if hit:
        return hit
    for d in extra_dirs:
        if not d.is_dir():
            continue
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


def detect_external_deps(data_dir: Path | str | None = None) -> dict[str, Any]:
    """Non-blocking (<5ms) probe of optional external tools not shipped with Windows / share zip."""
    app_dir = Path(__file__).resolve().parent
    base_data = _resolve_data_dir(data_dir)
    search_dirs = [
        app_dir / "tools",
        app_dir.parent / "tools",
        base_data / "tools",
    ]
    ffmpeg_path = _probe_portable_exe("ffmpeg", search_dirs)
    ffprobe_path = _probe_portable_exe("ffprobe", search_dirs)
    rg_path = _probe_portable_exe("rg", search_dirs)
    agy_path = shutil.which("agy") or shutil.which("agy.exe") or ""

    sherpa_pkg = False
    try:
        sherpa_pkg = importlib.util.find_spec("sherpa_onnx") is not None
    except Exception:
        sherpa_pkg = False

    rapidocr_pkg = False
    try:
        rapidocr_pkg = importlib.util.find_spec("rapidocr") is not None
    except Exception:
        rapidocr_pkg = False

    asr_models: list[str] = []
    asr_dir = base_data / "asr_models"
    if asr_dir.is_dir():
        try:
            for child in sorted(asr_dir.iterdir()):
                if child.is_dir() and any(child.glob("*.onnx")):
                    asr_models.append(child.name)
        except Exception:
            pass

    return {
        "ffmpeg": bool(ffmpeg_path),
        "ffprobe": bool(ffprobe_path),
        "ffmpegReady": bool(ffmpeg_path and ffprobe_path),
        "sherpaOnnx": sherpa_pkg,
        "rapidocr": rapidocr_pkg,
        "asrModelCount": len(asr_models),
        "asrReady": bool(sherpa_pkg and asr_models),
        "rg": bool(rg_path),
        "agy": bool(agy_path),
    }
