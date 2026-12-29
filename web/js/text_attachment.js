// Explicit text formats only. Unknown binary files are never decoded as messages.
export const formats = /\.(txt|md|markdown|log|csv|tsv|jsonl?|ya?ml|toml|xml|ini|html?|css|[cm]?js|jsx|tsx?|py|rs|go|java|cpp|[ch]|cs|sql|ps1|sh|diff|patch|vue|svelte|mdx|kt|swift|lua|php|rb|dart|scss|gradle|bat|cmd|r|tex|rst|ndjson|cfg|conf|srt|vtt|lrc|hpp|cc|cxx)$/i;

export async function readText(file) {
  const partial=file.size>2*1024*1024;
  let text;
  try {
    text=new TextDecoder("utf-8",{fatal:true}).decode(await file.slice(0,2*1024*1024).arrayBuffer(),{stream:partial});
  } catch { throw Error("無法讀取附件，請確認檔案為 UTF-8 文字。"); }
  if (!text.trim() || /[\x00-\x08\x0E-\x1F]/.test(text)) throw Error("附件是空白或二進位內容。");
  const lines=1+(text.match(/\n/g)||[]).length;
  const tokens=Math.ceil((text.length+2*(text.match(/[^\x00-\x7F]/g)||[]).length)/4);
  const plus=partial?"+":"";
  return {text,lines,info:lines.toLocaleString()+plus+" 行 · 粗估 "+tokens.toLocaleString()+plus+" tokens"};
}

export function fenced(name,text) {
  let longest=2;
  for(const m of text.matchAll(/~+/g)) longest=Math.max(longest,m[0].length);
  const fence="~".repeat(longest+1);
  return "\n\n[文字附件 "+name+"]\n"+fence+"\n"+text+"\n"+fence+"\n\n";
}

// Only unwrap complete records emitted by fenced(). The body can itself contain
// shorter fences and literal image placeholders. Keep incomplete records visible.
export function* textSections(text) {
  const header=/^\[文字附件 ([^\r\n\]]{1,256})\]\r?\n(~{3,})\r?\n/gm;
  let pos=0, match;
  while ((match=header.exec(text))) {
    const start=header.lastIndex;
    const end=text.indexOf("\n"+match[2],start);
    if(end<0) break;
    const after=end+1+match[2].length;
    if(after<text.length && !/^\r?\n/.test(text.slice(after,after+2))) continue;
    if(match.index>pos) yield {text:text.slice(pos,match.index)};
    const bodyEnd=text[end-1]==="\r"?end-1:end;
    yield {name:match[1],text:text.slice(start,bodyEnd),raw:text.slice(match.index,after)};
    pos=header.lastIndex=after;
  }
  if(pos<text.length) yield {text:text.slice(pos)};
}

export function textStats(text) {
  let chars=0;
  for(const ch of text) chars++;
  const lines=1+(text.match(/\r\n?|\n/g)||[]).length;
  const count=chars>=1000?(chars/1000).toFixed(1)+"K":String(chars);
  return count+" 字 · "+lines.toLocaleString()+" 行";
}
