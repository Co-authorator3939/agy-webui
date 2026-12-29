"""Optional 500 MiB boundary check with disposable HTTP servers and workspaces."""
import hashlib
import http.client
import json
from pathlib import Path
import sys
import urllib.parse

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_http import HttpTests


def main():
    block = bytes(range(256)) * 4096
    for provider in ("agy", "codex"):
        case = HttpTests()
        try:
            case.setUp()
            url = f"/api/sessions/{provider}/trial/attachment?" + urllib.parse.urlencode({"cwd": case.project})
            headers = {"Content-Type":"application/octet-stream", "X-File-Name":"fixture.mp4",
                       "Origin":f"http://127.0.0.1:{case.port}", "X-AGY-Token":case.srv.CSRF_TOKEN}
            conn = http.client.HTTPConnection("127.0.0.1", case.port, timeout=60)
            try:
                size = 500 * len(block)
                conn.request("POST", url, (block for _ in range(500)), dict(headers, **{"Content-Length":str(size)}))
                response = conn.getresponse()
                assert response.status == 200, response.status
                path = Path(json.load(response)["path"])
                assert path.stat().st_size == size
                actual, expected = hashlib.sha256(), hashlib.sha256()
                with path.open("rb") as stream:
                    for _ in range(500):
                        actual.update(stream.read(len(block)))
                        expected.update(block)
                assert actual.digest() == expected.digest()
                print("PASS", provider, "500 MiB HTTP stream and SHA-256")
            finally:
                conn.close()
        finally:
            case.doCleanups()


if __name__ == "__main__":
    main()
