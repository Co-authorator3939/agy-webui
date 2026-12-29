"""Direct, address-pinned connections for local OpenAI-compatible servers."""
from contextlib import contextmanager
import http.client
import ipaddress
import re
import socket
import ssl
from urllib.parse import urlsplit

_LOCAL = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")))
_DENIED = ipaddress.ip_address("fd00:ec2::254")


def endpoint(url):
    if not url or any(c.isspace() or not c.isprintable() or c in "\\?#@" for c in url):
        raise ValueError("模型網址不可含帳密、參數或空白")
    u = urlsplit(url)
    if (u.scheme not in ("http", "https") or not u.hostname or u.port == 0
            or not re.fullmatch(r"(?:[\w.-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]+)?", u.netloc, re.ASCII)
            or not re.fullmatch(r"[a-zA-Z0-9._~/-]*", u.path)
            or u.hostname.rstrip(".") in {"metadata", "metadata.google.internal"}):
        raise ValueError("請填寫本機或區網模型的 HTTP(S) API 位址")
    port = u.port or (443 if u.scheme == "https" else 80)
    try:
        records = socket.getaddrinfo(u.hostname, port, type=socket.SOCK_STREAM)
    except OSError:
        raise ValueError("無法解析模型服務位址") from None
    if not records:
        raise ValueError("模型服務位址無效")
    for _, _, _, _, addr in records:
        ip = ipaddress.ip_address(addr[0])
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if ip == _DENIED or not (ip.is_loopback or any(ip in net for net in _LOCAL)):
            raise ValueError("只接受本機或私人區網模型，請確認 IP")
    return u, records


@contextmanager
def open_model(req, *, timeout, key="", keyed_base=""):
    # Never resolve a hostname again after checking it. Keep the original Host and TLS SNI.
    url = req.full_url
    u, records = endpoint(url)
    headers = dict(req.header_items())
    if key:
        if not keyed_base or url not in (keyed_base+"/models", keyed_base+"/chat/completions"):
            raise ValueError("模型認證僅供啟動時指定的端點")
        if not key.isascii() or not key.isprintable():
            raise ValueError("模型認證格式錯誤")
        if u.scheme != "https":
            for *_, addr in records:
                ip = ipaddress.ip_address(addr[0])
                if not (getattr(ip, "ipv4_mapped", None) or ip).is_loopback:
                    raise ValueError("模型金鑰僅可經 HTTPS 或本機回環位址傳送")
        headers["Authorization"] = "Bearer " + key
    tls = ssl.create_default_context() if u.scheme == "https" else None
    for family, kind, protocol, _, addr in records:
        try:
            sock = socket.socket(family, kind, protocol)
            try:
                sock.settimeout(timeout)
                sock.connect(addr)
            except BaseException:
                sock.close()
                raise
            break
        except OSError as exc:
            failure = exc
    else:
        raise OSError("無法連線到本地模型") from failure
    with sock:
        conn = http.client.HTTPConnection(u.hostname, u.port or (443 if tls else 80), timeout=timeout)
        if tls:
            conn.default_port = 443
        try:
            # Connect once, before sending anything. No proxy, redirect or POST retry.
            conn.sock = (tls.wrap_socket(sock, server_hostname=u.hostname) if tls else sock)
            conn.request(req.get_method(), u.path, req.data, headers)
            with conn.getresponse() as response:
                if not 200 <= response.status < 300:
                    hint = "，請直接填寫最終網址" if 300 <= response.status < 400 else ""
                    if response.status in (401, 403):
                        hint = "，請檢查模型 API Key 與存取權限"
                    raise ValueError(f"模型服務 HTTP {response.status}{hint}")
                yield response
        finally:
            conn.close()
