"""Local v0.14.x import. Only a new, complete snapshot is published. Never run old code."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sqlite3
from contextlib import closing
import tempfile

from app import emojis, legacy_pins
from app.workspaces import DATA_DIR, WorkspaceManager
from app.providers.media import raster

SNAPSHOT = "upgrade_v014.json"
# A source directory is relative to the old data folder. Do not load plugins from it.
SOURCES = {"agy": ".", "codex": "codex"}
FILES = ("sessions_meta.json", "my_emojis.json", "pinned_messages.json")
SID = re.compile(r"[a-zA-Z0-9_-]{1,80}")
MAX_BYTES = 16 * 1024 * 1024


def check_path(path):
    for part in (*reversed(path.parents), path):
        try:
            st = part.lstat()
        except FileNotFoundError:
            return
        if stat.S_ISLNK(st.st_mode) or getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("請選擇實際目錄，不能經過符號連結或接合點。")


def source_dir(source, destination, local=False):
    if not str(source).strip():
        raise ValueError("請指定舊版資料夾。")
    source = Path(os.path.abspath(source))
    check_path(source)
    check_path(destination)
    candidates = []
    for directory in (source, source / "data", source / "agy_webui" / "data"):
        if local:
            check_path(directory / "local_chats")
            if (directory / "local_chats").is_dir():
                candidates.append(directory)
            continue
        for relative in SOURCES.values():
            folder = directory / relative
            check_path(folder)
            if any(os.path.lexists(folder / n) for n in FILES):
                candidates.append(directory)
                break
    if len(candidates) != 1:
        if local:
            raise ValueError("請選取含 local_chats 的舊版 data 資料夾。")
        raise ValueError("找不到唯一的舊版資料夾。請直接選取含 sessions_meta.json、my_emojis.json 或 pinned_messages.json 的 data。")
    root = candidates[0].resolve()
    target = destination.resolve()
    if target.is_relative_to(root) or root.is_relative_to(target):
        raise ValueError("新版與舊版 data 不可相同或互相包含。")
    return root


def read_object(path):
    check_path(path)
    if not path.is_file() or path.stat().st_size > MAX_BYTES:
        raise ValueError(f"{path.name} 不是一般檔案或超過 16 MiB。")
    try:
        with path.open("rb") as f:
            data = f.read(MAX_BYTES + 1)
        if len(data) <= MAX_BYTES:
            obj = json.loads(data.decode("utf-8-sig"))
            if isinstance(obj, dict):
                return obj
    except (ValueError, RecursionError):
        pass
    raise ValueError(f"{path.name} 格式錯誤，請先檢查舊檔。")


def field(obj, name, kind, required=False):
    value = obj.get(name, None if required else kind())
    if not isinstance(value, kind):
        raise ValueError(f"舊版欄位 {name} 格式錯誤。")
    return value


def session_id(sid):
    return isinstance(sid, str) and SID.fullmatch(sid) is not None


def conflicts(plan, destination):
    meta = destination / "session_meta.json"
    existing = read_object(meta) if os.path.lexists(meta) else {}
    removed = {k for k in field(existing, "deleted", list) if isinstance(k, str)}
    renamed = set(field(existing, "titles", dict)) | removed
    top = {k for k in field(existing, "pinned", list) if isinstance(k, str)} | removed
    report = [f"新版保留原狀  名稱 {len(renamed.intersection(plan['titles']))}  "
              f"置頂 {len(top.intersection(plan['pinned']))}"]
    db = destination / "emojis.sqlite3"
    if plan["trays"] and os.path.lexists(db):
        check_path(db)
        if any(os.path.lexists(str(db) + ext) for ext in ("-wal", "-journal")):
            report.append("新版表情資料庫有交易紀錄，啟動時優先使用已存在的表情庫。")
        else:
            # No journal, WAL or SHM creation during preview.
            with closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as conn:
                if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entries'").fetchone():
                    for provider in plan["trays"]:
                        if conn.execute("SELECT 1 FROM entries WHERE scope=? AND fp=''", (provider,)).fetchone():
                            report.append(f"{provider.upper()} 已有新版表情庫，保留新版。")
    return report


def preview(source, destination=DATA_DIR):
    root = source_dir(source, destination)
    plan = dict(schema=1, titles={}, pinned=[], trays={}, pins={})
    report = []
    for provider, relative in SOURCES.items():
        folder = root / relative
        paths = [folder / n for n in FILES]
        files = {p.name: read_object(p) for p in paths if os.path.lexists(p)}
        if not files:
            continue
        meta = files.get("sessions_meta.json", {})
        excluded = {sid for k in ("deleted", "archived") for sid in field(meta, k, list) if session_id(sid)}
        titles = field(meta, "titles", dict)
        pinned = field(meta, "pinned", list)
        prefix = provider + ":"
        deleted = set(s for s in field(meta, "deleted", list) if session_id(s))
        archived = {prefix+sid: str(titles.get(sid) or "")[:120] for sid in field(meta,"archived",list)
                    if session_id(sid) and sid not in deleted}
        if archived:
            plan.setdefault("archived",{}).update(archived)
        orders = field(meta,"customOrder",dict)
        for scope,ids in orders.items():
            if scope.startswith("group:") and len(scope)>6 and isinstance(ids,list):
                keys = [prefix+sid for sid in ids if session_id(sid) and sid not in deleted]
                if keys:
                    plan.setdefault("order",{}).setdefault(os.path.normcase(scope[6:]),[]).extend(keys[:400])
        report.append(f"{provider.upper()}  封存 {len(archived)}  群組內排序 {sum(k.startswith('group:') for k in orders)} 組")
        valid = {prefix + sid: title.strip()[:120] for sid, title in titles.items()
                 if session_id(sid) and sid not in excluded and isinstance(title, str) and title.strip()}
        plan["titles"].update(valid)
        top = list(dict.fromkeys(prefix + sid for sid in pinned if session_id(sid) and sid not in excluded))
        prior = orders.get("pinned")
        if isinstance(prior,list):
            rank = {prefix+sid:i for i,sid in enumerate(prior) if session_id(sid)}
            top.sort(key=lambda k:rank.get(k,len(prior)))
        plan["pinned"].extend(top)

        symbols = files.get("my_emojis.json")
        tray = []
        items = field(symbols, "emojis", list, True) if symbols is not None else []
        for symbol in items:
            try:
                emojis.clean([symbol])
            except ValueError:
                continue
            if symbol not in tray:
                tray.append(symbol)
            if len(tray) == 120:
                break
        if tray:
            plan["trays"][provider] = tray

        pins = files.get("pinned_messages.json")
        sessions = field(pins, "sessions", dict, True) if pins is not None else {}
        total = matched = 0
        for sid, rows in sessions.items():
            if not isinstance(rows, list):
                raise ValueError("單串舊釘選格式錯誤。")
            if len(rows) > 80:
                report.append(f"{provider.upper()} 有一串釘選超過 80 筆，僅比對前 80 筆。其餘請留存舊版。")
            total += len(rows)
            if session_id(sid) and sid not in deleted:
                hits = legacy_pins.match(sid, rows[:80], provider)
                if hits:
                    plan["pins"][prefix + sid] = hits
                    matched += len(hits)
        report.append(f"{provider.upper()}  自訂名稱 {len(valid)}/{len(titles)}  置頂 {len(top)}/{len(pinned)}"
                      f"  表情 {len(tray)}/{len(items)}  訊息釘選 {matched}/{total}")
    leftovers = sorted({p.name for p in root.iterdir() if p.name not in FILES and p.name != "codex"})
    if (root / "codex").is_dir():
        leftovers.extend("codex/" + p.name for p in (root / "codex").iterdir() if p.name not in FILES)
    report.append(f"另有 {len(leftovers)} 個檔案或資料夾保留在舊版，包含的內容不會複製。")
    if any("claude" in s.lower() for s in leftovers):
        report.append("偵測到 Claude 資料，保留原檔供日後相容工具處理。")
    report.extend(conflicts(plan, destination))
    return root, plan, report


def publish(plan, destination=DATA_DIR):
    if not any(plan.get(k) for k in ("titles", "pinned", "trays", "pins", "archived", "order")):
        raise ValueError("沒有可匯入的資料，未建立匯入檔。")
    data = json.dumps(plan, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(data) > MAX_BYTES:
        raise ValueError("匯入結果超過 16 MiB，未寫入。")
    check_path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    target = destination / SNAPSHOT
    check_path(target)
    # Publish without replacing another import. Windows rename also works on exFAT.
    fd, tmp = tempfile.mkstemp(prefix=".upgrade-", dir=destination)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        try:
            if os.name == "nt":
                os.rename(tmp, target)
            else:
                os.link(tmp, target)
        except FileExistsError:
            if read_object(target) == plan:
                return False
            raise ValueError("已有不同的匯入檔，已停止，未覆寫。") from None
    finally:
        Path(tmp).unlink(missing_ok=True)
    return True


def load(destination):
    path = destination / SNAPSHOT
    if not os.path.lexists(path):
        return {}
    plan = read_object(path)
    if plan.get("schema") != 1:
        raise ValueError("匯入檔版本無法識別。")
    for key in ("titles", "pinned", "trays", "pins"):
        field(plan, key, list if key == "pinned" else dict, True)
    def valid_key(key):
        if not isinstance(key, str):
            return False
        provider, _, sid = key.partition(":")
        return provider in SOURCES and session_id(sid)

    invalid = ValueError("匯入內容無效。")
    for key, title in field(plan,"archived",dict).items():
        if not valid_key(key) or not isinstance(title,str) or len(title)>120:
            raise invalid
    for scope, keys in field(plan,"order",dict).items():
        if not scope or not isinstance(keys,list) or not all(map(valid_key,keys)):
            raise invalid
    if any(not valid_key(k) or not isinstance(v, str) or not 0 < len(v) <= 120
           for k, v in plan["titles"].items()) or not all(map(valid_key, plan["pinned"])):
        raise invalid
    for provider, values in plan["trays"].items():
        if provider not in SOURCES or emojis.clean(values) != values:
            raise invalid
    for key, rows in plan["pins"].items():
        if not valid_key(key) or not isinstance(rows, list) or len(rows) > 80:
            raise invalid
        for row in rows:
            if not isinstance(row, dict):
                raise invalid
            ref = row.get("historyId")
            if (not isinstance(ref, str) or not re.fullmatch(r"\d{1,19}\.[a-f0-9]{32}", ref)
                    or row.get("fp") != "h:" + ref or row.get("role") not in ("user", "assistant")
                    or not isinstance(row.get("historyEnd"), int) or not isinstance(row.get("snippet"), str)
                    or not isinstance(row.get("imageCount"), int) or not isinstance(row.get("ts"), str)):
                raise invalid
    return plan


def local_preview(root):
    folder = root / "local_chats"
    check_path(folder)
    for file in sorted(folder.glob("local_*.json")):
        doc = read_object(file)
        sid = file.stem
        if not session_id(sid) or doc.get("sessionId",sid) != sid:
            raise ValueError("本地對話代號不符，已停止。")
        messages, missed, used = [], 0, 0
        for old in field(doc,"messages",list,True):
            if not isinstance(old,dict) or old.get("role") not in ("assistant","user","ai"):
                continue
            images = []
            for image in field(old,"images",list):
                name = image.get("file") if isinstance(image,dict) else None
                missed += 1
                if not isinstance(name,str) or not re.fullmatch(r"img_[\w-]+\.(?:png|jpg|jpeg|gif|webp)",name,re.I):
                    continue
                src = folder / (sid+"_media") / name
                check_path(src)
                if not src.is_file() or src.stat().st_size>12<<20 or used+src.stat().st_size>48<<20:
                    continue
                with src.open("rb") as f:
                    raw=f.read((12<<20)+1)
                decoded = raster(base64.b64encode(raw).decode("ascii"))
                if decoded:
                    images.append(decoded)
                    used += len(raw)
                    missed -= 1
            text = old.get("text")
            if not isinstance(text,str):
                text = ""
            if text or images:
                messages.append(dict(role="user" if old["role"]=="user" else "assistant",
                                     text=text,images=images,ts=str(old.get("createdAt") or "")[:32]))
        if messages:
            ident="strata_014_"+hashlib.sha256(sid.encode()).hexdigest()[:32]
            title=doc.get("customTitle")
            if not isinstance(title,str) or not title.strip():
                title=doc.get("title") or "本地對話"
            yield dict(provider="strata",id=ident,title="[0.14] "+str(title)[:100],
                       updatedAt=str(doc.get("updatedAt") or "")[:32],messages=messages), missed

def local_import(source,destination,args):
    root=source_dir(source,destination,local=True)
    dest=destination/"strata_sessions"
    check_path(dest)
    count=msgs=images=missed=0
    for rec,skip in local_preview(root):
        count+=1
        missed+=skip
        msgs+=len(rec["messages"])
        images+=sum(len(m["images"]) for m in rec["messages"])
    print(f"舊版本地聊天 {root}\n新版 {dest}\n共 {count} 串，{msgs} 則正文，{images} 張圖片，略過 {missed} 張。")
    print("只匯入正文與支援圖片，請保留舊檔。將新建獨立工作區，略過同代號與已移除對話。")
    if not count or (args.wizard and input("關閉兩版並備份後，輸入 YES 匯入本地聊天：").strip()!="YES"):
        return 0
    if not args.wizard and not args.apply:
        print("僅預覽，未寫入。")
        return 0
    check_path(destination/"workspaces.json")
    check_path(destination/"session_meta.json")
    meta=destination/"session_meta.json"
    removed=field(read_object(meta),"deleted",list) if meta.exists() else []
    ws=WorkspaceManager(destination,destination.parent/"workspaces")
    dest.mkdir(parents=True,exist_ok=True)
    written=0
    for rec,_ in local_preview(root):
        sid=rec["id"]
        key="strata:"+sid
        path=dest/(sid+".json")
        if os.path.lexists(path) or key in removed:
            continue
        bound=ws.bindings().get(key)
        home=Path(ws.get_session_cwd("strata",sid)) if bound else ws.new_home("strata")
        rec["cwd"]=str(home)
        fd,tmp=tempfile.mkstemp(dir=dest)
        try:
            with os.fdopen(fd,"w",encoding="utf8") as out:
                json.dump(rec,out,ensure_ascii=False,allow_nan=False)
                out.flush()
                os.fsync(out.fileno())
            if not bound:
                ws.bind_home("strata",sid,home)
            if os.name=="nt":
                os.rename(tmp,path)
            else:
                os.link(tmp,path)
            written+=1
        finally:
            Path(tmp).unlink(missing_ok=True)
    print(f"已新增 {written} 串，未覆寫既有對話。")
    return 0


def main(argv=None, destination=DATA_DIR):
    parser = argparse.ArgumentParser(description="從舊版匯入個人設定。預設僅預覽。")
    parser.add_argument("source", nargs="?", help="舊版根目錄、agy_webui 或 data")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--apply", action="store_true", help="直接建立匯入檔")
    group.add_argument("--wizard", action="store_true", help="互動預覽，輸入確認後才建立")
    parser.add_argument("--local-chats",action="store_true",help="單獨匯入舊版 Strata 本地聊天")
    args = parser.parse_args(argv)
    try:
        source = args.source
        if not source and args.wizard:
            source = input("請拖入舊版資料夾或貼上路徑，按 Enter 繼續\n> ").strip().strip('"')
        if not source:
            parser.error("缺少來源路徑")
        if args.local_chats:
            return local_import(source,destination,args)
        root, plan, report = preview(source, destination)
        print(f"舊版（只讀） {root}\n新版匯入檔  {destination / SNAPSHOT}\n")
        print("可辨識筆數 / 舊版總數", *report, sep="\n")
        print("新版已改名、刪除的對話與已存表情庫優先。置頂與釘選去重。")
        print("原生歷史沿用本機 CLI。舊授權、排程、帳密和其他資料不轉入。本地聊天請另用 --local-chats。")
        print("請保留舊版備份，含 memory、schedules.json 及 data/pinned 的長文原檔。")
        if os.path.lexists(destination / SNAPSHOT):
            if load(destination) == plan:
                print("相同資料已匯入，不重複寫入。")
                return 0
            raise ValueError("已有不同的匯入檔，未覆寫。")
        if not any(plan.get(k) for k in ("titles", "pinned", "trays", "pins", "archived", "order")):
            print("沒有可匯入的資料。")
            return 0
        if args.wizard:
            print("請先確認舊版已有備份。輸入 YES 建立新版匯入檔，其他輸入取消。")
            if input("> ").strip() != "YES":
                print("已取消，未寫入。")
                return 0
        elif not args.apply:
            print("僅預覽，未寫入。加 --apply 才會建立匯入檔。")
            return 0
        if publish(plan, destination):
            print("匯入檔已建立。新版下次啟動時載入，請等工作結束再重開。")
        else:
            print("已匯入，未重複寫入。")
        return 0
    except (EOFError, KeyboardInterrupt):
        print("已中止。")
        return 1
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as exc:
        print("無法完成匯入。", exc)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
