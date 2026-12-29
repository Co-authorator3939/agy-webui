"""Only inline raster images. Never fetch URLs or read paths from a tool result."""
import base64
import binascii
import json
import re

MIMES = {"image/png", "image/jpeg", "image/webp", "image/gif"}
MAX_ENCODED = 16 * 1024 * 1024


def raster(data, mime=None, *, upload=False):
    if not isinstance(data, str) or not data or len(data) > MAX_ENCODED + 40:
        return None
    if data.startswith("data:") and not upload:
        header, _, data = data.partition(",")
        if not header.endswith(";base64"):
            return None
        mime = header[5:-7]
    if mime is not None and (not isinstance(mime, str) or mime not in MIMES):
        return None
    if not data or len(data) > MAX_ENCODED:
        return None
    try:
        prefix = base64.b64decode(data, validate=True)[:12]
    except (ValueError, binascii.Error):
        return None
    detected = next((m for sig, m in ((b"\x89PNG\r\n\x1a\n","image/png"), (b"\xff\xd8\xff","image/jpeg"),
                     (b"GIF87a","image/gif"), (b"GIF89a","image/gif")) if prefix.startswith(sig)), None)
    if prefix.startswith(b"RIFF") and prefix[8:] == b"WEBP":
        detected = "image/webp"
    if not detected:
        return None
    if detected and mime and detected != mime:
        return None
    return {"mimeType": detected or mime, "data": data}


def images_in(value):
    if isinstance(value, list):
        for part in value:
            yield from images_in(part)
    elif isinstance(value, dict):
        if value.get("type") == "content":
            yield from images_in(value.get("content"))
        elif value.get("type") in ("input_image", "output_image", "image", "image_url"):
            data = value.get("data") or value.get("image_url") or value.get("url")
            if isinstance(data, dict):
                data = data.get("url")
            image = raster(data, value.get("mimeType"))
            if image:
                yield image
        elif value.get("result") and isinstance(value["result"], str):
            image = raster(value["result"])
            if image:
                yield image
    elif isinstance(value, str) and value.startswith(("data:image/", "iVBORw0KGgo", "/9j/", "R0lGOD", "UklGR")):
        image = raster(value)
        if image:
            yield image


def tool_preview(value, limit=4096):
    if value is None:
        return None
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    text = text[:limit + 1]
    text = re.sub(r"(?:data:image/[\w+.-]+;base64,)?[A-Za-z0-9+/]{256,}={0,2}", "（已省略編碼資料）", text)
    return text[:limit] + ("…" if len(text) > limit else "")
