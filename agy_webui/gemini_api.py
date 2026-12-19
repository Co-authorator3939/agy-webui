#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Google AI Studio (Gemini REST API) Direct Channel — pure Python 3.12 stdlib.

Provides a zero-dependency direct bridge to Google's Generative Language REST API
(`generativelanguage.googleapis.com/v1beta`) so cats whose Antigravity slots are
retired or quota-constrained (e.g., Gemini 3.8 Flash / Gemini 4 Hydrogen on AI Studio
Free Tier 20 RPD, or Gemini 4 Argon on Paid Tier) can keep writing diaries, chatting
in cat-house rooms, and joining bedtime tea parties without consuming Antigravity quota.

Security:
- API Key is stored strictly inside `data/gemini_api_config.json` (protected user data,
  excluded from clean shell exports).
- Never logged or returned in plaintext by `get_config(mask_key=True)`.
"""

from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from security_utils import atomic_write_text, Callable

API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"

SUPPORTED_CAT_IDS = ("38f", "4h", "4a", "4c", "4n")

DEFAULT_MODEL_MAP: dict[str, str] = {
    "38f": "gemini-3.8-flash",
    "4h": "gemini-4-hydrogen",
    "4a": "gemini-4-argon",
    "4c": "gemini-4-carbon",
    "4n": "gemini-4-neon",
}

DEFAULT_CAT_ROUTES: dict[str, bool] = {
    "38f": True,   # AI Studio Free Tier: 5 RPM / 250K TPM / 20 RPD
    "4h": True,    # AI Studio Free Tier: 5 RPM / 250K TPM / 20 RPD
    "4a": False,   # AI Studio Paid Tier 1 (~NT$1.8 / diary)
    "4c": False,   # AI Studio Paid Tier 1
    "4n": False,   # AI Studio Paid Tier 1
}

FREE_TIER_MODELS = {"gemini-3.8-flash", "gemini-4-hydrogen"}


def _mask_api_key(key: str) -> str:
    raw = str(key or "").strip()
    if not raw:
        return ""
    if len(raw) <= 10:
        return raw[:2] + "••••" + raw[-2:]
    return raw[:6] + "••••••••" + raw[-4:]


def _today_str() -> str:
    return time.strftime("%Y-%m-%d")


class GeminiApiEngine:
    """Thread-safe Google AI Studio REST client with per-cat routing and daily usage tracking."""

    def __init__(
        self,
        data_dir: Path,
        broadcast_fn: Callable[[str, Any], None] | None = None,
    ) -> None:
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.config_path = self.data_dir / "gemini_api_config.json"
        self._broadcast = broadcast_fn or (lambda _ev, _payload: None)
        self._lock = threading.RLock()
        self._config = self._load_config()

    def _default_config(self) -> dict[str, Any]:
        return {
            "enabled": True,
            "apiKey": "",
            "catRoutes": dict(DEFAULT_CAT_ROUTES),
            "modelMap": dict(DEFAULT_MODEL_MAP),
            "thinkingBudget": 1024,
            "dailySoftCap": 18,
            "dailyUsage": {"date": _today_str(), "byModel": {}},
            "lastTest": None,
        }

    def _load_config(self) -> dict[str, Any]:
        cfg = self._default_config()
        if not self.config_path.is_file():
            return cfg
        try:
            raw = json.loads(self.config_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cfg["enabled"] = bool(raw.get("enabled", True))
                cfg["apiKey"] = str(raw.get("apiKey") or "").strip()
                if isinstance(raw.get("catRoutes"), dict):
                    for cid in SUPPORTED_CAT_IDS:
                        if cid in raw["catRoutes"]:
                            cfg["catRoutes"][cid] = bool(raw["catRoutes"][cid])
                if isinstance(raw.get("modelMap"), dict):
                    for cid in SUPPORTED_CAT_IDS:
                        val = str(raw["modelMap"].get(cid) or "").strip()
                        if val:
                            cfg["modelMap"][cid] = val[:80]
                try:
                    cfg["thinkingBudget"] = max(0, min(8192, int(raw.get("thinkingBudget", 1024))))
                except (TypeError, ValueError):
                    cfg["thinkingBudget"] = 1024
                try:
                    cfg["dailySoftCap"] = max(1, min(500, int(raw.get("dailySoftCap", 18))))
                except (TypeError, ValueError):
                    cfg["dailySoftCap"] = 18
                du = raw.get("dailyUsage")
                if isinstance(du, dict) and du.get("date") == _today_str() and isinstance(du.get("byModel"), dict):
                    cfg["dailyUsage"] = {"date": _today_str(), "byModel": dict(du["byModel"])}
                if isinstance(raw.get("lastTest"), dict):
                    cfg["lastTest"] = dict(raw["lastTest"])
        except Exception:
            pass
        return cfg

    def _save_config_locked(self) -> None:
        atomic_write_text(
            self.config_path,
            json.dumps(self._config, ensure_ascii=False, indent=2),
            secret=True,
        )

    def _ensure_today_usage_locked(self) -> dict[str, Any]:
        today = _today_str()
        du = self._config.get("dailyUsage")
        if not isinstance(du, dict) or du.get("date") != today or not isinstance(du.get("byModel"), dict):
            du = {"date": today, "byModel": {}}
            self._config["dailyUsage"] = du
        return du

    def get_config(self, *, mask_key: bool = True) -> dict[str, Any]:
        with self._lock:
            du = self._ensure_today_usage_locked()
            raw_key = str(self._config.get("apiKey") or "").strip()
            out: dict[str, Any] = {
                "ok": True,
                "enabled": bool(self._config.get("enabled", True)),
                "hasApiKey": bool(raw_key),
                "apiKeyMasked": _mask_api_key(raw_key) if raw_key else "",
                "ready": bool(self._config.get("enabled", True) and raw_key),
                "catRoutes": dict(self._config["catRoutes"]),
                "modelMap": dict(self._config["modelMap"]),
                "thinkingBudget": int(self._config.get("thinkingBudget", 1024)),
                "dailySoftCap": int(self._config.get("dailySoftCap", 18)),
                "dailyUsage": json.loads(json.dumps(du)),
                "lastTest": json.loads(json.dumps(self._config.get("lastTest"))) if self._config.get("lastTest") else None,
            }
            if not mask_key:
                out["apiKey"] = raw_key
            return out

    def update_config(self, patch: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(patch, dict):
            raise ValueError("Invalid config payload")
        with self._lock:
            if "enabled" in patch:
                self._config["enabled"] = bool(patch["enabled"])
            if patch.get("clearApiKey"):
                self._config["apiKey"] = ""
                self._config["lastTest"] = None
            elif "apiKey" in patch:
                new_key = str(patch.get("apiKey") or "").strip()
                # Ignore masked placeholder echoes like "AIza••••wxyz"
                if new_key and "••••" not in new_key:
                    self._config["apiKey"] = new_key
            if isinstance(patch.get("catRoutes"), dict):
                for cid in SUPPORTED_CAT_IDS:
                    if cid in patch["catRoutes"]:
                        self._config["catRoutes"][cid] = bool(patch["catRoutes"][cid])
            if isinstance(patch.get("modelMap"), dict):
                for cid in SUPPORTED_CAT_IDS:
                    val = str(patch["modelMap"].get(cid) or "").strip()
                    if val:
                        self._config["modelMap"][cid] = val[:80]
            if "thinkingBudget" in patch:
                try:
                    self._config["thinkingBudget"] = max(0, min(8192, int(patch["thinkingBudget"])))
                except (TypeError, ValueError):
                    pass
            if "dailySoftCap" in patch:
                try:
                    self._config["dailySoftCap"] = max(1, min(500, int(patch["dailySoftCap"])))
                except (TypeError, ValueError):
                    pass
            self._save_config_locked()
        snap = self.get_config(mask_key=True)
        self._broadcast("gemini_api_update", snap)
        return snap

    def is_ready(self) -> bool:
        with self._lock:
            return bool(self._config.get("enabled", True) and str(self._config.get("apiKey") or "").strip())

    def should_route_cat(self, cat_id: str) -> bool:
        cid = str(cat_id or "").strip().lower()
        if cid not in SUPPORTED_CAT_IDS:
            return False
        with self._lock:
            if not self._config.get("enabled", True):
                return False
            if not str(self._config.get("apiKey") or "").strip():
                return False
            return bool(self._config["catRoutes"].get(cid, False))

    def resolve_model_for_cat(self, cat_id: str, fallback: str = "gemini-3.8-flash") -> str:
        cid = str(cat_id or "").strip().lower()
        with self._lock:
            m = str(self._config["modelMap"].get(cid) or "").strip()
        if m:
            return m
        fb = str(fallback or "").strip()
        # Strip Antigravity effort suffixes like -low/-medium/-high
        for suf in ("-minimal", "-low", "-medium", "-high"):
            if fb.endswith(suf):
                fb = fb[: -len(suf)]
                break
        return fb or "gemini-3.8-flash"

    def _record_usage(self, model_id: str, prompt_tok: int, out_tok: int) -> None:
        with self._lock:
            du = self._ensure_today_usage_locked()
            bm = du["byModel"].setdefault(
                model_id,
                {"requests": 0, "promptTokens": 0, "outputTokens": 0},
            )
            bm["requests"] = int(bm.get("requests") or 0) + 1
            bm["promptTokens"] = int(bm.get("promptTokens") or 0) + max(0, int(prompt_tok or 0))
            bm["outputTokens"] = int(bm.get("outputTokens") or 0) + max(0, int(out_tok or 0))
            self._save_config_locked()

    def _friendly_http_error(self, code: int, detail: str, model_id: str) -> str:
        low = detail.lower()
        if code == 400 and ("api_key_invalid" in low or "api key not valid" in low):
            return "API Key 無效，請確認是否完整複製 Google AI Studio 的金鑰（以 AIza 開頭）"
        if code == 403:
            return f"API Key 沒有存取 {model_id} 的權限（HTTP 403）"
        if code == 404:
            return f"AI Studio 找不到模型 `{model_id}`（HTTP 404），請檢查模型名稱"
        if code == 429 or "resource_exhausted" in low or "quota" in low:
            if model_id in FREE_TIER_MODELS:
                return f"{model_id} 免費額度（5 RPM / 20 RPD）暫時用完或觸發限流（HTTP 429），稍候或明日會自動恢復"
            return f"{model_id} 額度不足或未開通付費層（HTTP 429：免費層為 0/0，需於 AI Studio 綁定帳單才能使用此模型）"
        if code == 503:
            return f"{model_id} 目前 Google 伺服器 503 高負載（未重試以保護 20 RPD 額度），稍後再試或改走 Antigravity"
        if code in (500, 502, 504):
            return f"Google AI Studio 伺服器暫時忙碌（HTTP {code}），稍後重試即可"
        # Extract Google JSON error message if present
        try:
            obj = json.loads(detail)
            msg = str((obj.get("error") or {}).get("message") or "").strip()
            if msg:
                return f"AI Studio HTTP {code}: {msg[:200]}"
        except Exception:
            pass
        return f"AI Studio HTTP {code}: {detail[:180]}"

    def test_connection(self, *, ping: bool = True, ping_model: str = "") -> dict[str, Any]:
        with self._lock:
            api_key = str(self._config.get("apiKey") or "").strip()
            model_map = dict(self._config["modelMap"])
        if not api_key:
            return {"ok": False, "error": "尚未輸入 Google AI Studio API Key"}

        t0 = time.monotonic()
        url = f"{API_BASE_URL}/models?pageSize=200"
        req = urllib.request.Request(
            url,
            headers={"x-goog-api-key": api_key, "Accept": "application/json"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=20.0) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
        except urllib.error.HTTPError as exc:
            detail = exc.read(1500).decode("utf-8", errors="replace")
            msg = self._friendly_http_error(exc.code, detail, "models")
            res = {"ok": False, "error": msg, "testedAt": time.strftime("%Y-%m-%d %H:%M:%S")}
            with self._lock:
                self._config["lastTest"] = res
                self._save_config_locked()
            self._broadcast("gemini_api_update", self.get_config(mask_key=True))
            return res
        except Exception as exc:
            res = {"ok": False, "error": f"無法連線至 Google AI Studio：{exc}", "testedAt": time.strftime("%Y-%m-%d %H:%M:%S")}
            with self._lock:
                self._config["lastTest"] = res
                self._save_config_locked()
            self._broadcast("gemini_api_update", self.get_config(mask_key=True))
            return res

        raw_models = data.get("models") if isinstance(data, dict) else []
        avail_names: set[str] = set()
        for m in raw_models or []:
            if not isinstance(m, dict):
                continue
            name = str(m.get("name") or "")
            if name.startswith("models/"):
                name = name[7:]
            if name:
                avail_names.add(name)

        cat_avail = {cid: (mid in avail_names) for cid, mid in model_map.items()}
        ping_info: dict[str, Any] = {}
        if ping:
            target_m = (ping_model or "").strip()
            if not target_m:
                for cand in (model_map.get("38f"), model_map.get("4h"), "gemini-3.8-flash", "gemini-4-hydrogen"):
                    if cand and cand in avail_names:
                        target_m = cand
                        break
            if target_m:
                try:
                    txt, meta = self.complete(
                        "請只回覆一個字：好",
                        model=target_m,
                        temperature=0.0,
                        max_tokens=32,
                        thinking_budget=0,
                        timeout=25.0,
                    )
                    ping_info = {
                        "model": target_m,
                        "ok": True,
                        "reply": txt[:40],
                        "elapsedSec": meta.get("elapsedSec", 0.0),
                    }
                except Exception as exc:
                    ping_info = {"model": target_m, "ok": False, "error": str(exc)}

        elapsed = round(time.monotonic() - t0, 2)
        res = {
            "ok": True,
            "testedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
            "elapsedSec": elapsed,
            "totalModels": len(avail_names),
            "catAvailable": cat_avail,
            "ping": ping_info,
        }
        with self._lock:
            self._config["lastTest"] = res
            self._save_config_locked()
        snap = self.get_config(mask_key=True)
        self._broadcast("gemini_api_update", snap)
        return {**res, "config": snap}

    def _post_generate_content(
        self,
        api_key: str,
        model_id: str,
        payload: dict[str, Any],
        timeout: float,
    ) -> dict[str, Any]:
        safe_model = urllib.parse.quote(model_id, safe=".-_")
        url = f"{API_BASE_URL}/models/{safe_model}:generateContent"
        req = urllib.request.Request(
            url,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={
                "x-goog-api-key": api_key,
                "Content-Type": "application/json",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))

    def complete(
        self,
        prompt: str,
        *,
        cat_id: str = "",
        model: str = "",
        system: str = "",
        temperature: float = 0.78,
        max_tokens: int = 2048,
        thinking_budget: int | None = None,
        timeout: float = 95.0,
        images: list[dict[str, str]] | None = None,
    ) -> tuple[str, dict[str, Any]]:
        """Run one generateContent turn against Google AI Studio REST API."""
        with self._lock:
            if not self._config.get("enabled", True):
                raise RuntimeError("Google AI Studio 直連通道目前處於停用狀態")
            api_key = str(self._config.get("apiKey") or "").strip()
            default_budget = int(self._config.get("thinkingBudget", 1024))
        if not api_key:
            raise RuntimeError("尚未設定 Google AI Studio API Key（請至右上角 ⚙️ 設定貼上金鑰）")

        model_id = (model or "").strip()
        if not model_id:
            model_id = self.resolve_model_for_cat(cat_id) if cat_id else "gemini-3.8-flash"
        if model_id.startswith("models/"):
            model_id = model_id[7:]

        parts: list[dict[str, Any]] = []
        for im in (images or [])[:4]:
            b64 = str((im or {}).get("dataBase64") or "").strip()
            mime = str((im or {}).get("mimeType") or "image/png").strip()
            if b64:
                parts.append({"inlineData": {"mimeType": mime, "data": b64}})
        parts.append({"text": str(prompt or "")})

        gen_cfg: dict[str, Any] = {
            "temperature": float(temperature),
            "maxOutputTokens": max(16, int(max_tokens)),
        }
        budget = default_budget if thinking_budget is None else int(thinking_budget)
        if budget > 0:
            gen_cfg["thinkingConfig"] = {"thinkingBudget": budget, "includeThoughts": True}
        elif budget == 0:
            gen_cfg["thinkingConfig"] = {"thinkingBudget": 0}

        payload: dict[str, Any] = {
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": gen_cfg,
        }
        if system.strip():
            payload["systemInstruction"] = {"parts": [{"text": system.strip()}]}

        t0 = time.monotonic()
        body: dict[str, Any] | None = None
        last_exc: Exception | None = None
        # IMPORTANT: Google AI Studio counts HTTP 503 failures against free-tier RPM/RPD quota!
        # Never blindly retry 5xx errors; only allow 1 fallback strip if thinkingConfig returns HTTP 400.
        retried_no_thinking = False
        while True:
            try:
                body = self._post_generate_content(api_key, model_id, payload, timeout=timeout)
                last_exc = None
                break
            except urllib.error.HTTPError as exc:
                detail = exc.read(1600).decode("utf-8", errors="replace")
                if (
                    not retried_no_thinking
                    and exc.code == 400
                    and "thinking" in detail.lower()
                    and "thinkingConfig" in gen_cfg
                ):
                    retried_no_thinking = True
                    payload2 = json.loads(json.dumps(payload))
                    payload2["generationConfig"].pop("thinkingConfig", None)
                    payload = payload2
                    gen_cfg = payload["generationConfig"]
                    continue
                last_exc = RuntimeError(self._friendly_http_error(exc.code, detail, model_id))
                break
            except Exception as exc:
                last_exc = RuntimeError(f"無法連線至 Google AI Studio ({model_id}): {exc}")
                break

        if last_exc is not None or body is None:
            raise (last_exc or RuntimeError(f"AI Studio ({model_id}) 呼叫失敗"))

        elapsed = max(0.05, time.monotonic() - t0)
        cands = body.get("candidates") or []
        if not cands:
            fb = body.get("promptFeedback") or {}
            block = fb.get("blockReason") or "empty candidates"
            raise RuntimeError(f"AI Studio ({model_id}) 未回傳內容：{block}")

        cand0 = cands[0] if isinstance(cands[0], dict) else {}
        content = cand0.get("content") or {}
        resp_parts = content.get("parts") or []
        ans_chunks: list[str] = []
        thought_chunks: list[str] = []
        for p in resp_parts:
            if not isinstance(p, dict):
                continue
            txt = str(p.get("text") or "")
            if not txt:
                continue
            if p.get("thought"):
                thought_chunks.append(txt)
            else:
                ans_chunks.append(txt)

        clean_text = "".join(ans_chunks).strip()
        reasoning = "\n".join(thought_chunks).strip()
        usage = body.get("usageMetadata") or {}
        prompt_tok = int(usage.get("promptTokenCount") or 0)
        cand_tok = int(usage.get("candidatesTokenCount") or 0)
        thought_tok = int(usage.get("thoughtsTokenCount") or 0)
        out_tok = cand_tok + thought_tok
        if out_tok <= 0:
            out_tok = max(1, (len(clean_text) + len(reasoning)) // 2)
        tps = round(out_tok / elapsed, 1)

        self._record_usage(model_id, prompt_tok, out_tok)
        self._broadcast("gemini_api_update", self.get_config(mask_key=True))

        return clean_text, {
            "model": f"aistudio:{model_id}",
            "rawModel": model_id,
            "promptTokens": prompt_tok,
            "completionTokens": cand_tok or out_tok,
            "thoughtTokens": thought_tok,
            "tps": tps,
            "elapsedSec": round(elapsed, 2),
            "reasoning": reasoning,
        }
