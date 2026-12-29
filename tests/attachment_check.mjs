import {writeFileSync} from "node:fs";

async function checkRichPreview() {
  const {renderMarkdown}=await import("/web/js/markdown.js");
  const board=document.createElement('div');
  const formula=String.raw`### 核心公式
\[
P=\left\lceil\frac{W}{32}\right\rceil
\times
\left\lceil\frac{H}{32}\right\rceil
\]
$$T=\lceil P \times 1.2\rceil$$
寬度 \(W\) 和高度 $H$ 都以像素計算。`;
  board.innerHTML=renderMarkdown(formula);
  if(board.querySelectorAll(".md-equation").length!==2 || board.querySelectorAll(".katex").length!==4) return "math";
  window.qaFormula=board.innerHTML;
  const tick=String.fromCharCode(96);
  board.innerHTML=renderMarkdown(tick+"$x$"+tick+"\n~~~js\n$$P$$\n~~~\n$5 和 $10\n"+String.raw`\(\href{javascript:evil}{bad}\)`);
  if(board.querySelector("a,img,code .katex") || board.querySelectorAll("code").length!==2 || !board.textContent.includes("$5 和 $10")) return "escaping "+board.innerHTML.slice(0,280);
  window.qaMessage=null;
  window.addEventListener("message",e=>{
    if(e.source===document.querySelector("#wsPreviewView iframe")?.contentWindow && e.origin==="null") window.qaMessage=e.data;
  });
  const pane=await import("/web/js/workspace_pane.js");
  await pane.openFileEditor(window.AgyV2.state.activeSession.cwd,"demo.html");
  return document.querySelector("#wsPreviewView iframe")?.getAttribute("sandbox")??document.querySelector("#wsPreviewView").innerText;
}

// Local only. Use a synthetic text PDF by default. Optional fixture stays in the isolated browser.
export async function checkAttachments({run,until,call}) {
  const fixture=process.env.AGY_TEST_PDF;
  const rich=await run("("+checkRichPreview.toString()+")()");
  if(rich!=="") throw Error("rich preview "+rich);
  await run("new Promise(r=>setTimeout(r,150))");
  if(await run("Boolean(window.qaMessage)")) throw Error("unexpected script execution");
  await run("document.querySelector('.preview-actions button').click()");
  await until("window.qaMessage?.qaSandbox && window.qaMessage.output.includes('2,448')");
  if(!fixture && process.env.AGY_ATTACHMENT_SHOT) {
    await run(`document.querySelectorAll('button,span,div,code').forEach(el=>{
      if(!el.children.length && /AppData|Users/i.test(el.textContent)) el.textContent='E:/test/workspaces/session_123';
    });
    window.qaLast=area.querySelectorAll('article .md-body').item(area.querySelectorAll('article .md-body').length-1);
    window.qaOld=qaLast.innerHTML; qaLast.innerHTML=qaFormula; area.scrollTop=area.scrollHeight;
    document.fonts.ready.then(()=>new Promise(r=>setTimeout(r,160)))`);
    writeFileSync("_previews/rich-preview.png",Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
    await run("qaLast.innerHTML=qaOld");
  }
  await run("document.querySelector('.preview-size').click();document.querySelector('.preview-actions button:nth-of-type(2)').click()");
  if(!await run("!!document.querySelector('.wide-preview pre') && !document.querySelector('.html-preview iframe')")) throw Error("source view");
  await run("document.querySelector('#wsEditorCloseBtn').click()");
  await run("import('/web/js/workspace_pane.js').then(m=>m.openFileEditor(window.AgyV2.state.activeSession.cwd,'demo.png'))");
  await run("document.querySelector('.ws-attach-image').click()");
  await until("document.querySelector('#visionSummary').innerText.includes('1 張') && document.querySelector('#promptInput img')?.naturalWidth===64");
  await run("document.querySelector('#promptInput .inline-img-del').click();document.querySelector('#wsEditorCloseBtn').click()");
  await until("document.querySelector('#visionSummary').hidden");
  console.log("PASS math, code, currency / sandbox, interaction, source / attach workspace picture");
  if (fixture) {
    await run("document.querySelector('#fileInput').addEventListener('change',e=>window.qaFile=e.target.files[0],{capture:true,once:true})");
    const {root}=await call("DOM.getDocument");
    const {nodeId}=await call("DOM.querySelector",{nodeId:root.nodeId,selector:"#fileInput"});
    await call("DOM.setFileInputFiles",{nodeId,files:[fixture]});
  } else {
    await run(`(()=>{
      const objects=[
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 310 150] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        "<< /Length 44 >>\\nstream\\nBT /F1 18 Tf 40 70 Td (Test PDF) Tj ET\\nendstream",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
      if (${Boolean(process.env.AGY_ATTACHMENT_SHOT)}) {
        const ids=[3];
        for(let n=2;n<=14;n++) {
          objects.push(objects[2]);
          ids.push(objects.length);
        }
        objects[1]="<< /Type /Pages /Kids ["+ids.map(i=>i+" 0 R").join(" ")+"] /Count 14 >>";
      }
      let pdf="%PDF-1.4\\n", offsets="";
      objects.forEach((object,i)=>{
        offsets+=String(pdf.length).padStart(10,"0")+" 00000 n \\n";
        pdf+=(i+1)+" 0 obj\\n"+object+"\\nendobj\\n";
      });
      pdf+="xref\\n0 6\\n0000000000 65535 f \\n"+offsets+"trailer\\n<< /Root 1 0 R /Size 6 >>\\nstartxref\\n"+pdf.length+"\\n%%EOF";
      const dt=new DataTransfer();
      dt.items.add(new File([pdf],"example.pdf",{type:"application/pdf"}));
      document.querySelector("#promptInput").dispatchEvent(new DragEvent("drop",{dataTransfer:dt}));
    })()`);
  }
  await until("document.querySelector('.smart-file .attachment-label')");
  await run("document.querySelector('.smart-file .attachment-label').click()");
  const meta=await run("document.querySelector('.attach-meta').textContent");
  console.log("PDF preview",meta);
  if(!meta.includes("頁")||!await run("document.querySelector('.attach-controls select').value==='pages'"))
    throw Error("missing PDF controls "+meta);
  await until("document.querySelector('.attach-preview img')?.naturalWidth>0");
  if(meta.includes("14 頁")) {
    await run("document.querySelectorAll('.page-picker button')[13].click();document.querySelector('.attach-controls button:not(.primary)').click()");
    await until("document.querySelector('.attach-preview').innerText.includes('第 14 頁') && document.querySelector('.attach-preview img')?.naturalWidth>0");
  }
  if(!fixture && process.env.AGY_ATTACHMENT_SHOT) {
    for(const [width,height] of [[1440,900],[390,844]]) {
      await call("Emulation.setDeviceMetricsOverride",{width,height,mobile:width<500,deviceScaleFactor:1});
      await run("new Promise(r=>setTimeout(r,150))");
      if(!await run("[...document.querySelectorAll('.attachment-dialog,.attach-controls')].every(x=>x.scrollWidth<=x.clientWidth+1)")) throw Error("preview overflow");
      writeFileSync("_previews/attachment-"+width+".png",Buffer.from((await call("Page.captureScreenshot",{format:"png"})).data,"base64"));
    }
    await call("Emulation.setDeviceMetricsOverride",{width:1440,height:900,mobile:false,deviceScaleFactor:1});
  }
  await run("document.querySelector('.attach-controls select').value='path';document.querySelector('.attach-controls .primary').click()");
  await until("!document.querySelector('.attachment-dialog')");
  const result=await run(`(async()=>{
    const mod=await import('/web/js/attachments.js'), ed=document.querySelector('#promptInput');
    const session=window.AgyV2.state.activeSession;
    if(!await mod.prepareFiles(ed,session)) return 'not prepared';
    const parts=[],images=[];
    mod.appendAttachment(ed.querySelector('.smart-file'),parts,images);
    return parts.join('').includes('.agy-attachments/') && parts.join('').includes('.pdf') && !images.length;
  })()`);
  if(result!==true) throw Error("file path "+result);
  await run(`document.querySelector('.smart-file .attachment-label').click();
    window.usePdf=(m,p)=>{
      const select=document.querySelector('.attach-controls select');
      select.value=m;select.onchange();
      document.querySelector('.attach-controls input').value=p;
      document.querySelector('.attach-controls .primary').click();
    };usePdf('pages','0')`);
  await until("document.querySelector('.attach-error')?.textContent.includes('有效頁碼')");
  await run("usePdf('extract','1')");
  if(fixture) {
    await until("document.querySelector('.attach-error')?.textContent.includes('沒有可擷取文字')");
    await run("usePdf('pages','1,14')");
  }
  await until("!document.querySelector('.attachment-dialog')");
  const stats=await run(`(async()=>{
    const mod=await import('/web/js/attachments.js'), parts=[],images=[];
    mod.appendAttachment(document.querySelector('.smart-file'),parts,images);
    return [parts.join('').includes('Test PDF'),images.length,images.every(i=>i.data.startsWith('/9j/'))];
  })()`);
  if(fixture ? stats[1]!==2||!stats[2] : !stats[0]) throw Error("PDF conversion "+stats);
  await run(`(async()=>{
    const mod=await import('/web/js/attachments.js');
    const ed=document.querySelector("#promptInput"), pdf=ed.querySelector(".smart-file");
    const local={provider:"strata",id:"local-preview"};
    mod.retargetAttachment(pdf,local);
    if(!await mod.prepareFiles(ed,local)) throw Error("PDF lost selection on transfer");
    pdf.querySelector(".attachment-label").click();
    if(document.querySelector(".attach-controls select option[value=path]")) throw Error("path available on local");
    document.querySelector(".attachment-dialog").close();
    mod.retargetAttachment(pdf,window.AgyV2.state.activeSession);
  })()`);
  await run("document.querySelector('.smart-file .inline-img-del').click()");
  console.log("PASS PDF path / range / conversion",stats);

  if (fixture) {
    const sizes=await run(`(async()=>{
      const lib=await import('/web/js/attachment_preview.js');
      const images=[];
      for(let n=1;n<=14;n+=4) {
        const pages=Array.from({length:Math.min(4,15-n)},(_,i)=>i+n);
        const part=await lib.selectPDF(window.qaFile,pages,"pages");
        images.push(...part.images.map(({width,height})=>({width,height})));
      }
      return [lib.visionBudget(images),images.map(im=>im.width+"x"+im.height)];
    })()`);
    console.log("PDF real sizes",JSON.stringify(sizes));
    if(sizes[0]!==31336) throw Error("wrong PDF dimensions "+sizes);
  }

  const extra=await run(`(async()=>{
    const mod=await import('/web/js/attachments.js');
    const canvas=document.createElement('canvas');
    canvas.width=300; canvas.height=3600;
    const png=await new Promise(resolve=>canvas.toBlob(resolve));
    const imageFile=new File([png],"long.png",{type:"image/png"});
    const chip=await mod.attachmentChip(imageFile,{provider:"strata",id:"local"},()=>{});
    if(!chip.querySelector("img") || !chip.textContent.includes("4 張")) return "no automatic image slices";
    chip.querySelector("button").click();
    const choice=document.querySelector(".attachment-dialog select");
    if([...choice.options].some(o=>o.value==="path")) return "path exposed to Strata";
    await document.querySelector(".attach-controls .primary").onclick();
    const parts=[],images=[];
    mod.appendAttachment(chip,parts,images);
    if(images.length!==4||!parts.join("").endsWith("[圖片#4]")) return "missing slices";
    canvas.width=3840; canvas.height=2160;
    const big=new File([await new Promise(resolve=>canvas.toBlob(resolve))],"4k.png",{type:"image/png"});
    const original=await mod.attachmentChip(big,{provider:"codex",id:"test"},()=>{});
    const direct=[];
    mod.appendAttachment(original,[],direct);
    if(direct.length!==1 || direct[0].mimeType!=="image/png" || "width" in direct[0]) return "4k inline";
    const dt=new DataTransfer();dt.setData("text/plain","abc".repeat(3300));
    document.querySelector("#promptInput").dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt}));
    return "ok";
  })()`);
  if(extra!=="ok") throw Error(extra);
  await until("document.querySelector('.paste-card .paste-stats')?.textContent.includes('9.9K 字')");
  const mixed = await run(`(async()=>{
    const ed=document.getElementById("promptInput");
    const chip=ed.querySelector(".paste-card");
    const {appendAttachment}=await import("/web/js/attachments.js");
    const {renderUserContent}=await import("/web/js/chat.js");
    const {fenced,textSections}=await import("/web/js/text_attachment.js");
    const parts=[];
    appendAttachment(chip,parts,[]);
    if(parts.join("")!==fenced("貼上文字.txt","abc".repeat(3300)))return "payload mismatch";
    const body="報告 [圖片#1] ~~~ <script>錯誤</script>\\n".repeat(120);
    const text="前言\\n"+"[圖片#1][圖片#2][圖片#3][圖片#4][圖片#5][圖片#6][圖片#7]"+fenced("貼上文字.txt",body)+"附註"+fenced("two.md","second")+"結尾";
    const image={mimeType:"image/png",data:document.createElement("canvas").toDataURL().split(",")[1]};
    const bubble=document.createElement("div");
    renderUserContent(bubble,{text,images:Array(7).fill(image)});
    const [a,b]=bubble.querySelectorAll("details");
    if(!a||!b||a.open||!b.open||bubble.querySelectorAll(".image-preview").length!==7 ||
       a.querySelector("img,script")||a.querySelector(".sent-text-body").textContent!==body ||
       !bubble.textContent.endsWith("結尾")||!bubble.textContent.includes("附註")||
       bubble.textContent.split("前言").length!==2||a.querySelector("summary").textContent.includes("圖片#"))return "mixed history";
    const partial="原文\\n[文字附件 demo.txt]\\n~~~\\n未完成";
    if([...textSections(partial)][0].text!==partial)return "partial lost";
    if([...textSections(fenced("文件","a\\nb").trim().replaceAll("\\n","\\r\\n"))][0].text!=="a\\r\\nb")return "CRLF";
    const {attachmentChip}=await import("/web/js/attachments.js");
    const large=await attachmentChip(new File(["abc".repeat(6000)],"貼上文字.txt"),
      {provider:"codex",id:"test"},()=>{},null,()=>{});
    if(!large.querySelector("strong")?.textContent.includes("傳路徑"))return "unexpected change in path mode";
    chip.before("before");chip.after("after");
    chip.querySelector(".paste-expand").click();
    if(ed.querySelector(".paste-card")||!ed.textContent.includes("before"+"abc".repeat(3300)+"after") ||
       getSelection().anchorOffset!==9900)return "inline editing";
    ed.replaceChildren();
    return "ok";
  })()`);
  if(mixed!=="ok") throw Error(mixed);
  console.log("PASS long paste, inline editing, seven images, two independent attachments, CRLF");
  console.log("PASS Strata inline only / long image slices / paste");
  if(process.env.AGY_TEST_VIDEO) {
    const {root}=await call("DOM.getDocument");
    const {nodeId}=await call("DOM.querySelector",{nodeId:root.nodeId,selector:"#fileInput"});
    await call("DOM.setFileInputFiles",{nodeId,files:[process.env.AGY_TEST_VIDEO]});
    await until("document.querySelector('.smart-file .attachment-label')");
    await run("document.querySelector('.smart-file .attachment-label').click();usePdf('frames','')");
    await until("!document.querySelector('.attachment-dialog')");
    if(!await run("document.querySelector('.smart-file').textContent.includes('影格秒數')")) throw Error("frame times");
    await run("document.querySelector('.smart-file .attachment-label').click();usePdf('changes','')");
    await until("!document.querySelector('.attachment-dialog')");
    if(!await run("document.querySelector('.smart-file').textContent.includes('變化優先') && document.querySelector('#visionSummary').innerText.includes('4 張')")) throw Error("adaptive sampling");
    await run("document.querySelector('.smart-file .inline-img-del').click()");
    console.log("PASS video seek / frame capture");
  }
}
