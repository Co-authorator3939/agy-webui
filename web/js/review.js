import { apiPost, sessKey, state } from "./api.js";

function plain(req) {
  const text=req.title||"";
  if(req.kind==="delete" || /\b(remove-item|rmtree|unlink|rm)\b/i.test(text)) return "這個操作可能刪除檔案，請先核對範圍。";
  if(req.kind==="edit" || req.grantRoot) return "工具想修改檔案或取得額外寫入權限。";
  if(/\b(unittest|pytest|native_smoke|browser_delivery|browser_smoke)\b/i.test(text)) return "工具想執行自動化測試，可能啟動測試程式或本機服務。";
  if(/\b(get-content|get-childitem|select-string)\b/i.test(text)) return "指令包含讀取或搜尋檔案，完整操作請看原文。";
  return req.kind==="execute" ? "工具想取得額外權限來執行電腦指令。" : "工具正在等你確認操作範圍。";
}

export function reviewText(s,req) {
  const area=document.createElement("div");
  area.className="review-text";
  const heading=document.createElement("strong");
  heading.textContent="本輪工具需要你確認　"+plain(req);
  area.append(heading);
  if(req.reason) {
    const reason=document.createElement("div");
    reason.className="review-reason";
    reason.textContent="提出原因　"+req.reason;
    area.append(reason);
  }
  const help=document.createElement("div");
  help.className="review-help";
  help.textContent="本地模型正在用白話說明，可直接查看原文…";
  const details=document.createElement("details"),summary=document.createElement("summary"),pre=document.createElement("pre");
  summary.textContent="查看要求原文與路徑";
  pre.textContent=[req.title,req.reason,req.cwd && "工作區　"+req.cwd,req.grantRoot && "要求寫入　"+req.grantRoot].filter(Boolean).join("\n");
  details.append(summary,pre);
  area.append(help,details);
  const key=sessKey(s);
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),13000);
  apiPost("/api/sessions/"+s.provider+"/"+s.id+"/explain_permission",{requestId:req.requestId},controller.signal)
    .then(d=>{
      if(!area.isConnected || sessKey(state.activeSession)!==key || d.requestId!==req.requestId) return;
      help.textContent="本地模型 · 動作摘要　"+d.answer;
    }).catch(()=>{help.textContent="本地模型暫時無法回覆，可參考上方說明和要求原文。";})
    .finally(()=>clearTimeout(timer));
  return area;
}
