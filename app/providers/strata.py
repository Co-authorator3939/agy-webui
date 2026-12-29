"""Local OpenAI-compatible provider."""
from __future__ import annotations

import json
import os
import time
import math
from ..local_transport import open_model
from ..workspaces import _is_link
from .usage import strata_usage
from .sequence import mark
import uuid
import urllib.request
from pathlib import Path
from typing import Any, Iterator

DEFAULT_STRATA_URL = "http://127.0.0.1:8069/v1"


def _resolve_base_url(data_dir: Path, base_url: str | None = None) -> str:
    if base_url:
        return base_url.rstrip("/")
    env_url = os.environ.get("AGY_LOCAL_LLM_URL", "").strip()
    if env_url:
        return env_url.rstrip("/")
    cfg_path = Path(data_dir) / "local_config.json"
    if cfg_path.is_file():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            url = str((cfg or {}).get("localLlmUrl") or "").strip()
            if url.startswith(("http://", "https://")):
                return url.rstrip("/")
        except (OSError, ValueError):
            pass
    return DEFAULT_STRATA_URL


EFFORTS = ("default", "off", "low", "medium", "high", "xhigh")


def thinking_options(effort, legacy):
    if effort is None:
        return {"enable_thinking": True} if legacy else {}
    if effort == "default":
        return {}
    if effort == "off":
        return {"enable_thinking": False}
    return {"enable_thinking": True, "reasoning_effort": effort}


def local_settings(raw):
    if raw is None:
        return {}
    limits = {"temperature": (0, 2), "top_p": (0.01, 1), "max_tokens": (1, 32768)}
    if not isinstance(raw, dict) or raw.keys() - limits.keys() - {"effort", "modelId", "useWorkspaceRules"}:
        raise ValueError("本地模型設定無效")
    for key, value in raw.items():
        if key == "effort" and value in EFFORTS:
            continue
        if key == "useWorkspaceRules" and type(value) is bool:
            continue
        if key == "modelId" and isinstance(value, str) and 0 < len(value) <= 256 and value.isprintable():
            continue
        if key not in limits:
            raise ValueError(f"{key} 本地模型選項無效")
        low, high = limits[key]
        if (type(value) not in (int, float) or not low <= value <= high or
                not math.isfinite(value) or (key == "max_tokens" and type(value) is not int)):
            raise ValueError(f"{key} 超出本地模型設定範圍")
    return raw.copy()


class StrataProvider:
    def __init__(self, data_dir: Path, base_url: str | None = None, *, api_key="") -> None:
        self.base_url = _resolve_base_url(data_dir, base_url)
        self.fixed_url = bool(os.environ.get("AGY_LOCAL_LLM_URL", "").strip())
        self._keyed_base = self.base_url if self.fixed_url else ""
        self._api_key = api_key
        self.sessions_dir = Path(data_dir) / "strata_sessions"
        self.sessions_dir.mkdir(parents=True, exist_ok=True)
        self._model_cache = ""
        self._contexts = {}

    def open(self, req, *, timeout):
        return open_model(req, timeout=timeout, key=self._api_key, keyed_base=self._keyed_base)

    def health(self, timeout=2.5) -> dict[str, Any]:
        t0 = time.perf_counter()
        try:
            with self.open(urllib.request.Request(f"{self.base_url}/models"), timeout=timeout) as r:
                d = json.loads(r.read().decode("utf-8"))
            ms = int((time.perf_counter() - t0) * 1000)
            entries = [m for m in d.get("data") or [] if isinstance(m, dict)
                       and isinstance(m.get("id"), str) and m["id"]]
            models = [m["id"] for m in entries]
            contexts = {}
            for m in entries:
                meta = m.get("meta")
                cap = meta.get("n_ctx") if isinstance(meta, dict) else None
                if type(cap) is int and cap > 0:
                    contexts[m["id"]] = cap
            self._contexts = contexts
            self._model_cache = models[0] if models else ""
            return {"online": True, "latencyMs": ms, "model": self._model_cache or "local:strata",
                    "models": models, "contexts": contexts}
        except Exception as exc:
            return {"online": False, "latencyMs": None, "model": self._model_cache or "local:strata", "error": str(exc)}

    def _session_file(self, sid: str) -> Path:
        safe = "".join(ch for ch in sid if ch.isalnum() or ch in ("_", "-"))[:80] or f"strata_{int(time.time())}"
        return self.sessions_dir / f"{safe}.json"

    def list_sessions(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for fp in sorted(self.sessions_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
            try:
                d = json.loads(fp.read_text(encoding="utf-8"))
                out.append({
                    "id": d.get("id") or fp.stem,
                    "provider": "strata",
                    "title": d.get("title") or "本地對話",
                    "cwd": d.get("cwd") or "",
                    "updatedAt": str(d.get("updatedAt") or "").replace("T", " ")[:16],
                    "model": d.get("model") or self._model_cache or "local:strata",
                })
            except Exception:
                continue
        return out

    def create_session(self, cwd: str, title: str = "本地對話") -> dict[str, Any]:
        sid = f"strata_{uuid.uuid4().hex}"
        rec = {
            "id": sid,
            "provider": "strata",
            "title": title,
            "cwd": cwd,
            "updatedAt": time.strftime("%Y-%m-%d %H:%M"),
            "model": self._model_cache or "local:strata",
            "messages": [],
        }
        self._session_file(sid).write_text(json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
        return rec

    def get_history(self, sid: str) -> list[dict[str, Any]]:
        fp = self._session_file(sid)
        if not fp.is_file():
            return []
        try:
            messages = json.loads(fp.read_text(encoding="utf-8")).get("messages") or []
            for msg in messages:
                if note := msg.get("limitNotice"):
                    msg["text"] += note
                    mark(msg["parts"], "text", note)
            return messages
        except Exception:
            return []

    def delete_session(self, sid: str) -> None:
        fp = self._session_file(sid)
        if fp.is_file():
            fp.unlink(missing_ok=True)

    def stream_chat(self, sid: str, cwd: str, user_text: str, thinking: bool = False, images: list[dict[str, Any]] | None = None, settings=None) -> Iterator[dict[str, Any]]:
        fp = self._session_file(sid)
        if fp.is_file():
            rec = json.loads(fp.read_text(encoding="utf-8"))
        else:
            rec = {"id": sid, "provider": "strata", "title": user_text[:40] or "本地對話", "cwd": cwd, "messages": []}
        if not rec.get("messages"):
            rec["title"] = (user_text.splitlines()[0] if user_text else "本地對話")[:48]
        rec["messages"].append({"role": "user", "text": user_text, "images": images or [], "ts": time.strftime("%H:%M")})
        sys_prompt = os.environ.get("AGY_LOCAL_SYSTEM_PROMPT") or "請依使用者使用的語言，清楚、準確地回答問題。"
        options = local_settings(settings)
        model = options.pop("modelId", None)
        if model:
            # Never silently substitute a different model for a queued request.
            catalog = self.health()
            if model not in catalog.get("models", []):
                yield {"type": "error", "failed": True, "error": "指定的本地模型目前無法使用，請重新整理模型清單。"}
                return
        else:
            model = self._model_cache or self.health().get("model") or "local:strata"
        effort = options.pop("effort", None)
        if options.pop("useWorkspaceRules", False) and cwd:
            for rf in ("AGENTS.md", "GEMINI.md"):
                rp = Path(cwd) / rf
                if not _is_link(rp) and rp.is_file():
                    try:
                        sys_prompt += f"\n\n[目前工作區規則 ({rf})]\n" + rp.read_text(encoding="utf-8", errors="replace")[:2500]
                    except OSError:
                        pass
                    break
        api_msgs: list[dict[str, Any]] = [{"role": "system", "content": sys_prompt}]
        # Keep complete recent exchanges. Budget conservatively in UTF-8 bytes.
        capacity = self._contexts.get(model) or 32768
        budget = capacity - options.get("max_tokens",2048) - len(sys_prompt.encode()) - 512
        budget -= len(user_text.encode()) + 2048 * len(images or [])
        history = []
        for m in reversed(rec["messages"][:-1]):
            text = m.get("text") or ""
            budget -= len(text.encode()) + 24
            if budget < 0:
                break
            history.append({"role":m["role"], "content":text})
        if history and history[-1]["role"]=="assistant":
            history.pop()
        api_msgs.extend(reversed(history))
        if images:
            content_parts: list[dict[str, Any]] = []
            if user_text:
                content_parts.append({"type": "text", "text": user_text})
            for img in images:
                if img.get("data") and img.get("mimeType"):
                    content_parts.append({"type": "image_url", "image_url": {"url": f"data:{img['mimeType']};base64,{img['data']}"}})
            api_msgs.append({"role": "user", "content": content_parts})
        else:
            api_msgs.append({"role": "user", "content": user_text})

        payload = {
            "model": model,
            "messages": api_msgs,
            "stream": True,
            "stream_options": {"include_usage": True},
            "max_tokens": 2048,
            **options,
        }
        if extra := thinking_options(effort, thinking):
            payload["chat_template_kwargs"] = extra
        req = urllib.request.Request(
            f"{self.base_url}/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        full_text: list[str] = []
        full_thought: list[str] = []
        parts = []
        stats = {}
        complete = limited = False
        try:
            with self.open(req, timeout=180) as resp:
                yield {"type": "sent"}
                for raw_line in resp:
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line.startswith("data:"):
                        continue
                    body = line[5:].strip()
                    if body.lower() in ("", "ping", "heartbeat", "keep-alive"):
                        continue
                    if body == "[DONE]":
                        complete = True
                        break
                    try:
                        chunk = json.loads(body)
                    except json.JSONDecodeError:
                        raise ValueError("無法解析本地模型串流")
                    if chunk.get("error"):
                        raise ValueError("本地模型回報錯誤，請查看模型服務日誌")
                    if chunk.get("usage"):
                        stats = strata_usage(chunk["usage"])
                        timing = chunk.get("timings")
                        if isinstance(timing, dict):
                            tokens, ms = timing.get("predicted_n"), timing.get("predicted_ms")
                            if type(tokens) is int and tokens > 0 and type(ms) in (float, int) and 0 < ms < 86400000:
                                stats["replySample"] = dict(tokens=tokens, ms=ms)
                        stats["ctxMax"] = self._contexts.get(model)
                        stats["model"] = model
                        if stats:
                            yield {"type": "usage", "stats": stats}
                    choice = (chunk.get("choices") or [{}])[0]
                    if choice.get("finish_reason"):
                        complete = True
                        limited |= choice["finish_reason"] == "length"
                    delta = choice.get("delta") or {}
                    rt = delta.get("reasoning_content") or ""
                    if rt:
                        mark(parts, "thought", rt)
                        full_thought.append(rt)
                        yield {"type": "thought", "text": rt}
                    ct = delta.get("content") or ""
                    if ct:
                        mark(parts, "text", ct)
                        full_text.append(ct)
                        yield {"type": "text", "text": ct}
        except Exception as exc:
            yield {"type": "error", "error": f"本地模型連線失敗：{exc}"}
            return

        if not complete:
            yield {"type": "error", "error": "本地模型連線提前中斷，結果待確認"}
            return
        note = ""
        if limited:
            note = "模型回報長度限制。可在「溫度與取樣」提高回覆上限，或縮短對話內容。"
            if not "".join(full_text).strip():
                yield {"type": "error", "failed": True, "error": note}
                return
            note = "\n\n⚠ " + note
            yield {"type": "text", "text": note}
        rec["messages"].append({
            "role": "assistant",
            **({"limitNotice": note} if note else {}),
            "at": time.time(),
            "text": "".join(full_text),
            "model": model,
            "stats": stats,
            "thought": "".join(full_thought),
            "parts": parts,
            "ts": time.strftime("%H:%M"),
        })
        rec["updatedAt"] = time.strftime("%Y-%m-%d %H:%M")
        rec["model"] = model
        tmp = fp.with_suffix("." + uuid.uuid4().hex + ".tmp")
        try:
            tmp.write_text(json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
            for attempt in range(5):
                try:
                    tmp.replace(fp)
                    break
                except PermissionError:
                    if attempt == 4:
                        raise
                    time.sleep(0.015 * (attempt + 1))
        except OSError:
            yield {"type":"error","failed":True,"error":"無法儲存本地對話，請檢查檔案占用或權限。"}
            return
        finally:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
        yield {"type": "done", "stopReason": "length" if limited else "end_turn"}

    def explain(self, text: str, source: str = "") -> str:
        """Zero-history explanation via the selected model."""
        model = self._model_cache or self.health().get("model") or "local:strata"
        payload = {
            "model": model,
            "messages": [
                {"role": "system", "content": "你是隨堂解惑小幫手。請用白話繁體中文精簡講解重點，不要用難懂黑話。"},
                {"role": "user", "content": f"來源：{source}\n\n{text[:7000]}"},
            ],
            "stream": False,
            "max_tokens": 1200,
        }
        req = urllib.request.Request(
            f"{self.base_url}/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.open(req, timeout=60) as resp:
            d = json.loads(resp.read().decode("utf-8"))
        return (((d.get("choices") or [{}])[0]).get("message") or {}).get("content") or "（無回覆）"
