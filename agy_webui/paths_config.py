# -*- coding: utf-8 -*-
"""Single source of truth for AGY WebUI paths, ports, and cross-platform font lookup.

All host-dependent paths and default ports are centralized here and support
environment-variable overrides so no module hardcodes OS-specific paths or ports:
- `AGY_DATA_DIR`       : Override `agy_webui/data` directory
- `AGY_HOME_DIR`       : Override `~/.gemini/antigravity-cli` root
- `AGY_WEBUI_HOST`     : Override default WebUI bind host (default: 127.0.0.1)
- `AGY_WEBUI_PORT`     : Override default WebUI port (default: 8765)
- `AGY_CDP_PORT`       : Override Chrome CDP port (default: profile.json or 9222)
- `AGY_LOCAL_LLM_URL`  : Override local OpenAI v1 base URL (default: profile.json or http://127.0.0.1:11434/v1)
- `AGY_FONT_PATH`      : Optional explicit TTF/TTC font path override
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any


def _env_int(name: str, default: int, *, min_val: int = 1, max_val: int | None = None) -> int:
    raw = os.environ.get(name, "").strip()
    if raw:
        try:
            val = int(raw)
            if val >= min_val and (max_val is None or val <= max_val):
                return val
        except ValueError:
            pass
    return default


def _valid_port(raw: Any, default: int) -> int:
    try:
        v = int(raw)
        if 1 <= v <= 65535:
            return v
    except (TypeError, ValueError):
        pass
    return default


# ---------------------------------------------------------------------------
# Core Directory Paths
# ---------------------------------------------------------------------------
APP_DIR: Path = Path(__file__).resolve().parent
WORKSPACE_ROOT: Path = APP_DIR.parent
_env_data_dir = os.environ.get("AGY_DATA_DIR", "").strip()
DATA_DIR: Path = Path(_env_data_dir).expanduser() if _env_data_dir else (APP_DIR / "data")

ANTIGRAVITY_ROOT: Path = (
    Path(os.environ["AGY_HOME_DIR"]).expanduser()
    if os.environ.get("AGY_HOME_DIR")
    else (Path.home() / ".gemini" / "antigravity-cli")
)
BRAIN_DIR: Path = ANTIGRAVITY_ROOT / "brain"
LOG_DIR: Path = ANTIGRAVITY_ROOT / "log"
MCP_DIR: Path = ANTIGRAVITY_ROOT / "mcp"
SKILLS_DIR: Path = ANTIGRAVITY_ROOT / "skills"


# ---------------------------------------------------------------------------
# Default Endpoints & Ports (env-overridable)
# ---------------------------------------------------------------------------
DEFAULT_WEBUI_HOST: str = os.environ.get("AGY_WEBUI_HOST", "127.0.0.1").strip() or "127.0.0.1"
DEFAULT_WEBUI_PORT: int = _env_int("AGY_WEBUI_PORT", 8765, min_val=1, max_val=65535)
DEFAULT_CDP_PORT: int = _env_int("AGY_CDP_PORT", 9222, min_val=1, max_val=65535)
DEFAULT_LOCAL_LLM_BASE_URL: str = (
    os.environ.get("AGY_LOCAL_LLM_URL", "").strip().rstrip("/")
    or "http://127.0.0.1:11434/v1"
)


def _load_profile_safe(data_dir: Path | str | None = None) -> dict[str, Any]:
    try:
        import json as _json
        p = Path(data_dir or DATA_DIR) / "profile.json"
        if p.is_file():
            raw = _json.loads(p.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return raw
    except Exception:
        pass
    return {}


def get_cdp_port(data_dir: Path | str | None = None) -> int:
    """Resolve Chrome CDP port: env `AGY_CDP_PORT` > `profile.json[cdpPort]` > 9222."""
    env_raw = os.environ.get("AGY_CDP_PORT", "").strip()
    if env_raw:
        try:
            v = int(env_raw)
            if 1 <= v <= 65535:
                return v
        except ValueError:
            pass
    prof = _load_profile_safe(data_dir)
    try:
        v = int(prof.get("cdpPort") or 0)
        if 1 <= v <= 65535:
            return v
    except (TypeError, ValueError):
        pass
    return DEFAULT_CDP_PORT


def get_cdp_url(data_dir: Path | str | None = None) -> str:
    return f"http://127.0.0.1:{get_cdp_port(data_dir)}"


def get_local_llm_base_url(data_dir: Path | str | None = None) -> str:
    """Resolve local OpenAI v1 base URL: env `AGY_LOCAL_LLM_URL` > `profile.json` > default."""
    env_raw = os.environ.get("AGY_LOCAL_LLM_URL", "").strip().rstrip("/")
    if env_raw:
        return env_raw
    prof = _load_profile_safe(data_dir)
    raw = str(prof.get("localLlmBaseUrl") or "").strip().rstrip("/")
    return raw or DEFAULT_LOCAL_LLM_BASE_URL


def get_webui_url(host: str | None = None, port: int | None = None) -> str:
    h = (host or DEFAULT_WEBUI_HOST).strip() or "127.0.0.1"
    p = _valid_port(port if port is not None else DEFAULT_WEBUI_PORT, DEFAULT_WEBUI_PORT)
    return f"http://{h}:{p}"


# ---------------------------------------------------------------------------
# Cross-Platform System Font Lookup (replaces hardcoded C:/Windows/Fonts)
# ---------------------------------------------------------------------------
def win_fonts_dir() -> Path:
    """Resolve Windows Fonts directory via `%WINDIR%` / `%SystemRoot%`."""
    win_root = os.environ.get("WINDIR") or os.environ.get("SystemRoot") or ""
    if win_root:
        return Path(win_root) / "Fonts"
    return Path("/nonexistent-win-fonts")


def find_system_font(role: str = "cjk", *, bold: bool = False) -> str:
    """Find an available system font file for `role` in ('cjk', 'mono', 'latin').

    Respects `AGY_FONT_PATH` env override first, then checks Windows (`%WINDIR%\\Fonts`),
    Linux (`/usr/share/fonts`), and macOS (`/System/Library/Fonts`).
    """
    override = os.environ.get("AGY_FONT_PATH", "").strip()
    if override and Path(override).is_file():
        return override

    wf = win_fonts_dir()
    cjk_cands = [
        wf / "msyh.ttc",
        wf / "msyh.ttf",
        wf / "msjh.ttc",
        wf / "NotoSansTC-VF.ttf",
        Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
        Path("/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc"),
        Path("/System/Library/Fonts/PingFang.ttc"),
    ]
    mono_cands = [
        wf / ("consolab.ttf" if bold else "consola.ttf"),
        wf / "consola.ttf",
        wf / ("arialbd.ttf" if bold else "arial.ttf"),
        wf / "arial.ttf",
        wf / "segoeui.ttf",
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"),
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"),
        Path("/System/Library/Fonts/Menlo.ttc"),
    ]
    latin_cands = [
        wf / ("arialbd.ttf" if bold else "arial.ttf"),
        wf / "arial.ttf",
        wf / "segoeui.ttf",
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        Path("/System/Library/Fonts/Helvetica.ttc"),
    ]

    if role == "mono":
        order = mono_cands + cjk_cands
    elif role == "latin":
        order = latin_cands + cjk_cands
    else:
        order = cjk_cands + latin_cands

    for cand in order:
        if cand.is_file():
            return str(cand).replace("\\", "/")
    return ""
