"""Exercise an external document -> QR URL -> authenticated workspace in isolated Chrome."""
import base64
import hashlib
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from cryptography import x509
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from app import mobile
from browser_smoke import CHROME
from test_http import HttpTests


def main():
    case=HttpTests()
    try:
        case.setUp()
        srv=case.srv
        srv.get_agy_quota=lambda force=False: {}
        srv.get_codex_quota = lambda force=None: {}
        phone=mobile.SERVER=mobile.start(srv.LocalServer,srv.Handler,"127.0.0.1",0)
        case.addCleanup(mobile.manage,dict(action="stop"),srv.LocalServer,srv.Handler)
        phone.ticket=secrets.token_urlsafe(32)
        phone.deadline=time.monotonic()+120
        ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.check_hostname=False
        ctx.verify_mode=ssl.CERT_NONE
        with socket.create_connection(phone.server_address,3) as sock, ctx.wrap_socket(sock) as client:
            cert=client.getpeercert(binary_form=True)
            assert hashlib.sha256(cert).hexdigest()==phone.fingerprint.replace(":","")
        spki=x509.load_der_x509_certificate(cert).public_key().public_bytes(Encoding.DER,PublicFormat.SubjectPublicKeyInfo)
        pin=base64.b64encode(hashlib.sha256(spki).digest()).decode()
        with tempfile.TemporaryDirectory() as tmp:
            landing=Path(tmp)/"launch.html"
            landing.write_text(f'<script>location.replace("https://{phone.host}/pair#{phone.ticket}")</script>')
            run=subprocess.run([str(CHROME),"--headless","--disable-background-networking","--disable-sync",
                "--no-first-run","--disable-extensions","--user-data-dir="+str(Path(tmp)/"profile"),
                "--ignore-certificate-errors-spki-list="+pin,"--window-size=412,915",
                "--virtual-time-budget=3800","--dump-dom",landing.as_uri()],capture_output=True,
                timeout=25,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
            assert phone.peer=="127.0.0.1" and not phone.ticket,"pairing failed"
            assert b'id="promptInput"' in run.stdout and srv.CSRF_TOKEN.encode() in run.stdout,"workspace missing"
            print("PASS external launch / HTTPS pairing / cookie / workspace DOM")
    finally:
        case.doCleanups()


if __name__=="__main__":
    main()
