"""Explain permission requests locally without sharing command bodies or credentials."""
import ipaddress
import re
from urllib.parse import urlsplit


def _is_local_or_lan_host(hostname: str | None) -> bool:
    if not hostname:
        return False
    host = hostname.strip().lower()
    if host == "localhost" or host.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(host)
        return bool(
            (ip.is_loopback or ip.is_private)
            and not ip.is_unspecified
            and not ip.is_multicast
            and not ip.is_link_local
        )
    except ValueError:
        return False


# Only describe recognised actions. Raw commands may include pasted files,
# environment variables, account identifiers and arbitrary inline scripts.
_ACTIONS = {
    "read files or list a directory": r"\b(get-content|get-childitem|select-string|read_text|read_bytes|cat|rg)\b",
    "create or change files": r"\b(set-content|new-item|out-file|write_text|write_bytes|copy-item|move-item)\b",
    "delete files": r"\b(remove-item|unlink|rmtree|rm|del)\b",
    "run automated tests": r"\b(unittest|pytest|browser_delivery|native_smoke|browser_smoke)\b",
    "run a program or script": r"\b(python\d*|powershell|pwsh|node|start-process|subprocess)\b",
    "make a network request": r"\b(https?|urlopen|invoke-webrequest|curl|fetch)\b",
    "install packages": r"\b(npm|pip|winget)\s+install\b",
    "use version control": r"\bgit\b",
}


def explain_request(provider, request):
    url = urlsplit(provider.base_url)
    if url.scheme not in ("http", "https") or not _is_local_or_lan_host(url.hostname):
        raise ValueError("目前未設定可用的本地說明服務")
    parts = [name for name, pattern in _ACTIONS.items()
             if re.search(pattern, request.get("title", ""), re.I)]
    if request.get("kind") in ("edit", "delete", "move"):
        parts.append("modify files")
    if request.get("grantRoot"):
        parts.append("extend writable location")
    # Only send generic action names and scope, never arbitrary user/agent text.
    if not parts:
        parts.append("use a tool with unspecified effects")
    if request.get("kind") == "execute":
        parts.append("execute a command with additional permission")
    return provider.explain(
        "請用繁體中文一句話說明這次工具可能想做什麼、有什麼影響。最多 70 字，不替人決定是否批准。"
        "僅有動作類別，勿推測特定檔名或目的。\n" + ", ".join(parts),
        "工具權限審核"
    )[:260]
