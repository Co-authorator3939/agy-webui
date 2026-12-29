"""Codex app-server v2 stdio mapping. One persistent thread per process."""
import queue
import threading
import time
from pathlib import Path

from .turn_timing import reply_sample
from .usage import codex_usage
from .quota import observe_codex_limits
from .media import images_in, raster, tool_preview

_QUESTION = "item/tool/requestUserInput"
_APPROVALS = {"item/commandExecution/requestApproval", "item/fileChange/requestApproval"}


ACCESS = {
    "ask": ("需要時詢問", "on-request", "workspaceWrite"),
    "read": ("唯讀", "never", "readOnly"),
    "workspace": ("工作區免詢問", "never", "workspaceWrite"),
    "full": ("全部放行（本次服務）", "never", "dangerFullAccess"),
    "full_saved": ("全部放行（記住此對話）", "never", "dangerFullAccess"),
}


def access_option(value):
    return dict(id="access", name="權限", currentValue=value,
                options=[dict(value=k, name=v[0]) for k, v in ACCESS.items()])


class NativeCodex:
    def __init__(self, client):
        self.client = client
        self.lock = threading.Lock()
        self.events = None
        self.turn = ""
        self.cancelling = False
        self.models = {}
        self.access = "ask"
        self.model = self.effort = ""

    def open(self, cwd, sid):
        params = dict(cwd=cwd, approvalPolicy="on-request", sandbox="workspace-write")
        if sid:
            params.update(threadId=sid, excludeTurns=True)
        result = self.client.rpc("thread/resume" if sid else "thread/start", params, timeout=35)
        thread = result["thread"]
        if Path(result["cwd"]) != Path(cwd):
            raise ValueError("Codex 工作區與對話綁定不符")
        if (thread.get("status") or {}).get("type") == "active":
            raise ValueError("Codex 仍有回合進行中，請先核對原生進度")
        self.model = result["model"]
        self.effort = result.get("reasoningEffort")
        try:
            catalog = self.client.rpc("model/list", {}, timeout=5)
            for m in catalog.get("data", []):
                self.models[m["model"]] = [o["reasoningEffort"] for o in m["supportedReasoningEfforts"]]
        except (TimeoutError, RuntimeError, KeyError):
            pass  # Missing model catalog must not prevent resuming a thread.
        self.models.setdefault(self.model, [])
        return dict(sessionId=thread["id"], configOptions=self.options())

    def options(self):
        def select(key, name, current, options):
            return dict(id=key, name=name, currentValue=current,
                        options=[dict(value=x, name=x or "預設") for x in options])
        choices = self.models[self.model]
        result = [select("model", "模型", self.model, self.models)]
        if choices:
            result.append(select("effort", "推理", self.effort or "", [""] + choices))
        result.append(access_option(self.access))
        return result

    def set_config(self, key, value):
        if key == "access" and value in ACCESS:
            self.access = value
        elif key == "model" and value in self.models:
            self.model, self.effort = value, None
        elif key == "effort" and (not value or value in self.models[self.model]):
            self.effort = value or None
        else:
            raise ValueError("目前 Codex 模型不支援此設定")
        return self.options()

    def answer(self, rid, allow):
        self.client._send_raw({"id": rid, "result": {"decision": "accept" if allow else "decline"}})

    def receive(self, msg):
        method = msg.get("method")
        p = msg.get("params") or {}
        if method == "account/rateLimits/updated":
            observe_codex_limits(p.get("rateLimits"))
            return
        if not method:
            return
        with self.lock:
            events = self.events if p.get("threadId") == self.client.session_id else None
            if events is not None and ("id" not in msg or method in _APPROVALS or method == _QUESTION):
                events.put(msg)
                return
        if "id" in msg:
            if method == _QUESTION:
                self.client._send_raw({"id":msg["id"],"result":{"answers":{}}})
            elif method in _APPROVALS:
                self.answer(msg["id"], False)
            else:
                self.client._send_raw({"id": msg["id"], "error": {"code": -32601, "message": "Unsupported request"}})

    def disconnected(self):
        with self.lock:
            if self.events is not None:
                self.events.put(None)

    def cancel(self):
        with self.lock:
            self.cancelling = True
            turn = self.turn
        if turn:
            self.client.rpc("turn/interrupt", dict(threadId=self.client.session_id, turnId=turn), timeout=8)

    def prompt(self, blocks, sent):
        client = self.client
        events = queue.Queue()
        with self.lock:
            self.events = events
            self.turn = ""
            self.cancelling = False
        try:
            params = dict(threadId=client.session_id)
            if blocks == [{"type": "text", "text": "/compact"}]:
                client.rpc("thread/compact/start", params, timeout=30, on_sent=sent)
                tid = ""
            else:
                inputs = [dict(type="image", url=f"data:{b['mimeType']};base64,{b['data']}")
                          if b["type"] == "image" else b for b in blocks]
                # Explicit for every turn, including the first one after leaving full access.
                _, approval, sandbox = ACCESS[self.access]
                policy = {"type": sandbox}
                if sandbox == "workspaceWrite":
                    policy.update(writableRoots=[client.cwd], networkAccess=False)
                params.update(input=inputs, cwd=client.cwd, model=self.model,
                              approvalPolicy=approval, sandboxPolicy=policy)
                if self.effort:
                    params["effort"] = self.effort
                res = client.rpc("turn/start", params, timeout=35, on_sent=sent)
                tid = res["turn"]["id"]
            streamed = set()
            reply_start = final_ms = None
            while True:
                if tid and not self.turn:
                    with self.lock:
                        self.turn = tid
                        pending = self.cancelling
                    client._emit(dict(type="native_turn", turnId=tid))
                    if pending:
                        try:
                            self.cancel()
                        except Exception as exc:
                            client._emit(dict(type="cancel_error", error=str(exc)))
                msg = events.get()
                if msg is None:
                    raise RuntimeError("Codex 連線已中斷")
                p, method = msg["params"], msg["method"]
                turn = p.get("turn") or {}
                if not tid and method == "turn/started":
                    tid = turn["id"]
                if not tid or (p.get("turnId") or turn.get("id")) != tid:
                    if "id" in msg and method == _QUESTION:
                        client._send_raw({"id":msg["id"],"result":{"answers":{}}})
                    elif "id" in msg:
                        self.answer(msg["id"], False)
                    continue
                if method == "turn/completed":
                    if turn["status"] not in ("completed", "interrupted"):
                        raise RuntimeError((turn.get("error") or {}).get("message") or "Codex 回合失敗")
                    return {"stopReason": "cancelled" if turn["status"] == "interrupted" else "end_turn"}
                if method == "thread/tokenUsage/updated":
                    stats = codex_usage(p.get("tokenUsage"))
                    if stats:
                        sample = reply_sample(p.get("tokenUsage"), final_ms)
                        if sample:
                            stats["replySample"] = sample
                        client._emit(dict(type="usage", stats=stats))
                    final_ms = None
                elif method == _QUESTION and "id" in msg:
                    client._ask_user(msg["id"], p.get("questions"))
                elif method in _APPROVALS:
                    client._handle_permission(msg["id"], dict(sessionId=p["threadId"],
                        toolCall=dict(title=p.get("command") or "變更檔案",
                                      kind="execute" if "commandExecution" in method else "edit",
                                      reason=p.get("reason"), cwd=p.get("cwd"), grantRoot=p.get("grantRoot")),
                        options=[dict(kind="allow_once", optionId="accept")]))
                elif method in ("item/agentMessage/delta", "item/reasoning/summaryTextDelta"):
                    streamed.add(p["itemId"])
                    client._emit(dict(type="text" if "agentMessage" in method else "thought", text=p["delta"]))
                elif method in ("item/started", "item/completed"):
                    item = p["item"]
                    if item["type"] == "agentMessage":
                        if method == "item/started":
                            reply_start = (item["id"], time.monotonic())
                            final_ms = None
                        elif (item.get("phase") == "final_answer" and reply_start
                              and item["id"] == reply_start[0]):
                            final_ms = round((time.monotonic()-reply_start[1])*1000)
                            reply_start = None
                    self.item(item, method == "item/completed", streamed)
        finally:
            with self.lock:
                self.events = None
                self.turn = ""

    def item(self, item, complete, streamed):
        kind, iid = item["type"], item["id"]
        emit = self.client._emit
        if kind == "agentMessage":
            if complete and iid not in streamed:
                emit(dict(type="text", text=item["text"]))
        elif kind == "reasoning" and complete and iid not in streamed:
            # Some versions only publish a summary in the completed item.
            summary = item.get("summary")
            if isinstance(summary, list):
                text = "\n".join(part for part in summary if isinstance(part, str) and part)
                if text:
                    emit(dict(type="thought", text=text))
        elif kind in ("commandExecution", "fileChange", "mcpToolCall", "webSearch", "imageGeneration", "contextCompaction"):
            result = item.get("result")
            output = item.get("aggregatedOutput") or item.get("changes")
            if kind == "mcpToolCall":
                content = result.get("content") if isinstance(result, dict) else result
                images = list(images_in(content)) if complete else []
                if images:
                    emit(dict(type="image", images=images))
                    content = [part for part in content if isinstance(part, dict) and part.get("type") == "text"] if isinstance(content, list) else []
                    output = content or "圖片已顯示於對話"
                else:
                    output = item.get("error") or content or result
            emit(dict(type="tool", id=iid, title=item.get("tool") or kind,
                      status=item.get("status") or ("completed" if complete else "in_progress"),
                      durationMs=item.get("durationMs"),
                      rawInput=tool_preview(item.get("command") or item.get("arguments") or item.get("query") or item.get("changes")),
                      rawOutput=tool_preview(output)))
            if complete and kind == "contextCompaction" and item.get("status", "completed") == "completed":
                emit(dict(type="compacted"))
            if complete and kind == "imageGeneration":
                image = raster(item.get("result"))
                if image:
                    emit(dict(type="image", images=[image]))
                elif item.get("fileId") or item.get("savedPath"):
                    emit(dict(type="text", text="（Codex 已儲存圖片，未提供可預覽的圖片資料）"))
