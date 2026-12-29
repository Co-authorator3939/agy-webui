"""Local desktop uploads. Never use a browser-supplied filename as a path."""
import hashlib
import os
from pathlib import Path
import threading
import tempfile
import uuid

from app.workspaces import _is_link

MAX_FILE = 500 * 1024**2
MAX_STORE = 4 * 1024**3
FOLDER = ".agy-attachments"
# Retain useful data extensions. Never create runnable scripts from uploaded names.
SUFFIXES = set("pdf txt md csv tsv json jsonl log yaml yml xml png jpg jpeg gif bmp tiff tif webp avif heic mp4 mov webm mkv avi m4v mp3 wav flac ogg opus m4a aac zip gz tar 7z rar docx xlsx pptx odt ods rtf srt vtt".split())
_lock = threading.Lock()
_reserved = {}


def _store(ws, cwd):
    root = ws._resolve_root(cwd)
    dest, _ = ws._safe_rel(root, FOLDER)
    dest.mkdir(mode=0o700, exist_ok=True)
    if _is_link(dest) or dest.resolve() != root / FOLDER:
        raise ValueError("附件目錄不可為連結")
    ignore = dest / ".gitignore"
    try:
        with ignore.open("x", encoding="ascii") as f:
            f.write("*\n")
    except FileExistsError:
        # A pre-existing file might explicitly include private Markdown in Git.
        if (_is_link(ignore) or not ignore.is_file() or ignore.stat().st_size > 64
                or ignore.read_bytes().strip(b"\r\n") != b"*"):
            raise ValueError("附件目錄的 .gitignore 必須只含 *，請先檢查工作區")
    return dest


def _usage(folder):
    return sum(p.stat().st_size for p in folder.iterdir()
               if not _is_link(p) and p.is_file() and p.name != ".gitignore")


def save_forward(ws, cwd, text):
    if not isinstance(text, str) or not text.strip():
        raise ValueError("轉發文字不可空白")
    data = text.encode("utf8")
    if len(data) > 4 * 1024**2:
        raise ValueError("轉發文字不得超過 4 MiB")
    with _lock:
        folder = _store(ws, cwd)
        if _usage(folder) + sum(_reserved.get(folder, {}).values()) + len(data) > MAX_STORE:
            raise ValueError("工作區附件超過 4 GiB，請先清理不再使用的檔案")
        path = folder / ("forward_" + uuid.uuid4().hex + ".md")
        out = path.open("xb")
        try:
            with out:
                out.write(data)
        except OSError:
            path.unlink(missing_ok=True)
            raise
        return path


def _digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(256 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def save(ws, cwd, filename, stream, size):
    if not 0 < size <= MAX_FILE:
        raise ValueError("原檔不可空白，單檔上限 500 MiB")
    suffix = Path(filename).suffix[1:].lower()
    if suffix in "exe dll com scr msi lnk url sys pif cpl hta reg jar vbs wsf".split():
        raise ValueError("不接受可執行檔或捷徑")
    if suffix not in SUFFIXES:
        suffix = "bin"
    with _lock:
        folder = _store(ws, cwd)
        # Count in-flight bytes once, including a reservation for the unfinished part.
        if _usage(folder) + sum(_reserved.get(folder, {}).values()) + size > MAX_STORE:
            raise ValueError("工作區附件超過 4 GiB，請先清理 .agy-attachments 內不再使用的檔案")
        tmp = tempfile.NamedTemporaryFile(dir=folder, prefix=".upload-", suffix=".part", delete=False)
        path = Path(tmp.name)
        _reserved.setdefault(folder, {})[path] = size
    try:
        digest = hashlib.sha256()
        remaining = size
        with tmp:
            while remaining:
                data = stream.read(min(256 * 1024, remaining))
                if not data:
                    raise ValueError("附件傳輸中斷，請重試")
                tmp.write(data)
                digest.update(data)
                remaining -= len(data)
                with _lock:
                    _reserved[folder][path] = remaining
        key = digest.hexdigest()
        with _lock:
            if _store(ws, cwd) != folder or _is_link(path):
                raise ValueError("附件目錄已變更")
            target = folder / (key + "." + suffix)
            reused = os.path.lexists(target)
            if reused:
                if (_is_link(target) or not target.is_file() or target.stat().st_size != size
                        or _digest(target) != key):
                    raise ValueError("同名附件已變更，請檢查工作區")
            else:
                # Publish without overwriting any user file, even on a concurrent create.
                if os.name == "nt":
                    os.rename(path, target)
                else:
                    os.link(path, target)
            return dict(ok=True, path=target.as_posix(), size=size, sha256=key, reused=reused)
    finally:
        with _lock:
            del _reserved[folder][path]
            if not _reserved[folder]:
                del _reserved[folder]
            if not _is_link(folder) and folder.resolve() == folder:
                path.unlink(missing_ok=True)
