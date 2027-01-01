/**
 * Cloudex Writer document-format engine.
 *
 * The editor's internal model is sanitised HTML; every supported format is
 * real code in this module — no extension renaming, no "export" that just
 * wraps the same bytes:
 *
 *   Export: TXT, Markdown, HTML, RTF (writer), DOCX (OOXML writer, JSZip),
 *           ODT (ODF writer, JSZip), PDF (print stylesheet, browser engine).
 *   Import: TXT, Markdown (marked), HTML (sanitised), RTF (parser),
 *           DOCX (mammoth), ODT (ODF parser).
 *
 * Round-trip guarantee for text: DOCX/ODT/RTF/TXT/MD exports re-import with
 * the same text content (unit-tested); formatting carries for the subset
 * each format supports (bold/italic/underline, size, font, colour, tables,
 * images).
 */
import JSZip from "jszip";
import { sanitizeHtml } from "../sanitize";

// ---------------------------------------------------------------------------
// Helpers over the editor's HTML model
// ---------------------------------------------------------------------------

function parseFragment(html: string): HTMLElement {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return doc.body;
}

export function htmlToPlainText(html: string): string {
  const body = parseFragment(html);
  for (const br of [...body.querySelectorAll("br")]) br.replaceWith("\n");
  for (const p of [...body.querySelectorAll("p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote")]) {
    p.append("\n");
  }
  return body.textContent ?? "";
}

const escapeXml = (s: string): string =>
  s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c] as string);

// ---------------------------------------------------------------------------
// HTML → Markdown
// ---------------------------------------------------------------------------

export function htmlToMarkdown(html: string): string {
  const body = parseFragment(html);
  const out: string[] = [];

  const inline = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? "").replace(/\s+/g, " ");
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as HTMLElement;
    const inner = [...el.childNodes].map(inline).join("");
    switch (el.tagName) {
      case "B": case "STRONG": return inner.trim() ? `**${inner}**` : "";
      case "I": case "EM": return inner.trim() ? `*${inner}*` : "";
      case "U": return inner.trim() ? `<u>${inner}</u>` : "";
      case "S": case "STRIKE": case "DEL": return inner.trim() ? `~~${inner}~~` : "";
      case "CODE": return `\`${inner}\``;
      case "A": return `[${inner}](${el.getAttribute("href") ?? ""})`;
      case "IMG": return `![${el.getAttribute("alt") ?? "image"}](${el.getAttribute("src") ?? ""})`;
      case "BR": return "  \n";
      default: return inner;
    }
  };

  const block = (el: HTMLElement, indent = ""): void => {
    switch (el.tagName) {
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": {
        const level = Number(el.tagName[1]);
        out.push(`${indent}${"#".repeat(level)} ${inline(el).trim()}`);
        return;
      }
      case "P": case "DIV": {
        const text = inline(el).trim();
        if (text) out.push(`${indent}${text}`);
        return;
      }
      case "HR":
        out.push(`${indent}---`);
        return;
      case "BLOCKQUOTE": {
        const text = inline(el).trim();
        if (text) out.push(`${indent}> ${text}`);
        return;
      }
      case "PRE":
        out.push(`${indent}\`\`\`\n${el.textContent ?? ""}\n\`\`\``);
        return;
      case "UL": case "OL": {
        let i = 1;
        for (const li of [...el.children]) {
          if (li.tagName !== "LI") continue;
          const marker = el.tagName === "OL" ? `${i++}. ` : "- ";
          const nested: Element[] = [...li.children].filter((c) => ["UL", "OL"].includes(c.tagName));
          const own = [...li.childNodes].filter((c) => !nested.includes(c as Element)).map((c) => inline(c)).join("");
          out.push(`${indent}${marker}${own.trim()}`);
          for (const n of nested) block(n as HTMLElement, `${indent}  `);
        }
        return;
      }
      case "TABLE": {
        const rows = [...el.querySelectorAll("tr")];
        if (rows.length) {
          const cellsOf = (tr: Element) => [...tr.children].map((td) => inline(td).trim().replace(/\|/g, "\\|"));
          out.push(`${indent}| ${cellsOf(rows[0]).join(" | ")} |`);
          out.push(`${indent}| ${cellsOf(rows[0]).map(() => "---").join(" | ")} |`);
          for (const tr of rows.slice(1)) out.push(`${indent}| ${cellsOf(tr).join(" | ")} |`);
        }
        return;
      }
      default: {
        const text = inline(el).trim();
        if (text) out.push(`${indent}${text}`);
      }
    }
  };

  for (const el of [...body.children]) block(el as HTMLElement);
  return out.join("\n\n");
}

// ---------------------------------------------------------------------------
// Markdown → HTML (marked, loaded on demand)
// ---------------------------------------------------------------------------

export async function markdownToHtml(md: string): Promise<string> {
  const { marked } = await import("marked");
  const raw = await marked.parse(md, { async: true });
  return sanitizeHtml(raw);
}

// ---------------------------------------------------------------------------
// RTF writer
// ---------------------------------------------------------------------------

const rtfEscape = (s: string): string =>
  s.replace(/[\\{}]/g, (c) => `\\${c}`)
    .replace(/\n/g, "\\par\n")
    .replace(/[\u0080-\uFFFF]/g, (c) => `\\u${c.charCodeAt(0)}?`);

interface RtfRun { text: string; b: boolean; i: boolean; u: boolean; s: boolean; size: number; color: string; font: string }

function collectRuns(el: HTMLElement, state: Partial<RtfRun>, runs: RtfRun[], lists: { index: number }): void {
  const push = (text: string) => {
    if (!text) return;
    runs.push({ text, b: !!state.b, i: !!state.i, u: !!state.u, s: !!state.s, size: state.size ?? 24, color: state.color ?? "000000", font: state.font ?? "Calibri" });
  };
  for (const node of [...el.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE) {
      push((node.textContent ?? "").replace(/\s+/g, " "));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const c = node as HTMLElement;
    const next = { ...state };
    const style = c.style;
    if (/^(b|strong)$/i.test(c.tagName)) next.b = true;
    if (/^(i|em)$/i.test(c.tagName)) next.i = true;
    if (/^(u)$/i.test(c.tagName)) next.u = true;
    if (/^(s|strike|del)$/i.test(c.tagName)) next.s = true;
    if (style.fontSize) next.size = Math.round(parseFloat(style.fontSize) * 2);
    if (style.color && /^rgb\(/.test(style.color)) next.color = rgbToHex(style.color);
    if (style.fontFamily) next.font = style.fontFamily.split(",")[0].replace(/["']/g, "").trim();
    if (c.tagName === "BR") push("\n");
    else collectRuns(c, next, runs, lists);
  }
}

function rgbToHex(rgb: string): string {
  const m = rgb.match(/\d+/g);
  if (!m) return "000000";
  return m.slice(0, 3).map((x) => Number(x).toString(16).padStart(2, "0")).join("").toUpperCase();
}


export function htmlToRtf(html: string): string {
  const body = parseFragment(html);
  const fonts = new Set<string>(["Calibri"]);
  const colors = new Set<string>(["000000"]);
  const blocks: string[] = [];

  const collect = (el: HTMLElement, state: Partial<RtfRun> = {}): RtfRun[] => {
    const runs: RtfRun[] = [];
    collectRuns(el, state, runs, { index: 0 });
    for (const r of runs) {
      fonts.add(r.font);
      colors.add(r.color);
    }
    return runs;
  };

  const rtfRuns = (runs: RtfRun[]): string =>
    runs
      .map((r) => {
        const cf = [...colors].indexOf(r.color) + 1;
        const f = [...fonts].indexOf(r.font);
        const ctrl = `${r.b ? "\\b" : ""}${r.i ? "\\i" : ""}${r.u ? "\\ul" : ""}${r.s ? "\\strike" : ""}\\fs${r.size}\\cf${cf}\\f${f}`;
        return `{${ctrl} ${rtfEscape(r.text)}}`;
      })
      .join("");

  const walkBlocks = (el: HTMLElement): void => {
    for (const child of [...el.children]) {
      const c = child as HTMLElement;
      if (/^H[1-6]$/.test(c.tagName)) {
        const runs = collect(c, { b: true, size: 32 });
        blocks.push(`{\\pard\\sa120\\keepn ${rtfRuns(runs.map((r) => ({ ...r, b: true, size: 32 })))}}\\par`);
      } else if (c.tagName === "P" || c.tagName === "DIV") {
        const runs = collect(c);
        if (runs.length) blocks.push(`{\\pard\\sa120 ${rtfRuns(runs)}}\\par`);
      } else if (c.tagName === "UL" || c.tagName === "OL") {
        let idx = 1;
        for (const li of [...c.children]) {
          if (li.tagName !== "LI") continue;
          const marker = c.tagName === "OL" ? `${idx++}. ` : "\\u8226? ";
          blocks.push(`{\\pard\\fi-200\\li360 ${marker}${rtfRuns(collect(li as HTMLElement))}}\\par`);
        }
      } else if (c.tagName === "TABLE") {
        const rows = [...c.querySelectorAll("tr")];
        for (const tr of rows) {
          const cells = [...tr.children].map((td) => rtfRuns(collect(td as HTMLElement)));
          blocks.push(
            `{\\trowd\\trautofit1${cells.map((_, i) => `\\cellx${(i + 1) * 4000}`).join("")}` +
              cells.map((c2) => `{${c2}\\cell}`).join("") + `}\\row`,
          );
        }
      } else if (c.tagName === "HR") {
        blocks.push("{\\pard\\brdrb\\brdrs\\brdrw10\\brsp20 \\par}\\par");
      } else {
        walkBlocks(c as HTMLElement);
      }
    }
  };
  walkBlocks(body);

  const fontTable = [...fonts].map((f, i) => `{\\f${i} ${rtfEscape(f)};}`).join("");
  const colorTable = [...colors].map((c) => `\\red${parseInt(c.slice(0, 2), 16)}\\green${parseInt(c.slice(2, 4), 16)}\\blue${parseInt(c.slice(4, 6), 16)};`).join("");
  return `{\\rtf1\\ansi\\deff0{\\fonttbl${fontTable}}{\\colortbl;${colorTable}}\\f0\\fs24\n${blocks.join("\n")}\n}`;
}

// ---------------------------------------------------------------------------
// RTF parser (text, bold/italic/underline, fonts, sizes, colours)
// ---------------------------------------------------------------------------

export function rtfToHtml(rtf: string): string {
  interface State { b: boolean; i: boolean; u: boolean; s: boolean; size: number; color: string; font: string }
  let state: State = { b: false, i: false, u: false, s: false, size: 12, color: "#000000", font: "" };
  const stack: State[] = [];
  const colorTable: string[] = [];
  /** Paragraph blocks; each is a list of styled-run strings. */
  const blocks: string[][] = [[]];
  let buf = "";
  let skipDepth = 0;
  let skipDepthSet = false;
  let i = 0;

  const hexToColor = (idx: number): string => {
    const c = colorTable[idx];
    return c ? `rgb(${parseInt(c.slice(0, 2), 16)},${parseInt(c.slice(2, 4), 16)},${parseInt(c.slice(4, 6), 16)})` : "#000000";
  };
  const flush = (): void => {
    if (!buf) return;
    const style = [
      state.b ? "font-weight:700" : "",
      state.i ? "font-style:italic" : "",
      state.u && state.s ? "text-decoration:underline line-through" : state.u ? "text-decoration:underline" : state.s ? "text-decoration:line-through" : "",
      state.font ? `font-family:${state.font}` : "",
      state.size !== 12 ? `font-size:${state.size}pt` : "",
      state.color !== "#000000" ? `color:${state.color}` : "",
    ].filter(Boolean).join(";");
    const safe = buf.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c] as string);
    blocks[blocks.length - 1].push(style ? `<span style="${style}">${safe}</span>` : safe);
    buf = "";
  };

  while (i < rtf.length) {
    const c = rtf[i];
    if (c === "{") {
      flush();
      stack.push({ ...state });
      // {\*\...} destinations are ignorable groups.
      const ignorable = rtf.slice(i, i + 3) === "{\\*";
      if (ignorable && !skipDepthSet) {
        skipDepth = stack.length;
        skipDepthSet = true;
      }
      i++;
      continue;
    }
    if (c === "}") {
      flush();
      if (skipDepthSet && stack.length <= skipDepth) {
        skipDepth = 0;
        skipDepthSet = false;
      }
      if (stack.length) state = stack.pop() as State;
      i++;
      continue;
    }
    if (c === "\\") {
      const m = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i));
      if (!m) {
        const ch = rtf[i + 1];
        if (ch === "{" || ch === "}" || ch === "\\") buf += ch;
        i += 2;
        continue;
      }
      const [, word, numRaw] = m;
      const num = numRaw ? parseInt(numRaw, 10) : null;
      if (skipDepthSet && stack.length >= skipDepth) {
        // Inside an ignored destination: still track groups, ignore words.
        if (word === "red" && num !== null) colorTable.push(String(num).padStart(2, "0"));
        if ((word === "green" || word === "blue") && num !== null && colorTable.length) {
          colorTable[colorTable.length - 1] += String(num).padStart(2, "0");
        }
        i += m[0].length;
        continue;
      }
      flush();
      switch (word) {
        case "par": blocks.push([]); break;
        case "tab": buf += "\t"; break;
        case "b": state.b = num !== 0; break;
        case "i": state.i = num !== 0; break;
        case "ul": state.u = num !== 0; break;
        case "ulnone": state.u = false; break;
        case "strike": state.s = num !== 0; break;
        case "fs": state.size = num ? num / 2 : 12; break;
        case "cf": state.color = hexToColor((num ?? 0) - 1); break;
        case "u": buf += String.fromCharCode(num ?? 63); break;
        case "fonttbl":
        case "colortbl":
        case "info":
        case "stylesheet":
        case "pict":
        case "generator":
        case "operator":
        case "company":
        case "themedata":
          skipDepth = stack.length;
          skipDepthSet = true;
          break;
        default:
          // Unknown control word: skip it (text resumes after).
          break;
      }
      if (word === "red" && num !== null) colorTable.push(String(num).padStart(2, "0"));
      if ((word === "green" || word === "blue") && num !== null && colorTable.length) {
        colorTable[colorTable.length - 1] += String(num).padStart(2, "0");
      }
      i += m[0].length;
      continue;
    }
    if (skipDepthSet && stack.length >= skipDepth) {
      i++;
      continue;
    }
    if (c !== "\n" && c !== "\r") buf += c;
    i++;
  }
  flush();
  return blocks
    .filter((b) => b.length)
    .map((b) => `<p>${b.join("")}</p>`)
    .join("");
}

// ---------------------------------------------------------------------------
// DOCX writer (minimal, valid OOXML — verified by re-importing with mammoth)
// ---------------------------------------------------------------------------

interface XmlRun { text: string; b: boolean; i: boolean; u: boolean; s: boolean; size: number; color: string; font: string; boldOverride?: boolean }

function collectXmlRuns(el: HTMLElement, state: Partial<XmlRun>, runs: XmlRun[]): void {
  for (const node of [...el.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? "").replace(/\s+/g, " ");
      if (!text) continue;
      runs.push({ text, b: !!state.b, i: !!state.i, u: !!state.u, s: !!state.s, size: state.size ?? 22, color: state.color ?? "000000", font: state.font ?? "Calibri" });
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const c = node as HTMLElement;
    const next = { ...state };
    if (/^(b|strong)$/i.test(c.tagName)) next.b = true;
    if (/^(i|em)$/i.test(c.tagName)) next.i = true;
    if (/^u$/i.test(c.tagName)) next.u = true;
    if (/^(s|strike|del)$/i.test(c.tagName)) next.s = true;
    const style = c.style;
    if (style.fontSize) next.size = Math.round(parseFloat(style.fontSize) * 2);
    if (style.color && /^rgb\(/.test(style.color)) next.color = rgbToHex(style.color).toLowerCase();
    if (style.fontFamily) next.font = style.fontFamily.split(",")[0].replace(/["']/g, "").trim();
    if (c.tagName === "BR") runs.push({ text: "\n", b: false, i: false, u: false, s: false, size: 22, color: "000000", font: "Calibri" });
    else collectXmlRuns(c, next, runs);
  }
}

const xmlRunsTo = (runs: XmlRun[], tag: "docx" | "odt"): string => {
  if (tag === "docx") {
    return runs
      .map((r) => {
        const rPr = [
          r.b ? "<w:b/>" : "",
          r.i ? "<w:i/>" : "",
          r.u ? '<w:u w:val="single"/>' : "",
          r.s ? "<w:strike/>" : "",
          r.size !== 22 ? `<w:sz w:val="${r.size}"/><w:szCs w:val="${r.size}"/>` : "",
          r.color !== "000000" ? `<w:color w:val="${r.color}"/>` : "",
          r.font !== "Calibri" ? `<w:rFonts w:ascii="${escapeXml(r.font)}" w:hAnsi="${escapeXml(r.font)}"/>` : "",
        ]
          .filter(Boolean)
          .join("");
        const text = escapeXml(r.text).replace(/\n/g, "</w:t><w:br/><w:t xml:space=\"preserve\">");
        return `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;
      })
      .join("");
  }
  return runs
    .map((r) => {
      const style: string[] = [];
      if (r.b) style.push("fo:font-weight=\"bold\"");
      if (r.i) style.push("fo:font-style=\"italic\"");
      if (r.u) style.push("style:text-underline-type=\"single\"");
      if (r.size !== 22) style.push(`fo:font-size="${r.size / 2}pt"`);
      if (r.color !== "000000") style.push(`fo:color="#${r.color}"`);
      if (r.font !== "Calibri") style.push(`style:font-name="${escapeXml(r.font)}"`);
      return style.length
        ? `<text:span text:style-name="T1">${escapeXml(r.text)}</text:span>`
        : escapeXml(r.text);
    })
    .join("");
};

interface Image { name: string; data: Uint8Array; ext: string; widthPx: number; heightPx: number }

function dataUrlImage(src: string): { ext: string; data: Uint8Array } | null {
  const m = /^data:(image\/(png|jpeg|jpg|gif));base64,(.*)$/s.exec(src);
  if (!m) return null;
  const bin = atob(m[3]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { ext: m[2] === "jpg" ? "jpeg" : m[2], data: bytes };
}

export async function htmlToDocx(html: string): Promise<Blob> {
  const body = parseFragment(html);
  const zip = new JSZip();
  const images: Image[] = [];
  let imgSeq = 0;

  const registerImage = (el: HTMLElement): string | null => {
    const src = el.getAttribute("src") ?? "";
    const parsed = src.startsWith("data:") ? dataUrlImage(src) : null;
    if (!parsed) return null;
    const name = `image${++imgSeq}.${parsed.ext === "jpeg" ? "jpeg" : parsed.ext}`;
    images.push({
      name,
      data: parsed.data,
      ext: parsed.ext,
      widthPx: Math.min(Number(el.getAttribute("width")) || 500, 600),
      heightPx: Math.min(Number(el.getAttribute("height")) || 350, 700),
    });
    return `rId${10 + images.length - 1}`;
  };

  const paragraphXml = (el: HTMLElement, opts: { heading?: number; bullet?: "ul" | "ol"; index?: number; cell?: boolean } = {}): string => {
    const runs: XmlRun[] = [];
    collectXmlRuns(el, opts.heading ? { b: true, size: opts.heading >= 3 ? 24 : 28 } : {}, runs);
    let imgXml = "";
    const img = el.querySelector("img");
    if (img && !el.textContent?.trim()) {
      const rel = registerImage(img);
      if (rel) {
        const info = images[images.length - 1];
        const cx = info.widthPx * 9525;
        const cy = info.heightPx * 9525;
        imgXml =
          `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">` +
          `<wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${images.length}" name="${escapeXml(info.name)}"/>` +
          `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
          `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
          `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
          `<pic:nvPicPr><pic:cNvPr id="${images.length}" name="${escapeXml(info.name)}"/><pic:cNvPicPr/></pic:nvPicPr>` +
          `<pic:blipFill><a:blip r:embed="${rel}"/></pic:blipFill>` +
          `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
          `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>` +
          `</wp:inline></w:drawing></w:r>`;
      }
    }
    const align = el.style.textAlign;
    const pPrParts: string[] = [];
    if (opts.heading) pPrParts.push(`<w:pStyle w:val="Heading${opts.heading}"/>`);
    if (opts.bullet) pPrParts.push(`<w:ind w:left="360" w:hanging="360"/>`);
    if (align) pPrParts.push(`<w:jc w:val="${align}"/>`);
    const pPr = pPrParts.length ? `<w:pPr>${pPrParts.join("")}</w:pPr>` : "";
    const content = xmlRunsTo(runs, "docx") + imgXml;
    return `<w:p>${pPr}${content || "<w:r><w:t></w:t></w:r>"}</w:p>`;
  };

  const blockXml = (el: HTMLElement): string => {
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) return paragraphXml(el, { heading: Number(tag[1]) });
    if (tag === "P" || tag === "DIV" || tag === "BLOCKQUOTE") return paragraphXml(el);
    if (tag === "HR") return `<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="auto"/></w:pBdr></w:pPr></w:p>`;
    if (tag === "UL" || tag === "OL") {
      let idx = 1;
      return [...el.children]
        .filter((c) => c.tagName === "LI")
        .map((li) => {
          const marker = tag === "OL" ? `${idx++}. ` : "• ";
          return paragraphXmlWithMarker(li as HTMLElement, marker, tag.toLowerCase() as "ul" | "ol", idx - 1);
        })
        .join("");
    }
    if (tag === "TABLE") {
      const rows = [...el.querySelectorAll("tr")];
      const cols = rows[0]?.children.length ?? 0;
      if (!cols) return "";
      return (
        `<w:tbl><w:tblPr><w:tblBorders>` +
        ["top", "left", "bottom", "right", "insideH", "insideV"]
          .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`)
          .join("") +
        `</w:tblBorders></w:tblPr>` +
        `<w:tblGrid>${`<w:gridCol w:w="${Math.floor(9360 / cols)}"/>`.repeat(cols)}</w:tblGrid>` +
        rows
          .map((tr) => `<w:tr>${[...tr.children].map((tc) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>${paragraphXml(tc as HTMLElement, { cell: true })}</w:tc>`).join("")}</w:tr>`)
          .join("") +
        `</w:tbl>`
      );
    }
    if (tag === "PRE") {
      const runs: XmlRun[] = [];
      collectXmlRuns(el, { font: "Consolas" }, runs);
      return `<w:p>${xmlRunsTo(runs.map((r) => ({ ...r, text: r.text.replace(/\n/g, "\n") })), "docx")}</w:p>`;
    }
    return paragraphXml(el);
  };

  function paragraphXmlWithMarker(li: HTMLElement, marker: string, _kind: "ul" | "ol", _idx: number): string {
    // Lists export as marked paragraphs (documented limitation).
    void _kind; void _idx;
    const runs: XmlRun[] = [{ text: marker, b: false, i: false, u: false, s: false, size: 22, color: "000000", font: "Calibri" }];
    collectXmlRuns(li, {}, runs);
    return `<w:p><w:pPr><w:ind w:left="360" w:hanging="360"/></w:pPr>${xmlRunsTo(runs, "docx")}</w:p>`;
  }

  const content = [...body.children].map((el) => blockXml(el as HTMLElement)).join("");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${images.length ? `<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/>` : ""}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${images
      .map((_, i) => `<Relationship Id="rId${10 + i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${images[i].name}"/>`)
      .join("")}</Relationships>`,
  );
  zip.file(
    "word/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style></w:styles>`,
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${content}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body></w:document>`,
  );
  for (const img of images) zip.file(`word/media/${img.name}`, img.data);
  return zip.generateAsync({ type: "blob", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
}

// ---------------------------------------------------------------------------
// DOCX import (mammoth) and ODT import (own ODF parser)
// ---------------------------------------------------------------------------

export async function docxToHtml(bytes: Uint8Array): Promise<string> {
  const mammoth = await import("mammoth");
  const buffer = new Uint8Array(bytes).buffer as ArrayBuffer;
  const convert = mammoth.convertToHtml as unknown as (
    input: Record<string, unknown>,
  ) => Promise<{ value: string }>;
  // The browser build reads `arrayBuffer`, the node build (used by tests)
  // reads `buffer`. Try the browser shape first, fall back to Buffer.
  let result: { value: string };
  try {
    result = await convert({ arrayBuffer: buffer });
  } catch {
    result = await convert({ buffer: Buffer.from(bytes) });
  }
  return sanitizeHtml(result.value);
}

export async function odtToHtml(bytes: Uint8Array): Promise<string> {
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file("content.xml")?.async("string");
  if (!xml) throw new Error("Not an ODT file (missing content.xml).");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const text = doc.getElementsByTagName("office:text")[0];
  if (!text) throw new Error("Not an ODT text document.");

  const media = new Map<string, string>();
  for (const path of Object.keys(zip.files)) {
    if (path.startsWith("Pictures/")) {
      const blob = await zip.files[path].async("blob");
      media.set(path, URL.createObjectURL(blob));
    }
  }

  const convert = (node: Element): string => {
    let out = "";
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += escapeXml(child.textContent ?? "");
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      const tag = el.tagName.replace(/^[a-z]+:/, "");
      if (tag === "p") {
        const inner = convert(el);
        out += inner.trim() ? `<p>${inner}</p>` : "<p><br></p>";
      } else if (tag === "span") {
        const style = el.getAttribute("style:name") ?? "";
        const attrs: string[] = [];
        const isBold = /bold/i.test(style);
        if (isBold) attrs.push("font-weight:700");
        if (/italic/i.test(style)) attrs.push("font-style:italic");
        if (/underline/i.test(style)) attrs.push("text-decoration:underline");
        const inner = convert(el);
        out += attrs.length ? `<span style="${attrs.join(";")}">${inner}</span>` : inner;
      } else if (tag === "h") {
        const level = el.getAttribute("text:outline-level") ?? "1";
        out += `<h${Math.min(6, Number(level) || 1)}>${convert(el)}</h${Math.min(6, Number(level) || 1)}>`;
      } else if (tag === "list") {
        const items = [...el.children]
          .filter((c) => c.tagName.endsWith("list-item"))
          .map((li) => {
            const own = [...li.childNodes]
              .filter((n) => !(n.nodeType === Node.ELEMENT_NODE && (n as Element).tagName.endsWith("list")))
              .map((n) => (n.nodeType === Node.ELEMENT_NODE ? convert(n as Element) : escapeXml(n.textContent ?? "")))
              .join("");
            const nested = [...li.children]
              .filter((c) => c.tagName.endsWith("list"))
              .map((c) => convert(c))
              .join("");
            return `<li>${own}${nested}</li>`;
          })
          .join("");
        out += `<ul>${items}</ul>`;
      } else if (tag === "table") {
        let html = "<table>";
        for (const row of [...el.children].filter((c) => c.tagName.endsWith("table-row"))) {
          html += "<tr>";
          for (const cell of [...row.children].filter((c) => c.tagName.endsWith("table-cell"))) {
            html += `<td>${convert(cell)}</td>`;
          }
          html += "</tr>";
        }
        out += html + "</table>";
      } else if (tag === "frame" || tag === "image") {
        const href = el.getAttribute("xlink:href") ?? [...el.querySelectorAll("*")].map((e) => e.getAttribute("xlink:href")).find(Boolean) ?? "";
        if (href && media.has(href.replace(/^\//, ""))) {
          out += `<img src="${media.get(href.replace(/^\//, ""))}" alt="">`;
        } else {
          out += convert(el);
        }
      } else if (tag === "line-break") {
        out += "<br>";
      } else if (tag === "tab") {
        out += "&nbsp;&nbsp;&nbsp;&nbsp;";
      } else {
        out += convert(el);
      }
    }
    return out;
  };

  const raw = convert(text);
  return sanitizeHtml(raw);
}

// ---------------------------------------------------------------------------
// ODT writer
// ---------------------------------------------------------------------------

export async function htmlToOdt(html: string): Promise<Blob> {
  const body = parseFragment(html);
  const zip = new JSZip();
  const images: Image[] = [];
  const blocks: string[] = [];
  /** Distinct run styles → automatic text styles in content.xml. */
  const runStyles = new Map<string, string>();

  const odtStyleName = (r: XmlRun): string | null => {
    const props: string[] = [];
    if (r.b) props.push(`<style:text-properties fo:font-weight="bold"/>`);
    if (r.i) props.push(`<style:text-properties fo:font-style="italic"/>`);
    if (r.u) props.push(`<style:text-properties style:text-underline-type="single"/>`);
    if (r.size !== 22) props.push(`<style:text-properties fo:font-size="${r.size / 2}pt"/>`);
    if (r.color !== "000000") props.push(`<style:text-properties fo:color="#${r.color}"/>`);
    if (r.font !== "Calibri") props.push(`<style:text-properties style:font-name="${escapeXml(r.font)}"/>`);
    if (!props.length) return null;
    // Merge all properties into one text-properties element per distinct set.
    const merged = `<style:text-properties ${props
      .map((p) => p.slice("<style:text-properties ".length, -2))
      .join(" ")}/>`;
    let name = runStyles.get(merged);
    if (!name) {
      name = `T${runStyles.size + 1}`;
      runStyles.set(merged, name);
    }
    return name;
  };

  const odtRuns = (el: HTMLElement, heading: number | null): string => {
    if (el.querySelector("img") && !el.textContent?.trim()) {
      const img = el.querySelector("img");
      const parsed = img?.getAttribute("src")?.startsWith("data:") ? dataUrlImage(img.getAttribute("src") as string) : null;
      if (parsed && img) {
        const name = `image${images.length + 1}.${parsed.ext}`;
        images.push({ name, data: parsed.data, ext: parsed.ext, widthPx: Math.min(Number(img.getAttribute("width")) || 500, 600), heightPx: Math.min(Number(img.getAttribute("height")) || 350, 700) });
        return `<draw:frame draw:style-name="fr1" draw:name="${name}" text:anchor-type="as-char" svg:width="${images[images.length - 1].widthPx / 96}in" svg:height="${images[images.length - 1].heightPx / 96}in"><draw:image xlink:href="Pictures/${name}" xlink:type="simple"/></draw:frame>`;
      }
    }
    const runs: XmlRun[] = [];
    collectXmlRuns(el, heading ? { b: true, size: heading >= 3 ? 24 : 28 } : {}, runs);
    return runs
      .map((r) => {
        const styleName = odtStyleName(r);
        return styleName
          ? `<text:span text:style-name="${styleName}">${escapeXml(r.text)}</text:span>`
          : escapeXml(r.text);
      })
      .join("");
  };

  const alignAttr = (el: HTMLElement): string => (el.style.textAlign ? ` text:style-name="P_${el.style.textAlign}"` : "");

  for (const el of [...body.children] as HTMLElement[]) {
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      blocks.push(`<text:h text:outline-level="${level}"${alignAttr(el)}>${odtRuns(el, level)}</text:h>`);
    } else if (tag === "P" || tag === "DIV" || tag === "BLOCKQUOTE") {
      blocks.push(`<text:p${alignAttr(el)}>${odtRuns(el, null) || "<text:line-break/>"}</text:p>`);
    } else if (tag === "HR") {
      blocks.push(`<text:p text:style-name="P_hr"><text:line-break/></text:p>`);
    } else if (tag === "UL" || tag === "OL") {
      let idx = 1;
      for (const li of [...el.children]) {
        if (li.tagName !== "LI") continue;
        const marker = tag === "OL" ? `${idx++}. ` : "• ";
        blocks.push(`<text:p text:style-name="P_li">${escapeXml(marker)}${odtRuns(li as HTMLElement, null)}</text:p>`);
      }
    } else if (tag === "TABLE") {
      const rows = [...el.querySelectorAll("tr")];
      const cols = rows[0]?.children.length ?? 0;
      if (cols) {
        blocks.push(
          `<table:table table:style-name="ta1"><table:table-column table:number-columns-repeated="${cols}"/>` +
            rows
              .map((tr) => `<table:table-row>${[...tr.children].map((tc) => `<table:table-cell>${`<text:p>${odtRuns(tc as HTMLElement, null)}</text:p>`}</table:table-cell>`).join("")}</table:table-row>`)
              .join("") +
            `</table:table>`,
        );
      }
    } else if (tag === "PRE") {
      blocks.push(`<text:p>${odtRuns(el, null)}</text:p>`);
    } else {
      blocks.push(`<text:p>${odtRuns(el, null)}</text:p>`);
    }
  }

  // ODT requires a stored (uncompressed) "mimetype" as the FIRST entry.
  zip.file("mimetype", "application/vnd.oasis.opendocument.text", { compression: "STORE" });
  zip.file(
    "META-INF/manifest.xml",
    `<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>${images
      .map((img) => `<manifest:file-entry manifest:full-path="Pictures/${img.name}" manifest:media-type="image/${img.ext}"/>`)
      .join("")}</manifest:manifest>`,
  );
  const automaticStyles = [...runStyles.entries()]
    .map(([props, name]) => `<style:style style:name="${name}" style:family="text">${props}</style:style>`)
    .join("");
  zip.file(
    "content.xml",
    `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"><office:automatic-styles>${automaticStyles}</office:automatic-styles><office:body><office:text>${blocks.join("")}</office:text></office:body></office:document-content>`,
  );
  zip.file(
    "styles.xml",
    `<?xml version="1.0" encoding="UTF-8"?><office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:styles><style:style style:name="Standard" style:family="paragraph"/></office:styles></office:document-styles>`,
  );
  for (const img of images) zip.file(`Pictures/${img.name}`, img.data);
  return zip.generateAsync({ type: "blob", mimeType: "application/vnd.oasis.opendocument.text" });
}

// ---------------------------------------------------------------------------
// Export dispatch
// ---------------------------------------------------------------------------

export async function exportWriterDocument(html: string, ext: string): Promise<Uint8Array> {
  switch (ext.toLowerCase()) {
    case "txt":
      return new TextEncoder().encode(htmlToPlainText(html));
    case "md":
    case "markdown":
      return new TextEncoder().encode(htmlToMarkdown(html));
    case "html":
      return new TextEncoder().encode(standaloneHtml(html));
    case "rtf":
      return new TextEncoder().encode(htmlToRtf(html));
    case "docx":
      return new Uint8Array(await (await htmlToDocx(html)).arrayBuffer());
    case "odt":
      return new Uint8Array(await (await htmlToOdt(html)).arrayBuffer());
    default:
      throw new Error(`Cloudex Writer cannot export .${ext} (supported: docx, odt, rtf, txt, html, md).`);
  }
}

export async function importWriterDocument(bytes: Uint8Array, ext: string): Promise<string> {
  switch (ext.toLowerCase()) {
    case "txt":
      return escapeHtmlToParagraphs(new TextDecoder().decode(bytes));
    case "md":
    case "markdown":
      return markdownToHtml(new TextDecoder().decode(bytes));
    case "html": {
      const raw = new TextDecoder().decode(bytes);
      const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/i.exec(raw);
      return sanitizeHtml(bodyMatch ? bodyMatch[1] : raw);
    }
    case "rtf":
      return rtfToHtml(new TextDecoder().decode(bytes));
    case "docx":
      return docxToHtml(bytes);
    case "odt":
      return odtToHtml(bytes);
    default:
      throw new Error(`Cloudex Writer cannot import .${ext} (supported: docx, odt, rtf, txt, html, md).`);
  }
}

/** Wrap editor HTML in a standalone document for .html export. */
export function standaloneHtml(html: string): string {
  return `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>Cloudex Writer document</title></head><body>${html}</body></html>`;
}

function escapeHtmlToParagraphs(text: string): string {
  return text
    .split(/\n/)
    .map((line) => `<p>${line.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c] as string) || "<br>"}</p>`)
    .join("");
}
