// Display-only hints. Never used for approval decisions.
const labels = {
  read_file:"讀取", view_file:"讀取", view_image:"查看圖片", list_dir:"列出目錄",
  edit_file:"編輯", replace_file_content:"編輯", write_file:"寫入", create_file:"建立",
  search_web:"網路搜尋", grep_search:"搜尋", update_steps:"更新步驟", update_plan:"更新計畫",
  wait:"等待背景任務", write_stdin:"互動程序", command_status:"查詢背景任務",
  run_command:"執行指令", commandExecution:"執行指令", exec_command:"執行指令",
  exec:"執行程式", fileChange:"修改檔案", apply_patch:"套用修改"
};

function decode(v){
  if(typeof v!=="string")return v;
  try{return JSON.parse(v)}catch{return v}
}
function shortPath(file){
  return String(file||"").replace(/\\/g,"/").split("/").slice(-2).join("/");
}
function commandKind(cmd){
  if(/\b(?:Start-Process|Start-Job|nohup|Popen|win_job_start)\b/i.test(cmd))return "啟動背景程序";
  if(/\b(?:Remove-Item|unlink|rmdir|rm)\b/i.test(cmd))return "刪除";
  if(/\b(?:New-Item|mkdir|makedirs|create_file)\b|\*\*\* Add File:/i.test(cmd))return "建立";
  if(/\b(?:apply_patch|edit_file|replace_file_content)\b|\*\*\* Update File:/i.test(cmd))return "編輯";
  if(/\.replace\([\s\S]*?\.write_text\(|\.write_text\([\s\S]*?\.replace\(/.test(cmd))return "編輯";
  if(/\b(?:Set-Content|Add-Content|Out-File|write_text|write_bytes|write_file)\b/i.test(cmd))return "寫入";
  if(/\b(?:Move-Item|Rename-Item|Copy-Item)\b/i.test(cmd))return "搬移或複製";
  if(/\b(?:pytest|unittest|npm test|browser_delivery|browser_smoke)\b/i.test(cmd))return "執行測試";
  if(/\b(?:pip install|npm install)\b/i.test(cmd))return "安裝套件";
  if(/\b(?:rg|grep|Select-String|findstr)\b/i.test(cmd))return "搜尋";
  if(/\b(?:Get-Content|Get-ChildItem|Get-Item|Test-Path|read_text|read_bytes|read_file|cat|ls|head|tail)\b/i.test(cmd))return "讀取";
  return "";
}

export function toolLabel(tc,base){
  const raw=decode(tc.rawInput);
  if(tc.title==="fileChange" && Array.isArray(raw)){
    const modes={add:"建立",delete:"刪除",update:"編輯"};
    return raw.slice(0,3).map(f=>(modes[f?.kind?.type||f?.kind]||base)+" · "+shortPath(f?.path)).join("、")||base;
  }
  const obj=raw && typeof raw==="object"?raw:{};
  const name=String(tc.title||"").split(/[.:]/).pop();
  const command=decode(obj.CommandLine??obj.command??obj.cmd??obj.code??(typeof raw==="string"?raw:""));
  const cmd=Array.isArray(command)?command.join(" "):String(command||"");
  const path=decode(obj.Path||obj.path||obj.file_path||obj.target_file||obj.ScriptPath||obj.TargetFile);
  const action=String(decode(obj.Action||obj.action)||"").toLowerCase();
  let kind=labels[name]||base;
  if(decode(obj.IsDaemon)===true)kind="啟動常駐背景";
  else if(decode(obj.background)===true||decode(obj.run_in_background)===true)kind="建立背景任務";
  else if(action==="kill"||action==="terminate")kind="停止背景任務";
  else if(name==="write_file" && decode(obj.Append)===true)kind="追加寫入";
  else if(["commandExecution","exec_command","run_command","exec","apply_patch","shell","shell_command"].includes(name)){
    kind=commandKind(cmd)||kind;
    if(/Process running with session ID|Script running with cell ID/i.test(String(tc.rawOutput||"")))kind+=" · 轉背景";
  }
  const clean=cmd.replace(/^.*?powershell(?:\.exe)?["']?\s+(?:-\w+\s+)*-Command\s*/i,"")
    .replace(/^\s*(?:Set-Location|cd)\s+[^;\r\n]+[;\r\n]+/i,"")
    .replace(/^\s*\$OutputEncoding[^;\n]+[;\n]+/i,"").trim();
  const files=Array.from(new Set(Array.from(clean.matchAll(/[\w./\\-]+\.(?:py|m?js|ts|css|html|md|json|txt|ps1|bat|png|jpg)\b/gi),m=>shortPath(m[0]))));
  const detail=decode(obj.toolSummary)||shortPath(path)||files.slice(0,2).join("、")||
    decode(obj.query||obj.pattern||obj.Url||obj.url)||clean.split(/\r?\n/)[0];
  const brief=String(detail||"").replace(/\s+/g," ").trim();
  return kind+(brief?" · "+brief.slice(0,64)+(brief.length>64?"…":""):"");
}

export function elapsed(ms){
  const s=ms/1000;
  return s<.1?"<0.1s":s<60?s.toFixed(1)+"s":Math.floor(s/60)+"m "+Math.floor(s%60)+"s";
}

export function groupTime(tools,now=Date.now()){
  const spans=[];
  let active=false;
  for(const t of tools){
    if(!Number.isFinite(t._t0))continue;
    let end=t._tEnd;
    if(!Number.isFinite(end) && t._live && ["inProgress","in_progress","pending","running"].includes(t.status)){
      active=true;
      end=now;
    }
    if(Number.isFinite(end)&&end>=t._t0)spans.push([t._t0,end]);
  }
  if(!spans.length)return "計時不足";
  let ms=0,right=-Infinity;
  for(const [a,b] of spans.sort((x,y)=>x[0]-y[0])){
    ms+=Math.max(0,b-Math.max(right,a));
    right=Math.max(right,b);
  }
  return (spans.length<tools.length?"已知 ":active?"累計 ":"總計 ")+elapsed(ms);
}
