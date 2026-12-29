import {apiPost} from "./api.js";

export function openPhone(){
  const d=document.createElement("dialog");
  d.style.cssText="box-sizing:border-box;background:#141e2e;color:#edf6ff;border:1px solid #3c5470;border-radius:14px;width:min(480px,94vw);padding:22px;line-height:1.6";
  d.innerHTML=`<button class="btn sm" style="float:right">關閉</button>
    <strong>📱 手機配對</strong>
    <p>僅在信任的私人 Wi-Fi 使用，請用 Safari 或 Chrome 開啟。手機能讀取所有對話、傳圖和派工，任務沿用對話現有權限，包含已放行的操作。權限變更與工具核准限電腦端。</p>
    <select class="input" aria-label="電腦區網位址"></select>
    <button class="btn primary">開啟入口並產生 QR Code</button>
    <p role="status"></p><div></div>
    <button class="btn">更新連線狀態</button> <button class="btn">撤銷並關閉入口</button>
    <p>配對限一台，有效 8 小時。新手機配對成功會取代舊手機。重啟服務即失效。撤銷不會取消已送出的任務。</p>`;
  const [close,pair,check,stop]=d.querySelectorAll("button");
  const ip=d.querySelector("select"), status=d.querySelector("[role=status]"), code=d.querySelector("div");
  document.body.append(d); d.showModal();
  let timer;
  d.onclose=()=>{clearInterval(timer);d.remove();};
  close.onclick=()=>d.close();
  async function run(action){
    const selected=ip.value;
    pair.disabled=check.disabled=stop.disabled=true;
    try{
      const r=await apiPost("/api/mobile",{action,ip:selected,confirm:action==="pair"});
      ip.replaceChildren(...r.addresses.map(a=>new Option(a,a,false,a===selected)));
      ip.disabled=!!r.host;
      status.textContent=r.host?r.host+" · "+(r.peer?"已配對 "+r.peer:"尚未配對"):"入口已關閉 · 按上方按鈕顯示配對碼";
      pair.textContent=r.host?"重新產生 QR Code":"開啟入口並產生 QR Code";
      if(r.peer && !r.pending && action==="status"){clearInterval(timer);code.replaceChildren();}
      if(action==="stop"){clearInterval(timer);code.replaceChildren();}
      if(r.qr && d.open){
        const img=new Image(), info=document.createElement("p"), ttl=document.createElement("strong");
        img.src=r.qr; img.alt="一次性配對碼";img.style.cssText="display:block;margin:auto;width:224px;max-width:100%";
        info.style.cssText="overflow-wrap:anywhere;font-size:12px";
        info.textContent="首次連線使用自簽憑證。請核對 SHA-256 指紋，無法核對時請勿繼續。 "+r.fingerprint;
        code.replaceChildren(img,ttl,info);
        const end=Date.now()+120000;
        clearInterval(timer);
        const tick=()=>{
          const secs=Math.ceil((end-Date.now())/1000);
          ttl.textContent="請用手機相機掃描 · "+secs+" 秒";
          if(secs>0 && secs%3===0 && !check.disabled && d.open)run("status");
          if(secs<=0){clearInterval(timer);code.textContent="配對碼已過期";}
        };
        tick();timer=setInterval(tick,1000);
      }
    }catch(e){status.textContent=e.message;}
    finally{pair.disabled=!ip.value;check.disabled=stop.disabled=false;}
  }
  pair.onclick=()=>{if(confirm("允許掃碼者讀取所有對話並使用現有對話權限派工？"))run("pair");};
  check.onclick=()=>run("status");stop.onclick=()=>run("stop");run("status");
}
