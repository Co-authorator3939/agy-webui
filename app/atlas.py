"""Native call metrics. Cache counters and labels only, never messages or tool arguments."""
from __future__ import annotations

from collections import Counter, deque
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import re
import sqlite3
from statistics import median
import threading
import time

from .providers import sessions_index as idx
from .providers.usage import agy_usage, codex_usage, count
from .providers.turn_timing import reply_sample
from .providers.quota import _limits

TZ = timezone(timedelta(hours=8))


def stamp(raw):
    try:
        if isinstance(raw, str):
            text = re.sub(r"(\.\d{1,6})\d*", lambda m: m[1].ljust(7,"0"),raw.replace("Z","+00:00"))
            date = datetime.fromisoformat(text)
            raw = (date if date.tzinfo else date.replace(tzinfo=TZ)).timestamp()
        if type(raw) in (int,float) and 0 < raw < 32503680000:
            return round(raw,3)
    except (ValueError, OverflowError, OSError):
        pass
    return 0


def positive(x):
    return x if type(x) in (float,int) and math.isfinite(x) and x>0 else None


def percent(x):
    return x if type(x) in (int,float) and 0<=x<=100 else None


def label(x, fallback="未標示"):
    return str(x or fallback).strip()[:96]


def safe(root,path):
    try:
        return (path.resolve(strict=True).is_relative_to(root.resolve(strict=True))
                and not idx._is_reparse_or_link(path) and path.is_file())
    except (OSError,RuntimeError):
        return False


def doc(root,rel,limit=16<<20):
    path=root/rel
    if safe(root,path) and path.stat().st_size<=limit:
        try:
            value=json.loads(path.read_bytes())
            if isinstance(value,dict):
                return value
        except (OSError,ValueError,RecursionError):
            pass
    return {}


class Stream:
    """One source file. Read growing rollouts from the last complete line."""
    def __init__(self,kind,sid):
        self.kind,self.sid=kind,sid
        self.model=""
        self.steps=[]
        self.tools=[]
        self.flags=[]
        self.pending={}
        self.queue=deque()
        self.snapshots=[]
        self.offset=self.errors=self.start=self.final=0
        self.prev_total=self.mirror=self.unpaired=None
        self.last_compact=0
        self.title=""
        self.last_stat=None

    def step(self,t,u,model=None,think=None,speed=None,latency=None):
        self.model=label(model or self.model)
        row=[t,self.model,count(u.get("inputTokens")),count(u.get("cachedTokens")),
             count(u.get("outputTokens")),count(think),positive(speed),positive(latency)]
        self.steps.append(row)
        return row

    def flag(self,t,kind):
        if kind=="compact":
            if abs(t-self.last_compact)<=5:
                return
            self.last_compact=t
        self.flags.append([t,self.model,kind])

    def tool(self,t,name):
        row=[t,self.model,label(name),None]
        self.tools.append(row)
        return row

    def agy(self,o,t):
        kind=o.get("type")
        if kind=="USER_INPUT":
            self.start=t
            self.flag(t,"turn")
            if re.fullmatch(r"\s*(?:<USER_REQUEST>\s*)?/compact(?:\s*</USER_REQUEST>)?\s*",str(o.get("content",""))):
                self.flag(t,"compact")
        elif kind=="CHECKPOINT":
            self.flag(t,"compact")
        elif kind=="ERROR_MESSAGE":
            self.flag(t,"error")
        elif kind=="PLANNER_RESPONSE":
            u=agy_usage(o)
            row=self.step(t,u,o.get("model"),latency=(t-self.start) if self.start and t-self.start<600 else None)
            self.start=0
            self.queue.clear()
            for call in o.get("tool_calls") or []:
                if isinstance(call,dict) and call.get("name"):
                    self.queue.append(self.tool(t,call["name"]))
            if o.get("status")=="ERROR":
                self.flag(t,"error")
        elif kind=="GENERIC" and self.queue:
            call=self.queue.popleft()
            if o.get("error") or o.get("status")=="ERROR":
                call[3]=False
            elif o.get("status") in ("DONE","COMPLETED","SUCCESS"):
                call[3]=True
            # Same proxy used by the old dashboard, never presented as server decode speed.
            row=self.steps[-1]
            seconds=t-row[0]
            if not row[6] and row[4] and 1<=seconds<=180:
                row[6]=round(row[4]/seconds,2)

    def codex(self,o,t):
        typ=o.get("type")
        p=o.get("payload") or {}
        k=p.get("type")
        if typ=="session_meta" and re.fullmatch(r"[\w-]{1,100}",str(p.get("id",""))):
            self.sid=p["id"]
        elif typ=="turn_context":
            self.model=label(p.get("model") or self.model)
        elif typ=="compacted":
            self.flag(t,"compact")
        elif typ=="response_item":
            if k in ("function_call","custom_tool_call"):
                call=self.tool(t,p.get("name"))
                if p.get("call_id"):
                    self.pending[p["call_id"]]=call
            elif k in ("function_call_output","custom_tool_call_output"):
                call=self.pending.pop(p.get("call_id"),None)
                if call is not None:
                    output=p.get("output","")
                    if isinstance(output,list) and output:
                        output=output[0].get("text","")
                    result=str(output)[:400]
                    code=re.search(r"(?im)^(?:exit code:|process exited with code)\s*(-?\d+)",result)
                    if p.get("is_error") or result.startswith(("Script failed","Error:","Failed to")):
                        call[3]=False
                    elif code:
                        call[3]=int(code[1])==0
                    elif result.startswith(("Script completed","Success.","Done!")) or p.get("status")=="completed":
                        call[3]=True
        elif typ=="event_msg":
            if k=="task_started":
                self.flag(t,"turn")
                self.final=0
                self.mirror=self.unpaired=None
            elif k=="context_compacted":
                self.flag(t,"compact")
            elif k=="error":
                self.flag(t,"error")
            elif k=="task_complete" and self.steps:
                ms=positive(p.get("time_to_first_token_ms"))
                if ms:
                    self.steps[-1][7]=ms/1000
            elif k=="item_completed":
                item=p.get("item") or {}
                if item.get("type")=="AgentMessage" and item.get("phase")=="final_answer":
                    self.final=p.get("completed_at_ms",0)-p.get("started_at_ms",0)
            elif k=="token_count":
                limits=_limits(p.get("rate_limits"),t,"rollout")
                if limits:
                    self.snapshots.append(snapshot(t,"codex",limits))
                info=p.get("info") or {}
                total=info.get("total_token_usage") or {}
                if total and total==self.prev_total:
                    self.unpaired=None
                    return
                if total:
                    self.prev_total=total
                last=info.get("last_token_usage") or {}
                if not last:
                    return
                sample=reply_sample(info,self.final)
                self.final=0
                speed=round(sample["tokens"]*1000/sample["ms"],2) if sample else None
                u=codex_usage(info)
                self.unpaired=None
                if self.mirror is not None and self.mirror[2:5]==[u["inputTokens"],u["cachedTokens"],u["outputTokens"]]:
                    self.mirror[6]=speed
                else:
                    self.unpaired=self.step(t,u,think=last.get("reasoning_output_tokens"),speed=speed)
                self.mirror=None
        elif typ=="token_usage_record" and p.get("usage"):
            u=p["usage"]
            counters=codex_usage({"last_token_usage":u})
            # Some producers flush token_count before the matching record.
            row=self.unpaired
            self.unpaired=None
            if row and abs(t-row[0])<=2 and row[2:5]==[counters["inputTokens"],counters["cachedTokens"],counters["outputTokens"]]:
                self.model=row[1]=label(p.get("model") or row[1])
                return
            self.mirror=self.step(t,counters,p.get("model"),u.get("reasoning_output_tokens"))

    def read(self,path):
        parse=self.agy if self.kind=="agy" else self.codex
        with path.open("rb") as f:
            f.seek(self.offset)
            while True:
                line=f.readline(1048576)
                if not line:
                    break
                if len(line)>=1048576 and not line.endswith(b"\n"):
                    # Keep the compact event header, never parse a replacement history or image.
                    header=line[:512].split(b'"payload"',1)[0]
                    while line and not line.endswith(b"\n"):
                        line=f.readline(1048576)
                    if not line:
                        self.unterminated=True
                    when=re.search(br'"timestamp"\s*:\s*"([0-9T. +:Z-]+)"',header)
                    if self.kind=="codex" and when and re.search(br'"type"\s*:\s*"compacted"',header):
                        t=stamp(when[1].decode("ascii"))
                        if t:
                            self.flag(t,"compact")
                            continue
                    self.errors+=1
                    continue
                if not line.endswith(b"\n"):
                    self.unterminated=True
                try:
                    if self.kind=="codex" and not re.search(br'"(?:session_meta|turn_context|token_usage_record|compacted|function_call(?:_output)?|custom_tool_call(?:_output)?|task_started|task_complete|item_completed|context_compacted|error|token_count)"',line[:512]):
                        continue
                    o=json.loads(line)
                    t=stamp(o.get("created_at") or o.get("timestamp"))
                    if t:
                        parse(o,t)
                except (ValueError,TypeError,AttributeError,IndexError,KeyError,OverflowError,RecursionError):
                    self.errors+=1
            self.offset=f.tell()

    def local(self,obj):
        self.title=label(obj.get("customTitle") or obj.get("title"),"Strata")
        for m in obj.get("messages") or []:
            if not isinstance(m,dict) or m.get("role")!="assistant":
                continue
            t=stamp(m.get("createdAt") or m.get("at") or obj.get("updatedAt"))
            if not t:
                continue
            u=m.get("stats") or {}
            if not u:
                u=dict(inputTokens=m.get("promptTokens"),cachedTokens=m.get("cachedTokens"),outputTokens=m.get("completionTokens"))
            sample=u.get("replySample") or {}
            speed=positive(m.get("tps"))
            if positive(sample.get("ms")) and positive(sample.get("tokens")):
                speed=round(1000*sample["tokens"]/sample["ms"],2)
            self.step(t,u,m.get("model") or obj.get("model") or "Strata",speed=speed)
            self.flag(t,"turn")


def snapshot(t,pool,q):
    return [t,pool,q.get("week"),q.get("fiveH"),stamp(q.get("weekResetAt")),stamp(q.get("fiveHResetAt"))]


def lines(root,name):
    path=root/name
    if safe(root,path):
        with path.open("rb") as stream:
            for line in stream:
                try:
                    row=json.loads(line)
                    if isinstance(row,dict):
                        yield row
                except (ValueError,RecursionError):
                    pass


class Atlas:
    def __init__(self,data):
        self.data=data
        self.cache={}
        self.lock=threading.Lock()
        self.samples_lock=threading.Lock()
        self.last_sample=0

    def sample(self,q):
        if q.get("stale") or not stamp(q.get("updatedAt")):
            return
        t=stamp(q["updatedAt"])
        with self.samples_lock:
            if t-self.last_sample<30:
                return
            samples=[snapshot(t,k,q[k]) for k in ("gemini","claude") if q.get(k)
                     and any(percent(q[k].get(field)) is not None for field in ("week","fiveH"))]
            if not samples:
                return
            try:
                with (self.data/"atlas_samples.jsonl").open("a",encoding="utf8") as f:
                    f.write(json.dumps(dict(samples=samples))+"\n")
                self.last_sample=t
            except OSError:
                pass

    def stream(self,path,kind,sid):
        st=path.stat()
        key=(st.st_mtime_ns,st.st_size,st.st_ino)
        item=self.cache.get(path)
        if item and item.last_stat==key:
            return item
        if (not item or kind=="strata" or getattr(item,"unterminated",False) or
                not item.last_stat or item.last_stat[2]!=key[2] or item.offset>=st.st_size):
            item=Stream(kind,sid)
        if kind=="strata":
            item.local(doc(path.parent,path.name,64<<20))
        else:
            item.read(path)
        item.last_stat=key
        self.cache[path]=item
        return item

    def report(self,briefings=None):
        with self.lock:
            return self._report(briefings)

    def _report(self,briefings):
        began=time.perf_counter()
        sources=[]
        titles={}
        parents={}
        snapshots=[]
        cycles=[]
        memory={}
        schedule={}
        if idx.SUMMARIES_DB.is_file() and idx.BRAIN_ROOT.parent==idx.SUMMARIES_DB.parent:
            try:
                with closing(sqlite3.connect(idx.SUMMARIES_DB.resolve().as_uri()+"?mode=ro",uri=True,timeout=.4)) as db:
                    for sid,title,parent in db.execute("SELECT conversation_id,title,parent_conversation_id FROM conversation_summaries"):
                        if parent:
                            parents[sid]=parent
                        if title:
                            titles[sid]=label(title)
            except sqlite3.Error:
                pass
        for path in idx.BRAIN_ROOT.glob("*/.system_generated/logs/transcript.jsonl"):
            if safe(idx.BRAIN_ROOT,path):
                sources.append((path,"agy",path.parents[2].name))
        for folder,dirs,files in os.walk(idx.CODEX_SESSIONS_ROOT):
            dirs[:]=[d for d in dirs if not idx._is_reparse_or_link(Path(folder)/d)]
            for name in files:
                if name.startswith("rollout-") and name.endswith(".jsonl") and safe(idx.CODEX_SESSIONS_ROOT,Path(folder)/name):
                    sources.append((Path(folder)/name,"codex",name[:-6].rsplit("-",1)[-1]))
        for path in (self.data/"strata_sessions").glob("*.json"):
            if safe(self.data,path):
                sources.append((path,"strata",path.stem))
        for row in lines(self.data,"atlas_samples.jsonl"):
            for sample in row.get("samples") or []:
                if isinstance(sample,list) and len(sample)==6 and stamp(sample[0]) and sample[1] in ("gemini","claude"):
                    snapshots.append([stamp(sample[0]),sample[1],percent(sample[2]),percent(sample[3]),stamp(sample[4]),stamp(sample[5])])
        legacy_path=os.getenv("AGY_ANALYTICS_DATA") or doc(self.data,"analytics_source.json").get("legacyData")
        legacy=Path(legacy_path) if isinstance(legacy_path,str) and Path(legacy_path).is_absolute() else None
        background={}
        baselines={}
        if legacy and legacy.is_dir():
            graph=doc(legacy,"memory/graph.json")
            if graph:
                memory=dict(Counter(x.get("status") for x in graph.get("nodes",[]) if isinstance(x,dict)
                                    and x.get("status") in ("active","stale","superseded")))
            history=doc(legacy,"quota_baselines.json")
            for key in ("gemini","claude"):
                records=history.get("pools",{}).get(key,[])
                values=[x["per1PctTotal"] for x in records if isinstance(x,dict) and positive(x.get("per1PctTotal"))]
                if values:
                    baselines[key]=[median(values),len(values)]
            for c in history.get("resetCycles",[]):
                if isinstance(c,dict) and stamp(c.get("startTs")):
                    cycles.append([stamp(c["startTs"]),label(c.get("shortLabel")),percent(c.get("recordedUsedPct")),label(c.get("kind"))])
            for path in (legacy/"local_chats").glob("local_*.json"):
                if safe(legacy,path):
                    sources.append((path,"strata","legacy-"+path.stem))
            for row in lines(legacy,"local_3090_usage.jsonl"):
                t=stamp(row.get("ts"))
                if not t:
                    continue
                src=label(row.get("source"),"local")
                item=background.setdefault(src,Stream("strata","background-"+src))
                item.title=label(row.get("label"),src)
                item.step(t,dict(inputTokens=row.get("promptTokens"),cachedTokens=row.get("cachedTokens"),
                                 outputTokens=row.get("completionTokens")),row.get("model") or "Strata")
            for row in lines(legacy,"quota_snapshots.jsonl"):
                t=stamp(row.get("ts") or row.get("at"))
                for k in ("gemini","claude"):
                    q=row["pools"].get(k) if isinstance(row.get("pools"),dict) else None
                    if t and isinstance(q,dict):
                        snapshots.append([t,k,percent(q.get("w")),percent(q.get("h5")),stamp(q.get("wReset")),stamp(q.get("h5Reset"))])
        if briefings and briefings.path.exists():
            try:
                with closing(sqlite3.connect(briefings.path.resolve().as_uri()+"?mode=ro",uri=True,timeout=.5)) as db:
                    jobs=[json.loads(r[0]) for r in db.execute("SELECT spec FROM jobs")]
                    today=datetime.now(TZ).replace(hour=0,minute=0,second=0,microsecond=0).timestamp()
                    done,total=db.execute("SELECT count(case when slot is not null and created>=? then 1 end),count(*) FROM reports WHERE title!='' AND result IS NOT NULL",(today,)).fetchone()
                    schedule=dict(jobs=len(jobs),active=sum(bool(j.get("enabled")) for j in jobs),today=done,reports=total)
            except (sqlite3.Error,ValueError):
                pass
        keep={path for path,_,_ in sources}
        self.cache={k:v for k,v in self.cache.items() if k in keep}
        streams=list(background.values())
        skipped=0
        for path,kind,sid in sources:
            try:
                streams.append(self.stream(path,kind,sid))
            except (ValueError,TypeError,AttributeError,OSError,RecursionError):
                skipped+=1
        sessions=[]
        for s in streams:
            snapshots.extend(s.snapshots)
            if not (s.steps or s.tools or s.flags):
                continue
            sessions.append(dict(key=s.kind+":"+s.sid,title=s.title or (titles.get(s.sid) if s.kind=="agy" else "") or "",
                                 parent=parents.get(s.sid,"") if s.kind=="agy" else "",
                                 steps=s.steps,tools=s.tools,flags=s.flags))
        # No paths, account identifiers, bodies, tool inputs or raw outputs.
        return dict(ok=True,sessions=sessions,snapshots=sorted(snapshots,key=lambda r:r[0]),cycles=sorted(cycles,key=lambda r:r[0]),baselines=baselines,
                    files=len(sources),skipped=skipped+sum(s.errors for s in streams),memory=memory,schedule=schedule,
                    elapsed=round(1000*(time.perf_counter()-began)))
