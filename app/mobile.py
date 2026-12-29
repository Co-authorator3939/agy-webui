"""Opt-in, private IPv4 HTTPS listener sharing the desktop inbox."""
import datetime as dt
import ipaddress
import os
import re
import secrets
import socket
import ssl
import tempfile
import threading
import time
from http.cookies import SimpleCookie
from pathlib import Path

LOCK = threading.RLock()
SERVER = None
COOKIE = "__Host-agy"
NETWORKS = tuple(map(ipaddress.ip_network, ("10.0.0.0/8","172.16.0.0/12","192.168.0.0/16")))


def addresses():
    try:
        candidates = set(socket.gethostbyname_ex(socket.gethostname())[2])
    except OSError:
        candidates = set()
    preferred = None
    try:
        # UDP route selection only. No packets are sent.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
            route.connect(("192.0.2.1", 80))
            preferred = route.getsockname()[0]
            candidates.add(preferred)
    except OSError:
        pass
    return sorted((ip for ip in candidates if any(ipaddress.ip_address(ip) in net for net in NETWORKS)),
                  key=lambda ip: (ip != preferred, ip))


def certificate(ip):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, ip)])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now-dt.timedelta(minutes=5)).not_valid_after(now+dt.timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(ip))]),False)
            .sign(key, hashes.SHA256()))
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder)/"server.pem"
        file.write_bytes(cert.public_bytes(serialization.Encoding.PEM)+key.private_bytes(
            serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
        ctx.load_cert_chain(file)
    return ctx, cert.fingerprint(hashes.SHA256()).hex(":")


PAIR = """<!doctype html><html lang="zh-Hant"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>AGY 手機配對</title>
<body style="background:#101826;color:white;font:18px system-ui;padding:2rem">
<h2>AGY 手機配對</h2><p id="msg">正在連線…</p><script>
const token=location.hash.slice(1);
history.replaceState(null,"","/pair");
const msg=document.querySelector("#msg");
async function pair(){
  if(!token){
    const check=await fetch("/api/health",{cache:"no-store"});
    if(check.ok)location.replace("/");
    else msg.textContent="請從電腦的設定開啟手機配對，掃描完整 QR Code。";
    return;
  }
  const r=await fetch("/pair",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({token})});
  if(!r.ok){
    const error=await r.json();
    msg.textContent=error.error==="Invalid pairing"?"配對碼已過期或使用過，請重新掃碼。":"來源驗證失敗，請使用手機瀏覽器開啟完整配對連結。";
    return;
  }
  const check=await fetch("/api/health",{cache:"no-store"});
  if(check.ok)location.replace("/");
  else msg.textContent="無法保留配對，請確認瀏覽器允許本站使用 Cookie，再重新掃碼。";
}
pair().catch(()=>msg.textContent="連線中斷，請確認電腦的手機入口仍開啟。");
</script></body></html>""".encode("utf8")


def mobile_handler(base):
    class Phone(base):
        phone = True

        def _check_request_origin(self, mutating=False):
            path = self.path.split("?")[0]
            srv = self.server
            self.close_connection = True
            origin = self.headers.get("Origin")
            if self.headers.get("Host") != srv.host:
                self._send_json(dict(error="Host denied"),403)
                return False
            site = self.headers.get("Sec-Fetch-Site","none")
            external = site not in ("same-origin","none") or (origin and origin != "https://"+srv.host)
            # A camera or external app can open this public, credential-free landing page.
            # Never return the authenticated shell or any API data for a foreign origin.
            if self.command == "GET" and (path == "/pair" or
                    (path == "/" and external and self.headers.get("Sec-Fetch-Mode") == "navigate")):
                self._pair_page = PAIR
                self.send_response(200)
                self.send_header("Content-Type","text/html; charset=utf-8")
                self.send_header("Cache-Control","no-store")
                self.send_header("Content-Length",str(len(PAIR)))
                self.end_headers()
                self.wfile.write(PAIR)
                return False
            if external or (mutating and origin != "https://"+srv.host):
                self._send_json(dict(error="Origin denied"),403)
                return False
            if path=="/pair" and self.command=="POST":
                try:
                    if not 0<int(self.headers.get("Content-Length","0"))<=256:
                        raise ValueError
                    token=self._read_json()["token"]
                    with LOCK:
                        if (srv is not SERVER or time.monotonic()>=srv.deadline or not token
                                or not secrets.compare_digest(srv.ticket,token)):
                            raise ValueError
                        srv.ticket=""
                        srv.deadline=0
                        srv.session=secrets.token_urlsafe(32)
                        srv.expires=time.monotonic()+8*3600
                        srv.peer=self.client_address[0]
                        cookie=srv.session
                except (KeyError,TypeError,ValueError):
                    self._send_json(dict(error="Invalid pairing"),403)
                    return False
                self.send_response(204)
                self.send_header("Set-Cookie",f"{COOKIE}={cookie}; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict")
                self.end_headers()
                return False
            jar=SimpleCookie(self.headers.get("Cookie",""))
            with LOCK:
                valid=(srv is SERVER and time.monotonic()<srv.expires and COOKIE in jar
                       and secrets.compare_digest(jar[COOKIE].value.encode(),srv.session.encode()))
            if not valid:
                self._send_json(dict(error="請在電腦重新配對"),401)
                return False
            if mutating:
                allowed=(self.command=="POST" and (path in ("/api/activity","/api/emojis","/api/sessions/create")
                    or re.fullmatch(r"/api/sessions/(agy|codex|strata)/[a-zA-Z0-9_-]+/(attach|prompt|cancel|withdraw|draft|discard_draft)",path)))
            else:
                allowed=(path in ("/","/index.html","/api/bootstrap","/api/health","/api/system/capabilities",
                         "/api/activity","/api/emojis","/api/legacy-pins","/api/dispatches")
                         or path.startswith(("/web/","/api/analytics/","/api/quota/"))
                         or re.fullmatch(r"/api/sessions/(agy|codex|strata)/[a-zA-Z0-9_-]+/(history|turns)",path))
            if not allowed:
                self._send_json(dict(error="請從電腦操作此功能"),403)
            return bool(allowed)

        def end_headers(self):
            self.send_header("Connection","close")
            super().end_headers()
    return Phone


def start(server_type,handler,ip,port=7866):
    ctx,fingerprint=certificate(ip)
    class Secure(server_type):
        def get_request(self):
            sock,addr=super().get_request()
            sock.settimeout(45)
            return ctx.wrap_socket(sock,server_side=True,do_handshake_on_connect=False),addr

        def handle_error(self,request,client_address):
            import sys
            if not isinstance(sys.exc_info()[1],(ssl.SSLError,ConnectionError,TimeoutError)):
                super().handle_error(request,client_address)
    srv=Secure((ip,port),mobile_handler(handler))
    srv.host=f"{ip}:{srv.server_port}"
    srv.fingerprint=fingerprint
    srv.renew_at=dt.datetime.now(dt.timezone.utc)+dt.timedelta(hours=15)
    srv.session=srv.ticket=srv.peer=""
    srv.deadline=srv.expires=0
    threading.Thread(target=srv.serve_forever,daemon=True).start()
    return srv


def manage(body,server_type,handler):
    global SERVER
    with LOCK:
        action=body.get("action")
        if action=="stop" and SERVER:
            old,SERVER=SERVER,None
            old.shutdown()
            old.server_close()
        result=dict(ok=True,addresses=addresses())
        if SERVER and action=="pair" and dt.datetime.now(dt.timezone.utc)>=SERVER.renew_at:
            old,SERVER=SERVER,None
            old.shutdown()
            old.server_close()
        if action=="pair":
            import segno
            ip=body.get("ip")
            if ip not in result["addresses"] or body.get("confirm") is not True:
                raise ValueError("請確認手機授權與電腦區網位址")
            if not SERVER:
                value = os.getenv("AGY_MOBILE_PORT") or "7866"
                if not re.fullmatch(r"[0-9]{1,5}", value) or not 1 <= int(value) <= 65535:
                    raise ValueError("AGY_MOBILE_PORT 請填入 1 至 65535")
                SERVER=start(server_type,handler,ip,int(value))
            if SERVER.server_address[0]!=ip:
                raise ValueError("請先關閉舊入口")
            SERVER.ticket=secrets.token_urlsafe(32)
            SERVER.deadline=time.monotonic()+120
            result["qr"]=segno.make("https://"+SERVER.host+"/pair#"+SERVER.ticket).png_data_uri(scale=5)
        if SERVER:
            result.update(host=SERVER.host,fingerprint=SERVER.fingerprint,
                          pending=SERVER.deadline>time.monotonic(),
                          peer=SERVER.peer if SERVER.expires>time.monotonic() else "")
        return result
