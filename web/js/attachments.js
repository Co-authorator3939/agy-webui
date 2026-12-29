import {csrf, mutationResult, sessKey, state} from "./api.js";
import {formats, readText, fenced, textStats} from "./text_attachment.js";
import {probePDF, pagesFor, selectPDF, inspectMedia, splitImage, imageParts, visionBudget} from "./attachment_preview.js";

const files=new WeakMap(), MiB=1024*1024;
const modes={changes:"影格 · 變化優先",path:"存原檔，傳路徑",inline:"完整文字",pages:"頁面圖片",extract:"擷取文字",split:"縮圖／切片",frames:"影格 · 等距",direct:"原圖"};
export const canStoreOriginal=s=>state.workspaceUploads && location.protocol==="http:" && ["127.0.0.1","localhost","[::1]"].includes(location.hostname)
  && ["agy","codex"].includes(s.provider);
const bytes=n=>n>=MiB?(n/MiB).toFixed(1)+" MiB":Math.ceil(n/1024)+" KiB";

function classify(file) {
  const t=file.type, n=file.name;
  if (/\.pdf$/i.test(n)||t==="application/pdf") return "pdf";
  if (["image/png","image/jpeg","image/webp","image/gif"].includes(t)) return "image";
  if (formats.test(n)) return "text";
  if (t.startsWith("video/")||/\.(mp4|mkv|mov|webm|avi|m4v)$/i.test(n)) return "video";
  if (t.startsWith("audio/")||/\.(mp3|wav|m4a|flac|ogg|opus|aac)$/i.test(n)) return "audio";
  return "file";
}

function el(tag,text,cls) {
  const node=document.createElement(tag);
  if(text) node.textContent=text;
  if(cls) node.className=cls;
  return node;
}

async function directImage(file) {
  const data=await new Promise((resolve,reject)=>{
    const r=new FileReader();
    r.onload=()=>resolve(r.result.split(",")[1]);
    r.onabort=r.onerror=()=>reject(Error("圖片讀取失敗"));
    r.readAsDataURL(file);
  });
  return {data,mimeType:file.type};
}

async function convert(a, mode, range, count) {
  if (mode==="path") return {};
  if (mode==="inline") return {text:a.text};
  if (mode==="direct") return {images:[{...await directImage(a.file),width:a.width,height:a.height}]};
  if (mode==="split") return splitImage(a.file);
  if (mode==="frames" || mode==="changes") return inspectMedia(a.file,"video",Number(count),mode==="changes");
  const selected=pagesFor(range,a.pages);
  const result=await selectPDF(a.file,selected,mode);
  if (new Blob([result.text]).size>128*1024) throw Error("擷取文字超過 128 KiB，請減少頁數。");
  return {...result,detail:"第 "+selected.join("、")+" 頁"};
}

export function visionHint(images) {
  const n=visionBudget(images);
  return n===null?"超過參考範圍，建議切片":"約 "+n.toLocaleString("en-US")+" tokens";
}

export function observeVision(ed,summary) {
  function update() {
    const images=[];
    for(const node of ed.querySelectorAll(".inline-img-chip")) {
      const item=files.get(node);
      if(item) images.push(...(item.result.images||[]));
      else if(node.dataset.mime) {
        const img=node.querySelector("img");
        if(img?.naturalWidth) images.push({width:img.naturalWidth,height:img.naturalHeight});
      }
    }
    summary.hidden=!images.length;
    summary.textContent=images.length?"隨訊息送出 "+images.length+" 張"+
      (state.activeSession?.provider==="codex"?" · 視覺估算 "+visionHint(images):""):"";
  }
  ed.addEventListener("load",update,true);
  new MutationObserver(update).observe(ed,{childList:true,subtree:true});
}

// Render small windows of page numbers even for very large documents.
function pagePicker(total,range) {
  const box=el("div",null,"page-picker");
  let start=1, last;
  const render=()=>{
    box.replaceChildren();
    if(total<=1) return;
    let selected=[];
    try { selected=pagesFor(range.value,total); } catch {}
    function button(label,fn) {
      const btn=el("button",label,"btn sm");
      btn.type="button";
      btn.onclick=fn;
      box.append(btn);
      return btn;
    }
    if(total>16) button("上一組",()=>{start-=16;render();}).disabled=start===1;
    for(let n=start;n<=Math.min(total,start+15);n++) {
      const on=selected.includes(n);
      const btn=button(String(n),e=>{
        if(e.shiftKey && last && Math.abs(last-n)<8) {
          range.value=Math.min(n,last)+"-"+Math.max(n,last);
        } else {
          range.value=(on?selected.filter(i=>i!==n):[...selected,n]).sort((a,b)=>a-b).join(",");
        }
        last=n;
        range.dispatchEvent(new Event("input"));
      });
      btn.setAttribute("aria-label","第 "+n+" 頁");
      btn.setAttribute("aria-pressed",String(on));
      btn.disabled=!on && selected.length>=8;
    }
    if(total>16) button("下一組",()=>{start+=16;render();}).disabled=start+15>=total;
    button("清除",()=>{last=null;range.value="";range.dispatchEvent(new Event("input"));});
  };
  range.addEventListener("input",render);
  render();
  return box;
}

function describe(a) {
  const {mode,result}=a;
  const images=result.images||[];
  const cost=images.length && a.codex?" · "+visionHint(images)+"（GPT-6 Astra original 參考）":"";
  const info=images.length?" · "+images.length+" 張":"";
  a.label.textContent="待送 · "+(mode?modes[mode]:(a.pages?"點選頁碼":"請選取內容"))+info+
    (result.detail?" · "+result.detail:"")+" · "+a.name;
  a.label.parentElement.querySelector("img")?.remove();
  const first=images[0] || (!mode && a.thumb);
  if(first) {
    const img=el("img");
    img.src="data:"+first.mimeType+";base64,"+first.data;
    img.alt="預覽附件";
    img.onclick=()=>preview(a);
    a.label.before(img);
  }
  a.label.title=[a.name,bytes(a.file.size),a.info,a.label.textContent+cost,"點擊預覽或變更傳送方式"].filter(Boolean).join("\n");
  if(a.pasteStats){
    const title=el("strong",mode==="path"?"傳路徑":"貼上長文");
    const stats=el("span",a.pasteStats,"paste-stats");
    const sample=el("span",a.text.slice(0,150).trim().replace(/\s+/g," "),"paste-sample");
    a.label.replaceChildren(title,stats,sample);
    a.label.setAttribute("aria-label",title.textContent+" · "+a.pasteStats+" · 點擊預覽或變更傳送方式");
  }
  a.label.classList.toggle("needs-choice",!mode);
}

function preview(a) {
  const dialog=el("dialog",null,"attachment-dialog text-preview");
  const close=el("button","關閉","btn sm");
  close.onclick=()=>dialog.close();
  const choice=el("select",null,"input"), range=el("input",null,"input"), count=el("select",null,"input");
  choice.setAttribute("aria-label","傳送方式");
  range.setAttribute("aria-label","PDF 頁碼"); range.placeholder="例如 1-3, 5";
  range.value=a.range || (a.pages>1 && a.pages<=8?"1-"+a.pages:"1");
  count.setAttribute("aria-label","影格數");
  for(const n of [2,4,8]) count.add(new Option(n+" 張",String(n)));
  count.value=a.count || "4";
  for(const m of a.options) choice.add(new Option(modes[m],m));
  choice.value=a.mode || a.options[0];
  const controls=el("div",null,"attach-controls");
  const apply=el("button","確認加入訊息","btn primary");
  const note=el("p"), error=el("p",null,"attach-error"), mediaBox=el("div",null,"attach-preview");
  error.setAttribute("role","alert");
  const meta=[bytes(a.file.size),a.pages?a.pages+" 頁":"",a.info,a.sample,a.error].filter(Boolean);
  dialog.append(close,el("strong",a.name),el("p",meta.join(" · "),"attach-meta"),controls,note,error,mediaBox);
  const check=el("button","預覽選取","btn sm"), budget=el("p",null,"attach-meta");
  budget.setAttribute("aria-live","polite");
  const picker=pagePicker(a.pages||0,range);
  const hint=el("small","點頁碼或輸入範圍（如 1-3, 5），最多 8 頁。");
  controls.append(choice,range,count,check,apply);
  hint.title="按住 Shift 再點另一頁，可改選連續範圍。";
  controls.after(hint,picker,el("small","加入後仍可修改，按「送出」才會傳送。"));
  mediaBox.before(budget);
  let staged;
  const key=()=>[choice.value,range.value,count.value].join(":");
  const original=()=>choice.value===a.mode && (!a.range || range.value===a.range) && (!a.count || count.value===a.count);
  const currentResult=()=>staged?.key===key()?staged.result:original()?a.result:null;
  let url;
  const draw=()=>{
    const mode=choice.value;
    range.hidden=!["pages","extract"].includes(mode); count.hidden=!["frames","changes"].includes(mode);
    hint.hidden=picker.hidden=range.hidden || a.pages===1;
    if(a.pages===1) range.hidden=true;
    note.textContent=({
      path:"送出後，原檔會留在這個對話的工作區。模型會收到路徑，可依權限讀檔。",
      inline:"完整文字將隨訊息送出。", pages:"每頁轉成一張圖片，長邊最多 2048 px。",
      extract:"只傳選定頁面的文字。掃描頁請改選頁面圖片。",
      split:"依長邊切片，相鄰圖片保留重疊區域。轉成 JPEG，長邊最多 2048 px。",
      direct:"原圖會隨訊息送出。", changes:"各時段優先取與上一張差異較大的畫面，附秒數，不含音訊。", frames:"均勻取樣為 JPEG 圖片，附秒數，不含音訊。"
    })[mode];
    if(mode==="path" && a.options.includes("pages")) note.textContent+=" 只想傳幾頁？請選「頁面圖片」或「擷取文字」。";
    error.textContent="";
    mediaBox.replaceChildren();
    const current=currentResult();
    check.hidden=Boolean(current)||mode==="path"||mode==="inline";
    budget.textContent="";
    if(current?.images?.length) {
      const images=current.images;
      budget.textContent=images.length+" 張"+(a.codex?" · "+visionHint(images)+"（GPT-6 Astra original 參考，非實際帳單）":"");
      for(const [i,im] of images.entries()) {
        const img=el("img"); img.src="data:"+im.mimeType+";base64,"+im.data;
        img.alt=im.page?"第 "+im.page+" 頁":"第 "+(i+1)+" 張";
        mediaBox.append(el("small",img.alt+" · "+im.width+" × "+im.height+" px"),img);
      }
    } else if(current?.text) mediaBox.append(el("pre",current.text));
    else if(a.thumb) {
      const img=el("img"); img.src="data:image/jpeg;base64,"+a.thumb.data;
      mediaBox.append(el("small",mode==="path"?"首頁縮圖 · 僅傳路徑":"首頁縮圖 · 按「預覽選取」查看選定頁面"),img);
    } else if(a.text) mediaBox.append(el("pre",mode==="inline"?a.text:a.text.slice(0,4000)));
    else if(["image","video","audio"].includes(a.kind)) {
      const media=el(a.kind==="image"?"img":a.kind);
      media.controls=true; media.src=url ||= URL.createObjectURL(a.file);
      mediaBox.append(media);
    }
  };
  choice.onchange=range.oninput=count.onchange=draw;
  async function process(applying) {
    check.disabled=apply.disabled=choice.disabled=count.disabled=range.disabled=true;
    const mode=choice.value;
    picker.inert=true;
    error.textContent="處理中…";
    try {
      const result=currentResult() || await convert(a,mode,range.value,count.value);
      if(!dialog.open) return;
      if(!applying) {staged={key:key(),result};draw();return;}
      Object.assign(a,{mode,result,range:range.value,count:count.value});
      describe(a);
      dialog.close();
    } catch(err) {error.textContent=err.message;}
    finally {picker.inert=false;check.disabled=apply.disabled=choice.disabled=count.disabled=range.disabled=false;}
  }
  apply.onclick=()=>process(true);
  check.onclick=()=>process(false);
  dialog.onclose=()=>{if(url) URL.revokeObjectURL(url);dialog.remove();};
  document.body.append(dialog); draw(); dialog.showModal();
}

export async function attachmentChip(file,s,remove,imageChip,expandPaste=null) {
  if(!file.size || file.size>500*MiB) throw Error("檔案不可空白，單檔上限 500 MiB。");
  if (/\.(exe|dll|com|scr|msi|lnk|url|sys|pif|cpl|hta|reg|jar|vbs|wsf)$/i.test(file.name))
    throw Error("不接受可執行檔或捷徑，請先封裝成 ZIP。");
  const kind=classify(file), canStore=canStoreOriginal(s);
  const name=file.name.replace(/[\x00-\x1f\x60\u202A-\u202E\u2066-\u2069\[\]]/g,"_").slice(0,200);
  const a={file,name,kind,codex:s.provider==="codex",options:[],result:{},owner:sessKey(s)};
  if(canStore) a.options.push("path");
  try {
    if(kind==="image") {
      const url=URL.createObjectURL(file), img=new Image();
      try { img.src=url; await img.decode(); } finally {URL.revokeObjectURL(url);}
      const w=img.naturalWidth,h=img.naturalHeight;
      if(file.size<=3*MiB && Math.max(w,h)<=3072 && w*h<=6e6 && Math.max(w/h,h/w)<=3.5) {
        const im=await directImage(file);
        const chip=imageChip(im.mimeType,im.data,a.name);
        chip.title=w+" × "+h+" px"+(a.codex?" · "+visionHint([{width:w,height:h}])+"（GPT-6 Astra original 參考）":"");
        chip.querySelector(".attachment-label").title=chip.title;
        return chip;
      }
      a.width=w; a.height=h;
      const slices=imageParts(w,h);
      a.info=w+" × "+h+" px · 切片 "+slices+" 張";
      if(slices<=12) a.options.unshift("split");
      if(file.size<=11*MiB && (!a.codex || visionBudget([a])!==null)) a.options.unshift("direct");
      if(!a.options.length) throw Error("圖片過大，請先裁切或縮小。");
      if(a.options.includes("direct") && Math.max(w/h,h/w)<=3.5) a.mode="direct";
      else if(a.options.includes("split")) a.mode="split";
      if(a.mode) {
        try { a.result=await convert(a,a.mode); }
        catch(err) {
          if(a.options.length===1) throw err;
          a.error=err.message; a.mode=null;
        }
      } else a.error="圖像超出自動切片範圍，請確認傳送方式。";
    } else if(kind==="text") {
      Object.assign(a, await readText(file));
      if(file.size<=128*1024) {
        a.options.push("inline");
        if(!canStore || (file.size<15360 && a.lines<400)) a.mode="inline";
      } else if(!canStore) throw Error("完整文字上限 128 KiB，請分段貼上。");
    } else if(kind==="pdf") {
      Object.assign(a,await probePDF(file));
      a.options.unshift("pages","extract");
      if(a.pages===1) {
        a.result=await convert(a,"pages","1");
        a.range="1"; a.mode="pages";
      }
    } else if(kind==="video"||kind==="audio") {
      Object.assign(a,await inspectMedia(file,kind));
      if(kind==="video") a.options.unshift("frames","changes");
    }
  } catch(err) {
    if(!canStore || kind==="text" || kind==="image") throw err;
    a.info="無法預覽，僅保存原檔";
    a.options=["path"];
    a.error=String(err.message).slice(0,120);
  }
  if(!a.options.length && !state.workspaceUploads && location.protocol==="http:" && s.provider!=="strata")
    throw Error("使用工作區原檔前，請重啟新版服務並重新整理。");
  if(!a.options.length) throw Error("此引擎或手機無法讀取工作區路徑，請用桌面 AGY / Codex，或改傳文字、圖片。");
  if(!a.mode && canStore && !["pdf","image","video"].includes(kind)) a.mode="path";
  if(a.mode==="inline") a.result={text:a.text};
  const chip=el("span",null,"inline-img-chip text-file smart-file");
  chip.contentEditable="false";
  a.label=el("button",null,"attachment-label");
  a.label.type="button"; a.label.onclick=()=>preview(a);
  const del=el("button","×","inline-img-del");
  del.type="button"; del.setAttribute("aria-label","移除 "+a.name);
  del.onclick=()=>remove(chip);
  chip.append(a.label,del);
  if(expandPaste && a.options.includes("inline")){
    chip.classList.add("paste-card");
    a.pasteStats=textStats(a.text);
    const expand=el("button","展開","paste-expand");
    expand.type="button";
    expand.title="展開為可編輯的純文字，送出時將傳送全文";
    expand.setAttribute("aria-label",expand.title);
    expand.onclick=()=>expandPaste(chip,a.text);
    del.before(expand);
  }
  files.set(chip,a); describe(a);
  return chip;
}

// Transfer only on an explicit drop into the editor. The File and preview
// stay in memory. A saved path belongs to the previous workspace.
export function retargetAttachment(chip,s) {
  const a=files.get(chip);
  if(!a) {
    if(chip.matches(".smart-file")) throw Error("附件已失效，請重新加入。");
    const img=chip.querySelector("img");
    if(img?.naturalWidth) {
      const width=img.naturalWidth, height=img.naturalHeight;
      chip.title=width+" × "+height+" px"+(s.provider==="codex"?" · "+visionHint([{width,height}]):"");
      chip.querySelector(".attachment-label").title=chip.title;
    }
    return;
  }
  if(a.owner===sessKey(s)) return;
  const codex=s.provider==="codex";
  const options=a.options.filter(o=>o!=="path" && o!=="direct");
  if(canStoreOriginal(s)) options.push("path");
  if(a.kind==="image" && a.file.size<=11*MiB && (!codex || visionBudget([a])!==null)) options.unshift("direct");
  if(!options.length) throw Error("這個對話不支援此附件，請在桌面 AGY 或 Codex 取回。");
  if(!options.includes(a.mode)) {
    a.mode=null;
    a.result={};
    a.error="請確認新對話的傳送方式。";
  }
  delete a.path;
  Object.assign(a,{owner:sessKey(s),codex,options});
  describe(a);
}

export async function prepareFiles(ed,s) {
  const items=Array.from(ed.querySelectorAll(".smart-file"),chip=>files.get(chip));
  if(items.some(a=>!a || a.owner!==sessKey(s))) throw Error("附件來源已失效，請重新加入。");
  const missing=items.find(a=>!a.mode);
  if(missing) {preview(missing);return false;}
  for(const a of items) {
    if(a.mode!=="path") continue;
    if(!canStoreOriginal(s) || state.activeSession!==s || !ed.contains(a.label)) return false;
    const endpoint="/api/sessions/"+s.provider+"/"+s.id+"/attachment?cwd="+encodeURIComponent(s.cwd||"");
    const labelNodes=Array.from(a.label.childNodes);
    a.label.disabled=true;
    a.label.textContent="儲存中 · "+a.name;
    try {
      const r=await fetch(endpoint,{method:"POST",headers:{"X-AGY-Token":csrf(),"Content-Type":"application/octet-stream",
        "X-File-Name":encodeURIComponent(a.name)},body:a.file});
      if(r.status===404) throw Error("請重啟新版服務以使用工作區附件。");
      const data=await mutationResult(r);
      if(!r.ok || !data.ok || !data.path) throw Error(data.error||"原檔儲存失敗");
      a.path=data.path;
    } finally {a.label.disabled=false;a.label.replaceChildren(...labelNodes);}
  }
  return true;
}

export function appendAttachment(node,parts,images) {
  const a=files.get(node);
  if(!a) return false;
  const detail=a.result.detail?" · "+a.result.detail:"";
  if(a.mode==="path") {
    const specs=[a.name,bytes(a.file.size),a.pages?a.pages+" 頁":"",a.sample,a.info].filter(Boolean);
    if(a.pages) specs.push("可按頁讀取，無文字層時檢視頁面圖片");
    if(a.kind==="text" && a.lines>=400) specs.push("可先搜尋再分段讀取");
    parts.push("\n[工作區附件 "+specs.join(" · ")+"]\n"+(a.path||"尚未儲存")+"\n");
  } else if(a.result.text) parts.push(fenced(a.name+detail,a.result.text));
  else {
    parts.push("\n[附件 "+a.name+detail+"]\n");
    for(const {mimeType,data} of a.result.images||[]) parts.push("[圖片#"+images.push({mimeType,data})+"]");
  }
  return true;
}
