"""Ordered runs reference existing message fields. n counts JS string units or list items."""


def mark(parts, field, value):
    if not value:
        return
    n = len(value.encode("utf-16-le", errors="surrogatepass")) // 2 if isinstance(value, str) else len(value)
    if parts and parts[-1]["field"] == field:
        parts[-1]["n"] += n
    else:
        parts.append(dict(field=field, n=n))


def append(msg, field, value):
    if not value:
        return
    if field in ("images", "tools"):
        msg.setdefault(field, []).extend(value)
    else:
        old = msg.get(field, "")
        if old:
            value = ("\n\n" if field == "text" else "\n") + value
        if field == "thought" and len(old) + len(value) > 4000:
            if len(old) > 4000:
                return
            value = value[:4000-len(old)] + "\n…（已節錄）"
        msg[field] = old + value
    mark(msg.setdefault("parts", []), field, value)
