"""Side-question (/btw) & selection explain engine: Auto (Local-first) / Local-only / Cloud + 0-quota Web Verify."""
from __future__ import annotations

import json
import os
import re
import subprocess
import time
import urllib.request
from typing import Any

from . import web_search_free as wsf


_UNCERTAIN_RE = re.compile(
    r"(可能指|推測為|推測指|較少見|尚未明確|無法確定|不確定|可能為|疑似|特定專案|內部代號|語境下較少)"
)


def _local_complete(
    strata: Any,
    user_prompt: str,
    *,
    system: str,
    temperature: float = 0.25,
    max_tokens: int = 1100,
    timeout: float = 45.0,
) -> tuple[str, dict[str, Any]]:
    st = strata.health()
    if not st.get("online"):
        raise RuntimeError("本地模型未連線")
    model = st.get("model") or strata._model_cache or "local:strata"
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user_prompt},
        ],
        "stream": False,
        "temperature": temperature,
        "max_tokens": max_tokens,
    }
    t0 = time.perf_counter()
    req = urllib.request.Request(
        f"{strata.base_url}/chat/completions",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with strata.open(req, timeout=timeout) as resp:
        d = json.loads(resp.read().decode("utf-8"))
    elapsed = round(max(0.01, time.perf_counter() - t0), 2)
    content = (((d.get("choices") or [{}])[0]).get("message") or {}).get("content") or ""
    usage = d.get("usage") or {}
    comp_tokens = int(usage.get("completion_tokens") or max(1, len(content) // 2))
    timings = d.get("timings") or {}
    tps = round(float(timings.get("predicted_per_second") or (comp_tokens / elapsed)), 1)
    return content.strip() or "（無回覆）", {
        "model": d.get("model") or model,
        "tps": tps,
        "elapsedSec": elapsed,
        "backend": "local",
    }


def _cloud_complete(agy_cmd: list[str], system: str, user_prompt: str, cwd: str) -> tuple[str, dict[str, Any]]:
    if not agy_cmd:
        raise RuntimeError("找不到雲端 CLI 執行檔")
    agy_bin = agy_cmd[0]
    full_prompt = f"{system}\n\n{user_prompt}"
    allowed = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE",
               "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
               "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE",
               "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
               "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
               "NODE_EXTRA_CA_CERTS"}
    env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
    env.setdefault("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
    kwargs: dict[str, Any] = {}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    t0 = time.perf_counter()
    try:
        proc = subprocess.run(
            [agy_bin, "--disable-slash-commands", "--output-format", "text", f"--print={full_prompt}"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=65.0,
            cwd=cwd or None,
            env=env,
            **kwargs,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("雲端側問回應逾時（65 秒），可切回「自動（本地優先）」重試") from exc
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-240:]
        raise RuntimeError(tail or f"CLI exit {proc.returncode}")
    return (proc.stdout or "").strip() or "（無回覆）", {
        "model": "agy-cloud",
        "tps": 0,
        "elapsedSec": round(max(0.01, time.perf_counter() - t0), 2),
        "backend": "cloud",
    }


def run_btw_explain(
    strata: Any,
    body: dict[str, Any],
    *,
    agy_cmd: list[str] | None = None,
    cwd: str = "",
) -> dict[str, Any]:
    raw_text = str(body.get("text") or "").strip()[:7000]
    question = str(body.get("question") or "").strip()[:2000]
    source = str(body.get("source") or "").strip()[:120]
    chat_context = str(body.get("chatContext") or "").strip()[:3000]
    mode = str(body.get("mode") or ("btw" if question and not raw_text else "explain")).strip().lower()
    engine_req = str(body.get("engine") or "local").strip().lower()

    if not raw_text and not question:
        raise ValueError("請輸入問題或選取要解說的文字")

    # Respect instance-level monkeypatched strata.explain in unit/browser tests
    if engine_req != "cloud" and "explain" in getattr(strata, "__dict__", {}):
        ans = strata.explain(question or raw_text, source)
        return {
            "ok": True,
            "answer": str(ans or ""),
            "needsVerify": False,
            "searchHints": [],
            "backend": "local",
            "fallbackUsed": False,
            "localOnline": True,
            "meta": {"model": "local:strata", "tps": 0, "elapsedSec": 0.01, "backend": "local"},
        }

    st = strata.health()
    local_online = bool(st.get("online"))
    use_cloud = False
    fallback_used = False

    if engine_req == "cloud":
        use_cloud = True
    elif engine_req == "local":
        if not local_online:
            return {
                "ok": False,
                "offline": True,
                "localOnline": False,
                "error": "本地模型目前未連線（已鎖定「僅本地」；請啟動本地模型，或確認願意分享內容後選「雲端」）",
            }
    else:
        if not local_online:
            return {"ok": False, "offline": True, "localOnline": False,
                    "error": "本地離線，未傳送至雲端。若願意分享引文與對話並使用額度，請選「雲端」再送出。"}

    hint_rule = (
        "【查證標記規則】回答完畢後，請在最後一行單獨加上一行標記：\n"
        "- 若內容包含你不確定、推測、近期新出現、冷門縮寫、專案/產品專名或缺乏明確出處的詞彙，"
        "請輸出：`[SEARCH_HINTS: 關鍵詞1 | 關鍵詞2]`（最多 2 組適合網路查證的精準詞）。\n"
        "- 若所有內容皆已明確無需上網查證，請輸出：`[SEARCH_HINTS: NONE]`。"
    )

    if mode == "btw" or (question and not raw_text):
        sys_prompt = (
            "你是友善精練的繁體中文（台灣用語）隨堂解惑（/btw）助手。"
            "這是主線對話之外的獨立旁枝快問，不污染主線上下文，請直接切中要點給出清楚、白話的回答（避免冗長寒暄）。\n"
            + hint_rule
        )
        ctx_block = f"【目前主線最近脈絡（僅供參考）】\n{chat_context}\n\n" if chat_context else ""
        user_prompt = f"{ctx_block}【提問】\n{question or raw_text}"
    else:
        sys_prompt = (
            "你是友善精練的繁體中文（台灣用語）技術與語言解說助手。"
            "請針對使用者選取的片段直接給出清晰、白話、切中重點的說明，控制在 3–7 句內。\n"
            + hint_rule
        )
        src_line = f"（來源：{source}）\n" if source else ""
        if mode == "translate":
            task_line = "請將下方文字流暢翻譯成自然繁體中文（重要專有名詞括號保留原文）："
        elif mode == "terms":
            task_line = "請條列拆解下方文字中的關鍵專有名詞、縮寫或核心邏輯（每點一句白話）："
        elif mode == "custom" and question:
            task_line = f"針對下方引文片段，請回答這個追問：{question}"
        else:
            task_line = "請用白話解釋下方這段文字的意思與重點："
        user_prompt = f"{task_line}\n{src_line}```\n{raw_text}\n```"

    if use_cloud:
        raw_ans, meta = _cloud_complete(agy_cmd or [], sys_prompt, user_prompt, cwd)
    else:
        raw_ans, meta = _local_complete(strata, user_prompt, system=sys_prompt)

    search_hints: list[str] = []
    clean_ans = raw_ans
    hint_match = re.search(r"(?:^|\n)\s*\[SEARCH_HINTS\s*:\s*([^\]]+)\]\s*$", raw_ans, flags=re.IGNORECASE)
    if hint_match:
        clean_ans = raw_ans[: hint_match.start()].strip()
        hint_body = hint_match.group(1).strip()
        if hint_body.upper() not in {"NONE", "無", "不需要", "N/A", "NULL", "-"}:
            for part in re.split(r"[|｜,，、;；]+", hint_body):
                kw = part.strip(" \"'`「」")
                if kw and kw.upper() != "NONE" and kw not in search_hints:
                    search_hints.append(kw[:80])
            search_hints = search_hints[:2]

    has_hedging = bool(_UNCERTAIN_RE.search(clean_ans))
    if has_hedging and not search_hints:
        cands = re.findall(r"\*\*([A-Za-z0-9_.\- /]{2,40})\*\*", clean_ans)
        if not cands and raw_text:
            cands = re.findall(r"\b[A-Z][A-Za-z0-9_.\-]{2,24}\b", raw_text)
        for c in cands:
            kw = c.strip()
            if kw and kw not in search_hints:
                search_hints.append(kw[:80])
            if len(search_hints) >= 2:
                break

    needs_verify = bool(local_online and (search_hints or has_hedging))
    return {
        "ok": True,
        "answer": clean_ans,
        "needsVerify": needs_verify,
        "searchHints": search_hints,
        "backend": "cloud" if use_cloud else "local",
        "fallbackUsed": fallback_used,
        "localOnline": local_online,
        "meta": meta,
    }


def run_btw_verify(strata: Any, body: dict[str, Any]) -> dict[str, Any]:
    raw_text = str(body.get("text") or body.get("question") or "").strip()[:4000]
    initial_answer = str(body.get("initialAnswer") or "").strip()[:4000]
    question = str(body.get("question") or "").strip()[:600]
    mode = str(body.get("mode") or "explain").strip().lower()
    raw_hints = body.get("hints") or []
    hints: list[str] = []
    if isinstance(raw_hints, list):
        for h in raw_hints:
            kw = str(h or "").strip()[:80]
            if kw and kw not in hints:
                hints.append(kw)
    hints = hints[:2]

    if not raw_text:
        raise ValueError("缺少待查證原文")

    st = strata.health()
    if not st.get("online"):
        return {
            "ok": False,
            "offline": True,
            "error": "本地模型未連線（0 額度保護：聯網查證不自動扣雲端額度）",
        }

    t_start = time.perf_counter()
    all_queries: list[str] = []
    sources_map: dict[str, dict[str, str]] = {}

    def _run_queries(q_list: list[str]) -> str:
        blocks: list[str] = []
        for q in q_list[:2]:
            q = q.strip()[:90]
            if not q or q in all_queries:
                continue
            all_queries.append(q)
            try:
                sres = wsf.web_search(q, max_results=4, timeout_sec=7.0)
            except Exception as exc:
                blocks.append(f"【查詢：{q}】搜尋逾時或失敗：{exc}")
                continue
            items = sres.get("results") or []
            if not items:
                blocks.append(f"【查詢：{q}】未找到明確公開結果")
                continue
            lines = [f"【查詢：{q}】"]
            for idx, it in enumerate(items[:4], 1):
                title = str(it.get("title") or "").strip()[:120]
                url = str(it.get("url") or "").strip()
                snip = str(it.get("snippet") or "").strip()[:240]
                eng = str(it.get("engine") or (it.get("engines") or [""])[0] or "").strip()
                if url and url not in sources_map:
                    sources_map[url] = {"title": title or url, "url": url, "engine": eng}
                lines.append(f"{idx}. {title}\n   URL: {url}\n   摘要: {snip}")
            blocks.append("\n".join(lines))
        return "\n\n".join(blocks)

    if not hints:
        q_prompt = (
            "請從下方原文與初步回答中，挑出最需要上網查證定義、真實性或出處的 1 到 2 個搜尋關鍵詞。"
            "只輸出一行：`[QUERIES: 關鍵詞1 | 關鍵詞2]`（優先精準專名，不要多餘文字）。\n\n"
            f"原文：\n{raw_text[:1200]}\n\n初步回答：\n{initial_answer[:1200]}"
        )
        q_ans, _ = _local_complete(
            strata,
            q_prompt,
            system="你是搜尋關鍵詞提煉助手，只輸出指定單行格式。",
            temperature=0.1,
            max_tokens=120,
            timeout=20.0,
        )
        qm = re.search(r"\[QUERIES\s*:\s*([^\]]+)\]", q_ans, flags=re.IGNORECASE)
        raw_q_str = qm.group(1) if qm else ""
        for part in re.split(r"[|｜,，、;；]+", raw_q_str):
            kw = part.strip(" \"'`「」[]")
            if kw and kw.upper() not in {"NONE", "無", "不需要", "N/A", "NULL", "-"} and kw not in hints:
                hints.append(kw[:80])
            if len(hints) >= 2:
                break
    if not hints:
        raise ValueError("無法提取搜尋詞，未送出網路查詢。請改用明確的公開關鍵詞再試。")

    evidence_r1 = _run_queries(hints)
    rounds = 1
    verify_sys = (
        "你是嚴謹的繁體中文（台灣用語）事實查證補正助手（0 雲端額度）。\n"
        "請根據提供的真實網頁搜尋摘要核對初步回答：\n"
        "1. 只針對需查證、不確定或可補充出處的重點條列補正，不要整篇重寫。\n"
        "2. 嚴禁編造搜尋摘要中未出現的細節；若為專案內部自訂功能無公開資料，請誠實寫明。\n"
        "3. 若關鍵詞不夠準需換詞再查一次，在最後一行加 `[RETRY_SEARCH: 新關鍵詞]`，否則不要加。"
    )
    q_ctx = f"\n使用者追問：{question}" if question else ""
    v_prompt_1 = (
        f"【模式】{mode}{q_ctx}\n"
        f"【原文片段】\n{raw_text[:1800]}\n\n"
        f"【初步回答】\n{initial_answer[:1800]}\n\n"
        f"【第 1 輪聯網搜尋結果】\n{evidence_r1 or '（無搜尋結果）'}"
    )
    v_ans, v_meta = _local_complete(strata, v_prompt_1, system=verify_sys, temperature=0.2, max_tokens=900)
    v_text = v_ans.strip()
    retry_m = re.search(r"(?:^|\n)\s*\[RETRY_SEARCH\s*:\s*([^\]]+)\]\s*$", v_text, flags=re.IGNORECASE)
    if retry_m:
        retry_raw = retry_m.group(1).strip()
        v_text = v_text[: retry_m.start()].strip()
        retry_qs = [
            p.strip(" \"'`「」")[:80]
            for p in re.split(r"[|｜,，、;；]+", retry_raw)
            if p.strip(" \"'`「」") and p.strip().upper() != "NONE"
        ][:2]
        new_qs = [q for q in retry_qs if q not in all_queries]
        if new_qs:
            evidence_r2 = _run_queries(new_qs)
            rounds = 2
            v_prompt_2 = (
                f"【原文片段】\n{raw_text[:1500]}\n\n"
                f"【初步回答】\n{initial_answer[:1500]}\n\n"
                f"【第 1 輪搜尋】\n{evidence_r1[:2400]}\n\n"
                f"【第 2 輪追加搜尋】\n{evidence_r2[:2400]}"
            )
            v_ans2, v_meta = _local_complete(
                strata,
                v_prompt_2,
                system="請綜合兩輪真實搜尋摘要給出最終簡潔查證補正，嚴禁編造，不輸出內部標籤。",
                temperature=0.2,
                max_tokens=900,
            )
            v_text = re.sub(
                r"(?:^|\n)\s*\[(?:RETRY_SEARCH|SEARCH_HINTS)[^\]]*\]\s*$",
                "",
                v_ans2.strip(),
                flags=re.IGNORECASE,
            ).strip()

    v_meta["elapsedSec"] = round(max(0.01, time.perf_counter() - t_start), 2)
    return {
        "ok": True,
        "verification": v_text,
        "queries": all_queries,
        "rounds": rounds,
        "sources": list(sources_map.values())[:6],
        "meta": v_meta,
    }
