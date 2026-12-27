#!/usr/bin/env python3
"""Zero-dependency shared security utilities for AGY WebUI.

Provides centralized defense-in-depth primitives without circular imports:
- `build_safe_child_env`: strict environment whitelist for child CLI / tool processes
- `atomic_write_text`: TOCTOU-free atomic writes with optional 0o600 secret perms & Windows retries
- `is_private_or_local_host` / `validate_public_http_url`: unified SSRF IP/DNS guards
- `is_cloud_metadata_or_unspecified_host`: cloud metadata & unspecified IP guard for local LLM endpoints
- `CrossOriginAuthStripRedirectHandler`: redirect handler that strips credentials cross-origin
- `isolated_cdp_session`: fail-closed incognito CDP BrowserContext context manager
- `redact_secrets`: secret/token redaction helper for logs, telemetry, and analytics
- `is_ffmpeg_playlist_smuggling`: pre-ffprobe/ffmpeg playlist smuggling detector (#EXTM3U / ffconcat)
"""

from __future__ import annotations

import contextlib
import ipaddress
import os
import re
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator

# ---------------------------------------------------------------------------
# 1. Strict child process environment builder
# ---------------------------------------------------------------------------

_BASE_SAFE_ENV_KEYS = frozenset({
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "COMPUTERNAME",
    "USERDOMAIN",
    "PROGRAMDATA",
    "ALLUSERSPROFILE",
    "SESSIONNAME",
    "LOGONSERVER",
    "PSMODULEPATH",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "PUBLIC",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "COLORTERM",
    "TZ",
    "SHELL",
    "USER",
    "USERNAME",
    "LOGNAME",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "NODE_EXTRA_CA_CERTS",
    "PYTHONIOENCODING",
    "PYTHONUTF8",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
})

_ALWAYS_EXCLUDED_ENV_KEYS = frozenset({
    "AGY_DISCORD_BOT_TOKEN",
    "CLAUDECODE",
})


def build_safe_child_env(
    *,
    allow_agy: bool = True,
    allow_gemini: bool = True,
    allow_google: bool = True,
    allow_anthropic: bool = False,
    extra_prefixes: tuple[str, ...] = (),
    extra_env: dict[str, str] | None = None,
    exclude_keys: Iterable[str] = (),
) -> dict[str, str]:
    """Return a strict whitelisted environment mapping for child subprocesses.

    - Default (`allow_agy=True, allow_gemini=True, allow_google=True, allow_anthropic=False`)
      matches the `agy` CLI contract in SECURITY.md while always excluding `AGY_DISCORD_BOT_TOKEN`.
    - Pass `allow_agy=False, allow_gemini=False, allow_google=False, allow_anthropic=False`
      for arbitrary local shell/tool invocations or CLI `--help`/`--version` probes.
    - Pass `allow_agy=False, allow_gemini=False, allow_google=False, allow_anthropic=True`
      for `claude` CLI runs.
    """
    prefixes: list[str] = []
    if allow_agy:
        prefixes.append("AGY_")
    if allow_gemini:
        prefixes.append("GEMINI_")
    if allow_google:
        prefixes.append("GOOGLE_")
    if allow_anthropic:
        prefixes.extend(("ANTHROPIC_", "CLAUDE_"))
    for p in extra_prefixes:
        pu = str(p or "").upper()
        if pu:
            prefixes.append(pu)
    prefix_tuple = tuple(prefixes)

    excluded = set(_ALWAYS_EXCLUDED_ENV_KEYS)
    for k in exclude_keys:
        ku = str(k or "").upper()
        if ku:
            excluded.add(ku)

    out: dict[str, str] = {}
    for k, v in os.environ.items():
        ku = k.upper()
        if ku in excluded:
            continue
        if ku in _BASE_SAFE_ENV_KEYS or (prefix_tuple and ku.startswith(prefix_tuple)):
            out[k] = v

    if extra_env:
        for k, v in extra_env.items():
            if k.upper() not in excluded:
                out[k] = str(v)
    return out


# ---------------------------------------------------------------------------
# 2. TOCTOU-free atomic file write (0o600 for secrets + Windows retry)
# ---------------------------------------------------------------------------

def atomic_write_text(
    path: Path | str,
    text: str,
    *,
    secret: bool = False,
    encoding: str = "utf-8",
    retries: int = 8,
) -> None:
    """Atomically write UTF-8 text via a unique temp file created with `O_CREAT | O_EXCL`.

    When `secret=True`, the temp file is created directly with `0o600` (no post-write chmod TOCTOU).
    Includes short backoff retries on Windows `PermissionError` during `os.replace`.
    """
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.parent / f".{target.name}.{os.getpid()}.{threading.get_ident()}.{time.time_ns()}.tmp"
    mode = 0o600 if secret else 0o644
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY  # type: ignore[attr-defined]
    data = text.encode(encoding)
    fd = -1
    try:
        fd = os.open(str(tmp), flags, mode)
        try:
            view = memoryview(data)
            written = 0
            while written < len(data):
                n = os.write(fd, view[written:])
                if n <= 0:
                    raise OSError("short write while persisting atomic file")
                written += n
        finally:
            os.close(fd)
            fd = -1
        if secret and os.name != "nt":
            with contextlib.suppress(OSError):
                os.chmod(tmp, 0o600)

        last_exc: OSError | None = None
        for attempt in range(max(1, int(retries))):
            try:
                os.replace(tmp, target)
                last_exc = None
                break
            except PermissionError as exc:
                last_exc = exc
                time.sleep(min(0.15, 0.015 * (attempt + 1)))
        if last_exc is not None:
            raise last_exc
        if secret and os.name != "nt":
            with contextlib.suppress(OSError):
                os.chmod(target, 0o600)
    except Exception:
        if fd >= 0:
            with contextlib.suppress(OSError):
                os.close(fd)
        with contextlib.suppress(OSError):
            if tmp.exists():
                tmp.unlink()
        raise


# ---------------------------------------------------------------------------
# 3. Unified SSRF & URL validation helpers
# ---------------------------------------------------------------------------

_LOCAL_HOSTNAMES = frozenset({
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "ip6-loopback",
    "metadata",
    "metadata.goog",
    "metadata.google.internal",
    "instance-data",
})

_LOCAL_HOST_SUFFIXES = (".localhost", ".local", ".internal", ".localdomain")

_METADATA_HOSTNAMES = frozenset({
    "metadata",
    "metadata.goog",
    "metadata.google.internal",
    "instance-data",
})


def _unwrap_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> tuple[ipaddress.IPv4Address | ipaddress.IPv6Address, ...]:
    """Return `(ip_obj,)` plus the mapped IPv4 address if `ip_obj` is an IPv4-mapped IPv6 address."""
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        return (ip_obj, ip_obj.ipv4_mapped)
    return (ip_obj,)


def is_blocked_public_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return True if an IP (or its IPv4-mapped IPv6 inner address) is non-public/unsafe."""
    for candidate in _unwrap_ip(ip_obj):
        if (
            candidate.is_private
            or candidate.is_loopback
            or candidate.is_link_local
            or candidate.is_multicast
            or candidate.is_reserved
            or candidate.is_unspecified
            or (not candidate.is_global)
        ):
            return True
    return False


def is_private_or_local_host(host: str, *, resolve_dns: bool = True) -> tuple[bool, str]:
    """Return `(True, reason)` if `host` points to loopback, private, unspecified, link-local, or internal addresses."""
    h = str(host or "").strip().lower().rstrip(".")
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    if not h:
        return True, "空主機名稱"
    if h in _LOCAL_HOSTNAMES or h.endswith(_LOCAL_HOST_SUFFIXES):
        return True, f"拒絕存取本機/內網主機：{h}"

    # Literal IP check (handles IPv4, IPv6, 0.0.0.0, ::, ::ffff:127.0.0.1, ::ffff:169.254.169.254)
    try:
        ip_obj = ipaddress.ip_address(h)
        if is_blocked_public_ip(ip_obj):
            return True, f"拒絕存取非公網 IP：{h}"
        return False, ""
    except ValueError:
        pass

    if not resolve_dns:
        return False, ""

    try:
        infos = socket.getaddrinfo(h, None, type=socket.SOCK_STREAM)
    except OSError:
        return True, f"DNS 解析失敗（安全預設拒絕）：{h}"
    if not infos:
        return True, f"DNS 無回傳結果（安全預設拒絕）：{h}"

    for info in infos:
        sockaddr = info[4]
        addr_str = str(sockaddr[0]).split("%", 1)[0]
        try:
            ip_obj = ipaddress.ip_address(addr_str)
        except ValueError:
            return True, f"無法驗證解析結果 IP：{addr_str}"
        if is_blocked_public_ip(ip_obj):
            return True, f"主機 {h} 解析至非公網 IP ({addr_str})，已攔截"
    return False, ""


def validate_public_http_url(
    url: str,
    *,
    resolve_dns: bool = True,
    allow_http: bool = True,
) -> tuple[bool, str]:
    """Validate that `url` is a clean public HTTP(S) URL with no embedded credentials or private-IP target."""
    raw = str(url or "").strip()
    if not raw or len(raw) > 4096:
        return False, "無效或過長的 URL"
    parsed = urllib.parse.urlparse(raw)
    allowed_schemes = ("http", "https") if allow_http else ("https",)
    if parsed.scheme.lower() not in allowed_schemes:
        return False, f"僅允許 {'/'.join(allowed_schemes)} 協定"
    if parsed.username or parsed.password:
        return False, "不允許在 URL 中夾帶帳密"
    host = parsed.hostname or ""
    if not host:
        return False, "缺少主機名稱"
    try:
        port = parsed.port
    except ValueError:
        return False, "無效的連接埠"
    if port is not None and not (1 <= port <= 65535):
        return False, "無效的連接埠範圍"
    blocked, reason = is_private_or_local_host(host, resolve_dns=resolve_dns)
    if blocked:
        return False, reason
    return True, ""


def is_cloud_metadata_or_unspecified_host(host: str, *, resolve_dns: bool = True) -> tuple[bool, str]:
    """Block cloud metadata (169.254.169.254 / link-local) and unspecified (0.0.0.0 / ::) targets
    while intentionally allowing loopback and RFC1918 LAN hosts for local OpenAI-compatible servers.
    """
    h = str(host or "").strip().lower().rstrip(".")
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    if not h:
        return True, "空主機名稱"
    if h in _METADATA_HOSTNAMES or h.endswith(".google.internal"):
        return True, f"拒絕連線至雲端 Metadata 主機：{h}"

    def _is_meta_or_unspec(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
        for cand in _unwrap_ip(ip_obj):
            if cand.is_link_local or cand.is_unspecified or cand.is_multicast:
                return True
        return False

    try:
        ip_obj = ipaddress.ip_address(h)
        if _is_meta_or_unspec(ip_obj):
            return True, f"拒絕連線至 Link-Local / Metadata / 未指定 IP：{h}"
        return False, ""
    except ValueError:
        pass

    if not resolve_dns:
        return False, ""

    try:
        infos = socket.getaddrinfo(h, None, type=socket.SOCK_STREAM)
    except OSError:
        # Leave DNS resolution errors to urllib so local/offline errors stay clear
        return False, ""

    for info in infos:
        addr_str = str(info[4][0]).split("%", 1)[0]
        try:
            ip_obj = ipaddress.ip_address(addr_str)
        except ValueError:
            continue
        if _is_meta_or_unspec(ip_obj):
            return True, f"主機 {h} 解析至 Link-Local / Metadata / 未指定 IP ({addr_str})，已攔截"
    return False, ""


def _origin_tuple(url: str) -> tuple[str, str, int]:
    p = urllib.parse.urlparse(url)
    scheme = (p.scheme or "").lower()
    host = (p.hostname or "").lower()
    port = p.port
    if port is None:
        port = 443 if scheme == "https" else 80
    return (scheme, host, port)


class CrossOriginAuthStripRedirectHandler(urllib.request.HTTPRedirectHandler):
    """HTTPRedirectHandler that validates each redirect target and strips auth headers on cross-origin hops."""

    def __init__(self, validator: Callable[[str], tuple[bool, str]] | None = None) -> None:
        super().__init__()
        self._validator = validator

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urljoin(req.full_url, str(newurl or "").strip())
        parsed = urllib.parse.urlparse(target)
        if parsed.scheme.lower() not in ("http", "https"):
            raise urllib.error.URLError(f"重導向協定不被允許：{parsed.scheme}")
        if self._validator is not None:
            ok, reason = self._validator(target)
            if not ok:
                raise urllib.error.URLError(f"重導向目標被安全規則攔截：{reason}")
        new_req = super().redirect_request(req, fp, code, msg, headers, target)
        if new_req is not None and _origin_tuple(req.full_url) != _origin_tuple(target):
            for hdr in ("Authorization", "Proxy-Authorization", "Cookie", "X-Api-Key"):
                new_req.remove_header(hdr)
                new_req.unredirected_hdrs.pop(hdr, None)
                new_req.unredirected_hdrs.pop(hdr.lower(), None)
        return new_req


# ---------------------------------------------------------------------------
# 4. Fail-closed isolated incognito CDP BrowserContext
# ---------------------------------------------------------------------------

_BLOCKED_CANVAS_NET_URLS = [
    "http://*",
    "https://*",
    "ws://*",
    "wss://*",
    "ftp://*",
]


@contextlib.contextmanager
def isolated_cdp_session(client: Any, *, block_network: bool = False) -> Iterator[Any]:
    """Open a background tab inside a disposable incognito CDP `BrowserContext`.

    Fail-closed: raises `RuntimeError` if `Target.createBrowserContext` is unavailable
    and NEVER falls back to the user's logged-in main Chrome profile.
    """
    bsess = client.get_browser_session()
    if bsess is None:
        raise RuntimeError("CDP browser session 不可用，拒絕回退至主 Chrome Profile")
    ctx_id = ""
    target_id = ""
    try:
        ctx_res = bsess.call("Target.createBrowserContext", {"disposeOnDetach": True}, timeout=5.0)
        ctx_id = str((ctx_res or {}).get("browserContextId") or "")
        if not ctx_id:
            raise RuntimeError("建立隔離 BrowserContext 失敗")
        t_res = bsess.call(
            "Target.createTarget",
            {"url": "about:blank", "background": True, "browserContextId": ctx_id},
            timeout=10.0,
        )
        target_id = str((t_res or {}).get("targetId") or "")
        if not target_id:
            raise RuntimeError("建立隔離 CDP 分頁失敗")
        iso_tab = None
        for _ in range(10):
            iso_tab = next((t for t in client.list_tabs() if t.get("id") == target_id), None)
            if iso_tab is not None:
                break
            time.sleep(0.15)
        if iso_tab is None:
            raise RuntimeError("無法取得隔離 CDP 分頁句柄")
        sess = client.get_session(iso_tab)
        if block_network:
            sess.call("Network.enable", {}, timeout=5.0)
            sess.call("Network.setBlockedURLs", {"urls": list(_BLOCKED_CANVAS_NET_URLS)}, timeout=5.0)
        yield sess
    finally:
        if target_id:
            for fn in (
                lambda: client.close_child_tabs(target_id),
                lambda: client.drop_tab_sessions(target_id),
                lambda: bsess.call("Target.closeTarget", {"targetId": target_id}, timeout=5.0),
            ):
                with contextlib.suppress(Exception):
                    fn()
        if ctx_id:
            with contextlib.suppress(Exception):
                bsess.call("Target.disposeBrowserContext", {"browserContextId": ctx_id}, timeout=5.0)


# ---------------------------------------------------------------------------
# 5. Secret redaction helper
# ---------------------------------------------------------------------------

_SECRET_REDACT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # OpenAI / Anthropic / Stripe-like sk-* keys
    (re.compile(r"\bsk-(?:proj-|ant-[A-Za-z0-9_-]*|live-|test-)?[A-Za-z0-9_-]{16,}\b"), "[REDACTED_API_KEY]"),
    # Google API keys
    (re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b"), "[REDACTED_GOOGLE_KEY]"),
    # GitHub tokens
    (re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b"), "[REDACTED_GH_TOKEN]"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_]{22,}\b"), "[REDACTED_GH_TOKEN]"),
    # Slack tokens
    (re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{16,}\b"), "[REDACTED_SLACK_TOKEN]"),
    # Discord bot tokens
    (re.compile(r"\b[A-Za-z0-9_-]{20,32}\.[A-Za-z0-9_-]{5,10}\.[A-Za-z0-9_-]{20,60}\b"), "[REDACTED_TOKEN]"),
    # Bearer authorization tokens
    (re.compile(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}"), r"\1[REDACTED]"),
    # Key=Value style secrets
    (
        re.compile(
            r"(?i)((?:api[_-]?key|access[_-]?token|oauth[_-]?token|bot[_-]?token|secret|password|passwd|x-agy-token)\s*[:=]\s*['\"]?)([^\s'\",;}{]{8,})"
        ),
        r"\1[REDACTED]",
    ),
)


def redact_secrets(text: str) -> str:
    """Mask common API keys, bearer tokens, Discord tokens, and credential key-value pairs."""
    s = str(text or "")
    if not s:
        return s
    for pat, repl in _SECRET_REDACT_PATTERNS:
        s = pat.sub(repl, s)
    return s


# ---------------------------------------------------------------------------
# 6. Pre-ffprobe / ffmpeg playlist smuggling detector
# ---------------------------------------------------------------------------

_PLAYLIST_SMUGGLE_RE = re.compile(
    rb"(?:^|[\r\n])\s*(?:#EXTM3U\b|#EXT-X-|ffconcat\s+version\b)",
    re.IGNORECASE,
)


def is_ffmpeg_playlist_smuggling(path: Path | str) -> bool:
    """Return True if a file's leading bytes look like an HLS (#EXTM3U) or ffconcat playlist."""
    try:
        p = Path(path)
        if not p.is_file():
            return False
        with p.open("rb") as f:
            head = f.read(4096)
        if not head:
            return False
        return bool(_PLAYLIST_SMUGGLE_RE.search(head))
    except OSError:
        return False
