"""High-precision, token-efficient CDP browser actions for local CLI and MCP usage."""

from __future__ import annotations

import base64
import json
import os
import re
import time
from typing import Any, Callable

from .browser import BrowserClient, CDP_DENY, check_url_allowed

JS_SOM_SCAN = r"""
((drawBadges, itemLimit, textSel, textLimit, viewportOnly = false, bufferPx = 120) => {
  document.querySelectorAll('.cdp-som-badge').forEach(n => n.remove());
  const SEL = 'button,[role=button],a[href],input,textarea,select,[jsname],[contenteditable=true],[role=menuitem],[role=tab],[role=checkbox],[role=switch],[role=slider]';
  const seen = new Set();
  const items = [];
  const els = [];
  let scanned = 0;
  const buf = Number.isFinite(bufferPx) ? bufferPx : 120;

  const walkRoot = (root, ox, oy, depth) => {
    if (!root || depth > 4 || scanned > 2500 || items.length >= itemLimit) return;
    let nodes = [];
    try { nodes = root.querySelectorAll(SEL); } catch (e) { return; }
    for (const el of nodes) {
      scanned++;
      if (scanned > 2500 || items.length >= itemLimit) break;
      if (el.classList && el.classList.contains('cdp-som-badge')) continue;
      const r = el.getBoundingClientRect();
      if (!r || r.width < 4 || r.height < 4) continue;
      let st;
      try { st = getComputedStyle(el); } catch (e) { st = null; }
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) continue;
      if (el.offsetParent === null && (!st || st.position !== 'fixed')) continue;
      const rx = r.x + ox, ry = r.y + oy;
      const rb = r.bottom + oy, rr = r.right + ox;
      const offscreen = (rb < 0 || ry > innerHeight || rr < 0 || rx > innerWidth);
      if (viewportOnly && (rb < -buf || ry > innerHeight + buf || rr < -buf || rx > innerWidth + buf)) continue;
      const key = el.tagName + '|' + Math.round(rx) + '|' + Math.round(ry) + '|' + Math.round(r.width);
      if (seen.has(key)) continue;
      seen.add(key);
      const label = (
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('title') ||
        (el.innerText || '')
      ).trim().replace(/\s+/g, ' ').slice(0, 60);
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || '';
      const typ = el.getAttribute('type') || '';
      let val = '';
      if ('value' in el && typeof el.value === 'string' && typ !== 'password') {
        val = el.value.trim().slice(0, 40);
      }
      const i = items.length;
      els.push(el);
      items.push({
        i,
        tag,
        role,
        type: typ,
        val,
        x: Math.round(rx + r.width / 2),
        y: Math.round(ry + r.height / 2),
        w: Math.round(r.width),
        h: Math.round(r.height),
        offscreen,
        label,
      });
    }
    if (scanned > 2500 || items.length >= itemLimit) return;
    let all = [];
    try { all = root.querySelectorAll('*'); } catch (e) { return; }
    for (const host of all) {
      if (scanned > 2500 || items.length >= itemLimit) break;
      if (host.shadowRoot) {
        walkRoot(host.shadowRoot, ox, oy, depth + 1);
      } else if (host.tagName === 'IFRAME') {
        try {
          const doc = host.contentDocument;
          if (doc && doc.body) {
            const ir = host.getBoundingClientRect();
            if (ir.width >= 8 && ir.height >= 8) {
              walkRoot(doc, ox + ir.left, oy + ir.top, depth + 1);
            }
          }
        } catch (e) {}
      }
    }
  };

  walkRoot(document, 0, 0, 0);
  window.__cdp_som_els = els;
  window.__cdp_som_items = items;
  if (drawBadges) {
    for (const it of items) {
      const b = document.createElement('div');
      b.className = 'cdp-som-badge';
      b.textContent = String(it.i);
      b.style.cssText =
        'position:fixed;left:' + (it.x - Math.round(it.w / 2)) + 'px;' +
        'top:' + (it.y - Math.round(it.h / 2)) + 'px;' +
        'background:#000;color:#fff;font:11px/1 monospace;padding:1px 3px;' +
        'z-index:2147483647;pointer-events:none;border:1px solid #fff;opacity:.92';
      document.body.appendChild(b);
    }
  }
  let text = '';
  if (textLimit > 0) {
    const root = (textSel ? document.querySelector(textSel) : null) || document.body;
    if (root) {
      const tc = root.textContent || '';
      const raw = tc.length > 50000 ? tc : (root.innerText || tc);
      text = raw.slice(0, textLimit * 2);
    }
  }
  return {
    url: location.href,
    title: document.title,
    view: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
    scroll: { x: scrollX, y: scrollY },
    items,
    text,
  };
})
"""

JS_READER_ARTICLE = r"""
((maxChars) => {
  const SKIP_TAGS = new Set([
    'script', 'style', 'noscript', 'svg', 'template', 'canvas',
    'header', 'footer', 'aside', 'nav', 'iframe', 'frame', 'form', 'button'
  ]);
  const BLOCK_RE = /^(p|h[1-6]|li|blockquote|pre|dt|dd|figcaption)$/i;
  const compact = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const candidates = [...document.querySelectorAll('article, main, [role=main]')];
  candidates.sort((a, b) => (b.innerText ? b.innerText.length : 0) - (a.innerText ? a.innerText.length : 0));
  const root = (candidates[0] && (candidates[0].innerText || '').trim().length >= 120)
    ? candidates[0]
    : (document.body || document.documentElement);
  const lines = [];
  let lastLine = '';
  const pushLine = (s) => {
    const c = compact(s);
    if (!c || c === lastLine) return;
    lastLine = c;
    lines.push(c);
  };
  const visit = (node) => {
    if (!node || lines.length >= 3000) return;
    if (node.nodeType === 3) {
      const t = compact(node.nodeValue);
      if (t.length >= 2) pushLine(t);
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      const tag = (node.localName || '').toLowerCase();
      if (SKIP_TAGS.has(tag)) return;
      if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return;
      try {
        const st = getComputedStyle(node);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return;
      } catch (e) {}
      if (BLOCK_RE.test(tag)) {
        const txt = tag === 'pre' ? (node.innerText || '').trim() : compact(node.innerText);
        if (txt) pushLine(txt);
        return;
      }
    }
    const children = (node.shadowRoot || node).childNodes;
    for (const child of children) visit(child);
  };
  visit(root);
  const full = lines.join('\n');
  return {
    url: location.href,
    title: document.title,
    rootTag: root && root.tagName ? root.tagName.toLowerCase() : '',
    totalChars: full.length,
    text: full.slice(0, maxChars),
  };
})
"""

JS_SOM_OFF = """(() => {
  const n = document.querySelectorAll('.cdp-som-badge').length;
  document.querySelectorAll('.cdp-som-badge').forEach(el => el.remove());
  return { removed: n };
})()"""

KEY_MAP: dict[str, tuple[str, int]] = {
    "enter": ("Enter", 13),
    "return": ("Enter", 13),
    "tab": ("Tab", 9),
    "escape": ("Escape", 27),
    "esc": ("Escape", 27),
    "backspace": ("Backspace", 8),
    "delete": ("Delete", 46),
    "space": (" ", 32),
    "arrowup": ("ArrowUp", 38),
    "up": ("ArrowUp", 38),
    "arrowdown": ("ArrowDown", 40),
    "down": ("ArrowDown", 40),
    "arrowleft": ("ArrowLeft", 37),
    "left": ("ArrowLeft", 37),
    "arrowright": ("ArrowRight", 39),
    "right": ("ArrowRight", 39),
    "home": ("Home", 36),
    "end": ("End", 35),
    "pageup": ("PageUp", 33),
    "pagedown": ("PageDown", 34),
}

STEP_OP_ALIASES: dict[str, str] = {
    "badge": "click_badge",
    "xy": "click_xy",
    "wait": "wait_for",
    "upload": "upload_file",
    "ax": "ax_tree",
    "article": "reader",
}

_LAST_SNAPSHOTS: dict[str, dict[str, Any]] = {}


def _clean_text(s: str) -> str:
    if not s:
        return ""
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in s.splitlines()]
    return "\n".join(ln for ln in lines if ln)


def _compact_tab(tab: dict[str, Any]) -> dict[str, str]:
    return {
        "id": tab["id"][:8],
        "title": tab["title"][:50],
        "url": tab["url"][:90],
    }


def _format_tabs_lines(tabs: list[dict[str, Any]]) -> str:
    return "\n".join(
        f"{t['id'][:8]} | {t['title'][:50]} | {t['url'][:90]}" for t in tabs
    )


def _format_som_item_line(it: dict[str, Any]) -> str:
    tag = it.get("tag") or "el"
    if it.get("role") and it["role"] != tag:
        kind = f"{tag}[{it['role']}]"
    elif it.get("type") and tag == "input":
        kind = f"input[{it['type']}]"
    else:
        kind = tag
    lbl = it.get("label") or ""
    parts = [f"[{it['i']}] {kind}"]
    if lbl:
        parts.append(json.dumps(lbl, ensure_ascii=False))
    if it.get("val"):
        parts.append("val=" + json.dumps(it["val"], ensure_ascii=False))
    if it.get("offscreen"):
        parts.append("(offscreen)")
    return " ".join(parts)


def _format_snapshot_text(
    tab: dict[str, Any], items: list[dict[str, Any]], raw_text: str, text_limit: int
) -> str:
    lines = [f"TAB: {tab['id'][:8]} | {tab['title'][:50]} | {tab['url'][:90]}"]
    lines.append(f"ITEMS ({len(items)}):")
    for it in items:
        lines.append(_format_som_item_line(it))
    if text_limit > 0:
        cleaned = _clean_text(raw_text)[:text_limit]
        lines.append("TEXT:")
        lines.append(cleaned)
    return "\n".join(lines)


def _session_for(client: BrowserClient, args: dict[str, Any], action: str):
    tab = client.pick_tab(
        args.get("tab"),
        action=action,
        activate=args.get("activate"),
        require_explicit=bool(args.get("require_explicit")),
    )
    return tab, client.get_session(tab)


_JS_EL_DESC = (
    "const _elDesc = (el) => el ? {"
    " tag: el.tagName ? el.tagName.toLowerCase() : '',"
    " id: el.id || '',"
    " cls: (typeof el.className === 'string' ? el.className : '').trim().slice(0, 80),"
    " placeholder: (el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('aria-label') || '')) || ''"
    "} : null;"
    " const _elValLen = (el) => !el ? null : (('value' in el && typeof el.value === 'string') ? el.value.length : (el.innerText || el.textContent || '').length);"
)


def _click_coords(sess, x: float, y: float, button: str = "left", count: int = 1) -> None:
    sess.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
    for idx in range(max(1, count)):
        cc = idx + 1
        sess.call(
            "Input.dispatchMouseEvent",
            {
                "type": "mousePressed",
                "x": x,
                "y": y,
                "button": button,
                "clickCount": cc,
                "buttons": 1 if button == "left" else 2,
            },
        )
        sess.call(
            "Input.dispatchMouseEvent",
            {
                "type": "mouseReleased",
                "x": x,
                "y": y,
                "button": button,
                "clickCount": cc,
                "buttons": 0,
            },
        )


def _dispatch_key(sess, key_spec: str) -> dict[str, Any]:
    parts = [p.strip() for p in key_spec.split("+") if p.strip()]
    modifiers = 0
    main_key = parts[-1] if parts else key_spec
    for mod in parts[:-1]:
        m = mod.lower()
        if m == "alt":
            modifiers |= 1
        elif m in ("ctrl", "control"):
            modifiers |= 2
        elif m in ("meta", "cmd", "win"):
            modifiers |= 4
        elif m == "shift":
            modifiers |= 8

    mapped = KEY_MAP.get(main_key.lower())
    if mapped:
        key_name, vk = mapped
        code = key_name
        text = "\r" if key_name == "Enter" else (" " if key_name == " " else "")
    else:
        key_name = main_key
        vk = ord(main_key.upper()) if len(main_key) == 1 else 0
        code = f"Key{main_key.upper()}" if len(main_key) == 1 and main_key.isalpha() else main_key
        text = main_key if (len(main_key) == 1 and modifiers == 0) else ""

    base = {
        "key": key_name,
        "code": code,
        "windowsVirtualKeyCode": vk,
        "nativeVirtualKeyCode": vk,
        "modifiers": modifiers,
    }
    down = {"type": "keyDown", **base}
    if text:
        down["text"] = text
        down["unmodifiedText"] = text
    sess.call("Input.dispatchKeyEvent", down)
    sess.call("Input.dispatchKeyEvent", {"type": "keyUp", **base})
    return {"key": key_name, "modifiers": modifiers}


def _act_tabs(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tabs = client.list_tabs(include_all=bool(args.get("all")))
    compact = args.get("compact", True)
    if compact:
        return {
            "count": len(tabs),
            "summary": _format_tabs_lines(tabs),
            "tabs": [_compact_tab(t) for t in tabs],
        }
    return {"count": len(tabs), "tabs": tabs}


def _act_front(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    vis = client.front_tabs()
    compact = args.get("compact", True)
    if compact:
        return {
            "count": len(vis),
            "summary": _format_tabs_lines(vis),
            "tabs": [_compact_tab(t) for t in vis],
        }
    return {"count": len(vis), "tabs": vis}


def _act_open(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    url = str(args.get("url") or "about:blank")
    activate = bool(args.get("activate") or args.get("foreground"))
    new_window = bool(args.get("new_window") or args.get("newWindow"))
    width = int(args.get("width") or 1280)
    height = int(args.get("height") or 800)
    tab = client.open_tab(
        url=url,
        activate=activate,
        new_window=new_window,
        width=width,
        height=height,
    )
    return {"opened": True, "new_window": new_window, "tab": _compact_tab(tab)}


def _act_close(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    res = client.close_tab(str(args.get("tab") or ""))
    return {"closed": res["closed"], "id": res["id"][:8], "url": res["url"][:90]}


def _act_activate(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    res = client.activate_tab(str(args.get("tab") or ""))
    return {"activated": res["activated"], "id": res["id"][:8], "title": res["title"][:50]}


def _exec_nav(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    url = str(args.get("url") or "").strip()
    if not url:
        raise ValueError("'url' is required for nav")
    check_url_allowed(url)
    res = sess.call("Page.navigate", {"url": url}, timeout=20.0)
    return {"tab": _compact_tab(tab), "url": url[:120], "frameId": res.get("frameId")}


def _act_nav(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "nav")
    return _exec_nav(sess, tab, args)


def _act_shot(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    fmt = str(args.get("format") or "jpeg").lower()
    if fmt not in ("jpeg", "png"):
        fmt = "jpeg"
    quality = max(20, min(95, int(args.get("quality") or 50)))
    full_page = bool(args.get("full_page"))
    tab, sess = _session_for(client, args, "shot")
    params: dict[str, Any] = {"format": fmt}
    if fmt == "jpeg":
        params["quality"] = quality
    if full_page:
        params["captureBeyondViewport"] = True
        try:
            metrics = sess.call("Page.getLayoutMetrics", timeout=5.0)
            cs = metrics.get("cssContentSize") or metrics.get("contentSize") or {}
            w = float(cs.get("width") or 0)
            h = float(cs.get("height") or 0)
            if w > 0 and h > 0:
                params["clip"] = {"x": 0, "y": 0, "width": w, "height": min(h, 16000.0), "scale": 1}
        except Exception:
            pass
    res = sess.call("Page.captureScreenshot", params, timeout=20.0)
    b64 = res.get("data") or ""
    out_path = args.get("out")
    if out_path:
        raw_img = base64.b64decode(b64)
        with open(out_path, "wb") as f:
            f.write(raw_img)
        return {
            "tab": _compact_tab(tab),
            "format": fmt,
            "saved_to": os.path.abspath(out_path),
            "bytes": len(raw_img),
        }
    return {"tab": _compact_tab(tab), "format": fmt, "data_base64": b64}


def _act_page(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    quality = max(20, min(95, int(args.get("quality") or 50)))
    max_bytes = int(args.get("max_bytes") or 0)
    item_limit = max(10, min(160, int(args.get("item_limit") or 120)))
    compact = bool(args.get("compact", True))
    tab, sess = _session_for(client, args, "page")

    info: dict[str, Any] = {}
    b64 = ""
    scan_expr = f"{JS_SOM_SCAN}(true, {item_limit}, null, 0)"
    try:
        info = sess.evaluate(scan_expr, await_promise=True, timeout=15.0) or {}
        shot = sess.call(
            "Page.captureScreenshot", {"format": "jpeg", "quality": quality}, timeout=20.0
        )
        b64 = shot.get("data") or ""
        if max_bytes > 0 and len(b64) > max_bytes and quality > 25:
            shot2 = sess.call(
                "Page.captureScreenshot", {"format": "jpeg", "quality": 25}, timeout=20.0
            )
            b64 = shot2.get("data") or b64
    finally:
        try:
            sess.evaluate(JS_SOM_OFF, await_promise=True, timeout=5.0)
        except Exception:
            pass

    raw_items = info.get("items") or []
    if compact:
        compact_items = []
        for it in raw_items:
            entry: dict[str, Any] = {"i": it["i"], "tag": it["tag"]}
            if it.get("label"):
                entry["label"] = it["label"]
            if it.get("val"):
                entry["val"] = it["val"]
            if it.get("offscreen"):
                entry["offscreen"] = True
            compact_items.append(entry)
        items_out: Any = compact_items
    else:
        items_out = raw_items

    result: dict[str, Any] = {
        "tab": _compact_tab(tab),
        "items": items_out,
        "items_summary": "\n".join(_format_som_item_line(it) for it in raw_items),
    }
    if not compact:
        result["view"] = info.get("view")
        result["scroll"] = info.get("scroll")

    out_path = args.get("out")
    if out_path:
        raw_img = base64.b64decode(b64)
        with open(out_path, "wb") as f:
            f.write(raw_img)
        result["saved_to"] = os.path.abspath(out_path)
        result["bytes"] = len(raw_img)
    else:
        result["format"] = "jpeg"
        result["data_base64"] = b64
    return result


def _som_item_sig(it: dict[str, Any]) -> str:
    return f"{it.get('tag')}|{it.get('role')}|{it.get('type')}|{it.get('label')}|{it.get('val')}|{bool(it.get('offscreen'))}"


def _format_snapshot_diff(
    tab: dict[str, Any],
    prev: dict[str, Any],
    items: list[dict[str, Any]],
    cleaned_text: str,
) -> tuple[str, bool]:
    prev_sigs = set(prev.get("sigs") or [])
    cur_sigs = [_som_item_sig(it) for it in items]
    cur_sig_set = set(cur_sigs)
    added_lines = [
        _format_som_item_line(it)
        for it, sig in zip(items, cur_sigs)
        if sig not in prev_sigs
    ]
    removed_count = len(prev_sigs - cur_sig_set)
    prev_text = prev.get("text") or ""
    text_changed = cleaned_text != prev_text
    if not added_lines and removed_count == 0 and not text_changed:
        return f"TAB: {tab['id'][:8]} | UNCHANGED (items={len(items)})", True
    lines = [
        f"TAB: {tab['id'][:8]} | DIFF (total={len(items)}, +{len(added_lines)}, -{removed_count})"
    ]
    if added_lines:
        lines.append("ADDED/CHANGED:")
        lines.extend(added_lines)
    if text_changed and cleaned_text:
        prev_lines = set(prev_text.splitlines())
        new_text_lines = [ln for ln in cleaned_text.splitlines() if ln not in prev_lines]
        if new_text_lines:
            lines.append("NEW TEXT:")
            lines.append("\n".join(new_text_lines)[:1500])
    return "\n".join(lines), False


def _exec_snapshot(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    item_limit = max(10, min(160, int(args.get("item_limit") or 80)))
    text_limit = max(0, min(100000, int(args.get("text_limit") if args.get("text_limit") is not None else 2500)))
    sel = str(args.get("sel") or "body")
    viewport_only = bool(args.get("viewport_only") or args.get("viewport"))
    buffer_px = int(args.get("buffer_px") if args.get("buffer_px") is not None else 120)
    use_diff = bool(args.get("diff"))
    expr = (
        f"{JS_SOM_SCAN}(false, {item_limit}, {json.dumps(sel)}, {text_limit}, "
        f"{'true' if viewport_only else 'false'}, {buffer_px})"
    )
    info = sess.evaluate(expr, await_promise=True, timeout=25.0) or {}
    items = info.get("items") or []
    raw_text = info.get("text") or ""
    cleaned_text = _clean_text(raw_text)[:text_limit] if text_limit > 0 else ""
    cur_url = str(info.get("url") or tab.get("url") or "")

    prev = _LAST_SNAPSHOTS.get(tab["id"])
    cur_state = {
        "url": cur_url,
        "sigs": [_som_item_sig(it) for it in items],
        "text": cleaned_text,
    }
    _LAST_SNAPSHOTS[tab["id"]] = cur_state

    if use_diff and prev and prev.get("url") == cur_url:
        snap_text, unchanged = _format_snapshot_diff(tab, prev, items, cleaned_text)
        return {
            "tab": _compact_tab(tab),
            "item_count": len(items),
            "diff": True,
            "unchanged": unchanged,
            "snapshot": snap_text,
        }

    snap_text = _format_snapshot_text(tab, items, raw_text, text_limit)
    return {
        "tab": _compact_tab(tab),
        "item_count": len(items),
        "diff": False,
        "snapshot": snap_text,
    }


def _act_snapshot(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "snapshot")
    return _exec_snapshot(sess, tab, args)


def _exec_reader(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    max_chars = max(200, min(120000, int(args.get("limit") or args.get("max_chars") or 12000)))
    info = sess.evaluate(f"{JS_READER_ARTICLE}({max_chars})", await_promise=True, timeout=20.0) or {}
    text = str(info.get("text") or "")
    return {
        "tab": _compact_tab(tab),
        "title": str(info.get("title") or tab.get("title") or "")[:120],
        "url": str(info.get("url") or tab.get("url") or "")[:160],
        "root": str(info.get("rootTag") or ""),
        "total_chars": int(info.get("totalChars") or len(text)),
        "chars": len(text),
        "text": text,
    }


def _act_reader(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "reader")
    return _exec_reader(sess, tab, args)


def _exec_ax_tree(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    limit = max(10, min(500, int(args.get("limit") or 120)))
    interactive_only = bool(args.get("interactive_only", True))
    sess.call("Accessibility.enable")
    res = sess.call("Accessibility.getFullAXTree", timeout=20.0)
    nodes = res.get("nodes") or []

    interactive_roles = {
        "button", "link", "textbox", "searchbox", "combobox", "listbox",
        "option", "checkbox", "radio", "switch", "tab", "menuitem",
        "slider", "spinbutton", "heading",
    }
    compact: list[dict[str, Any]] = []
    for node in nodes:
        if node.get("ignored"):
            continue
        role = ((node.get("role") or {}).get("value") or "").lower()
        name = ((node.get("name") or {}).get("value") or "").strip()
        val = ((node.get("value") or {}).get("value") or "")
        if interactive_only:
            if role not in interactive_roles:
                continue
        elif not name and role in ("none", "generic", "inlinetextbox"):
            continue
        entry: dict[str, Any] = {"role": role}
        if name:
            entry["name"] = name[:120]
        if val:
            entry["value"] = str(val)[:80]
        compact.append(entry)
        if len(compact) >= limit:
            break

    return {
        "tab": _compact_tab(tab),
        "total_nodes": len(nodes),
        "returned": len(compact),
        "nodes": compact,
    }


def _act_ax_tree(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "ax_tree")
    return _exec_ax_tree(sess, tab, args)


def _exec_text(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    limit = max(100, min(200000, int(args.get("limit") or 3000)))
    tail = bool(args.get("tail"))
    clean = bool(args.get("clean", True))
    sel = args.get("sel") or "body"
    raw_limit = limit * 2 if clean else limit
    js = (
        f"(() => {{"
        f" const el = document.querySelector({json.dumps(str(sel))}) || document.body;"
        f" if (!el) return '';"
        f" const tc = el.textContent || '';"
        f" const t = tc.length > 50000 ? tc : (el.innerText || tc);"
        f" return t.slice({'-' + str(raw_limit) if tail else '0,' + str(raw_limit)});"
        f"}})()"
    )
    txt = sess.evaluate(js, timeout=20.0) or ""
    if clean:
        txt = _clean_text(txt)
        txt = txt[-limit:] if tail else txt[:limit]
    return {"tab": _compact_tab(tab), "length": len(txt), "text": txt}


def _act_text(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "text")
    return _exec_text(sess, tab, args)


def _exec_exists(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    sel = json.dumps(str(args.get("sel") or ""))
    txt = json.dumps(str(args.get("text") or ""))
    js = (
        f"(() => {{ const s = {sel}, t = {txt}; let el = null;"
        " if (s) el = [...document.querySelectorAll(s)].find(x => x.offsetParent !== null);"
        " if (!el && t) el = [...document.querySelectorAll('button,[role=button],a,input,label')]"
        ".find(x => x.offsetParent !== null && ((x.innerText||'')+(x.getAttribute('aria-label')||'')).includes(t));"
        " return el ? {found:true, tag:el.tagName.toLowerCase(), id:el.id||''} : {found:false}; })()"
    )
    info = sess.evaluate(js, timeout=10.0) or {"found": False}
    return {"tab": _compact_tab(tab), **info}


def _act_exists(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "exists")
    return _exec_exists(sess, tab, args)


def _exec_click(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    sel = str(args.get("sel") or "")
    text = str(args.get("text") or "")
    if not sel and not text:
        raise ValueError("Provide 'sel' or 'text' to click")
    js = (
        f"(() => {{{_JS_EL_DESC}"
        f" const sel = {json.dumps(sel)}, txt = {json.dumps(text)};"
        " let el = null;"
        " if (sel) el = [...document.querySelectorAll(sel)].find(x => x.offsetParent !== null || getComputedStyle(x).position === 'fixed');"
        " if (!el && txt) el = [...document.querySelectorAll('button,[role=button],a,[jsname],input,label,[role=menuitem],[role=tab]')]"
        ".find(x => (x.offsetParent !== null || getComputedStyle(x).position === 'fixed') && (((x.innerText || '') + ' ' + (x.getAttribute('aria-label') || '')).includes(txt)));"
        " if (!el) return { found: false };"
        " el.scrollIntoView({ block: 'center', inline: 'center' });"
        " const r = el.getBoundingClientRect();"
        " return { found: true, touched: _elDesc(el), tag: el.tagName.toLowerCase(), text: (el.innerText || '').trim().slice(0, 40), x: r.left + r.width / 2, y: r.top + r.height / 2 };"
        "})()"
    )
    info = sess.evaluate(js, timeout=10.0) or {"found": False}
    if not info.get("found"):
        return {"tab": _compact_tab(tab), "clicked": False, "info": info}
    _click_coords(sess, float(info["x"]), float(info["y"]))
    return {"tab": _compact_tab(tab), "clicked": True, "tag": info["tag"], "text": info["text"], "touched": info.get("touched")}


def _act_click(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "click")
    return _exec_click(sess, tab, args)


def _exec_click_badge(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    idx = int(args["index"])
    js = (
        f"(() => {{{_JS_EL_DESC}"
        f" const idx = {idx};"
        " const els = window.__cdp_som_els || [];"
        " const items = window.__cdp_som_items || [];"
        " const el = els[idx];"
        " if (el && el.isConnected) {"
        "   el.scrollIntoView({ block: 'center', inline: 'center' });"
        "   const r = el.getBoundingClientRect();"
        "   return { ok: true, mode: 'dom', touched: _elDesc(el), x: r.left + r.width / 2, y: r.top + r.height / 2, label: (items[idx] && items[idx].label) || '' };"
        " }"
        " if (items[idx]) return { ok: true, mode: 'cached_xy', touched: { tag: items[idx].tag || '', placeholder: items[idx].label || '' }, x: items[idx].x, y: items[idx].y, label: items[idx].label || '' };"
        " return { ok: false, err: 'No SoM badge index ' + idx + '; run snapshot or page first' };"
        "})()"
    )
    info = sess.evaluate(js, timeout=10.0) or {"ok": False}
    if not info.get("ok"):
        return {"tab": _compact_tab(tab), "clicked": False, **info}
    _click_coords(sess, float(info["x"]), float(info["y"]))
    return {"tab": _compact_tab(tab), "clicked": True, "index": idx, "label": info.get("label", ""), "touched": info.get("touched")}


def _act_click_badge(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "click_badge")
    return _exec_click_badge(sess, tab, args)


def _exec_click_xy(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    x = float(args["x"])
    y = float(args["y"])
    button = str(args.get("button") or "left")
    count = int(args.get("count") or 1)
    touched = sess.evaluate(
        f"(() => {{{_JS_EL_DESC} return _elDesc(document.elementFromPoint({x}, {y})); }})()",
        timeout=5.0,
    )
    _click_coords(sess, x, y, button=button, count=count)
    return {"tab": _compact_tab(tab), "clicked": [x, y], "button": button, "count": count, "touched": touched}


def _act_click_xy(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "click_xy")
    return _exec_click_xy(sess, tab, args)


def _exec_type(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    text = str(args.get("text") or "")
    sel = str(args.get("sel") or "")
    clear = bool(args.get("clear"))
    press_enter = bool(args.get("submit"))
    js = (
        f"(() => {{{_JS_EL_DESC}"
        f" const sel = {json.dumps(sel)};"
        " let el = sel ? [...document.querySelectorAll(sel)].find(x => x.offsetParent !== null)"
        " : (document.activeElement && (document.activeElement.isContentEditable || /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) ? document.activeElement : null);"
        " if (!el) el = [...document.querySelectorAll('textarea,[contenteditable=true],input:not([type=hidden]):not([type=checkbox]):not([type=radio])')].find(x => x.offsetParent !== null);"
        " if (!el) return { found: false };"
        " el.scrollIntoView({ block: 'center' });"
        " el.focus();"
        f" if ({json.dumps(clear)}) {{"
        "   if (el.isContentEditable) { document.execCommand('selectAll'); document.execCommand('delete'); }"
        "   else { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }"
        " }"
        " window.__cdp_last_typed = el;"
        " return { found: true, touched: _elDesc(el), val_before: _elValLen(el) };"
        "})()"
    )
    info = sess.evaluate(js, timeout=10.0) or {"found": False}
    if not info.get("found"):
        return {"tab": _compact_tab(tab), "typed": False, "info": info}
    if text:
        sess.call("Input.insertText", {"text": text}, timeout=10.0)
    val_after = sess.evaluate(
        f"(() => {{{_JS_EL_DESC} return _elValLen(window.__cdp_last_typed || document.activeElement); }})()",
        timeout=5.0,
    )
    val_after_submit = None
    if press_enter:
        _dispatch_key(sess, "Enter")
        val_after_submit = sess.evaluate(
            f"(() => {{{_JS_EL_DESC} return _elValLen(window.__cdp_last_typed || document.activeElement); }})()",
            timeout=5.0,
        )
    touched = info.get("touched") or {}
    touched["val_before"] = info.get("val_before")
    touched["val_after"] = val_after
    if press_enter:
        touched["val_after_submit"] = val_after_submit
    return {
        "tab": _compact_tab(tab),
        "typed": True,
        "chars": len(text),
        "submit": press_enter,
        "touched": touched,
    }


def _act_type(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "type")
    return _exec_type(sess, tab, args)


def _exec_key(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    key_spec = str(args.get("key") or "").strip()
    if not key_spec:
        raise ValueError("'key' is required")
    res = _dispatch_key(sess, key_spec)
    return {"tab": _compact_tab(tab), **res}


def _act_key(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "key")
    return _exec_key(sess, tab, args)


def _exec_wheel(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    dx = float(args.get("dx") or 0)
    dy = float(args.get("dy") or 400)
    x = float(args.get("x") or 600)
    y = float(args.get("y") or 400)
    sess.call(
        "Input.dispatchMouseEvent",
        {"type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy},
    )
    return {"tab": _compact_tab(tab), "wheel": [dx, dy]}


def _act_wheel(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "wheel")
    return _exec_wheel(sess, tab, args)


def _exec_js(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    expr = str(args.get("expr") or "").strip()
    if not expr:
        raise ValueError("'expr' is required")
    secs = max(1, min(120, int(args.get("secs") or 30)))
    wrapped = (
        f"Promise.race(["
        f"new Promise((_, rej) => setTimeout(() => rej(new Error('JS timeout after {secs}s')), {secs * 1000})),"
        f"(async () => {{ return ({expr}); }})()"
        f"])"
    )
    try:
        val = sess.evaluate(wrapped, await_promise=True, timeout=secs + 5.0)
    except Exception as exc:
        if "SyntaxError" not in str(exc):
            raise
        wrapped_stmt = (
            f"Promise.race(["
            f"new Promise((_, rej) => setTimeout(() => rej(new Error('JS timeout after {secs}s')), {secs * 1000})),"
            f"(async () => {{ {expr} }})()"
            f"])"
        )
        val = sess.evaluate(wrapped_stmt, await_promise=True, timeout=secs + 5.0)
    return {"tab": _compact_tab(tab), "value": val}


def _act_js(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "js")
    return _exec_js(sess, tab, args)


def _exec_wait_for(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    sel = str(args.get("sel") or "")
    text = str(args.get("text") or "")
    state = str(args.get("state") or "appear").lower()
    timeout = max(0.5, min(60.0, float(args.get("timeout") or 15.0)))
    if not sel and not text:
        raise ValueError("Provide 'sel' or 'text' for wait_for")

    deadline = time.monotonic() + timeout
    check_js = (
        f"(() => {{"
        f" const sel = {json.dumps(sel)}, txt = {json.dumps(text)};"
        " let hit = false;"
        " if (sel) hit = !![...document.querySelectorAll(sel)].find(x => x.offsetParent !== null);"
        " else if (txt) hit = ((document.body && document.body.innerText) || '').includes(txt);"
        " return hit;"
        "})()"
    )
    want = state != "disappear"
    t0 = time.monotonic()
    while time.monotonic() < deadline:
        found = bool(sess.evaluate(check_js, timeout=5.0))
        if found == want:
            return {
                "tab": _compact_tab(tab),
                "matched": True,
                "state": state,
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
            }
        time.sleep(0.25)
    return {
        "tab": _compact_tab(tab),
        "matched": False,
        "state": state,
        "elapsed_ms": int((time.monotonic() - t0) * 1000),
    }


def _act_wait_for(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "wait_for")
    return _exec_wait_for(sess, tab, args)


def _exec_upload_file(sess, tab: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    sel = str(args.get("sel") or "input[type=file]")
    files = [os.path.abspath(str(p)) for p in (args.get("files") or [])]
    if not files:
        raise ValueError("'files' list is required")
    for p in files:
        if not os.path.exists(p):
            raise FileNotFoundError(f"File does not exist: {p}")

    sess.call("DOM.enable")
    obj = sess.call(
        "Runtime.evaluate",
        {"expression": f"document.querySelector({json.dumps(sel)})", "returnByValue": False},
    )
    oid = (obj.get("result") or {}).get("objectId")
    if oid:
        sess.call("DOM.setFileInputFiles", {"files": files, "objectId": oid})
    else:
        doc = sess.call("DOM.getDocument", {})
        root_id = (doc.get("root") or {}).get("nodeId")
        hit = sess.call("DOM.querySelector", {"nodeId": root_id, "selector": sel})
        if not hit.get("nodeId"):
            raise RuntimeError(f"File input not found: {sel}")
        sess.call("DOM.setFileInputFiles", {"files": files, "nodeId": hit["nodeId"]})

    evt_js = (
        f"(() => {{{_JS_EL_DESC}"
        f" const i = document.querySelector({json.dumps(sel)});"
        " if (!i) return { ok: false };"
        " i.dispatchEvent(new Event('input', { bubbles: true }));"
        " i.dispatchEvent(new Event('change', { bubbles: true }));"
        " return { ok: true, count: (i.files && i.files.length) || 0, touched: _elDesc(i) };"
        "})()"
    )
    evt = sess.evaluate(evt_js, timeout=5.0)
    touched = evt.pop("touched", None) if isinstance(evt, dict) else None
    return {"tab": _compact_tab(tab), "files": [os.path.basename(p) for p in files], "event": evt, "touched": touched}


def _act_upload_file(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    tab, sess = _session_for(client, args, "upload_file")
    return _exec_upload_file(sess, tab, args)


SESSION_STEP_EXECUTORS: dict[str, Callable[[Any, dict[str, Any], dict[str, Any]], dict[str, Any]]] = {
    "snapshot": _exec_snapshot,
    "reader": _exec_reader,
    "text": _exec_text,
    "ax_tree": _exec_ax_tree,
    "exists": _exec_exists,
    "nav": _exec_nav,
    "click": _exec_click,
    "click_badge": _exec_click_badge,
    "click_xy": _exec_click_xy,
    "type": _exec_type,
    "key": _exec_key,
    "wheel": _exec_wheel,
    "js": _exec_js,
    "wait_for": _exec_wait_for,
    "upload_file": _exec_upload_file,
}


def _step_succeeded(op: str, res: dict[str, Any]) -> bool:
    if op in ("click", "click_badge") and res.get("clicked") is False:
        return False
    if op == "type" and res.get("typed") is False:
        return False
    if op == "wait_for" and res.get("matched") is False:
        return False
    return True


def _act_batch(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    steps = args.get("steps")
    if steps is None:
        steps = args.get("ops")
    if not isinstance(steps, list) or not steps:
        raise ValueError("'steps' (or 'ops') must be a non-empty list of action objects")

    tab, sess = _session_for(client, args, "batch")
    step_results: list[dict[str, Any]] = []
    for idx, step in enumerate(steps):
        if not isinstance(step, dict):
            return {
                "ok": False,
                "tab": _compact_tab(tab),
                "failed_step": idx,
                "error": "Step must be an object",
                "results": step_results,
            }
        raw_op = str(step.get("op") or step.get("action") or "").strip()
        op = STEP_OP_ALIASES.get(raw_op, raw_op)
        if op == "tabs":
            r = _act_tabs(client, step)
            compact_r = {"count": r.get("count"), "summary": r.get("summary"), "op": raw_op}
            step_results.append(compact_r)
            continue
        executor = SESSION_STEP_EXECUTORS.get(op)
        if executor is None:
            allowed = ", ".join(sorted([*SESSION_STEP_EXECUTORS.keys(), "tabs"]))
            return {
                "ok": False,
                "tab": _compact_tab(tab),
                "failed_step": idx,
                "op": raw_op,
                "error": f"Unsupported batch op: {raw_op!r} (allowed: {allowed})",
                "results": step_results,
            }
        try:
            r = executor(sess, tab, step)
        except Exception as exc:
            return {
                "ok": False,
                "tab": _compact_tab(tab),
                "failed_step": idx,
                "op": raw_op,
                "error": str(exc),
                "results": step_results,
            }
        compact_r = {k: v for k, v in r.items() if k != "tab"}
        compact_r["op"] = raw_op
        step_results.append(compact_r)
        if not _step_succeeded(op, r):
            return {
                "ok": False,
                "tab": _compact_tab(tab),
                "failed_step": idx,
                "op": raw_op,
                "results": step_results,
            }

    out: dict[str, Any] = {
        "ok": True,
        "tab": _compact_tab(tab),
        "steps_run": len(step_results),
        "results": step_results,
    }
    if args.get("snapshot_after"):
        text_limit = int(args.get("snapshot_text_limit") if args.get("snapshot_text_limit") is not None else 1500)
        item_limit = int(args.get("snapshot_item_limit") or 80)
        expr = f"{JS_SOM_SCAN}(false, {item_limit}, 'body', {max(0, text_limit)})"
        info = sess.evaluate(expr, await_promise=True, timeout=15.0) or {}
        out["snapshot"] = _format_snapshot_text(
            tab, info.get("items") or [], info.get("text") or "", max(0, text_limit)
        )
    return out


def _act_cdp(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    method = str(args.get("method") or "").strip()
    if not method:
        raise ValueError("'method' is required")
    if method in CDP_DENY or method.startswith("Browser."):
        raise ValueError(f"Blocked potentially destructive CDP method: {method}")
    tab, sess = _session_for(client, args, "cdp")
    res = sess.call(method, args.get("params") or {}, timeout=float(args.get("timeout") or 30.0))
    return {"tab": _compact_tab(tab), "method": method, "result": res}


def _act_health(client: BrowserClient, args: dict[str, Any]) -> dict[str, Any]:
    return client.health(
        bridge_url=args.get("bridge_url") or None,
        timeout=float(args.get("timeout") or 2.5),
    )


ACTION_HANDLERS: dict[str, Callable[[BrowserClient, dict[str, Any]], dict[str, Any]]] = {
    "health": _act_health,
    "tabs": _act_tabs,
    "front": _act_front,
    "open": _act_open,
    "close": _act_close,
    "activate": _act_activate,
    "nav": _act_nav,
    "shot": _act_shot,
    "page": _act_page,
    "snapshot": _act_snapshot,
    "reader": _act_reader,
    "ax_tree": _act_ax_tree,
    "text": _act_text,
    "exists": _act_exists,
    "click": _act_click,
    "click_badge": _act_click_badge,
    "click_xy": _act_click_xy,
    "type": _act_type,
    "key": _act_key,
    "wheel": _act_wheel,
    "js": _act_js,
    "wait_for": _act_wait_for,
    "upload_file": _act_upload_file,
    "batch": _act_batch,
    "cdp": _act_cdp,
}


def run_action(client: BrowserClient, action: str, args: dict[str, Any] | None = None) -> dict[str, Any]:
    handler = ACTION_HANDLERS.get(action)
    if handler is None:
        raise ValueError(f"Unknown action '{action}'. Available: {', '.join(sorted(ACTION_HANDLERS))}")
    return handler(client, args or {})
