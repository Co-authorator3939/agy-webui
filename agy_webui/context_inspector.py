"""Zero-quota live Context X-Ray inspector for AGY WebUI.

Reads local `transcript.jsonl` / `transcript_full.jsonl` (for AGY cloud sessions)
and `LocalOpenAIEngine` session data (for local Strata chats) to let users inspect
exactly what is currently inside the active context window without spending any
cloud quota.
"""

from __future__ import annotations

import json
import re
import time
from pathlib import Path
from typing import Any

from paths_config import ANTIGRAVITY_ROOT, BRAIN_DIR as BRAIN_ROOT, MCP_DIR as MCP_ROOT
SAFE_SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{4,128}$")
USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>")

_SECRET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._\-+/=]{12,}"), r"\1[REDACTED]"),
    (re.compile(r"(?i)(cookie\s*[:=]\s*)[^\r\n]{16,}"), r"\1[REDACTED]"),
    (re.compile(r"\b(sk-[A-Za-z0-9_\-]{16,})\b"), "[REDACTED_KEY]"),
    (re.compile(r"\b(AIza[0-9A-Za-z_\-]{20,})\b"), "[REDACTED_API_KEY]"),
    (re.compile(r"\b(gh[pousr]_[A-Za-z0-9]{20,})\b"), "[REDACTED_GH_TOKEN]"),
    (re.compile(r"\b(xox[baprs]-[A-Za-z0-9\-]{16,})\b"), "[REDACTED_TOKEN]"),
]


def _redact_secrets(text: str) -> str:
    if not text:
        return ""
    out = text
    for pat, repl in _SECRET_PATTERNS:
        out = pat.sub(repl, out)
    return out


def _est_tokens(text: str) -> int:
    if not text:
        return 0
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    other = len(text) - cjk
    return max(1, int(cjk * 0.8 + other / 3.5))


def _preview(text: str, limit: int = 220) -> str:
    cleaned = re.sub(r"\s+", " ", (text or "").strip())
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: limit - 1] + "…"


def _extract_user_text(raw: str) -> str:
    if not raw:
        return ""
    m = USER_REQ_RE.search(raw)
    if m:
        return m.group(1).strip()
    return raw.strip()


def _read_tail_lines(path: Path, max_bytes: int = 2_000_000) -> tuple[list[str], bool]:
    st = path.stat()
    truncated = st.st_size > max_bytes
    read_bytes = min(st.st_size, max_bytes)
    with path.open("rb") as f:
        if truncated:
            f.seek(st.st_size - read_bytes)
        raw = f.read(read_bytes).decode("utf-8", errors="replace")
    lines = raw.splitlines()
    if truncated and lines:
        lines = lines[1:]
    return lines, truncated


def _infer_tool_label(prev_tool_names: list[str], content: str) -> str:
    if prev_tool_names:
        return prev_tool_names.pop(0)
    head = (content or "")[:240]
    if "The search for " in head:
        return "search_web"
    if "Showing lines " in head:
        return "read_file"
    if "Command exited with code" in head:
        return "run_command"
    if "Successfully wrote" in head or "Successfully edited" in head:
        return "edit/write_file"
    return "tool_output"


def _parse_capsule_sections(text: str) -> dict[str, Any]:
    """Extract high-level structure stats from a CHECKPOINT <CONTEXT_SUMMARY>."""
    artifacts_count = 0
    subagents_count = 0
    m_art = re.search(r"You have the (\d+) following artifacts", text)
    if m_art:
        artifacts_count = int(m_art.group(1))
    m_sub = re.search(r"# Subagents\s*\((\d+)\s+total\)", text)
    if m_sub:
        subagents_count = int(m_sub.group(1))

    sections: list[dict[str, Any]] = []
    heading_re = re.compile(r"(?m)^(#{1,2})\s+(.+?)\s*$")
    matches = list(heading_re.finditer(text))
    if matches:
        for idx, m in enumerate(matches):
            start = m.start()
            end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
            chunk = text[start:end]
            title = m.group(2).strip()[:60]
            sections.append({
                "title": title,
                "tokens": _est_tokens(chunk),
                "chars": len(chunk),
            })
    return {
        "artifactsMentioned": artifacts_count,
        "subagentsMentioned": subagents_count,
        "sections": sections[:16],
    }


def _collect_rules_and_env(session_id: str, cwd: str = "") -> dict[str, Any]:
    """Read local GEMINI.md, MCP server tool lists, and brain artifacts count (0 quota)."""
    gemini_info: dict[str, Any] = {"found": False, "path": "", "tokens": 0, "chars": 0, "content": ""}
    candidates: list[Path] = []
    if cwd:
        try:
            candidates.append(Path(cwd) / "GEMINI.md")
        except Exception:
            pass
    # Also check workspace root fallback (parent of agy_webui)
    ws_fallback = Path(__file__).resolve().parent.parent / "GEMINI.md"
    if ws_fallback not in candidates:
        candidates.append(ws_fallback)
    for p in candidates:
        try:
            if p.is_file():
                raw = p.read_text(encoding="utf-8", errors="replace")[:40000]
                safe = _redact_secrets(raw)
                gemini_info = {
                    "found": True,
                    "path": str(p),
                    "tokens": _est_tokens(safe),
                    "chars": len(safe),
                    "content": safe,
                }
                break
        except OSError:
            continue

    mcp_servers: list[dict[str, Any]] = []
    if MCP_ROOT.is_dir():
        try:
            for srv_dir in sorted(MCP_ROOT.iterdir(), key=lambda x: x.name.lower()):
                if not srv_dir.is_dir():
                    continue
                tools: list[str] = []
                schema_chars = 0
                for jf in sorted(srv_dir.glob("*.json"), key=lambda x: x.name.lower()):
                    tools.append(jf.stem)
                    try:
                        schema_chars += min(jf.stat().st_size, 65536)
                    except OSError:
                        pass
                mcp_servers.append({
                    "name": srv_dir.name,
                    "tools": tools,
                    "toolCount": len(tools),
                    "schemaTokens": max(0, int(schema_chars / 3.6)) if schema_chars else 0,
                })
        except OSError:
            pass

    artifacts_info: dict[str, Any] = {"totalFiles": 0, "userUploadedCount": 0, "recent": []}
    if SAFE_SESSION_RE.match(session_id or ""):
        brain_dir = BRAIN_ROOT / session_id
        if brain_dir.is_dir():
            try:
                files: list[tuple[float, str]] = []
                uploaded = 0
                for item in brain_dir.iterdir():
                    if item.name == ".system_generated":
                        continue
                    if item.name == ".user_uploaded" and item.is_dir():
                        try:
                            uploaded = sum(1 for _ in item.iterdir())
                        except OSError:
                            uploaded = 0
                        continue
                    if item.is_file():
                        try:
                            files.append((item.stat().st_mtime, item.name))
                        except OSError:
                            files.append((0.0, item.name))
                files.sort(reverse=True)
                artifacts_info = {
                    "totalFiles": len(files),
                    "userUploadedCount": uploaded,
                    "recent": [name for _, name in files[:12]],
                }
            except OSError:
                pass

    return {
        "geminiMd": gemini_info,
        "mcpServers": mcp_servers,
        "artifacts": artifacts_info,
        "systemNote": (
            "AGY CLI 底層固定系統提示詞與原生工具 Schema 內建於官方執行檔中（每輪恆定且命中高快取），"
            "不會寫入本機日誌；本透視鏡已完整呈現所有會動態變化、實際影響記憶與額度的本機上下文。"
        ),
    }


def _is_local_sid(session_id: str) -> bool:
    s = (session_id or "").strip()
    return s.startswith("local_") or s.startswith("local:")


def _format_local_tools_text(tools: list[dict[str, Any]]) -> str:
    if not tools:
        return ""
    lines: list[str] = []
    for i, t in enumerate(tools, 1):
        if not isinstance(t, dict):
            lines.append(str(t))
            continue
        title = str(t.get("title") or "tool").strip()
        status = str(t.get("status") or "").strip()
        raw_in = t.get("rawInput")
        raw_out = str(t.get("rawOutput") or "").strip()
        lines.append(f"▸ [{i}] {title}" + (f" ({status})" if status else ""))
        if isinstance(raw_in, dict) and raw_in:
            for ak, av in raw_in.items():
                sv = av if isinstance(av, str) else json.dumps(av, ensure_ascii=False)
                if len(sv) > 300:
                    sv = sv[:300] + "…"
                lines.append(f"  • {ak}: {sv}")
        elif raw_in:
            lines.append("  • input: " + str(raw_in)[:300])
        if raw_out:
            out_clean = _redact_secrets(raw_out)
            if len(out_clean) > 2500:
                out_clean = out_clean[:2500] + f"…(共 {len(raw_out):,} 字)"
            lines.append(f"  ↳ 輸出 ({len(raw_out):,} 字):\n    " + out_clean.replace("\n", "\n    "))
    return _redact_secrets("\n".join(lines))


def _inspect_local_session(session_id: str, local_llm: Any, cwd: str = "") -> dict[str, Any]:
    """Inspect a local Strata single-chat session (0 cloud quota)."""
    sess = local_llm.get_session(session_id) if local_llm and hasattr(local_llm, "get_session") else None
    if not sess:
        return {"ok": False, "error": "找不到本地對話資料"}

    cfg = local_llm.get_config() if hasattr(local_llm, "get_config") else {}
    ctx_snap = local_llm.get_context(session_id) if hasattr(local_llm, "get_context") else {}
    sys_prompt = _redact_secrets(str(cfg.get("systemPrompt") or "").strip())
    capsule_text = _redact_secrets(str(sess.get("compactSummary") or "").strip())
    all_messages = list(sess.get("messages") or [])
    anchor = int(sess.get("compactAnchor") or 0)
    if anchor < 0 or anchor > len(all_messages):
        anchor = 0

    max_window = int(ctx_snap.get("maxWindow") or cfg.get("maxContext") or cfg.get("maxContextTokens") or 262144)
    model_name = str(ctx_snap.get("model") or sess.get("model") or cfg.get("model") or "Strata (Local)")
    agent_mode = str(sess.get("agentMode") or cfg.get("agentMode") or "agent_readonly").strip().lower()

    compactions = list(sess.get("compactions") or [])
    last_compact_at = str(compactions[-1].get("at") or "") if compactions and isinstance(compactions[-1], dict) else ""

    items: list[dict[str, Any]] = []
    heavy: list[dict[str, Any]] = []
    tool_output_count = 0

    if capsule_text:
        cap_tok = _est_tokens(capsule_text)
        heavy.append({
            "id": "capsule",
            "stepIndex": -1,
            "category": "capsule",
            "label": "本地記憶膠囊 (/compact)",
            "tokens": cap_tok,
            "chars": len(capsule_text),
            "preview": _preview(capsule_text, 200),
            "createdAt": last_compact_at,
            "truncatedInCompact": False,
        })

    total_msg_tok = 0
    for idx in range(anchor, len(all_messages)):
        msg = all_messages[idx]
        role = str(msg.get("role") or "")
        if role not in ("user", "assistant"):
            continue
        content = _redact_secrets(str(msg.get("finalText") or msg.get("text") or msg.get("content") or ""))
        thinking = _redact_secrets(str(msg.get("thought") or msg.get("thinking") or ""))
        tools = list(msg.get("tools") or [])
        imgs = list(msg.get("images") or [])
        tool_output_count += len(tools)

        tool_chars = 0
        tool_names: list[str] = []
        for t in tools:
            if isinstance(t, dict):
                tn = str(t.get("title") or "").strip()
                if tn:
                    tool_names.append(tn)
                tool_chars += len(str(t.get("rawOutput") or "")) + len(str(t.get("rawInput") or ""))
        img_est_tok = len(imgs) * 480
        tok = _est_tokens(content) + int(_est_tokens(thinking) * 0.45) + int(tool_chars / 3.5) + img_est_tok
        total_msg_tok += tok

        if role == "user":
            label = "使用者訊息"
            cat = "dialogue"
        elif tools:
            uniq_tools = list(dict.fromkeys(tool_names))
            brief_tools = ", ".join(uniq_tools[:3]) + (f" +{len(uniq_tools) - 3}" if len(uniq_tools) > 3 else "")
            label = f"Strata 回覆（🔧 {len(tools)} 次：{brief_tools}）" if brief_tools else f"Strata 回覆（🔧 {len(tools)} 次工具）"
            cat = "tool"
        else:
            label = "本地模型 回覆"
            cat = "dialogue"

        preview_src = content or (f"[執行 {len(tools)} 次工具：" + ", ".join(tool_names[:4]) + "]" if tools else "") or thinking
        entry = {
            "id": f"local:{idx}",
            "stepIndex": idx,
            "kind": "user" if role == "user" else ("tool" if tools and not content else "assistant"),
            "category": cat,
            "label": f"#{idx + 1} {label}",
            "toolName": tool_names[0] if tool_names else "",
            "tokens": tok,
            "chars": len(content) + len(thinking) + tool_chars,
            "preview": _preview(preview_src, 220),
            "createdAt": str(msg.get("createdAt") or msg.get("ts") or ""),
            "mediaCount": len(imgs),
            "truncatedInCompact": False,
        }
        items.append(entry)
        heavy.append(entry)

    sys_tok = _est_tokens(sys_prompt)
    cap_tok = _est_tokens(capsule_text)
    est_total = sys_tok + cap_tok + total_msg_tok
    total_tok = int(ctx_snap.get("totalContextTokens") or est_total)
    used_pct = float(ctx_snap.get("usedPct") if ctx_snap.get("usedPct") is not None else round(min(100.0, (total_tok / max(1, max_window)) * 100.0), 1))
    cache_hit_pct = float(ctx_snap.get("cacheHitPct") or 0.0)
    heavy.sort(key=lambda x: int(x.get("tokens") or 0), reverse=True)

    segs = list(((ctx_snap.get("breakdown") or {}).get("segments")) or [])
    if not segs:
        segs = [{"key": "system", "label": "本地系統提示詞", "tokens": sys_tok, "color": "#94a3b8"}]
        if cap_tok > 0:
            segs.append({"key": "capsule", "label": "記憶膠囊", "tokens": cap_tok, "color": "#2dd4bf"})
        segs.append({"key": "messages", "label": "視窗對話", "tokens": total_msg_tok, "color": "#38bdf8"})

    # Expose active local agent tools in the Rules & System tab
    local_tool_groups: list[dict[str, Any]] = []
    if agent_mode != "chat":
        try:
            from openai_client import LOCAL_AGENT_TOOLS_READONLY, LOCAL_AGENT_TOOLS_WRITE  # type: ignore
            active_tools = list(LOCAL_AGENT_TOOLS_READONLY)
            if agent_mode == "agent_auto":
                active_tools.extend(LOCAL_AGENT_TOOLS_WRITE)
            t_names = [str((t.get("function") or {}).get("name") or "") for t in active_tools if isinstance(t, dict)]
            t_names = [n for n in t_names if n]
            seg_tool_tok = next((int(s.get("tokens") or 0) for s in segs if isinstance(s, dict) and s.get("key") == "tools"), 0)
            schema_tok = seg_tool_tok if seg_tool_tok > 0 else max(0, int(len(json.dumps(active_tools, ensure_ascii=False)) / 3.6))
            mode_lbl = "本地 Agent 自動工具（可讀寫）" if agent_mode == "agent_auto" else "本地 Agent 唯讀工具"
            local_tool_groups.append({
                "name": mode_lbl,
                "tools": t_names,
                "toolCount": len(t_names),
                "schemaTokens": schema_tok,
            })
        except Exception:
            pass

    return {
        "ok": True,
        "sessionId": session_id,
        "mode": "local",
        "updatedAt": int(time.time()),
        "summary": {
            "totalTokens": total_tok,
            "maxWindow": max_window,
            "usedPct": used_pct,
            "cacheHitPct": cache_hit_pct,
            "model": model_name,
            "hasCheckpoint": bool(capsule_text),
            "checkpointAt": last_compact_at,
            "windowSteps": len(items),
            "windowMessages": len(items),
            "toolOutputCount": tool_output_count,
            "mediaCount": sum(int(x.get("mediaCount") or 0) for x in items),
            "segments": segs,
        },
        "capsule": {
            "present": bool(capsule_text),
            "stepIndex": -1,
            "createdAt": last_compact_at,
            "tokens": cap_tok,
            "chars": len(capsule_text),
            "text": capsule_text,
            "artifactsMentioned": 0,
            "subagentsMentioned": 0,
            "sections": _parse_capsule_sections(capsule_text).get("sections", []) if capsule_text else [],
        },
        "topHeavy": heavy[:12],
        "turnDeltas": [],
        "items": items,
        "rulesAndEnv": {
            "geminiMd": {
                "found": bool(sys_prompt),
                "path": f"本地模型 System Prompt ({model_name})",
                "tokens": sys_tok,
                "chars": len(sys_prompt),
                "content": sys_prompt,
            },
            "mcpServers": local_tool_groups,
            "artifacts": {"totalFiles": 0, "userUploadedCount": 0, "recent": []},
            "systemNote": (
                f"本地模型 單聊全程在局網 本地 GPU 運行（0 雲端額度 · 模型：{model_name} · "
                f"模式：{agent_mode} · 視窗錨點 #{anchor}/{len(all_messages)}）。"
                "此處即時呈現視窗內實際送出的對話、工具紀錄、記憶膠囊與 System Prompt。"
            ),
        },
    }


def _is_claude_sid(session_id: str) -> bool:
    sid = (session_id or "").strip()
    return sid.startswith("claude_") or sid.startswith("claude-cli_")


def _inspect_claude_session(session_id: str, claude_code: Any, cwd: str = "") -> dict[str, Any]:
    """Inspect a Claude Code session (WebUI or native CLI JSONL, 0 extra tokens)."""
    sess = claude_code.get_session(session_id) if claude_code and hasattr(claude_code, "get_session") else None
    if not sess:
        return {"ok": False, "error": "找不到 Claude Code 對話資料"}

    ctx_snap = claude_code.get_context(session_id) if hasattr(claude_code, "get_context") else {}
    hist = claude_code.get_history(session_id, limit=100) if hasattr(claude_code, "get_history") else {}
    all_items = list(hist.get("items") or [])

    sess_cwd = str(sess.get("cwd") or cwd or "").strip()
    max_window = int(ctx_snap.get("maxWindow") or 200000)
    model_name = str(ctx_snap.get("model") or sess.get("model") or "✦ Claude").strip()
    perm_mode = str(sess.get("permissionMode") or "default")
    effort = str(sess.get("effort") or "default")
    source_tag = "本機 CLI 紀錄" if sess.get("source") == "cli" else "WebUI 對話"

    # Look for CLAUDE.md in session cwd (and fallback ~/.claude/CLAUDE.md)
    claude_md_content = ""
    claude_md_path = ""
    candidates: list[Path] = []
    if sess_cwd:
        candidates.append(Path(sess_cwd) / "CLAUDE.md")
        candidates.append(Path(sess_cwd) / ".claude" / "CLAUDE.md")
    candidates.append(Path.home() / ".claude" / "CLAUDE.md")
    for p in candidates:
        try:
            if p.is_symlink() or not p.is_file():
                continue
            with p.open("r", encoding="utf-8", errors="replace") as fh:
                raw_md = fh.read(65_536)
            claude_md_content = _redact_secrets(raw_md)
            claude_md_path = str(p)
            break
        except OSError:
            continue

    items: list[dict[str, Any]] = []
    heavy: list[dict[str, Any]] = []
    tool_output_count = 0
    total_msg_tok = 0
    tool_names_seen: list[str] = []

    for msg in all_items:
        idx = int(msg["index"]) if msg.get("index") is not None else len(items)
        role = str(msg.get("role") or "")
        if role not in ("user", "ai", "assistant"):
            continue
        is_user = role == "user"
        content = _redact_secrets(str(msg.get("text") or ""))
        thoughts_list = msg.get("thoughts") or []
        thinking = _redact_secrets("\n".join(str(x) for x in thoughts_list if x))
        tools = list(msg.get("tools") or [])
        tool_output_count += len(tools)

        tool_chars = 0
        tool_names: list[str] = []
        for t in tools:
            if isinstance(t, dict):
                tn = str(t.get("title") or "").strip()
                if tn:
                    tool_names.append(tn)
                    if tn not in tool_names_seen:
                        tool_names_seen.append(tn)
                tool_chars += len(str(t.get("rawOutput") or "")) + len(str(t.get("rawInput") or ""))
        tok = _est_tokens(content) + int(_est_tokens(thinking) * 0.45) + int(tool_chars / 3.5)
        total_msg_tok += tok

        if is_user:
            label = "使用者訊息"
            cat = "dialogue"
        elif tools:
            uniq_tools = list(dict.fromkeys(tool_names))
            brief_tools = ", ".join(uniq_tools[:3]) + (f" +{len(uniq_tools) - 3}" if len(uniq_tools) > 3 else "")
            label = f"Claude 回覆（🔧 {len(tools)} 次：{brief_tools}）" if brief_tools else f"Claude 回覆（🔧 {len(tools)} 次工具）"
            cat = "tool"
        else:
            label = "Claude 回覆"
            cat = "dialogue"

        preview_src = content or (f"[執行 {len(tools)} 次工具：" + ", ".join(tool_names[:4]) + "]" if tools else "") or thinking
        entry = {
            "id": f"claude:{idx}",
            "stepIndex": idx,
            "kind": "user" if is_user else ("tool" if tools and not content else "assistant"),
            "category": cat,
            "label": f"#{idx + 1} {label}",
            "toolName": tool_names[0] if tool_names else "",
            "tokens": tok,
            "chars": len(content) + len(thinking) + tool_chars,
            "preview": _preview(preview_src, 220),
            "createdAt": str(msg.get("createdAt") or ""),
            "mediaCount": 0,
            "truncatedInCompact": False,
        }
        items.append(entry)
        heavy.append(entry)

    sys_tok = _est_tokens(claude_md_content)
    api_total = int(ctx_snap.get("totalContextTokens") or 0)
    total_tok = api_total if api_total > 0 else (sys_tok + total_msg_tok)
    used_pct = float(ctx_snap.get("usedPct") if ctx_snap.get("usedPct") is not None and api_total > 0 else round(min(100.0, (total_tok / max(1, max_window)) * 100.0), 1))
    cache_hit_pct = float(ctx_snap.get("cacheHitPct") or 0.0)
    heavy.sort(key=lambda x: int(x.get("tokens") or 0), reverse=True)

    segs: list[dict[str, Any]] = []
    if sys_tok > 0:
        segs.append({"key": "system", "label": "CLAUDE.md 規則", "tokens": sys_tok, "color": "#94a3b8"})
    cache_read_tok = int(ctx_snap.get("cacheReadTokens") or 0)
    out_tok = int(ctx_snap.get("outputTokens") or 0)
    if api_total > 0:
        fresh_in = max(0, int(ctx_snap.get("inputTokens") or 0) - cache_read_tok)
        if cache_read_tok > 0:
            segs.append({"key": "cache", "label": "Prompt 快取命中", "tokens": cache_read_tok, "color": "#2dd4bf"})
        if fresh_in > 0:
            segs.append({"key": "messages", "label": "新鮮輸入 Context", "tokens": fresh_in, "color": "#d97757"})
        if out_tok > 0:
            segs.append({"key": "output", "label": "模型輸出", "tokens": out_tok, "color": "#f59e0b"})
    else:
        segs.append({"key": "messages", "label": "對話與工具估算", "tokens": total_msg_tok, "color": "#d97757"})

    tool_groups: list[dict[str, Any]] = []
    if tool_names_seen:
        tool_groups.append({
            "name": "本對話使用之 Claude Code 工具",
            "tools": tool_names_seen,
            "toolCount": len(tool_names_seen),
            "schemaTokens": 0,
        })

    return {
        "ok": True,
        "sessionId": session_id,
        "mode": "claude",
        "updatedAt": int(time.time()),
        "summary": {
            "totalTokens": total_tok,
            "maxWindow": max_window,
            "usedPct": used_pct,
            "cacheHitPct": cache_hit_pct,
            "model": model_name,
            "hasCheckpoint": False,
            "checkpointAt": "",
            "windowSteps": len(items),
            "windowMessages": len(items),
            "toolOutputCount": tool_output_count,
            "mediaCount": 0,
            "segments": segs,
        },
        "capsule": {
            "present": False,
            "stepIndex": -1,
            "createdAt": "",
            "tokens": 0,
            "chars": 0,
            "text": "",
            "artifactsMentioned": 0,
            "subagentsMentioned": 0,
            "sections": [],
        },
        "topHeavy": heavy[:12],
        "turnDeltas": [],
        "items": items,
        "rulesAndEnv": {
            "geminiMd": {
                "found": bool(claude_md_content),
                "path": claude_md_path or "未偵測到 CLAUDE.md",
                "tokens": sys_tok,
                "chars": len(claude_md_content),
                "content": claude_md_content,
            },
            "mcpServers": tool_groups,
            "artifacts": {"totalFiles": 0, "userUploadedCount": 0, "recent": []},
            "systemNote": (
                f"Claude Code {source_tag}（模型：{model_name} · 權限：{perm_mode} · 思考強度：{effort} · "
                f"工作目錄：{sess_cwd or '-'}）。此處即時解析對話紀錄與最近一輪 Token 用量，0 額外額度消耗。"
            ),
        },
    }


def inspect_session_context(
    session_id: str,
    *,
    cwd: str = "",
    telemetry: Any = None,
    local_llm: Any = None,
    claude_code: Any = None,
) -> dict[str, Any]:
    """Build a zero-quota X-Ray snapshot of the active context window."""
    sid = (session_id or "").strip()
    if not sid:
        return {"ok": False, "error": "尚未選取對話"}

    if _is_local_sid(sid):
        return _inspect_local_session(sid, local_llm, cwd=cwd)

    if _is_claude_sid(sid):
        return _inspect_claude_session(sid, claude_code, cwd=cwd)

    if not SAFE_SESSION_RE.match(sid):
        return {"ok": False, "error": "無效的對話 ID"}

    log_dir = BRAIN_ROOT / sid / ".system_generated" / "logs"
    compact_path = log_dir / "transcript.jsonl"
    full_path = log_dir / "transcript_full.jsonl"
    if not compact_path.is_file():
        return {
            "ok": True,
            "sessionId": sid,
            "mode": "agy",
            "updatedAt": int(time.time()),
            "summary": {
                "totalTokens": 0,
                "maxWindow": 512000,
                "usedPct": 0.0,
                "cacheHitPct": 0.0,
                "model": "",
                "hasCheckpoint": False,
                "checkpointAt": "",
                "windowSteps": 0,
                "windowMessages": 0,
                "toolOutputCount": 0,
                "mediaCount": 0,
                "segments": [],
            },
            "capsule": {"present": False, "stepIndex": -1, "createdAt": "", "tokens": 0, "chars": 0, "text": "", "artifactsMentioned": 0, "subagentsMentioned": 0, "sections": []},
            "topHeavy": [],
            "turnDeltas": [],
            "items": [],
            "rulesAndEnv": _collect_rules_and_env(sid, cwd=cwd),
        }

    lines, _ = _read_tail_lines(compact_path, max_bytes=2_400_000)

    # Locate latest CHECKPOINT (everything before it was compacted away)
    last_cp_idx = -1
    cp_obj: dict[str, Any] | None = None
    for i in range(len(lines) - 1, -1, -1):
        if '"CHECKPOINT"' in lines[i]:
            try:
                obj = json.loads(lines[i])
                if obj.get("type") == "CHECKPOINT":
                    last_cp_idx = i
                    cp_obj = obj
                    break
            except json.JSONDecodeError:
                continue

    active_lines = lines[last_cp_idx + 1 :] if last_cp_idx >= 0 else lines

    capsule_info: dict[str, Any] = {
        "present": False,
        "stepIndex": -1,
        "createdAt": "",
        "tokens": 0,
        "chars": 0,
        "text": "",
        "artifactsMentioned": 0,
        "subagentsMentioned": 0,
        "sections": [],
    }
    heavy_candidates: list[dict[str, Any]] = []

    if cp_obj is not None:
        cp_step_idx = int(cp_obj.get("step_index") or -1)
        cp_raw_text = str(cp_obj.get("content") or "")
        # Compact transcript.jsonl truncates long CHECKPOINT content; upgrade from transcript_full.jsonl when available.
        if cp_step_idx >= 0 and (cp_obj.get("truncated_fields") or len(cp_raw_text) < 4200) and full_path.is_file():
            needle_cp = f'"step_index":{cp_step_idx}'
            needle_cp_sp = f'"step_index": {cp_step_idx}'
            try:
                with full_path.open("r", encoding="utf-8", errors="replace") as ff:
                    for fln in ff:
                        if needle_cp not in fln and needle_cp_sp not in fln:
                            continue
                        try:
                            fobj = json.loads(fln)
                        except json.JSONDecodeError:
                            continue
                        if int(fobj.get("step_index") or -999999) == cp_step_idx and fobj.get("type") == "CHECKPOINT":
                            full_txt = str(fobj.get("content") or "")
                            if len(full_txt) > len(cp_raw_text):
                                cp_raw_text = full_txt
                            break
            except OSError:
                pass
        cp_text = _redact_secrets(cp_raw_text)
        cp_tok = _est_tokens(cp_text)
        cp_meta = _parse_capsule_sections(cp_text)
        capsule_info = {
            "present": True,
            "stepIndex": cp_step_idx,
            "createdAt": str(cp_obj.get("created_at") or ""),
            "tokens": cp_tok,
            "chars": len(cp_text),
            "text": cp_text[:60000],
            "truncated": len(cp_text) > 60000,
            **cp_meta,
        }
        heavy_candidates.append({
            "id": f"step:{capsule_info['stepIndex']}",
            "stepIndex": capsule_info["stepIndex"],
            "category": "capsule",
            "label": "壓縮前情摘要 (/compact)",
            "tokens": cp_tok,
            "chars": len(cp_text),
            "preview": _preview(cp_text, 200),
            "createdAt": capsule_info["createdAt"],
            "truncatedInCompact": bool(cp_obj.get("truncated_fields")),
        })

    items: list[dict[str, Any]] = []
    turn_deltas: list[dict[str, Any]] = []
    pending_tool_names: list[str] = []
    prev_prompt_total: int | None = None
    latest_prompt_total = 0
    latest_cache_pct = 0.0
    latest_model = ""
    msg_count = 0
    tool_output_count = 0
    total_media_count = 0

    for raw_ln in active_lines:
        if not raw_ln.strip():
            continue
        try:
            obj = json.loads(raw_ln)
        except json.JSONDecodeError:
            continue

        kind = str(obj.get("type") or "")
        step_idx = int(obj.get("step_index") or -1)
        created_at = str(obj.get("created_at") or "")
        truncated_compact = bool(obj.get("truncated_fields"))

        if kind == "USER_INPUT":
            msg_count += 1
            raw_content = str(obj.get("content") or "")
            clean_text = _redact_secrets(_extract_user_text(raw_content))
            media = obj.get("media") or []
            m_cnt = len(media) if isinstance(media, list) else 0
            total_media_count += m_cnt
            tok = _est_tokens(clean_text) + m_cnt * 650
            entry = {
                "id": f"step:{step_idx}",
                "stepIndex": step_idx,
                "kind": "user",
                "category": "dialogue",
                "label": f"使用者輸入{f'（含 {m_cnt} 附圖）' if m_cnt else ''}",
                "toolName": "",
                "tokens": tok,
                "chars": len(clean_text),
                "preview": _preview(clean_text or f"[{m_cnt} 張附圖]", 220),
                "createdAt": created_at,
                "mediaCount": m_cnt,
                "truncatedInCompact": truncated_compact,
            }
            items.append(entry)
            heavy_candidates.append(entry)

        elif kind == "PLANNER_RESPONSE":
            msg_count += 1
            content = _redact_secrets(str(obj.get("content") or ""))
            thinking = _redact_secrets(str(obj.get("thinking") or ""))
            tcs = obj.get("tool_calls") or []
            tc_names: list[str] = []
            if isinstance(tcs, list):
                for tc in tcs:
                    if isinstance(tc, dict) and tc.get("name"):
                        nm = str(tc["name"])
                        tc_names.append(nm)
                        pending_tool_names.append(nm)

            in_tok = int(obj.get("input_tokens") or 0)
            cache_tok = int(obj.get("cache_read_tokens") or 0)
            out_tok = int(obj.get("output_tokens") or 0)
            prompt_total = in_tok + cache_tok
            if prompt_total > 0:
                cache_pct = round((cache_tok / prompt_total) * 100.0, 1)
                delta = (prompt_total - prev_prompt_total) if prev_prompt_total is not None else 0
                prev_prompt_total = prompt_total
                latest_prompt_total = prompt_total
                latest_cache_pct = cache_pct
                if obj.get("model"):
                    latest_model = str(obj.get("model"))
                turn_deltas.append({
                    "stepIndex": step_idx,
                    "createdAt": created_at,
                    "promptTotal": prompt_total,
                    "delta": delta,
                    "cacheHitPct": cache_pct,
                    "outputTokens": out_tok,
                    "model": latest_model,
                    "toolCalls": tc_names[:4],
                    "preview": _preview(content or (f"呼叫 {', '.join(tc_names)}" if tc_names else thinking), 110),
                })

            content_tok = _est_tokens(content)
            think_tok = int(_est_tokens(thinking) * 0.65)
            tc_tok = _est_tokens(json.dumps(tcs, ensure_ascii=False)) if tcs else 0
            total_step_tok = content_tok + think_tok + tc_tok
            if total_step_tok > 0:
                if tc_names and not content:
                    lbl = f"AI 呼叫工具 · {', '.join(tc_names[:3])}"
                    cat = "tool_io"
                elif tc_names:
                    lbl = f"AI 回覆 + 工具 ({', '.join(tc_names[:2])})"
                    cat = "dialogue"
                else:
                    lbl = "AI 回覆" + ("（含思考）" if think_tok > 0 else "")
                    cat = "dialogue"
                entry = {
                    "id": f"step:{step_idx}",
                    "stepIndex": step_idx,
                    "kind": "assistant",
                    "category": cat,
                    "label": lbl,
                    "toolName": ", ".join(tc_names[:3]),
                    "tokens": total_step_tok,
                    "chars": len(content) + len(thinking),
                    "preview": _preview(content or thinking or f"呼叫工具: {', '.join(tc_names)}", 220),
                    "createdAt": created_at,
                    "mediaCount": 0,
                    "truncatedInCompact": truncated_compact,
                    "thinkingTokens": think_tok,
                }
                items.append(entry)
                heavy_candidates.append(entry)

        elif kind in ("GENERIC", "TOOL_RESPONSE", "COMMAND_OUTPUT", "VIEW_FILE"):
            tool_output_count += 1
            raw_out = _redact_secrets(str(obj.get("content") or ""))
            tool_name = _infer_tool_label(pending_tool_names, raw_out)
            tok = _est_tokens(raw_out)
            entry = {
                "id": f"step:{step_idx}",
                "stepIndex": step_idx,
                "kind": "tool_output",
                "category": "tool_io",
                "label": f"工具輸出 · {tool_name}",
                "toolName": tool_name,
                "tokens": tok,
                "chars": len(raw_out),
                "preview": _preview(raw_out, 220),
                "createdAt": created_at,
                "mediaCount": 0,
                "truncatedInCompact": truncated_compact,
            }
            items.append(entry)
            heavy_candidates.append(entry)

    # Pull authoritative summary numbers from telemetry if available
    ctx_snapshot = None
    if telemetry and hasattr(telemetry, "get_context_for_session"):
        try:
            ctx_snapshot = telemetry.get_context_for_session(sid)
        except Exception:
            ctx_snapshot = None

    max_window = int((ctx_snapshot or {}).get("maxWindow") or 512000)
    total_tokens = int((ctx_snapshot or {}).get("totalContextTokens") or latest_prompt_total or 0)
    used_pct = float((ctx_snapshot or {}).get("usedPct") or round(min(100.0, (total_tokens / max(1, max_window)) * 100.0), 1))
    cache_hit_pct = float((ctx_snapshot or {}).get("cacheHitPct") or latest_cache_pct or 0.0)
    model_name = str((ctx_snapshot or {}).get("model") or latest_model or "")
    segments = list(((ctx_snapshot or {}).get("breakdown") or {}).get("segments") or [])

    heavy_candidates.sort(key=lambda x: int(x.get("tokens") or 0), reverse=True)

    return {
        "ok": True,
        "sessionId": sid,
        "mode": "agy",
        "updatedAt": int(time.time()),
        "hasFullTranscript": full_path.is_file(),
        "summary": {
            "totalTokens": total_tokens,
            "maxWindow": max_window,
            "usedPct": used_pct,
            "cacheHitPct": cache_hit_pct,
            "model": model_name,
            "hasCheckpoint": capsule_info["present"],
            "checkpointAt": capsule_info["createdAt"],
            "windowSteps": len(items),
            "windowMessages": msg_count,
            "toolOutputCount": tool_output_count,
            "mediaCount": total_media_count,
            "segments": segments,
        },
        "capsule": capsule_info,
        "topHeavy": heavy_candidates[:12],
        "turnDeltas": turn_deltas[-16:],
        "items": items[-120:],
        "rulesAndEnv": _collect_rules_and_env(sid, cwd=cwd),
    }


def get_context_item_detail(
    session_id: str,
    step_index: int,
    *,
    local_llm: Any = None,
    claude_code: Any = None,
    max_chars: int = 120_000,
) -> dict[str, Any]:
    """Fetch full untruncated content for a single step_index (0 cloud quota)."""
    sid = (session_id or "").strip()
    if not sid:
        return {"ok": False, "error": "缺少 sessionId"}

    if _is_claude_sid(sid):
        hist = claude_code.get_history(sid, limit=100) if claude_code and hasattr(claude_code, "get_history") else None
        if not hist:
            return {"ok": False, "error": "找不到 Claude Code 對話"}
        for it in (hist.get("items") or []):
            if it.get("index") is not None and int(it["index"]) == step_index:
                c = _redact_secrets(str(it.get("text") or ""))
                th = _redact_secrets("\n".join(str(x) for x in (it.get("thoughts") or []) if x))
                tc_str = _format_local_tools_text(list(it.get("tools") or []))
                return {
                    "ok": True,
                    "stepIndex": step_index,
                    "kind": "user" if it.get("role") == "user" else "assistant",
                    "createdAt": str(it.get("createdAt") or ""),
                    "source": "claude_session",
                    "content": c[:max_chars],
                    "thinking": th[:max_chars],
                    "toolCallsText": tc_str[:30000],
                    "truncated": len(c) > max_chars or len(th) > max_chars or len(tc_str) > 30000,
                    "chars": len(c) + len(th) + len(tc_str),
                    "tokens": _est_tokens(c) + int(_est_tokens(th) * 0.45) + _est_tokens(tc_str),
                }
        return {"ok": False, "error": "找不到指定 Claude 訊息"}

    if _is_local_sid(sid):
        sess = local_llm.get_session(sid) if local_llm and hasattr(local_llm, "get_session") else None
        if not sess:
            return {"ok": False, "error": "找不到本地對話"}
        if step_index == -1:
            txt = _redact_secrets(str(sess.get("compactSummary") or ""))
            return {
                "ok": True,
                "stepIndex": -1,
                "kind": "checkpoint",
                "source": "local_capsule",
                "content": txt[:max_chars],
                "thinking": "",
                "truncated": len(txt) > max_chars,
                "tokens": _est_tokens(txt),
            }
        msgs = list(sess.get("messages") or [])
        if 0 <= step_index < len(msgs):
            m = msgs[step_index]
            c = _redact_secrets(str(m.get("finalText") or m.get("text") or m.get("content") or ""))
            th = _redact_secrets(str(m.get("thought") or m.get("thinking") or ""))
            tc_str = _format_local_tools_text(list(m.get("tools") or []))
            return {
                "ok": True,
                "stepIndex": step_index,
                "kind": str(m.get("role") or "user"),
                "createdAt": str(m.get("createdAt") or m.get("ts") or ""),
                "source": "local_session",
                "content": c[:max_chars],
                "thinking": th[:max_chars],
                "toolCallsText": tc_str[:30000],
                "truncated": len(c) > max_chars or len(th) > max_chars or len(tc_str) > 30000,
                "chars": len(c) + len(th) + len(tc_str),
                "tokens": _est_tokens(c) + int(_est_tokens(th) * 0.45) + _est_tokens(tc_str),
            }
        return {"ok": False, "error": "找不到指定訊息"}

    if not SAFE_SESSION_RE.match(sid):
        return {"ok": False, "error": "無效的對話 ID"}

    log_dir = BRAIN_ROOT / sid / ".system_generated" / "logs"
    needle = f'"step_index":{step_index}'
    needle_spaced = f'"step_index": {step_index}'

    for src_name, path in (("transcript_full", log_dir / "transcript_full.jsonl"), ("transcript", log_dir / "transcript.jsonl")):
        if not path.is_file():
            continue
        try:
            with path.open("r", encoding="utf-8", errors="replace") as f:
                for raw_ln in f:
                    if needle not in raw_ln and needle_spaced not in raw_ln:
                        continue
                    try:
                        obj = json.loads(raw_ln)
                    except json.JSONDecodeError:
                        continue
                    if int(obj.get("step_index") or -999999) != step_index:
                        continue
                    kind = str(obj.get("type") or "")
                    content = str(obj.get("content") or "")
                    if kind == "USER_INPUT":
                        content = _extract_user_text(content)
                    content = _redact_secrets(content)
                    thinking = _redact_secrets(str(obj.get("thinking") or ""))
                    tool_calls = obj.get("tool_calls") or []
                    tc_str = ""
                    if tool_calls:
                        tc_lines: list[str] = []
                        for idx_tc, tc in enumerate(tool_calls, 1):
                            if not isinstance(tc, dict):
                                tc_lines.append(str(tc))
                                continue
                            tname = str(tc.get("name") or "tool")
                            targs = tc.get("args") or {}
                            tc_lines.append(f"▸ [{idx_tc}] {tname}")
                            if isinstance(targs, dict):
                                for ak, av in targs.items():
                                    if isinstance(av, str):
                                        if "\n" in av or len(av) > 160:
                                            tc_lines.append(f"  • {ak} ({len(av):,} 字):")
                                            tc_lines.append("    " + av[:12000].replace("\n", "\n    "))
                                        else:
                                            tc_lines.append(f"  • {ak}: {av}")
                                    else:
                                        s_val = json.dumps(av, ensure_ascii=False, indent=2)
                                        tc_lines.append(f"  • {ak}: {s_val[:4000]}")
                            else:
                                tc_lines.append("  " + json.dumps(targs, ensure_ascii=False)[:4000])
                        tc_str = _redact_secrets("\n".join(tc_lines))
                    return {
                        "ok": True,
                        "stepIndex": step_index,
                        "kind": kind,
                        "createdAt": str(obj.get("created_at") or ""),
                        "source": src_name,
                        "content": content[:max_chars],
                        "thinking": thinking[:max_chars],
                        "toolCallsText": tc_str[:30000],
                        "truncated": len(content) > max_chars or len(thinking) > max_chars or len(tc_str) > 30000,
                        "chars": len(content) + len(thinking) + len(tc_str),
                        "tokens": _est_tokens(content) + int(_est_tokens(thinking) * 0.65) + _est_tokens(tc_str),
                    }
        except OSError:
            continue

    return {"ok": False, "error": f"找不到 step_index={step_index} 的記錄"}
