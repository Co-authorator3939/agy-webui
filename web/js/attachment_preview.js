// Decode locally. No server paths, external viewers, or network conversion services.
const MiB = 1024 * 1024;
const maxBatch = 8;

// Reference only. No provider options or billing figures are inferred from this.
export function visionBudget(images) {
  let total=0;
  for (const {width,height} of images) {
    const grid=Math.ceil(width/32)*Math.ceil(height/32);
    if(!grid || grid>30000) return null;
    total+=Math.ceil(grid*1.2);
  }
  return total;
}

export function pagesFor(value, total) {
  const pages = new Set();
  for (const piece of value.split(/[,，]/)) {
    const m = piece.trim().match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
    const a = Number(m?.[1]), b = Number(m?.[2] || a);
    if (!m || a < 1 || b < a || b > total) throw Error("請輸入有效頁碼，例如 1-3, 5");
    for (let i = a; i <= b; i++) {
      pages.add(i);
      if (pages.size > maxBatch) throw Error("一次最多選 8 頁，請分批附上。");
    }
  }
  return [...pages].sort((a,b) => a-b);
}

async function withPDF(file, work) {
  if (file.size > 64*MiB) throw Error("超過 64 MiB，請使用原檔路徑或先分割 PDF。");
  const pdf = await import("../vendor/pdfjs/pdf.min.js");
  pdf.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.js",import.meta.url).href;
  const job = pdf.getDocument({data:await file.arrayBuffer(), isEvalSupported:false,
    useWasm:false, maxImageSize:32000000, stopAtErrors:true, useSystemFonts:true});
  try { return await work(await job.promise); }
  catch (err) {
    if (err.name === "PasswordException") throw Error("PDF 已加密，請先解除密碼。");
    throw err;
  } finally { await job.destroy(); }
}

function encode(canvas, quality=.92) {
  const data = canvas.toDataURL("image/jpeg",quality).split(",")[1];
  if (!data) throw Error("無法產生圖片，請減少尺寸。");
  return {mimeType:"image/jpeg",data,width:canvas.width,height:canvas.height};
}

function addImage(list, image) {
  if (list.reduce((n,i)=>n+i.data.length,0)+image.data.length > 15*MiB)
    throw Error("圖檔過大，請減少頁數或分段傳送。");
  list.push(image);
}

// Only a single scan covering the page can safely determine the target resolution.
// Render the whole page even then. Never discard annotations, text, masks or overlays.
async function scanSize(page) {
  if (page.rotate) return;
  const {OPS}=await import("../vendor/pdfjs/pdf.min.js");
  const {fnArray,argsArray}=await page.getOperatorList();
  const ops=fnArray.filter(op=>op!==OPS.dependency);
  if (ops.length!==4 || ops[0]!==OPS.save || ops[1]!==OPS.transform ||
      ops[2]!==OPS.paintImageXObject || ops[3]!==OPS.restore) return;
  const [x,y,r,b]=page.view;
  const transform=argsArray[fnArray.indexOf(OPS.transform)];
  const expected=[r-x,0,0,b-y,x,y];
  if (!expected.every((v,i)=>Math.abs(transform[i]-v)<.01)) return;
  const [,width,height]=argsArray[fnArray.indexOf(OPS.paintImageXObject)];
  if(width>0 && height>0 && Math.abs(width*(b-y)/(height*(r-x))-1)<.002)
    return {width,height};
}

async function pageImage(page, edge) {
  const base = page.getViewport({scale:1});
  const scan=edge===2048 ? await scanSize(page) : null;
  const native=scan && Math.max(scan.width,scan.height)<=edge;
  const viewport = page.getViewport({scale:native ? 1 : edge/Math.max(base.width,base.height)});
  const canvas = document.createElement("canvas");
  canvas.width = native ? scan.width : Math.ceil(viewport.width);
  canvas.height = native ? scan.height : Math.ceil(viewport.height);
  const transform=native ? [scan.width/base.width,0,0,scan.height/base.height,0,0] : null;
  await page.render({canvasContext:canvas.getContext("2d"),viewport,transform}).promise;
  return encode(canvas);
}

export async function probePDF(file) {
  return withPDF(file, async doc => {
    const p = await doc.getPage(1);
    const text = (await p.getTextContent()).items.some(i=>i.str?.trim());
    return {pages:doc.numPages, sample:text?"首頁有文字層":"首頁未找到文字層", thumb:await pageImage(p,480)};
  });
}

export async function selectPDF(file, pages, mode) {
  return withPDF(file, async doc => {
    const images=[], chunks=[];
    for (const n of pages) {
      const p = await doc.getPage(n);
      if (mode === "pages") addImage(images, {...await pageImage(p,2048),page:n});
      else {
        const text = (await p.getTextContent()).items.map(i=>(i.str || "")+(i.hasEOL?"\n":" ")).join("").trim();
        if (!text) throw Error("第 "+n+" 頁沒有可擷取文字，請選「頁面圖片」。");
        chunks.push("第 "+n+" 頁\n"+text);
      }
      p.cleanup();
    }
    return {images,text:chunks.join("\n\n")};
  });
}

export function imageParts(w,h) {
  return Math.ceil(Math.max(w,h)/Math.min(2200, Math.min(w,h)*3.5));
}

export async function splitImage(file) {
  const bitmap=await createImageBitmap(file);
  try {
    const w=bitmap.width, h=bitmap.height, vertical=h>=w;
    const count=imageParts(w,h), long=Math.max(w,h), span=Math.ceil(long/count);
    if (count>12) throw Error("切片超過 12 張，請先裁切或改用工作區原檔。");
    const images=[];
    for (let i=0;i<count;i++) {
      const start=Math.max(0,i*span-40), end=Math.min(long,(i+1)*span+40);
      const sw=vertical?w:end-start, sh=vertical?end-start:h;
      const scale=Math.min(1,2048/Math.max(sw,sh));
      const canvas=document.createElement("canvas");
      canvas.width=Math.ceil(sw*scale); canvas.height=Math.ceil(sh*scale);
      const ctx=canvas.getContext("2d");
      ctx.fillStyle="#fff"; ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(bitmap,vertical?0:start,vertical?start:0,sw,sh,0,0,canvas.width,canvas.height);
      addImage(images,encode(canvas));
    }
    return {images};
  } finally { bitmap.close(); }
}

function waitFor(media,event) {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(fail,10000);
    function clean(){clearTimeout(timer);media.removeEventListener(event,ok);media.removeEventListener("error",fail);}
    function ok(){clean();resolve();}
    function fail(){clean();reject(Error("此瀏覽器無法解碼媒體，請改用原檔路徑。"));}
    media.addEventListener(event,ok);media.addEventListener("error",fail);
  });
}

// Retain temporal coverage. Within each interval prefer a changed frame over a duplicate.
async function sampleTimes(media,frames,adaptive) {
  const duration=media.duration, times=[];
  async function seek(time) {
    const ready=waitFor(media,"seeked");
    media.currentTime=time;
    await ready;
  }
  const sample=document.createElement("canvas");
  sample.width=48; sample.height=27;
  const ctx=sample.getContext("2d",{willReadFrequently:true});
  let previous;
  for(let i=0;i<frames;i++) {
    const midpoint=duration*(i+.5)/frames;
    let chosen=midpoint, best=0, pixels;
    if(adaptive) {
      for(const offset of (previous?[.5,.15,.85]:[.5])) {
        const time=duration*(i+offset)/frames;
        await seek(time);
        ctx.drawImage(media,0,0,48,27);
        const data=ctx.getImageData(0,0,48,27).data;
        let delta=0;
        if(previous) for(let j=0;j<data.length;j+=4)
          delta+=Math.abs(previous[j]-data[j])+Math.abs(previous[j+1]-data[j+1])+Math.abs(previous[j+2]-data[j+2]);
        if(!pixels || delta>best) {best=delta; chosen=time; pixels=data;}
      }
      previous=pixels;
    }
    times.push(chosen);
  }
  return times;
}

export async function inspectMedia(file,kind,frames=0,adaptive=false) {
  const media=document.createElement(kind), url=URL.createObjectURL(file);
  try {
    const ready=waitFor(media,"loadedmetadata");
    media.preload="metadata"; media.muted=true; media.src=url;
    await ready;
    const duration=media.duration;
    if (!Number.isFinite(duration) || !duration) throw Error("無法讀取時長");
    const info=Math.ceil(duration)+" 秒"+(media.videoWidth?" · "+media.videoWidth+" × "+media.videoHeight:"");
    if (!frames) return {info};
    const canvas=document.createElement("canvas"), images=[], seconds=[];
    const scale=Math.min(1,1280/Math.max(media.videoWidth,media.videoHeight));
    canvas.width=Math.round(media.videoWidth*scale); canvas.height=Math.round(media.videoHeight*scale);
    for(const time of await sampleTimes(media,frames,adaptive)) {
      const seek=waitFor(media,"seeked");
      media.currentTime=time;
      await seek;
      canvas.getContext("2d").drawImage(media,0,0,canvas.width,canvas.height);
      addImage(images,encode(canvas,.86)); seconds.push(media.currentTime.toFixed(2));
    }
    return {images,detail:(adaptive?"變化優先 · ":"")+"影格秒數 "+seconds.join("、")+"（不含音訊）"};
  } finally {media.removeAttribute("src");media.load();URL.revokeObjectURL(url);}
}
