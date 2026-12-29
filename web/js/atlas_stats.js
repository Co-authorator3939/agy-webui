// All timestamps are epoch seconds. Civil periods always use Asia/Taipei.
const DAY=86400;
export const names={gemini:"Gemini Models",claude:"Claude & GPT",codex:"Codex",strata:"Strata 本機",other:"其他 AGY"};
export const iso=t=>new Date((t+28800)*1000).toISOString().slice(0,16).replace("T"," ");
export const day=t=>Math.floor((t+28800)/DAY)*DAY-28800;
export const weekday=t=>(Math.floor((t+28800)/DAY)+3)%7;
export const group=(rows,key)=>{
  const m=new Map();
  for(const r of rows){
    const k=key(r);
    if(!m.has(k))m.set(k,[]);
    m.get(k).push(r);
  }
  return m;
};
export const sum=(rows,k)=>rows.reduce((a,r)=>a+(r[k]||0),0);
export const quant=(sorted,f)=>sorted[Math.ceil(sorted.length*f)-1];
export function stats(rows){
  let input=0,output=0,cached=0,base=0,measured=0,reason=0,known=0,outputs=0;
  const speeds=[],first=[];
  for(const r of rows){
    if(r.i!=null){input+=r.i;measured++;}
    if(r.o!=null){output+=r.o;outputs++;}
    if(r.c!=null && r.i!=null && r.c<=r.i){base+=r.i;cached+=r.c;known++;}
    if(r.reason!=null)reason+=r.reason;
    if(r.speed>0)speeds.push(r.speed);
    if(r.latency>0)first.push(r.latency);
  }
  speeds.sort((a,b)=>a-b);first.sort((a,b)=>a-b);
  return {input,output,cached,known,outputs,reason,base,fresh:base-cached,total:input+output,measured,n:rows.length,
    hit:base?100*cached/base:null,p75:quant(speeds,.75),p90:quant(speeds,.9),samples:speeds.length,first:quant(first,.5)};
}
export function indexData(data){
  const steps=[],tools=[],flags=[];
  for(const s of data.sessions){
    const engine=s.key.split(":")[0];
    const meta=(model)=> {
      model=model||"未標示";
      const pool=engine!=="agy"?engine:/claude|gpt/i.test(model)?"claude":/gemini|neon|hydrogen|carbon/i.test(model)?"gemini":"other";
      return {s,model,engine,pool,id:engine+"|"+model};
    };
    let j=0;
    for(const [t,model,i,c,o,reason,speed,latency] of s.steps)steps.push({t,...meta(model),i,c,o,reason,speed,latency});
    for(const [t,model,name,ok] of s.tools)tools.push({t,...meta(model),name,ok});
    for(const [t,model,kind] of s.flags){
      while(j<s.steps.length && s.steps[j][0]<t)j++;
      flags.push({t,...meta(kind==="turn"?s.steps[j]?.[1]||model:model),kind});
    }
  }
  for(const list of [steps,tools,flags])list.sort((a,b)=>a.t-b.t);
  const snapshots=group(data.snapshots,r=>r[1]);
  const models=group(steps,r=>r.id);
  const pools=group(steps,r=>r.pool);
  return {...data,steps,tools,flags,snapshots,models,pools};
}
export function cyclesFor(data,pool){
  const rows=pool==="gemini"?data.cycles.map(([t,title,spent,kind])=>({t,title,spent,kind})):[];
  let prev=0;
  for(const [at,,, ,reset] of data.snapshots.get(pool)||[]){
    if(!reset || reset<=at || reset===prev)continue;
    const t=reset-7*DAY;
    if(t<=at+180 && t>0 && (!rows.length|| t>rows.at(-1).t+1800) && (!prev || Math.abs(reset-prev)>1800)){
      rows.push({t,title:iso(t).slice(5,10)+" 週期",kind:"estimated"});
    }
    prev=reset;
  }
  return rows;
}
export function periods(steps,mode,cycles,now){
  const key=t=>mode==="day"?day(t):mode==="week"?day(t)-weekday(t)*DAY:
    (cycles.findLast(c=>c.t<=t)?.t||0);
  const groups=group(steps,r=>key(r.t));
  if(mode==="reset")for(const c of cycles)if(c.t<=now && !groups.has(c.t))groups.set(c.t,[]);
  return [...groups.keys()].sort((a,b)=>b-a).map(t=>{
    const c=mode==="reset" && cycles.find(c=>c.t===t);
    const end=mode==="reset"?(cycles.find(x=>x.t>t)?.t||now):t+(mode==="week"?7:1)*DAY;
    return {t,end,title:c?.title||(mode==="reset"?"首次紀錄前":iso(t).slice(0,10)),c,rows:groups.get(t)};
  });
}

// Attribute a balance change only when a single model was observed throughout the interval.
// Exclude resets, increases, long gaps and intervals too small for the counter resolution.
export function samples(data,short){
  const out=new Map(),trace=[];
  for(const [pool,snaps] of data.snapshots){
    const calls=data.pools.get(pool)||[],k=short?3:2;
    let anchor=null,prev=null,at=0;
    for(const s of snaps){
      if(!Number.isFinite(s[k]))continue;
      if(!anchor || s[k+2]!==anchor[k+2] || s[k]>prev[k] || s[0]-prev[0]>(short?3600:21600)){
        anchor=prev=s;continue;
      }
      prev=s;
      const cost=anchor[k]-s[k];
      if(cost<(short?3:1))continue;
      const start=anchor[0];anchor=s;
      while(at<calls.length && calls[at].t<=start)at++;
      const begin=at;
      while(at<calls.length && calls[at].t<=s[0])at++;
      const chunk=calls.slice(begin,at), ids=new Set(chunk.map(r=>r.id));
      if(!chunk.length)continue;
      const a=stats(chunk),id=chunk[0].id;
      const usable=ids.size===1 && a.measured===a.n && a.outputs===a.n && a.total>0;
      trace.push({pool,start,end:s[0],cost,total:a.total,n:chunk.length,model:usable?chunk[0].model:"混合或不完整"});
      if(!usable)continue;
      const p=out.get(id)||{cost:0,total:0,n:0,windows:0};
      p.cost+=cost;p.total+=a.total;p.n+=chunk.length;p.windows++;out.set(id,p);
    }
  }
  for(const p of out.values())p.value=p.total/p.cost;
  return {out,trace:trace.sort((a,b)=>b.end-a.end)};
}
