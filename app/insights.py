"""Local usage buckets and bounded user-visible transcript inspection."""
import json
import re
import time

from app.providers import sessions_index as idx


def buckets(box, days):
    if days not in (0, 1, 7, 30, 90):
        raise ValueError("無效統計區間")
    since = time.time_ns() - days * 86400 * 10**9 if days else 0
    with box.changed:
        rows = box.db.execute("""
            SELECT provider, strftime('%Y-%m-%d %H',finished/1000000000,'unixepoch','+8 hours') slot,
                count(*) turns, sum(status='done') done, count(input_tokens) measured,
                sum(input_tokens) input, sum(output_tokens) output, sum(cached_tokens) cached,
                sum(CASE WHEN cached_tokens IS NOT NULL THEN input_tokens END) cacheBase,
                count(output_tokens) outputs, count(cached_tokens) caches
            FROM usage_ledger WHERE finished>=? GROUP BY slot,provider ORDER BY slot
        """, (since,))
        return dict(ok=True, rows=[dict(r) for r in rows])


def inspect(provider, sid, local):
    entries = []
    truncated = False
    size = 0
    boundary = False
    encrypted = False
    stamp = ""
    names = {}

    def add(kind, title, value, images=0):
        nonlocal size, truncated
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False) if value else ""
        if not text and not images:
            return
        text = re.sub(r"(?i)(?:data:image/[\w+.-]+;base64,)?[a-z0-9+/]{1000,}={0,2}", "〔二進位資料省略〕", text)
        text = re.sub(r'(?i)((?:api[_-]?key|access[_-]?token|password|authorization)["\s:=]+)(?:Bearer\s+)?[^\s",}]+', r'\1〔遮蔽〕', text)
        if len(text) > 160000:
            truncated = True
        size += len(text)
        entries.append(dict(kind=kind, title=title, at=stamp, text=text[:160000],
                            tokens=round(len(text)/2.8)+images*1100, images=images))

    if provider == "strata":
        for row in reversed(local.get_history(sid)):
            if size > 1_000_000 or len(entries) >= 500:
                truncated = True
                break
            if row.get("role") in ("user", "assistant"):
                stamp = str(row.get("ts") or "")
                add("對話", "使用者" if row["role"] == "user" else "助手", row.get("text"), len(row.get("images") or []))
    else:
        agy = provider == "agy"
        path = (idx.BRAIN_ROOT / sid / ".system_generated/logs/transcript.jsonl" if agy
                else idx._find_codex_rollout(sid))
        scanned = 0
        if path and path.is_file():
            for line in idx._reverse_records(path):
                scanned += len(line)
                if scanned > 32*1024**2 or size > 1_000_000 or len(entries) >= 500:
                    truncated = True
                    # Beyond the detail budget only look for the most recent checkpoint.
                    if scanned > 128*1024**2:
                        break
                    markers = (b'"CHECKPOINT"', b'"CONTEXT_COMPACTED"', b'"COMPACTION_COMPLETED"') if agy else (b'"compacted"',)
                    if not any(marker in line[:256] for marker in markers):
                        continue
                try:
                    obj = json.loads(line)
                except (UnicodeError, ValueError):
                    continue
                if not isinstance(obj, dict):
                    continue
                stamp = str(obj.get("timestamp") or obj.get("created_at") or "")
                typ = obj.get("type")
                if agy:
                    if typ in ("CHECKPOINT", "CONTEXT_COMPACTED", "COMPACTION_COMPLETED"):
                        add("摘要", "壓縮摘要", obj.get("content") or obj.get("summary"))
                        boundary = True
                        break
                    if truncated:
                        continue
                    if typ == "TOOL_RESULT":
                        add("工具", obj.get("name") or "工具輸出", obj.get("content") or obj.get("output"))
                    if typ in ("USER_INPUT", "PLANNER_RESPONSE"):
                        text, images = idx._agy_content(obj.get("content") or obj.get("response"))
                        if typ == "USER_INPUT":
                            match = idx.USER_REQ_RE.search(text)
                            text = match.group(1) if match else text.split("<ADDITIONAL_METADATA>")[0]
                        for tool in (obj.get("tool_calls") or obj.get("toolCalls") or []):
                            if isinstance(tool, dict):
                                add("呼叫", tool.get("name") or "工具", tool.get("arguments"))
                        add("對話", "使用者" if typ == "USER_INPUT" else "助手", text, len(images))
                    continue
                p = obj.get("payload")
                if not isinstance(p, dict):
                    continue
                if typ == "compacted":
                    summary = p.get("message") or p.get("summary")
                    encrypted = not summary and any(isinstance(x, dict) and x.get("type")=="compaction"
                        and x.get("encrypted_content") for x in (p.get("replacement_history") or []))
                    add("摘要", "壓縮摘要", summary)
                    boundary = True
                    break
                if truncated or typ != "response_item":
                    continue
                kind = p.get("type")
                if kind == "message" and p.get("role") in ("user","assistant"):
                    content = p.get("content") or []
                    text = idx._extract_codex_text(content)
                    if not idx._is_internal(text):
                        add("對話", "使用者" if p["role"] == "user" else "助手", idx._original(text),
                            sum(isinstance(x,dict) and x.get("type")=="input_image" for x in content))
                elif kind in ("function_call","custom_tool_call"):
                    title = p.get("name") or "工具"
                    names[p.get("call_id")] = title
                    add("呼叫", title, p.get("arguments") or p.get("input"))
                elif kind in ("function_call_output","custom_tool_call_output"):
                    add("工具", "工具輸出", p.get("output"))
                    if entries and p.get("output"):
                        entries[-1]["call"] = p.get("call_id")
    for item in entries:
        if "call" in item:
            item["title"] = names.get(item.pop("call"), item["title"])
    return dict(ok=True, entries=entries, truncated=truncated, boundary=boundary, encrypted=encrypted)


def agy_calls(days):
    """Native calls are a separate series, never added to the delivery ledger."""
    from datetime import datetime, timedelta, timezone
    if days not in (0,1,7,30,90):
        raise ValueError("無效期間")
    since=time.time()-days*86400 if days else 0
    zone=timezone(timedelta(hours=8))
    slots={}
    skipped=0
    for path in idx.BRAIN_ROOT.glob("*/.system_generated/logs/transcript.jsonl"):
        try:
            if path.stat().st_mtime < since:
                continue
            with path.open("rb") as f:
                for line in f:
                    if b"PLANNER_RESPONSE" not in line:
                        continue
                    try:
                        o=json.loads(line)
                        if not isinstance(o,dict) or o.get("type")!="PLANNER_RESPONSE":
                            continue
                        date=str(o.get("created_at") or o.get("timestamp"))
                        at=datetime.fromisoformat(re.sub(r"(\.\d{6})\d+",r"\1",date.replace("Z","+00:00")))
                        if at.timestamp()<since:
                            continue
                    except (ValueError,OverflowError,OSError):
                        skipped+=1
                        continue
                    slot=at.astimezone(zone).strftime("%Y-%m-%d %H")
                    r=slots.setdefault(slot,dict(provider="agy",slot=slot,turns=0,done=0,measured=0,
                        input=None,output=None,cached=None,cacheBase=None,outputs=0,caches=0))
                    r["turns"]+=1
                    u=idx.agy_usage(o)
                    for name,key,count in [("input","inputTokens","measured"),("cached","cachedTokens","caches"),("output","outputTokens","outputs")]:
                        if u.get(key) is not None:
                            r[count]+=1
                            r[name]=(r[name] or 0)+u[key]
                    if u.get("cachedTokens") is not None:
                        r["cacheBase"]=(r["cacheBase"] or 0)+u["inputTokens"]
        except OSError:
            skipped+=1
    return dict(ok=True,rows=[slots[k] for k in sorted(slots)],skipped=skipped)
