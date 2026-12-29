"""Offline, standard-library checks for the 0.15 release allowlist."""
import ast
from pathlib import Path
import re
import sys
import tempfile

from build_release import GROUPS, ROOT

sys.path.insert(0, str(ROOT))
from app.delivery import Delivery
from app.local_transport import endpoint
from app.workspaces import protected


def check():
    names = {Path(d)/f for d, group in GROUPS.items() for f in group.split()}
    assert {Path("SECURITY.md"), Path("web/vendor/katex/LICENSE"),
            Path("web/vendor/pdfjs/LICENSE"), Path("README.zh-TW.md")} <= names
    private = re.compile(r"(?i)(?:[a-z]:[\\/]+users[\\/]|/(?:home|Users)/[^/\s]+/|"
                         r"-----BEGIN (?:RSA |OPENSSH )?PRIVATE KEY-----|"
                         r"discord(?:app)?\.com/api/webhooks/\d{12,}/[A-Za-z0-9_-]{30,}|"
                         r"\b(?:ghp_|sk-)[a-zA-Z0-9_-]{28,})")
    for name in sorted(names):
        path = ROOT/name
        assert path.resolve(strict=True) == path, name
        assert name.parts[0] not in ("data", "workspaces", "agy_webui", "tests", "scripts")
        if "vendor" in name.parts:
            continue
        text = path.read_text(encoding="utf8")
        assert not private.search(text), name
        if name.suffix == ".py":
            tree = ast.parse(text, str(name))
            for node in ast.walk(tree):
                if isinstance(node, ast.Call):
                    for kw in node.keywords:
                        if kw.arg == "shell":
                            assert isinstance(kw.value, ast.Constant) and kw.value.value is False, name
        if name.suffix == ".md":
            for target in re.findall(r"\]\(([^)]+)\)", text):
                if not target.startswith(("http://","https://","#","mailto:")):
                    assert name.parent / target.split("#")[0] in names, (name, target)
    assert all(protected(s) for s in [".env", ".env.local", "auth.json", ".ssh", "id_rsa", "a.pem"])
    assert not protected("notes.md")
    endpoint("http://127.0.0.1:1234/v1")
    for addr in ["169.254.169.254", "0.0.0.0", "[::]", "metadata.google.internal"]:
        try:
            endpoint("http://" + addr)
        except ValueError:
            continue
        raise AssertionError(addr)
    with tempfile.TemporaryDirectory() as tmp:
        box = Delivery(Path(tmp)/"delivery.sqlite3", None)
        try:
            assert box.db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
            assert not box.activity()["jobs"]
        finally:
            box.close()
    print("PASS release files, documentation, privacy patterns, AST, workspace rules, local model policy, WAL")


if __name__ == "__main__":
    check()
