"""Zero-dependency free multi-engine racing web search & clean URL reader for Strata.

v2 Engine Architecture (pure Python stdlib, zero external deps):
- Races official, structured, zero-CAPTCHA public sources alongside web HTML in parallel:
  1. Bing News RSS (`bing_news_rss`) — fresh news with direct unwrapped publisher URLs + pubDate.
  2. Google News RSS (`google_news_rss`) — high-coverage regional news (auto zh-TW / en-US locale).
  3. Wikipedia Action API (`wikipedia`) — authoritative biographical/historical/encyclopedic facts (zh / en).
  4. Hacker News Algolia API (`hn_algolia`) — tech/dev queries containing ASCII/Latin terms.
  5. Bing Web HTML (`bing_web`) — strictly gated by anti-poisoning filter (drops off-topic/dictionary fallbacks).
  6. DuckDuckGo HTML / Lite (`ddg_html`, `ddg_lite`) — cleanly skipped on HTTP 202 or anti-bot gates.
- Never attempts to solve or bypass any CAPTCHA / anti-bot challenge.
- Deduplicates by normalized URL AND normalized article title, preferring direct readable publisher URLs.
- Strict SSRF/LAN protection in `fetch_url` to restrict requests to public destinations.
"""

from __future__ import annotations

import base64
import email.utils
import html
import ipaddress
import json
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from html.parser import HTMLParser
from typing import Any

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/132.0.0.0 Safari/537.36"
)

WIKI_USER_AGENT = "AGY-WebUI-LocalSearch/2.0 (local personal assistant; pure-stdlib)"

DEFAULT_HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    "Cache-Control": "no-cache",
}

CACHE_TTL_SEC = 300.0
CACHE_MAX_ENTRIES = 64
_cache_lock = threading.Lock()
_search_cache: dict[tuple[str, int], tuple[float, dict[str, Any]]] = {}

CAPTCHA_HINT_RE = re.compile(
    r"(?i)(verify you are human|captcha|unusual traffic|automated queries|cloudflare turnstile|recaptcha|hcaptcha|bot detection)"
)
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
LATIN_TECH_RE = re.compile(r"[a-zA-Z]{2,}")
HF_QUERY_RE = re.compile(
    r"(?i)(hugging\s*face|\bhf\.co\b|\bgguf\b|\bsafetensors\b|\bawq\b|\bgptq\b|\bexl2\b|\bfp8\b|\biq[1-4]_[a-z]+\b|\bq[2-8]_k(?:_[a-z]+)?\b"
    r"|\bqwen\d*|\bgemma\d*|\bllama\d*|\bdeepseek|\bmistral|\bmixtral|\bphi-?\d|\bglm-?\d|\binternlm|\bkimi|\bmimo|\bminimax"
    r"|\bwhisper|\bsensevoice|\bfirered|\bflux|\bsdxl|\blora\b|權重|開源模型|量化模型)"
)
HF_TOKEN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]{1,40}")
DICT_INTENT_RE = re.compile(r"(字典|辭典|詞典|讀音|注音|部首|筆畫|解釋|意思|成語|dictionary|define|meaning)", re.IGNORECASE)
DICT_NOISE_DOMAINS = (
    "dict.revised.moe.edu.tw",
    "dict.variants.moe.edu.tw",
    "dict.concised.moe.edu.tw",
    "dict.idioms.moe.edu.tw",
    "zdic.net",
    "xh.5156edu.com",
    "hanyuguoxue.com",
    "zidian.",
    "cidian.",
    "moedict.tw",
)

TRACKING_PARAMS = {
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "fbclid", "gclid", "msclkid", "ref", "spm", "from",
}
STOP_WORDS = {
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "what",
    "how", "why", "when", "where", "who", "you", "your", "about", "into",
    "的", "了", "在", "是", "有", "和", "與", "或", "嗎", "呢", "啊", "什麼", "怎麼", "如何",
}


def _safe_timeout(val: float | int | None, default: float = 8.0, lo: float = 2.0, hi: float = 15.0) -> float:
    try:
        f = float(val if val is not None else default)
        if f != f or f <= 0:  # NaN or non-positive guard
            return default
        return max(lo, min(hi, f))
    except Exception:
        return default


def _has_cjk(text: str) -> bool:
    return bool(CJK_RE.search(text or ""))


def _strip_tags(raw_html: str) -> str:
    txt = re.sub(r"<[^>]+>", " ", raw_html or "")
    txt = html.unescape(txt)
    return re.sub(r"\s+", " ", txt).strip()


def _format_pub_date(raw_date: str) -> str:
    s = (raw_date or "").strip()
    if not s:
        return ""
    try:
        dt = email.utils.parsedate_to_datetime(s)
        return dt.strftime("%Y-%m-%d")
    except Exception:
        m = re.search(r"(\d{4}-\d{2}-\d{2})", s)
        return m.group(1) if m else ""


def _unwrap_url(raw_url: str) -> str:
    u = html.unescape(str(raw_url or "").strip())
    if not u:
        return ""
    if u.startswith("//"):
        u = "https:" + u
    try:
        parsed = urllib.parse.urlparse(u)
        host = (parsed.netloc or "").lower()
        qs = urllib.parse.parse_qs(parsed.query)
        # DuckDuckGo redirect: /l/?uddg=<encoded>
        if "duckduckgo.com" in host and qs.get("uddg"):
            u = urllib.parse.unquote(qs["uddg"][0])
        # Bing News RSS redirect: /news/apiclick.aspx?...&url=<encoded>
        elif "bing.com" in host and parsed.path.startswith("/news/apiclick") and qs.get("url"):
            cand = urllib.parse.unquote(qs["url"][0])
            if cand.startswith(("http://", "https://")):
                u = cand
        # Bing Web redirect: /ck/a?...&u=a1<base64url>
        elif "bing.com" in host and parsed.path.startswith("/ck/a") and qs.get("u"):
            tok = qs["u"][0]
            if tok.startswith("a1"):
                b64 = tok[2:]
                pad = "=" * ((4 - len(b64) % 4) % 4)
                try:
                    decoded = base64.urlsafe_b64decode((b64 + pad).encode("ascii")).decode("utf-8", errors="ignore")
                    if decoded.startswith(("http://", "https://")):
                        u = decoded
                except Exception:
                    pass
    except Exception:
        pass
    if not u.startswith(("http://", "https://")):
        return ""
    return u


def _normalize_dedup_key(url: str) -> str:
    try:
        p = urllib.parse.urlparse(url)
        host = (p.netloc or "").lower()
        if host.startswith("www."):
            host = host[4:]
        path = p.path.rstrip("/") or "/"
        q_items = [
            (k, v)
            for k, v in urllib.parse.parse_qsl(p.query, keep_blank_values=False)
            if k.lower() not in TRACKING_PARAMS
        ]
        q_str = urllib.parse.urlencode(sorted(q_items))
        return f"{host}{path}?{q_str}" if q_str else f"{host}{path}"
    except Exception:
        return url.lower().strip()


def _normalize_title_key(title: str) -> str:
    """Normalize headline for cross-engine dedup (strips publisher suffix like ' - UDN' or ' | 自由時報')."""
    t = (title or "").strip()
    t = re.sub(r"\s*[-–—|｜]\s*[^-–—|｜]{2,28}$", "", t)
    t = re.sub(r"[\s\W_]+", "", t).lower()
    return t if len(t) >= 8 else ""


def _extract_core_terms(query: str) -> list[str]:
    """Extract whole meaningful terms (no CJK bigrams) used for strict relevance verification."""
    q = (query or "").strip().lower()
    terms: list[str] = []
    for w in re.findall(r"[a-z0-9_.-]{2,}", q):
        if w not in STOP_WORDS:
            terms.append(w)
    for seg in re.findall(r"[\u4e00-\u9fff]{2,}", q):
        if seg not in STOP_WORDS:
            terms.append(seg)
    seen: set[str] = set()
    out: list[str] = []
    for t in terms:
        if t not in seen:
            seen.add(t)
            out.append(t)
    return out[:12]


def _extract_query_terms(query: str) -> list[str]:
    q = (query or "").strip().lower()
    terms = list(_extract_core_terms(q))
    for seg in re.findall(r"[\u4e00-\u9fff]{3,}", q):
        for i in range(len(seg) - 1):
            bg = seg[i : i + 2]
            if bg not in STOP_WORDS:
                terms.append(bg)
    seen: set[str] = set()
    out: list[str] = []
    for t in terms:
        if t not in seen:
            seen.add(t)
            out.append(t)
    return out[:20]


def _is_dictionary_noise(item: dict[str, Any], query: str) -> bool:
    if DICT_INTENT_RE.search(query or ""):
        return False
    url = str(item.get("url") or "").lower()
    title = str(item.get("title") or "")
    host = urllib.parse.urlparse(url).netloc.lower()
    if any(dom in host for dom in DICT_NOISE_DOMAINS):
        return True
    if "baike.baidu.com/item/" in url and re.search(r"（[汉漢]语文字）", title):
        return True
    return False


def _core_term_hits(item: dict[str, Any], core_terms: list[str]) -> int:
    if not core_terms:
        return 1
    hay = (
        str(item.get("title") or "")
        + " "
        + str(item.get("snippet") or "")
        + " "
        + urllib.parse.unquote(str(item.get("url") or ""))
    ).lower()
    hits = 0
    for t in core_terms:
        if t in hay:
            hits += 1
        elif len(t) >= 4 and CJK_RE.search(t):
            # Allow partial match on long compound CJK segments (e.g. 圖書館長 -> 圖書館 / 館長)
            if any(t[i : i + 2] in hay for i in range(0, len(t) - 1)):
                hits += 1
    return hits


def _relevance_score(item: dict[str, Any], terms: list[str], core_terms: list[str], query: str) -> float:
    title = str(item.get("title") or "").lower()
    snippet = str(item.get("snippet") or "").lower()
    url = urllib.parse.unquote(str(item.get("url") or "")).lower()
    score = 0.0
    if core_terms:
        core_title = sum(1 for t in core_terms if t in title)
        core_snip = sum(1 for t in core_terms if t in snippet)
        score += (core_title * 4.5 + core_snip * 2.0) / len(core_terms)
    if terms:
        title_hits = sum(1 for t in terms if t in title)
        snip_hits = sum(1 for t in terms if t in snippet)
        url_hits = sum(1 for t in terms if t in url)
        score += (title_hits * 2.0 + snip_hits * 1.0 + url_hits * 0.5) / len(terms)
    # Multi-engine agreement bonus
    engines = item.get("engines") or []
    if len(engines) >= 2:
        score += 1.4 * (len(engines) - 1)
    # Wikipedia / Hugging Face authoritative boost when matched strongly
    if "wikipedia" in engines and _core_term_hits(item, core_terms) >= 1:
        score += 0.9
    if "huggingface" in engines and _core_term_hits(item, core_terms) >= 1:
        score += 1.1
    # Prefer directly fetchable publisher URLs over opaque Google News redirect links
    if "news.google.com/rss/articles/" in url:
        score -= 0.45
    # Penalize dictionary noise if somehow retained
    if _is_dictionary_noise(item, query):
        score -= 6.0
    # Earlier original rank gentle bonus
    rank = int(item.get("best_rank") or 10)
    score += max(0.0, (10 - rank) * 0.12)
    return score


def _encode_iri_url(url: str) -> str:
    """Convert an IRI with non-ASCII path/query/host into an ASCII-safe RFC 3986 URI for urllib."""
    u = str(url or "").strip()
    if not u:
        return u
    try:
        u.encode("ascii")
        return u
    except UnicodeEncodeError:
        pass
    try:
        parts = urllib.parse.urlsplit(u)
        netloc = parts.netloc
        host = parts.hostname or ""
        if host:
            try:
                host.encode("ascii")
                ascii_host = host
            except UnicodeEncodeError:
                ascii_host = host.encode("idna").decode("ascii")
            userinfo = ""
            if parts.username is not None:
                userinfo = urllib.parse.quote(parts.username, safe="")
                if parts.password is not None:
                    userinfo += ":" + urllib.parse.quote(parts.password, safe="")
                userinfo += "@"
            port_s = f":{parts.port}" if parts.port else ""
            netloc = f"{userinfo}{ascii_host}{port_s}"
        path = urllib.parse.quote(parts.path, safe="/:@!$&'()*+,;=-._~%")
        query = urllib.parse.quote(parts.query, safe="=&/:@!$'()*+,;?-._~%")
        frag = urllib.parse.quote(parts.fragment, safe="/:@!$&'()*+,;=?-._~%")
        return urllib.parse.urlunsplit((parts.scheme, netloc, path, query, frag))
    except Exception:
        return u


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Validate every 3xx redirect target URL before following to prevent SSRF."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urljoin(req.full_url, str(newurl or "").strip())
        parsed = urllib.parse.urlparse(target)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise urllib.error.URLError(f"重導向目標協定不受支援：{parsed.scheme or '(empty)'}")
        blocked, reason = _is_private_or_local_host(parsed.hostname or "")
        if blocked:
            raise urllib.error.URLError(f"重導向目標被安全規則阻擋：{reason}")
        return super().redirect_request(req, fp, code, msg, headers, target)


def _http_get_text(
    url: str,
    timeout: float = 8.0,
    max_bytes: int = 450_000,
    extra_headers: dict[str, str] | None = None,
) -> tuple[int, str, str]:
    req_url = _encode_iri_url(url)
    headers = dict(DEFAULT_HEADERS)
    if extra_headers:
        headers.update(extra_headers)
    req = urllib.request.Request(req_url, headers=headers, method="GET")
    ctx = ssl.create_default_context()
    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=ctx),
        _SafeRedirectHandler(),
    )
    with opener.open(req, timeout=_safe_timeout(timeout)) as resp:
        status = int(getattr(resp, "status", 200) or 200)
        final_url = str(resp.geturl() or req_url)
        ctype = str(resp.headers.get("Content-Type") or "")
        raw = resp.read(max_bytes)
        charset = "utf-8"
        m = re.search(r"charset=([a-zA-Z0-9_-]+)", ctype, re.IGNORECASE)
        if m:
            charset = m.group(1)
        try:
            text = raw.decode(charset, errors="replace")
        except LookupError:
            text = raw.decode("utf-8", errors="replace")
        return status, final_url, text


def _search_bing_news_rss(query: str, max_results: int, timeout: float) -> tuple[str, list[dict[str, Any]], str]:
    mkt = "zh-TW" if _has_cjk(query) else "en-US"
    qs = urllib.parse.urlencode({"q": query, "format": "rss", "mkt": mkt})
    url = f"https://www.bing.com/news/search?{qs}"
    try:
        status, _, body = _http_get_text(url, timeout=timeout)
        if status >= 400:
            return "bing_news_rss", [], f"HTTP {status}"
        root = ET.fromstring(body)
        results: list[dict[str, Any]] = []
        for rank, it in enumerate(root.findall(".//item"), 1):
            title = _strip_tags(it.findtext("title") or "")
            href = _unwrap_url(it.findtext("link") or "")
            snippet = _strip_tags(it.findtext("description") or "")
            pub = _format_pub_date(it.findtext("pubDate") or "")
            if not title or not href:
                continue
            results.append({
                "title": title,
                "url": href,
                "snippet": snippet[:340],
                "published": pub,
                "engine": "bing_news_rss",
                "rank": rank,
            })
            if len(results) >= max_results * 2:
                break
        return "bing_news_rss", results, ""
    except Exception as exc:
        return "bing_news_rss", [], str(exc)


def _search_google_news_rss(query: str, max_results: int, timeout: float) -> tuple[str, list[dict[str, Any]], str]:
    if _has_cjk(query):
        params = {"q": query, "hl": "zh-TW", "gl": "TW", "ceid": "TW:zh-Hant"}
    else:
        params = {"q": query, "hl": "en-US", "gl": "US", "ceid": "US:en"}
    url = f"https://news.google.com/rss/search?{urllib.parse.urlencode(params)}"
    try:
        status, _, body = _http_get_text(url, timeout=timeout)
        if status >= 400:
            return "google_news_rss", [], f"HTTP {status}"
        root = ET.fromstring(body)
        results: list[dict[str, Any]] = []
        for rank, it in enumerate(root.findall(".//item"), 1):
            title = _strip_tags(it.findtext("title") or "")
            href = _unwrap_url(it.findtext("link") or "")
            desc = _strip_tags(it.findtext("description") or "")
            source = _strip_tags(it.findtext("source") or "")
            pub = _format_pub_date(it.findtext("pubDate") or "")
            if not title or not href:
                continue
            # Avoid duplicating title verbatim inside snippet
            snippet = "" if desc.strip() == title.strip() else desc[:300]
            if source and source not in title and source not in snippet:
                snippet = f"[{source}] {snippet}".strip()
            results.append({
                "title": title,
                "url": href,
                "snippet": snippet,
                "published": pub,
                "engine": "google_news_rss",
                "rank": rank,
            })
            if len(results) >= max_results * 2:
                break
        return "google_news_rss", results, ""
    except Exception as exc:
        return "google_news_rss", [], str(exc)


def _search_wikipedia(query: str, max_results: int, timeout: float) -> tuple[str, list[dict[str, Any]], str]:
    lang = "zh" if _has_cjk(query) else "en"
    limit = max(3, min(6, max_results))
    params = {
        "action": "query",
        "list": "search",
        "srsearch": query,
        "format": "json",
        "utf8": "1",
        "srlimit": str(limit),
    }
    url = f"https://{lang}.wikipedia.org/w/api.php?{urllib.parse.urlencode(params)}"
    try:
        status, _, body = _http_get_text(
            url,
            timeout=timeout,
            extra_headers={"User-Agent": WIKI_USER_AGENT, "Accept": "application/json"},
        )
        if status >= 400:
            return "wikipedia", [], f"HTTP {status}"
        data = json.loads(body)
        hits = (data.get("query") or {}).get("search") or []
        results: list[dict[str, Any]] = []
        for rank, h in enumerate(hits, 1):
            title = str(h.get("title") or "").strip()
            if not title:
                continue
            page_url = f"https://{lang}.wikipedia.org/wiki/{urllib.parse.quote(title.replace(' ', '_'))}"
            snippet = _strip_tags(str(h.get("snippet") or ""))
            ts = _format_pub_date(str(h.get("timestamp") or ""))
            results.append({
                "title": f"{title} - 維基百科" if lang == "zh" else f"{title} - Wikipedia",
                "url": page_url,
                "snippet": snippet[:320],
                "published": ts,
                "engine": "wikipedia",
                "rank": rank,
            })
        return "wikipedia", results, ""
    except Exception as exc:
        return "wikipedia", [], str(exc)


def _search_hn_algolia(query: str, max_results: int, timeout: float) -> tuple[str, list[dict[str, Any]], str]:
    qs = urllib.parse.urlencode({"query": query, "hitsPerPage": str(max(4, max_results))})
    url = f"https://hn.algolia.com/api/v1/search?{qs}"
    try:
        status, _, body = _http_get_text(url, timeout=timeout, extra_headers={"Accept": "application/json"})
        if status >= 400:
            return "hn_algolia", [], f"HTTP {status}"
        data = json.loads(body)
        results: list[dict[str, Any]] = []
        for rank, h in enumerate(data.get("hits") or [], 1):
            title = str(h.get("title") or h.get("story_title") or "").strip()
            href = str(h.get("url") or "").strip()
            oid = str(h.get("objectID") or "").strip()
            if not href and oid:
                href = f"https://news.ycombinator.com/item?id={oid}"
            if not title or not href:
                continue
            pub = _format_pub_date(str(h.get("created_at") or ""))
            pts = h.get("points")
            cmts = h.get("num_comments")
            meta = f"HN ({pts} pts, {cmts} comments)" if pts is not None else "Hacker News"
            results.append({
                "title": title,
                "url": href,
                "snippet": meta,
                "published": pub,
                "engine": "hn_algolia",
                "rank": rank,
            })
        return "hn_algolia", results, ""
    except Exception as exc:
        return "hn_algolia", [], str(exc)


def _extract_hf_search_terms(query: str) -> list[str]:
    """Extract clean ASCII model/repo keywords for Hugging Face Models API."""
    skip = {"huggingface", "hf", "model", "models", "api", "github", "repo", "download", "weights", "open", "source"}
    toks: list[str] = []
    for m in HF_TOKEN_RE.findall(query or ""):
        low = m.lower().strip("._/-")
        if len(low) < 2 or low in skip or low in STOP_WORDS:
            continue
        if low not in toks:
            toks.append(low)
    return toks


def _search_hf_models(query: str, max_results: int, timeout: float) -> tuple[str, list[dict[str, Any]], str]:
    """Query Hugging Face public Models API (free JSON, zero key, zero CAPTCHA)."""
    toks = _extract_hf_search_terms(query)
    if not toks:
        return "huggingface", [], "no ascii model term"
    candidates = [" ".join(toks[:3])]
    if len(toks) >= 2 and toks[0] not in candidates:
        candidates.append(toks[0])

    try:
        items: list[dict[str, Any]] = []
        last_err = ""
        for cand_q in candidates:
            qs = urllib.parse.urlencode({
                "search": cand_q,
                "sort": "downloads",
                "direction": "-1",
                "limit": str(max(5, min(12, max_results * 2))),
            })
            url = f"https://huggingface.co/api/models?{qs}"
            status, _, body = _http_get_text(url, timeout=timeout, extra_headers={"Accept": "application/json"})
            if status >= 400:
                last_err = f"HTTP {status}"
                continue
            data = json.loads(body)
            if isinstance(data, list) and data:
                items = data
                break
        if not items:
            return "huggingface", [], last_err
        results: list[dict[str, Any]] = []
        for rank, it in enumerate(items, 1):
            mid = str(it.get("id") or it.get("modelId") or "").strip()
            if not mid:
                continue
            dl = int(it.get("downloads") or 0)
            likes = int(it.get("likes") or 0)
            pipe = str(it.get("pipeline_tag") or "").strip()
            tags = [str(t) for t in (it.get("tags") or []) if isinstance(t, str) and not t.startswith(("region:", "arxiv:", "base_model:"))][:5]
            pub = _format_pub_date(str(it.get("lastModified") or it.get("createdAt") or ""))
            meta_parts: list[str] = []
            if pipe:
                meta_parts.append(pipe)
            meta_parts.append(f"downloads: {dl:,}")
            if likes:
                meta_parts.append(f"likes: {likes:,}")
            if tags:
                meta_parts.append("tags: " + ", ".join(tags))
            results.append({
                "title": f"HF Model: {mid}",
                "url": f"https://huggingface.co/{mid}",
                "snippet": " · ".join(meta_parts)[:340],
                "published": pub,
                "engine": "huggingface",
                "rank": rank,
            })
            if len(results) >= max_results * 2:
                break
        return "huggingface", results, ""
    except Exception as exc:
        return "huggingface", [], str(exc)


def _search_bing(query: str, max_results: int, timeout: float, *, relaxed: bool = False) -> tuple[str, list[dict[str, Any]], str]:
    params: dict[str, str] = {"q": query, "count": str(max(10, max_results * 2))}
    if _has_cjk(query):
        params.update({"setlang": "zh-Hant", "mkt": "zh-TW", "cc": "TW"})
    url = f"https://www.bing.com/search?{urllib.parse.urlencode(params)}"
    try:
        status, _, body = _http_get_text(url, timeout=timeout)
        if status >= 400:
            return "bing_web", [], f"HTTP {status}"
        if CAPTCHA_HINT_RE.search(body[:8000]) and 'class="b_algo"' not in body:
            return "bing_web", [], "anti-bot challenge (skipped)"
        raw_results: list[dict[str, Any]] = []
        blocks = re.findall(r'<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)</li>', body, re.IGNORECASE)
        for rank, blk in enumerate(blocks, 1):
            hm = re.search(r"<h2[^>]*>\s*<a[^>]*href=\"([^\"]+)\"[^>]*>([\s\S]*?)</a>", blk, re.IGNORECASE)
            if not hm:
                continue
            href = _unwrap_url(hm.group(1))
            title = _strip_tags(hm.group(2))
            if not href or not title:
                continue
            sm = re.search(r'<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)</p>', blk, re.IGNORECASE)
            if not sm:
                sm = re.search(r"<p[^>]*>([\s\S]*?)</p>", blk, re.IGNORECASE)
            snippet = _strip_tags(sm.group(1)) if sm else ""
            raw_results.append({
                "title": title,
                "url": href,
                "snippet": snippet[:320],
                "published": "",
                "engine": "bing_web",
                "rank": rank,
            })
            if len(raw_results) >= max_results * 2:
                break

        # Strict anti-poisoning gate: Bing Web sometimes returns HTTP 200 with completely off-topic
        # portal/dictionary pages when queried without session cookies. Filter those out cleanly.
        core_terms = _extract_core_terms(query)
        if relaxed:
            filtered = [it for it in raw_results if not _is_dictionary_noise(it, query)]
        else:
            filtered = [
                it for it in raw_results
                if not _is_dictionary_noise(it, query) and _core_term_hits(it, core_terms) >= 1
            ]
        if raw_results and not filtered:
            return "bing_web", [], "degraded/off-topic results filtered"
        return "bing_web", filtered, ""
    except Exception as exc:
        return "bing_web", [], str(exc)


def _search_ddg_html(query: str, max_results: int, timeout: float) -> tuple[str, list[dict[str, Any]], str]:
    params: dict[str, str] = {"q": query}
    if _has_cjk(query):
        params["kl"] = "tw-tzh"
    url = f"https://html.duckduckgo.com/html/?{urllib.parse.urlencode(params)}"
    try:
        status, _, body = _http_get_text(url, timeout=timeout)
        if status == 202:
            return "ddg_html", [], "HTTP 202 anti-bot gate (skipped)"
        if status >= 400:
            return "ddg_html", [], f"HTTP {status}"
        if CAPTCHA_HINT_RE.search(body[:6000]) and "result__a" not in body:
            return "ddg_html", [], "anti-bot challenge (skipped)"
        results: list[dict[str, Any]] = []
        chunks = re.split(r'<div[^>]*class="[^"]*\bresults_links\b[^"]*"[^>]*>', body, flags=re.IGNORECASE)[1:]
        for rank, blk in enumerate(chunks, 1):
            am = re.search(r'<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>', blk, re.IGNORECASE)
            if not am:
                continue
            href = _unwrap_url(am.group(1))
            title = _strip_tags(am.group(2))
            if not href or not title or "duckduckgo.com/y.js" in href:
                continue
            sm = re.search(r'class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)</(?:a|div|span)>', blk, re.IGNORECASE)
            snippet = _strip_tags(sm.group(1)) if sm else ""
            results.append({
                "title": title,
                "url": href,
                "snippet": snippet[:320],
                "published": "",
                "engine": "ddg_html",
                "rank": rank,
            })
            if len(results) >= max_results * 2:
                break
        return "ddg_html", results, ""
    except Exception as exc:
        return "ddg_html", [], str(exc)


def _search_ddg_lite(query: str, max_results: int, timeout: float) -> tuple[str, list[dict[str, Any]], str]:
    params: dict[str, str] = {"q": query}
    if _has_cjk(query):
        params["kl"] = "tw-tzh"
    url = f"https://lite.duckduckgo.com/lite/?{urllib.parse.urlencode(params)}"
    try:
        status, _, body = _http_get_text(url, timeout=timeout)
        if status == 202:
            return "ddg_lite", [], "HTTP 202 anti-bot gate (skipped)"
        if status >= 400:
            return "ddg_lite", [], f"HTTP {status}"
        if CAPTCHA_HINT_RE.search(body[:6000]) and "result-link" not in body:
            return "ddg_lite", [], "anti-bot challenge (skipped)"
        links = re.findall(
            r'<a[^>]*class="[^"]*result-link[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>',
            body,
            re.IGNORECASE,
        )
        snips = re.findall(
            r'<td[^>]*class="[^"]*result-snippet[^"]*"[^>]*>([\s\S]*?)</td>',
            body,
            re.IGNORECASE,
        )
        results: list[dict[str, Any]] = []
        for rank, (raw_href, raw_title) in enumerate(links, 1):
            href = _unwrap_url(raw_href)
            title = _strip_tags(raw_title)
            if not href or not title or "duckduckgo.com/y.js" in href:
                continue
            snippet = _strip_tags(snips[rank - 1]) if rank - 1 < len(snips) else ""
            results.append({
                "title": title,
                "url": href,
                "snippet": snippet[:320],
                "published": "",
                "engine": "ddg_lite",
                "rank": rank,
            })
            if len(results) >= max_results * 2:
                break
        return "ddg_lite", results, ""
    except Exception as exc:
        return "ddg_lite", [], str(exc)


def web_search(query: str, max_results: int = 6, timeout_sec: float = 8.0) -> dict[str, Any]:
    """Race official RSS/API + web search sources in parallel and return merged, noise-filtered ranked results."""
    q = str(query or "").strip()
    if not q:
        return {"ok": False, "error": "搜尋關鍵字不可為空", "results": [], "engines": {}}
    k = max(1, min(12, int(max_results or 6)))
    timeout = _safe_timeout(timeout_sec, default=8.0)

    cache_key = (q.lower(), k)
    now = time.monotonic()
    with _cache_lock:
        hit = _search_cache.get(cache_key)
        if hit and (now - hit[0]) < CACHE_TTL_SEC:
            return {**hit[1], "cached": True}

    t0 = time.monotonic()
    engine_status: dict[str, str] = {}
    raw_items: list[dict[str, Any]] = []

    engines_to_run = [
        _search_bing_news_rss,
        _search_google_news_rss,
        _search_wikipedia,
        _search_bing,
        _search_ddg_html,
    ]
    if LATIN_TECH_RE.search(q):
        engines_to_run.append(_search_hn_algolia)
    if HF_QUERY_RE.search(q):
        engines_to_run.append(_search_hf_models)

    with ThreadPoolExecutor(max_workers=len(engines_to_run)) as pool:
        futs = [pool.submit(fn, q, k, timeout) for fn in engines_to_run]
        for fut in as_completed(futs):
            try:
                eng, items, err = fut.result()
                engine_status[eng] = f"ok({len(items)})" if not err else f"skip({err[:60]})"
                raw_items.extend(items)
            except Exception as exc:
                engine_status["unknown"] = f"err({str(exc)[:50]})"

    def _merge_and_rank(items_in: list[dict[str, Any]], *, allow_dict_noise: bool = False) -> list[dict[str, Any]]:
        m_map: dict[str, dict[str, Any]] = {}
        t_to_k: dict[str, str] = {}
        for it in items_in:
            dkey = _normalize_dedup_key(it["url"])
            tkey = _normalize_title_key(it["title"])
            existing_key = dkey if dkey in m_map else (t_to_k.get(tkey) if tkey else None)
            if existing_key and existing_key in m_map:
                cur = m_map[existing_key]
                if it["engine"] not in cur["engines"]:
                    cur["engines"].append(it["engine"])
                cur["best_rank"] = min(cur["best_rank"], int(it.get("rank") or 10))
                if len(it.get("snippet") or "") > len(cur.get("snippet") or ""):
                    cur["snippet"] = it["snippet"]
                if it.get("published") and not cur.get("published"):
                    cur["published"] = it["published"]
                if "news.google.com/rss/articles/" in cur["url"] and "news.google.com/rss/articles/" not in it["url"]:
                    cur["url"] = it["url"]
            else:
                m_map[dkey] = {
                    "title": it["title"],
                    "url": it["url"],
                    "snippet": it.get("snippet") or "",
                    "published": it.get("published") or "",
                    "engines": [it["engine"]],
                    "best_rank": int(it.get("rank") or 10),
                }
                if tkey and tkey not in t_to_k:
                    t_to_k[tkey] = dkey
        cands = [v for v in m_map.values() if allow_dict_noise or not _is_dictionary_noise(v, q)]
        return sorted(cands, key=lambda x: _relevance_score(x, terms, core_terms, q), reverse=True)[:k]

    core_terms = _extract_core_terms(q)
    terms = _extract_query_terms(q)
    ranked = _merge_and_rank(raw_items)
    low_confidence = False

    # Anti-hallucination 2nd pass: if strict pass returns 0 hits, run a relaxed pass
    # (shorter core query + relaxed Bing web gate) and explicitly tag results as low_confidence.
    if not ranked:
        relaxed_q = " ".join(core_terms[:3]).strip() if len(core_terms) >= 2 else q
        relaxed_items: list[dict[str, Any]] = []
        relaxed_tasks: list[tuple[Any, str]] = [
            (lambda qq, kk, tt: _search_bing(qq, kk, tt, relaxed=True), q),
        ]
        if relaxed_q and relaxed_q.lower() != q.lower():
            relaxed_tasks.append((_search_bing_news_rss, relaxed_q))
            relaxed_tasks.append((_search_google_news_rss, relaxed_q))
            relaxed_tasks.append((_search_wikipedia, relaxed_q))
            if HF_QUERY_RE.search(q):
                relaxed_tasks.append((_search_hf_models, relaxed_q))
        with ThreadPoolExecutor(max_workers=len(relaxed_tasks)) as rpool:
            rfuts = [rpool.submit(fn, rq, k, min(timeout, 6.0)) for fn, rq in relaxed_tasks]
            for fut in as_completed(rfuts):
                try:
                    eng, items, err = fut.result()
                    engine_status[f"{eng}:relaxed"] = f"ok({len(items)})" if not err else f"skip({err[:40]})"
                    relaxed_items.extend(items)
                except Exception:
                    pass
        if relaxed_items:
            ranked = _merge_and_rank(relaxed_items, allow_dict_noise=False)
            if ranked:
                low_confidence = True

    elapsed_ms = int((time.monotonic() - t0) * 1000)

    res: dict[str, Any] = {
        "ok": len(ranked) > 0,
        "query": q,
        "elapsedMs": elapsed_ms,
        "engines": engine_status,
        "lowConfidence": low_confidence,
        "results": [
            {
                "title": r["title"],
                "url": r["url"],
                "snippet": r["snippet"],
                "published": r["published"],
                "sources": r["engines"],
                **({"lowConfidence": True} if low_confidence else {}),
            }
            for r in ranked
        ],
        "cached": False,
    }
    if not ranked:
        res["error"] = (
            "嚴格與寬鬆兩輪免費檢索皆無命中（「搜不到」≠「確定不存在」，"
            "可能是關鍵字過長、冷門或來源限流；請誠實告知目前查無公開紀錄，切勿直接斷言不存在）。"
        )
    else:
        with _cache_lock:
            if len(_search_cache) >= CACHE_MAX_ENTRIES:
                oldest = min(_search_cache.items(), key=lambda kv: kv[1][0])[0]
                _search_cache.pop(oldest, None)
            _search_cache[cache_key] = (now, res)
    return res


def format_search_results(res: dict[str, Any]) -> str:
    q = res.get("query") or ""
    eng_str = ", ".join(f"{k}:{v}" for k, v in (res.get("engines") or {}).items())
    if not res.get("ok"):
        return f"網頁搜尋無命中（{q}）：{res.get('error') or '無結果'} [{eng_str}]"
    is_low = bool(res.get("lowConfidence"))
    lines = [
        f"網頁搜尋結果：`{q}`（共 {len(res['results'])} 筆 · {res.get('elapsedMs', 0)}ms · {eng_str}）"
    ]
    if is_low:
        lines.append("⚠️ 嚴格過濾無直接命中，已自動放寬執行二輪檢索（以下為【低可信線索】，切勿直接當作已證實事實，請讀原文或換詞覆核）：")
    for i, item in enumerate(res["results"], 1):
        src = "+".join(item.get("sources") or [])
        pub = f" · {item['published']}" if item.get("published") else ""
        tag = " [低可信]" if item.get("lowConfidence") or is_low else ""
        lines.append(f"{i}. **{item['title']}** [{src}{pub}]{tag}")
        lines.append(f"   URL: {item['url']}")
        if item.get("snippet"):
            lines.append(f"   摘要: {item['snippet']}")
    return "\n".join(lines)


def _is_private_or_local_host(hostname: str) -> tuple[bool, str]:
    host = (hostname or "").strip().lower().rstrip(".")
    if not host or host in ("localhost", "ip6-localhost", "ip6-loopback") or host.endswith(".local"):
        return True, "禁止存取本機或 .local 內網主機"
    try:
        ip_obj = ipaddress.ip_address(host)
        if ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_reserved or ip_obj.is_multicast:
            return True, f"禁止存取私網或保留 IP：{host}"
        return False, ""
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(host, None)
        for info in infos:
            addr = info[4][0]
            ip_obj = ipaddress.ip_address(addr.split("%")[0])
            if ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_reserved or ip_obj.is_multicast:
                return True, f"網域解析至私網/本機 IP（{addr}），已基於安全規則阻擋"
    except socket.gaierror as exc:
        return True, f"無法解析網域 {host}：{exc}"
    return False, ""


class _CleanTextExtractor(HTMLParser):
    SKIP_TAGS = {
        "script", "style", "noscript", "svg", "iframe", "canvas",
        "nav", "footer", "aside", "template", "form",
    }
    SKIP_ROLES = {"navigation", "banner", "contentinfo", "complementary", "search", "dialog"}
    VOID_TAGS = {
        "area", "base", "br", "col", "embed", "hr", "img", "input",
        "link", "meta", "param", "source", "track", "wbr",
    }
    BLOCK_TAGS = {
        "p", "div", "section", "article", "main", "header",
        "h1", "h2", "h3", "h4", "h5", "h6",
        "li", "tr", "br", "hr", "pre", "blockquote", "figcaption", "dt", "dd",
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        # Stack of (tag, is_skip, is_article, is_main) for resilient matching on messy HTML
        self._stack: list[tuple[str, bool, bool, bool]] = []
        self._skip_depth = 0
        self._article_depth = 0
        self._main_depth = 0
        self._in_title = False
        self.title_parts: list[str] = []
        self.chunks: list[str] = []
        self.main_chunks: list[str] = []
        self.article_blocks: list[list[str]] = []

    def _append_text(self, piece: str) -> None:
        self.chunks.append(piece)
        if self._main_depth > 0:
            self.main_chunks.append(piece)
        if self._article_depth > 0 and self.article_blocks:
            self.article_blocks[-1].append(piece)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {str(k or "").lower(): ("" if v is None else str(v)) for k, v in (attrs or [])}
        role = attr_map.get("role", "").strip().lower()
        aria_hidden = attr_map.get("aria-hidden", "").strip().lower() == "true"
        has_hidden = "hidden" in attr_map

        if t in self.VOID_TAGS:
            if self._skip_depth == 0 and t in self.BLOCK_TAGS:
                self._append_text("\n")
            return

        # Skip top-level site <header>, but preserve <header> nested inside <article>/<main> (often holds title/byline)
        is_top_header = (t == "header" and self._article_depth == 0 and self._main_depth == 0)
        is_skip = (
            t in self.SKIP_TAGS
            or is_top_header
            or role in self.SKIP_ROLES
            or aria_hidden
            or has_hidden
        )
        is_article = (not is_skip) and self._skip_depth == 0 and (t == "article" or role == "article")
        is_main = (not is_skip) and self._skip_depth == 0 and (t == "main" or role == "main")

        if is_article and self._article_depth == 0:
            self.article_blocks.append([])

        self._stack.append((t, is_skip, is_article, is_main))
        if is_skip:
            self._skip_depth += 1
        if is_article:
            self._article_depth += 1
        if is_main:
            self._main_depth += 1

        if self._skip_depth == 0 and t == "title":
            self._in_title = True
        elif self._skip_depth == 0 and t in self.BLOCK_TAGS:
            self._append_text("\n")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in self.VOID_TAGS:
            return
        if t == "title":
            self._in_title = False
        if self._skip_depth == 0 and t in self.BLOCK_TAGS:
            self._append_text("\n")

        # Unwind stack to the nearest matching open tag (handles unclosed inner tags gracefully)
        for idx in range(len(self._stack) - 1, -1, -1):
            if self._stack[idx][0] == t:
                popped = self._stack[idx:]
                del self._stack[idx:]
                for _, was_skip, was_article, was_main in popped:
                    if was_skip and self._skip_depth > 0:
                        self._skip_depth -= 1
                    if was_article and self._article_depth > 0:
                        self._article_depth -= 1
                    if was_main and self._main_depth > 0:
                        self._main_depth -= 1
                break

    def handle_data(self, data: str) -> None:
        if self._in_title and self._skip_depth == 0:
            self.title_parts.append(data)
        if self._skip_depth == 0 and data:
            self._append_text(data)

    @staticmethod
    def _normalize_chunks(parts: list[str]) -> str:
        raw_text = "".join(parts)
        lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in raw_text.splitlines()]
        return "\n".join(ln for ln in lines if ln)

    def extract_best_text(self) -> tuple[str, str]:
        """Return (clean_text, region_tag) prioritizing <article>, then <main>, then full page."""
        article_texts = [t for blk in self.article_blocks if (t := self._normalize_chunks(blk))]
        if article_texts:
            longest = max(article_texts, key=len)
            total_len = sum(len(t) for t in article_texts)
            if len(longest) >= 240 and len(longest) >= int(total_len * 0.65):
                return longest, "article"
            joined = "\n\n".join(article_texts)
            if len(joined) >= 240:
                return joined, "article"

        main_text = self._normalize_chunks(self.main_chunks)
        if len(main_text) >= 220:
            return main_text, "main"

        return self._normalize_chunks(self.chunks), "body"


def fetch_url(url: str, max_chars: int = 6000, timeout_sec: float = 10.0) -> tuple[bool, str]:
    """Fetch a public webpage and return clean plain text (blocking LAN/private IPs & reporting gates honestly)."""
    u = str(url or "").strip()
    parsed = urllib.parse.urlparse(u)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False, "僅支援公開的 http:// 或 https:// 網址"
    blocked, reason = _is_private_or_local_host(parsed.hostname or "")
    if blocked:
        return False, reason

    cap = max(500, min(16_000, int(max_chars or 6000)))
    try:
        extra = {"User-Agent": WIKI_USER_AGENT} if "wikipedia.org" in (parsed.hostname or "").lower() else None
        status, final_url, body = _http_get_text(
            u,
            timeout=_safe_timeout(timeout_sec, default=10.0),
            max_bytes=600_000,
            extra_headers=extra,
        )
        # Re-check final redirected URL for SSRF safety (defense-in-depth)
        final_parsed = urllib.parse.urlparse(final_url)
        if final_parsed.scheme not in ("http", "https") or not final_parsed.netloc:
            return False, f"重導向目標協定不受支援：{final_parsed.scheme or '(empty)'}"
        final_host = final_parsed.hostname or ""
        if final_host and final_host.lower() != (parsed.hostname or "").lower():
            b2, r2 = _is_private_or_local_host(final_host)
            if b2:
                return False, f"重導向目標被安全規則阻擋：{r2}"
        if status >= 400:
            return False, f"網頁回傳 HTTP {status}（{final_url}）"
        if CAPTCHA_HINT_RE.search(body[:8000]) and len(body) < 35_000:
            return False, f"目標網頁觸發反機器人驗證（CAPTCHA / 防護頁），已依規範停止讀取：{final_url}"

        parser = _CleanTextExtractor()
        parser.feed(body)
        title = re.sub(r"\s+", " ", "".join(parser.title_parts)).strip()
        clean, _region = parser.extract_best_text()
        if len(clean) > cap:
            clean = clean[:cap] + f"\n...(內容已截斷至 {cap} 字元)"
        header = f"網頁：{title or '(無標題)'}\nURL：{final_url}\n---\n"
        return True, header + (clean or "(無法擷取到可讀正文)")
    except urllib.error.HTTPError as exc:
        return False, f"讀取網頁失敗：HTTP {exc.code} {exc.reason}"
    except Exception as exc:
        return False, f"讀取網頁失敗：{exc}"
