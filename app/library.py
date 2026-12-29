"""Local desktop resources. No user-supplied paths for pin files or skill selection."""
from pathlib import Path
import hashlib
import json
import os
import re
import tempfile
import threading
from app.providers import sessions_index as idx
from app.upgrade import check_path
from app.workspaces import protected

_lock = threading.Lock()

def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()

def remove_session_pins(data, key, *, validate_only=False):
    """Only remove verified pin files for this session. Never recurse into user data."""
    folder = data / "pinned" / digest(key)
    with _lock:
        check_path(folder)
        if not folder.exists():
            return
        pins = []
        for path in folder.iterdir():
            if not re.fullmatch(r"[0-9a-f]{64}\.md", path.name):
                continue
            check_path(path)
            if not path.is_file():
                raise ValueError("釘選檔案類型異常，請檢查 data/pinned")
            with path.open("rb") as src:
                line = src.readline(8192)
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                row = None
            if (not isinstance(row, dict) or row.get("session") != key
                    or not isinstance(row.get("fp"), str) or digest(row["fp"]) != path.stem):
                raise ValueError("釘選檔案識別不符，請檢查 data/pinned")
            pins.append(path)
        if validate_only:
            return
        for path in pins:
            check_path(path)
            path.unlink()
        if not any(folder.iterdir()):
            folder.rmdir()


def pin_action(data, key, body):
    folder = data / "pinned" / digest(key)
    op = body.get("op")
    with _lock:
        check_path(folder)
        if op == "list":
            pins = []
            for f in folder.glob("*.md"):
                check_path(f)
                with f.open(encoding="utf8") as src:
                    row = json.loads(src.readline(8192))
                if row.get("session") == key and f.stem == digest(row["fp"]):
                    pins.append((f.stat().st_mtime_ns,row))
            return dict(pins=[row for _,row in sorted(pins,key=lambda pair:pair[0])])
        fp = body.get("fp")
        if not isinstance(fp,str) or not 0<len(fp)<=512:
            raise ValueError("無效的釘選識別")
        path = folder / (digest(fp)+".md")
        check_path(path)
        if op == "remove":
            path.unlink(missing_ok=True)
            return {}
        if op == "read":
            if not path.is_file():
                raise ValueError("未保存此釘選原文")
            return dict(text=path.read_bytes().split(b"\n\n",1)[1].decode())
        pin, text = body.get("pin"), body.get("text")
        if (op != "save" or not isinstance(pin,dict) or pin.get("role") not in ("assistant","user")
                or not isinstance(text,str) or len(text.encode())>8<<20):
            raise ValueError("釘選格式錯誤或超過 8 MiB")
        meta = dict(session=key, fp=fp, role=pin["role"], snippet=str(pin.get("snippet",""))[:120],
                    ts=str(pin.get("ts",""))[:60], saved=True)
        for k in ("idx","imageCount","historyEnd"):
            if type(pin.get(k)) is int:
                meta[k]=max(0,min(pin[k],10000 if k=="imageCount" else 2**53-1))
        if isinstance(pin.get("historyId"),str):
            meta["historyId"]=pin["historyId"][:128]
        folder.mkdir(parents=True,exist_ok=True)
        fd,tmp=tempfile.mkstemp(dir=folder)
        try:
            with os.fdopen(fd,"wb") as out:
                out.write((json.dumps(meta,ensure_ascii=False)+"\n\n"+text).encode())
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp,path)
        finally:
            Path(tmp).unlink(missing_ok=True)
        return {}

def skills(workspace=None):
    home=Path.home()
    roots=[("共用",home/".agents/skills"),("AGY",idx.ANTIGRAVITY_ROOT/"skills"),
           ("Codex",idx.CODEX_SESSIONS_ROOT.parent/"skills"),("Codex 系統",idx.CODEX_SESSIONS_ROOT.parent/"skills/.system")]
    if workspace:
        roots[:0]=[("工作區",workspace/".agents/skills"),("工作區 Codex",workspace/".codex/skills")]
    found=[]
    for label,root in roots:
        try:
            check_path(root)
            entries=sorted(root.iterdir(),key=lambda f:f.name.lower())
        except (OSError,ValueError):
            continue
        for entry in entries:
            if protected(entry.name) or not re.fullmatch(r"[\w-]{1,100}",entry.name):
                continue
            file=entry/"SKILL.md"
            try:
                check_path(file)
                if not file.is_file():
                    continue
                with file.open(encoding="utf-8-sig",errors="replace") as src:
                    head=src.read(8192)
            except (OSError,ValueError):
                continue
            fm=head.split("---",2)
            description=""
            name=entry.name
            if len(fm)==3 and not fm[0].strip():
                declared=re.search(r"""(?m)^name:[ \t]*["']?([\w-]{1,100})["']?[ \t]*$""",fm[1])
                if declared:
                    name=declared[1]
                match=re.search(r"(?m)^description:[ \t]*(.*(?:\n[ \t]+.+)*)",fm[1])
                if match:
                    description=" ".join(match[1].strip(" \n'\"|>-").split())[:500]
            found.append(dict(name=name,source=label,description=description))
    return found
