"""Desktop-only schedule, feed and report storage. No model calls or shell commands."""
from __future__ import annotations

import hashlib
import html
import http.client
import ipaddress
import json
import os
import urllib.request
import re
import socket
import sqlite3
import ssl
import threading
import uuid
from app.restart import gate
from contextlib import closing
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from urllib.parse import urljoin, urlsplit, urlunsplit
import xml.etree.ElementTree as ET

TZ = timezone(timedelta(hours=8))
SYSTEM_TIME = os.getenv("AGY_BRIEFING_TZ", "").lower() == "local"


def clock_now():
    return datetime.now().astimezone() if SYSTEM_TIME else datetime.now(TZ)


def clock_label():
    return "主機時間" if SYSTEM_TIME else "台北時間"


def display_time(stamp):
    return datetime.fromtimestamp(stamp, None if SYSTEM_TIME else TZ).strftime("%m/%d %H:%M")
MAX_FEED = 2 * 1024 * 1024


def checked_url(url):
    if not isinstance(url, str) or len(url)>2048 or re.search(r'[\s\\\x00-\x1f]',url):
        raise ValueError("來源網址格式不正確")
    u = urlsplit(url)
    if (u.scheme!="https" or not u.hostname or u.username is not None or u.port not in (None,443)
            or not re.fullmatch(r"[A-Za-z0-9.-]+",u.hostname) or u.fragment):
        raise ValueError("僅接受公開 HTTPS 來源，請使用標準網域與連接埠")
    return u


RETIRED = "Reddit 已停止 RSS 服務，請改用其他公開 HTTPS RSS 或 Atom 來源"


def feed_url(source):
    if re.fullmatch(r"r/[a-zA-Z0-9_]{2,32}", source, re.I) or re.match(
            r"https://(?:[a-z0-9.-]+\.)?reddit\.com(?::443)?/[^?#]*\.rss(?:[?#]|$)", source, re.I):
        raise ValueError(RETIRED)
    checked_url(source)
    return source


class PublicFeed(http.client.HTTPSConnection):
    def connect(self):
        # Connect to exactly the validated address. Preserve the hostname for TLS.
        addresses = socket.getaddrinfo(self.host,443,type=socket.SOCK_STREAM)
        for _,_,_,_,addr in addresses:
            ip=ipaddress.ip_address(addr[0])
            if (not ip.is_global or ip.is_multicast or getattr(ip,"is_site_local",False)
                    or getattr(ip,"ipv4_mapped",None) or getattr(ip,"sixtofour",None)
                    or getattr(ip,"teredo",None) or ip in ipaddress.ip_network("64:ff9b::/96")):
                raise ValueError("略過非公開網路來源")
        target = addresses[0][4][0]
        proxy = os.getenv("AGY_FEED_PROXY", "").strip()
        if proxy.lower() == "system":
            proxy = "" if urllib.request.proxy_bypass(self.host) else urllib.request.getproxies().get("https", "")
        if proxy:
            via = urlsplit(proxy)
            if (via.scheme != "http" or not via.hostname or via.username is not None
                    or via.path not in ("", "/") or via.query or via.fragment):
                raise ValueError("訂閱代理僅支援無帳密 HTTP CONNECT")
            tunnel = http.client.HTTPConnection(via.hostname, via.port or 80, timeout=self.timeout)
            # CONNECT by numeric address. TLS still verifies the original feed name.
            tunnel.set_tunnel("[" + target + "]" if ":" in target else target, 443)
            try:
                tunnel.connect()
                raw, tunnel.sock = tunnel.sock, None
            finally:
                tunnel.close()
        else:
            raw = socket.create_connection((target,443), self.timeout)
        try:
            self.sock=ssl.create_default_context().wrap_socket(raw,server_hostname=self.host)
        except Exception:
            raw.close()
            raise


def fetch_feed(source):
    url=feed_url(source)
    for _ in range(3):
        u=checked_url(url)
        with closing(PublicFeed(u.hostname,timeout=8)) as conn:
            conn.request("GET",urlunsplit(("","",u.path or "/",u.query,"")),
                         headers={"User-Agent":"AGY-Reader/0.15","Accept":"application/rss+xml, application/atom+xml, application/xml"})
            with conn.getresponse() as response:
                if response.status in (301,302,303,307,308):
                    url=urljoin(url,response.getheader("Location") or "")
                    continue
                if response.status!=200:
                    raise ValueError(f"HTTP {response.status}")
                return parse_feed(response.read(MAX_FEED+1),url)
    raise ValueError("重新導向過多")


def parse_feed(raw,base):
    if len(raw)>MAX_FEED or b"\x00" in raw or re.search(br'<!\s*(?:DOCTYPE|ENTITY)',raw,re.I):
        raise ValueError("來源格式或大小不支援")
    root=ET.fromstring(raw)
    def tag(e):
        return e.tag.split("}")[-1].lower()
    if tag(root) not in ("rss","feed","rdf"):
        raise ValueError("找不到 RSS 或 Atom")
    rows=[]
    for entry in root.iter():
        if tag(entry) not in ("entry","item"):
            continue
        fields={tag(x):x.text or "" for x in entry}
        label=" ".join(html.unescape(fields.get("title","")).split())[:220]
        link=next((x.get("href") or x.text for x in entry if tag(x)=="link"
                   and x.get("rel","alternate")=="alternate"),None)
        if not label or not link:
            continue
        try:
            link=urljoin(base,link.strip()).split("#")[0]
            checked_url(link)
        except ValueError:
            continue
        stamp=fields.get("published") or fields.get("pubdate") or fields.get("updated") or fields.get("date")
        at=None
        if stamp:
            for parser in (datetime.fromisoformat,parsedate_to_datetime):
                try:
                    d=parser(stamp.strip().replace("Z","+00:00"))
                    if d.tzinfo:
                        at=int(d.timestamp())
                        break
                except (ValueError,TypeError,OverflowError,OSError):
                    pass
        rows.append(dict(title=label,url=link,at=at,site=urlsplit(base).hostname))
        if len(rows)>=150:
            break
    return rows


def normalize(task):
    if not isinstance(task,dict):
        raise ValueError("請填寫排程")
    title=str(task.get("title") or "").strip()
    kind=task.get("kind")
    clock=task.get("clock","08:00")
    days=task.get("days",list(range(7)))
    if not 0<len(title)<=80 or kind not in ("digest","radar","note"):
        raise ValueError("請填寫標題並選擇任務")
    if not isinstance(clock,str) or not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d",clock):
        raise ValueError("請指定時間")
    if not isinstance(days,list) or not days or not all(type(x) is int and 0<=x<7 for x in days):
        raise ValueError("請至少選一天")
    sources=list(dict.fromkeys(x.strip() for x in str(task.get("sources","")).splitlines() if x.strip()))
    if kind!="note" and not 1<=len(sources)<=8:
        raise ValueError("請填入 1 至 8 個來源")
    for src in sources:
        feed_url(src)
    keywords=str(task.get("keywords","")).strip()
    if len(keywords)>500:
        raise ValueError("關鍵詞或提醒限 500 字")
    return dict(title=title,kind=kind,clock=clock,days=sorted(set(days)),
                enabled=task.get("enabled") is True,notify=task.get("notify") is True,
                sources="\n".join(sources),keywords=keywords)


def collect(task,now,fetch=fetch_feed):
    rows=[]
    errors=[]
    seen=set()
    terms=[s.strip().casefold() for s in re.split("[,，]",task["keywords"]) if s.strip()]
    window = task.get("_window", 86400)
    lines=[task["title"],now.strftime("%Y/%m/%d %H:%M ") + clock_label()]
    if task["kind"]=="note":
        lines.append(task["keywords"])
    else:
        if window > 86400:
            lines.append(f"延伸收錄至前 {round(window/3600, 1)} 小時")
        for i,src in enumerate(task["sources"].splitlines(),1):
            try:
                items=fetch(src)
            except Exception as exc:
                reason=str(exc) if re.fullmatch(r"HTTP [0-9]{3}",str(exc)) else "無法讀取，請確認來源或稍後重試"
                errors.append(f"來源 {i} · {RETIRED if str(exc) == RETIRED else reason}")
                continue
            for item in items:
                if terms and not any(t in item["title"].casefold() for t in terms):
                    continue
                if item["url"] in seen:
                    continue
                if task["kind"]=="digest" and item["at"] is not None and not now.timestamp()-window<=item["at"]<=now.timestamp():
                    continue
                seen.add(item["url"])
                rows.append(item)
        rows=sorted(rows,key=lambda x:x["at"] or 0,reverse=True)[:30]
        lines.append(f"收錄 {len(rows)} 則")
        for x in rows:
            stamp=display_time(x["at"]) if x["at"] else "時間未知"
            lines.append(f"\n{x['title']}\n{stamp} · {x['site']}\n{x['url']}")
        lines.extend(errors)
    return {"text":"\n".join(lines),"items":rows,"errors":errors}


def discord_preview(report):
    text=report["text"]
    if len(text.encode("utf-16-le"))>3900:
        text=text.encode("utf-16-le")[:3760].decode("utf-16-le","ignore")+"\n…（完整報告保留在工作台）"
    return text


def webhook(value):
    value=value.strip()
    if re.fullmatch(r"https://discord\.com/api/webhooks/[0-9]{10,24}/[A-Za-z0-9._-]{20,300}",value):
        return urlsplit(value).path
    return None


def send_discord(report,path):
    if not path:
        raise ValueError("尚未設定 AGY_DISCORD_WEBHOOK")
    body=json.dumps({"content":discord_preview(report),"allowed_mentions":{"parse":[]},"flags":4})
    with closing(http.client.HTTPSConnection("discord.com",timeout=10)) as conn:
        conn.request("POST",path+"?wait=true",body,{"Content-Type":"application/json"})
        with conn.getresponse() as resp:
            if resp.status not in (200,204):
                raise RuntimeError(f"HTTP {resp.status}")


class Briefings:
    def __init__(self,root,discord_url=""):
        self._hook=webhook(discord_url)
        self.discord_ready=bool(self._hook)
        self._destination=hashlib.sha256(self._hook.encode()).hexdigest() if self._hook else ""
        self.path=root/"briefings.sqlite3"
        self.shutdown=threading.Event()
        self.running=threading.BoundedSemaphore(3)
        self.worker=None

    def db(self):
        db=sqlite3.connect(self.path,timeout=5)
        db.row_factory=sqlite3.Row
        db.executescript("""
        CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, spec TEXT NOT NULL, revision TEXT);
        CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY, job TEXT, slot TEXT UNIQUE,
            title TEXT, created INTEGER, result TEXT, delivery TEXT);
        CREATE TABLE IF NOT EXISTS seen(job TEXT,url TEXT, PRIMARY KEY(job,url));
        CREATE TABLE IF NOT EXISTS board(id TEXT PRIMARY KEY, title TEXT, done INTEGER);
        """)
        return db

    def start(self):
        if self.path.exists():
            with closing(self.db()) as db, db:
                db.execute("UPDATE reports SET result=? WHERE result IS NULL",(json.dumps(dict(text="服務曾中斷，請重新試跑",items=[],errors=[])),))
        def tick():
            while not self.shutdown.is_set():
                try:
                    with gate.work() as accepted:
                        if not accepted:
                            return
                        self.tick(clock_now())
                except Exception:
                    print("排程檢查失敗，請確認資料庫可讀寫。",flush=True)
                self.shutdown.wait(15)
        self.worker=threading.Thread(target=tick,daemon=True)
        self.worker.start()

    def tick(self,now):
        if not self.path.exists():
            return
        with closing(self.db()) as db:
            jobs=list(db.execute("SELECT * FROM jobs"))
        for row in jobs:
            spec=json.loads(row["spec"])
            if spec["enabled"] and now.weekday() in spec["days"] and now.strftime("%H:%M")==spec["clock"]:
                slot=row["id"]+"@"+now.strftime("%Y%m%d%H%M")
                # Claim each due slot first. Up to 24 jobs can queue for three fetchers.
                with closing(self.db()) as db, db:
                    if db.execute("INSERT OR IGNORE INTO reports SELECT ?,id,?,?,?,NULL,'' FROM jobs WHERE id=? AND revision=?",
                        (uuid.uuid4().hex,slot,spec["title"],int(now.timestamp()),row["id"],row["revision"])).rowcount==0:
                        continue
                # Register before returning from the tick so restart sees queued work too.
                ready = threading.Event()
                def run(job, stamp, started):
                    with gate.work() as accepted:
                        started.set()
                        if accepted:
                            self._scheduled(job, stamp, now)
                threading.Thread(target=run,args=(dict(row),slot,ready),daemon=True).start()
                ready.wait()

    def _scheduled(self,row,slot,now):
        with self.running:
            with closing(self.db()) as db, db:
                if self.shutdown.is_set() or not db.execute("SELECT 1 FROM jobs WHERE id=? AND revision=?",(row["id"],row["revision"])).fetchone():
                    db.execute("UPDATE reports SET result=? WHERE slot=?",(json.dumps(dict(text="排程已異動，取消本次執行",items=[],errors=[])),slot))
                    return
            spec=json.loads(row["spec"])
            if spec["kind"] == "digest":
                # Extend the next scheduled digest only. Never replay a missed push.
                with closing(self.db()) as db:
                    previous = db.execute("""SELECT max(created) FROM reports
                        WHERE job=? AND slot IS NOT NULL AND result IS NOT NULL AND created<?""",
                        (row["id"], int(now.timestamp()))).fetchone()[0]
                if previous and now.timestamp()-previous > 86400+300:
                    spec["_window"] = min(7*86400, int(now.timestamp())-previous)
            try:
                result=collect(spec,now)
            except Exception:
                result=dict(text="收集失敗，請檢查來源",errors=["收集失敗"],items=[])
            with closing(self.db()) as db,db:
                db.execute("BEGIN IMMEDIATE")
                active=db.execute("SELECT 1 FROM jobs WHERE id=? AND revision=?",(row["id"],row["revision"])).fetchone()
                if spec["kind"]=="radar" and active:
                    fresh=[item for item in result["items"] if db.execute(
                        "INSERT OR IGNORE INTO seen VALUES(?,?)",(row["id"],item["url"])).rowcount]
                    result["items"]=fresh
                    result["text"]="\n".join([spec["title"],now.strftime("%Y/%m/%d %H:%M ") + clock_label(),
                        f"新增 {len(fresh)} 則",*(x["title"]+"\n"+x["url"] for x in fresh),*result["errors"]])
                    db.execute("DELETE FROM seen WHERE job=? AND rowid NOT IN (SELECT rowid FROM seen WHERE job=? ORDER BY rowid DESC LIMIT 2000)",(row["id"],row["id"]))
                db.execute("UPDATE reports SET result=? WHERE slot=?",(json.dumps(result),slot))
                rid=db.execute("SELECT id FROM reports WHERE slot=?",(slot,)).fetchone()[0]
            if active and spec["notify"] and not self.shutdown.is_set() and (spec["kind"]=="note" or result["items"]):
                if self._destination and self._destination==spec.get("destination"):
                    self.deliver(rid,row)
                else:
                    with closing(self.db()) as db, db:
                        db.execute("UPDATE reports SET delivery='通知網址已變更或停用，請重新儲存排程' WHERE id=? AND delivery=''",(rid,))

    def deliver(self,rid,scheduled=None):
        with closing(self.db()) as db,db:
            db.execute("BEGIN IMMEDIATE")
            if scheduled and not db.execute("SELECT 1 FROM jobs WHERE id=? AND revision=?",(scheduled["id"],scheduled["revision"])).fetchone():
                return
            if not db.execute("UPDATE reports SET delivery='送出待確認' WHERE id=? AND title!='' AND result IS NOT NULL AND delivery=''",(rid,)).rowcount:
                if scheduled:
                    return
                raise ValueError("報告不存在或已嘗試發送，請核對頻道")
            result=json.loads(db.execute("SELECT result FROM reports WHERE id=?",(rid,)).fetchone()[0])
        try:
            send_discord(result,self._hook)
            state="已推送"
        except Exception:
            state="未確認，請檢查頻道和 Webhook"
        with closing(self.db()) as db,db:
            db.execute("UPDATE reports SET delivery=? WHERE id=?",(state,rid))
        return state

    def action(self,body):
        if not isinstance(body,dict):
            raise ValueError("請指定操作")
        action=body.get("action","list")
        key=body.get("id","")
        if not isinstance(key,str):
            raise ValueError("項目無效")
        now=clock_now()
        if action=="send":
            if not self._hook or body.get("confirm") is not True:
                raise ValueError("請先設定 Webhook 並確認送出")
            return dict(ok=True,status=self.deliver(key))
        if action=="run":
            spec=normalize(body.get("task"))
            with self.running:
                result=collect(spec,now)
            rid=uuid.uuid4().hex
            with closing(self.db()) as db,db:
                db.execute("INSERT INTO reports VALUES(?,?,NULL,?,?,?,'')",
                           (rid,None,spec["title"],int(now.timestamp()),json.dumps(result)))
            return dict(ok=True,id=rid)
        with closing(self.db()) as db, db:
            if action=="save":
                db.execute("BEGIN IMMEDIATE")
                task=normalize(body.get("task"))
                if task["notify"] and (not self._hook or body.get("confirm") is not True):
                    raise ValueError("請確認 Discord 推送設定")
                if task["notify"]:
                    task["destination"]=self._destination
                if key:
                    if not db.execute("UPDATE jobs SET spec=?,revision=? WHERE id=? AND revision=?",
                        (json.dumps(task),uuid.uuid4().hex,key,body.get("revision"))).rowcount:
                        raise ValueError("排程已變更，請重新載入")
                else:
                    if db.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]>=24:
                        raise ValueError("最多 24 筆排程")
                    key=uuid.uuid4().hex
                    db.execute("INSERT INTO jobs VALUES(?,?,?)",(key,json.dumps(task),uuid.uuid4().hex))
            elif action=="delete":
                if not db.execute("DELETE FROM jobs WHERE id=? AND revision=?",(key,body.get("revision"))).rowcount:
                    raise ValueError("排程已變更，請重新載入")
                db.execute("DELETE FROM seen WHERE job=?",(key,))
            elif action=="forget":
                db.execute("DELETE FROM reports WHERE id=? AND result IS NOT NULL AND slot IS NULL",(key,))
                # Keep the scheduled slot without the report so a repeat tick cannot re-send.
                db.execute("UPDATE reports SET result='{}',title='' WHERE id=? AND result IS NOT NULL AND slot IS NOT NULL",(key,))
            elif action=="report":
                row=db.execute("SELECT result,delivery FROM reports WHERE id=? AND title!=''",(key,)).fetchone()
                if not row or not row[0]:
                    raise ValueError("尚未完成或已移除，請稍後重新整理")
                result=json.loads(row[0])
                for item in result.get("items", []):
                    if item.get("at"):
                        item["displayTime"] = display_time(item["at"])
                return dict(ok=True,**result,delivery=row[1],preview=discord_preview(result))
            elif action=="board":
                if key:
                    if body.get("remove") is True:
                        db.execute("DELETE FROM board WHERE id=?",(key,))
                    else:
                        db.execute("UPDATE board SET done=? WHERE id=?",(body.get("done") is True,key))
                else:
                    title=str(body.get("title","")).strip()
                    if not 1<=len(title)<=240:
                        raise ValueError("請輸入 1 至 240 字")
                    db.execute("INSERT INTO board VALUES(?,?,0)",(uuid.uuid4().hex,title))
            elif action!="list":
                raise ValueError("不支援的動作")
            jobs=[]
            for row in db.execute("SELECT * FROM jobs ORDER BY rowid DESC"):
                spec=json.loads(row["spec"])
                matches=spec.pop("destination",None)==self._destination
                jobs.append(dict(id=row["id"],revision=row["revision"],needsConfirmation=spec["notify"] and not matches,**spec))
            return dict(ok=True,discord=self.discord_ready,id=key,clockLabel=clock_label(),
                jobs=jobs,
                board=[dict(r) for r in db.execute("SELECT * FROM board ORDER BY done,rowid DESC")],
                reports=[dict(r,displayTime=display_time(r["created"])) for r in db.execute("""SELECT id,title,created,delivery,result IS NULL AS pending
                    FROM reports WHERE title!='' ORDER BY created DESC,rowid DESC LIMIT 100""")])
