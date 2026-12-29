/* Escape user content before formatting. Keep links, code and math opaque. */
import { escHtml } from "./api.js";
import { renderToString } from "../vendor/katex/katex.js";

function link(label,url) {
  const title=escHtml(label);
  if (url.startsWith("file:///")) {
    let path=url.slice(8).split("#")[0];
    try { path=decodeURIComponent(path); } catch {}
    const attr=escHtml(path.replace(/\//g,"\\"));
    return '<a href="#" class="file-link" data-file-path="'+attr+'" title="'+attr+'">'+title+'</a>';
  }
  return /^https?:\/\//i.test(url)
    ? '<a href="'+escHtml(url)+'" target="_blank" rel="noopener noreferrer">'+title+'</a>' : title;
}

function math(raw,tex,displayMode) {
  if (!tex.trim() || tex.length>8192) return escHtml(raw);
  try {
    const html=renderToString(tex.trim(),{displayMode,trust:false,strict:"ignore",
      throwOnError:true,maxSize:12,maxExpand:500});
    return displayMode ? '<div class="md-equation">'+html+'</div>' : html;
  } catch { return escHtml(raw); }
}

export function renderMarkdown(src) {
  const text=String(src || "").replace(/\r\n/g,"\n").replace(/[\u0001\u0002]/g,"");
  if (!text.trim()) return "";
  const blocks=[], spans=[];
  const block=html=>"\n\u0001BLK"+(blocks.push(html)-1)+"\u0002\n";
  const span=html=>"\u0001S"+(spans.push(html)-1)+"\u0002";
  const inlineFormat=raw=>escHtml(raw)
    .replace(/\*\*([^*\n]+)\*\*/g,"<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?]|$)/g,"$1<em>$2</em>")
    .replace(/\u0001S(\d+)\u0002/g,(_,i)=>spans[i]);
  // Match intact fences before inline syntax, including text-file attachments.
  const tokens=/^ *(\x60{3,}|~{3,})([^\n]*)\n([\s\S]*?)(?:^ *\1[ \t]*$|(?![\s\S]))|\x60([^\x60\n]+)\x60|\[([^\]\n]+)\]\(([^)\s]+)\)|\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$|\\\((.+?)\\\)|(?<![\\$])\$(?![\s$])([^\n$]+?)(?<!\s)\$(?![\d$])/gm;
  const placeholderText=text.replace(tokens,(raw,fence,lang,code,literal,label,url,display,dollars,inline,short)=>{
    if(fence) return block('<div class="md-code-wrap"><button type="button" class="md-copy-btn" data-copy-code="1">複製</button>'+
      '<pre><code data-lang="'+escHtml(lang.trim())+'">'+escHtml(code.replace(/\n$/,""))+'</code></pre></div>');
    if(literal!==undefined) return span("<code>"+escHtml(literal)+"</code>");
    if(label!==undefined) return span(link(label,url));
    if(display!==undefined || dollars!==undefined) return block(math(raw,display??dollars,true));
    return span(math(raw,inline??short,false));
  });

  const lines = placeholderText.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    const blkMatch = trimmed.match(/^\u0001BLK(\d+)\u0002$/);
    if (blkMatch) { out.push(blocks[Number(blkMatch[1])]); i++; continue; }

    if (/^[-*_]{3,}$/.test(trimmed)) { out.push("<hr />"); i++; continue; }

    const h = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (h) {
      const lvl = h[1].length;
      out.push(`<h${lvl}>${inlineFormat(h[2])}</h${lvl}>`);
      i++; continue;
    }

    if (trimmed.startsWith(">")) {
      const q = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        q.push(inlineFormat(lines[i].trim().replace(/^>\s?/, "")));
        i++;
      }
      out.push(`<blockquote>${q.join("<br>")}</blockquote>`);
      continue;
    }

    // Markdown table
    if (trimmed.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const splitRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      out.push(
        `<table><thead><tr>${headers.map((c) => `<th>${inlineFormat(c)}</th>`).join("")}</tr></thead>` +
        `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inlineFormat(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`<li>${inlineFormat(lines[i].trim().replace(/^[-*+]\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${inlineFormat(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph (coalesce contiguous lines)
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s+|[-*+]\s+|\d+\.\s+|>|[-*_]{3,}$|\u0001BLK\d+\u0002$)/.test(lines[i].trim())
    ) {
      para.push(inlineFormat(lines[i]));
      i++;
    }
    out.push(`<p>${para.join("<br>")}</p>`);
  }

  return out.join("");
}

export function wireMarkdownInteractions(container, onFileClick) {
  container.addEventListener("click", (e) => {
    const copyBtn = e.target.closest("[data-copy-code]");
    if (copyBtn) {
      const code = copyBtn.parentElement?.querySelector("code")?.textContent || "";
      navigator.clipboard?.writeText(code).catch(() => {});
      copyBtn.textContent = "已複製";
      setTimeout(() => { copyBtn.textContent = "複製"; }, 1200);
      return;
    }
    const fl = e.target.closest(".file-link");
    if (fl && onFileClick) {
      e.preventDefault();
      onFileClick(fl.dataset.filePath || "");
    }
  });
}
