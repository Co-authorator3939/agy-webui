"""Pure-stdlib Chrome DevTools Protocol (CDP) core package."""

from .transport import WS, CDPSession
from .browser import BrowserClient, DEFAULT_CDP_URL, CDP_DENY, check_url_allowed, normalize_tab
from .actions import ACTION_HANDLERS, run_action

__all__ = [
    "WS",
    "CDPSession",
    "BrowserClient",
    "DEFAULT_CDP_URL",
    "CDP_DENY",
    "check_url_allowed",
    "normalize_tab",
    "ACTION_HANDLERS",
    "run_action",
]
