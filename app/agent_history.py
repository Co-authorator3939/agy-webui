"""Desktop-only read-only view of direct AGY children. Never attach an ACP worker."""
from collections import deque
from contextlib import closing
from datetime import datetime
from functools import lru_cache
import json
import re
import sqlite3
import time

from app.providers import sessions_index as idx
from app.upgrade import check_path

def children(parent):
    if not idx.SUMMARIES_DB.is_file():
        return []
    with closing(sqlite3.connect(idx.SUMMARIES_DB.as_uri()+"?mode=ro", uri=True, timeout=2)) as db:
        rows = db.execute("""SELECT conversation_id,title,step_count FROM conversation_summaries
                            WHERE parent_conversation_id=? ORDER BY last_modified_time DESC""", (parent,))
        return [(sid, title, n) for sid,title,n in rows if isinstance(sid,str)
                and re.fullmatch(r"[\w-]{1,80}",sid,re.ASCII) and sid != parent]

def source(sid):
    path = idx.agy_transcript(sid)
    check_path(path)
    st = path.stat()
    return path, st.st_size, st.st_mtime_ns

def records(path, size, parent=False):
    with path.open("rb") as f:
        while size > 0:
            line = f.readline(min(size, 8<<20))
            if not line:
                break
            size -= len(line)
            if not line.endswith(b"\n") and size:
                while size and not line.endswith(b"\n"):
                    line = f.readline(min(size, 65536))
                    size -= len(line)
                yield {}
                continue
            if parent and b'invoke_subagent' not in line and b'GENERIC' not in line:
                continue
            try:
                obj = json.loads(line)
                yield obj if isinstance(obj,dict) else {}
            except (ValueError, RecursionError):
                yield {}

def clean(value, limit=1600):
    text = str(value or "")[:limit+512]
    text = re.sub(r"(?is)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\Z)", "[已隱藏]", text)
    text = re.sub(r"(?i)(bearer\s+|(?:api[_-]?key|password|token|secret|authorization|cookie)['\"]?\s*[:=]\s*['\"]?)[^\n,}]+",r"\1[已隱藏]", text)
    text = re.sub(r"(?:(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|ya29\.)[\w.-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|[\w-]{23,30}\.[\w-]{6}\.[\w-]{25,}|https://discord(?:app)?\.com/api/webhooks/\S+)", "[已隱藏]",text)
    return text[:limit] + ("…" if len(text)>limit else "")

@lru_cache(maxsize=24)
def roles(path, size, mtime, ids):
    pending, result = deque(), {}
    pattern = re.compile(r"\b(?:%s)\b" % "|".join(map(re.escape, ids)))
    for obj in records(path,size,True):
        if obj.get("type")=="PLANNER_RESPONSE":
            pending.clear()
            for call in obj.get("tool_calls") or []:
                if isinstance(call,dict) and call.get("name")=="invoke_subagent":
                    args = call.get("args")
                    if isinstance(args,dict):
                        pending.append(tuple(clean(args.get(k),n).strip('"') for k,n in
                                             (("Role",100),("TypeName",80),("Prompt",6000))))
        elif pending and obj.get("type")=="GENERIC":
            match = pattern.search(str(obj.get("content","")))
            if match and match[0] not in result:
                result[match[0]] = pending.popleft()
    return result

@lru_cache(maxsize=512)
def summarize(path, size, mtime):
    return parse(path,size,False)

def parse(path,size,detail):
    total = dict(fresh=0, cached=0, output=0, okCount=0, errors=0, model="", steps=0,
                 first="", last="", seconds=0, incomplete=False, final=False)
    events = deque(maxlen=400)
    prompt = ""
    for obj in records(path,size):
        kind = obj.get("type")
        if not kind:
            total["incomplete"]=True
            continue
        at = str(obj.get("created_at") or obj.get("timestamp") or "")[:48]
        if at:
            total["first"] = total["first"] or at
            total["last"] = at
        evt = dict(at=at, step=obj.get("step_index"), kind=kind)
        if kind=="USER_INPUT":
            if detail and not prompt:
                prompt=clean(obj.get("content"),6000)
            continue
        if kind=="PLANNER_RESPONSE":
            total["steps"]+=1
            total["model"]=clean(obj.get("model") or total["model"],100)
            for key,field in (("fresh","input_tokens"),("cached","cache_read_tokens"),("output","output_tokens")):
                v=obj.get(field)
                evt[key]=v if type(v) is int and v>=0 else 0
                total[key]+=evt[key]
            calls=obj.get("tool_calls") or []
            total["final"]=not calls and bool(obj.get("content"))
            if detail:
                evt.update(model=total["model"], calls=[clean(c.get("name"),80)+"  "+clean(c.get("args"),500)
                           for c in (calls if isinstance(calls,list) else [])[:16] if isinstance(c,dict)],
                           thought=clean(obj.get("thinking"),1500))
        elif kind not in ("GENERIC","ERROR_MESSAGE"):
            continue
        failed = kind=="ERROR_MESSAGE" or obj.get("status")=="ERROR" or bool(obj.get("error"))
        if failed:
            total["errors"]+=1
            total["final"]=False
        elif kind=="GENERIC":
            total["okCount"]+=1
        if detail:
            evt.update(failed=failed,error=clean(obj.get("error"),800),text=clean(obj.get("content"),4000))
            if len(events)==events.maxlen:
                total["incomplete"]=True
            events.append(evt)
    try:
        first,last=(datetime.fromisoformat(total[k].replace("Z","+00:00")) for k in ("first","last"))
        total["seconds"]=round(max(0,(last-first).total_seconds()),1)
    except (TypeError,ValueError):
        pass
    if detail:
        total.update(events=list(events),prompt=prompt)
    return total

def inspect(parent, child=""):
    rows=children(parent)
    ids=tuple(row[0] for row in rows)
    if child and child not in ids:
        raise ValueError("子代理不屬於這個對話")
    if not rows:
        return []
    try:
        names=roles(*source(parent),ids)
    except (ValueError,OSError):
        names={}
    result=[]
    for sid,title,steps in rows:
        if child and child!=sid:
            continue
        name,kind,prompt=names.get(sid,("","",""))
        row=dict(id=sid,title=name or clean(title,100) or "子代理 "+sid[:8],category=kind or "子代理",
                 count=steps,status="缺少紀錄")
        try:
            path,size,mtime=source(sid)
            row.update(parse(path,size,True) if child else summarize(path,size,mtime))
            row["status"]=("已完成" if row["final"] else "近期活動" if time.time()-mtime/1e9<15
                           else "有錯誤" if row["errors"] else "未記錄結束")
            if child:
                row["prompt"]=prompt or row["prompt"]
        except (ValueError,OSError):
            pass
        result.append(row)
    return result
