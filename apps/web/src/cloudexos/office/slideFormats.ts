/**
 * Cloudex Slides model and format converters.
 *
 * Real writers/parsers: PPTX (PptxGenJS export + own OOXML parser import),
 * ODP (own minimal ODF writer/parser via JSZip), PNG/JPEG (canvas renderer).
 * PDF export goes through the browser print engine.
 */
import JSZip from "jszip";

// ---- Model -----------------------------------------------------------------

export interface SlideText {
  id: number;
  kind: "text";
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  fontSize: number;
  bold: boolean;
  color: string;
  align: "left" | "center" | "right";
  /** Title placeholder styling (used by PPTX export styles). */
  role?: "title" | "body";
}
export interface SlideImage {
  id: number;
  kind: "image";
  x: number;
  y: number;
  w: number;
  h: number;
  src: string; // data URL
  name: string;
}
export interface SlideShape {
  id: number;
  kind: "shape";
  shape: "rect" | "ellipse";
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
}
export interface SlideTable {
  id: number;
  kind: "table";
  x: number;
  y: number;
  /** Layout box (optional; the renderer falls back to fixed cell sizes). */
  w?: number;
  h?: number;
  rows: string[][];
}
export type SlideElement = SlideText | SlideImage | SlideShape | SlideTable;

export interface Slide {
  id: number;
  bg: string;
  elements: SlideElement[];
}

export interface SlideTheme {
  name: string;
  bg: string;
  fg: string;
  accent: string;
}

export interface Presentation {
  theme: SlideTheme;
  slides: Slide[];
}

export const SLIDE_W = 960;
export const SLIDE_H = 540;

export const THEMES: SlideTheme[] = [
  { name: "Cloudex Light", bg: "#f7f9fc", fg: "#1a2733", accent: "#2b6cb0" },
  { name: "Midnight", bg: "#101623", fg: "#e8edf5", accent: "#63b3ed" },
  { name: "Paper", bg: "#faf6ef", fg: "#33302a", accent: "#b07d2b" },
  { name: "Meadow", bg: "#f0f7ef", fg: "#1f3320", accent: "rgb(107, 161, 79)" },
  { name: "Focus", bg: "#141414", fg: "#f2f2f2", accent: "#e05252" },
];

export function newPresentation(): Presentation {
  return {
    theme: THEMES[0],
    slides: [
      {
        id: 1,
        bg: "",
        elements: [
          { id: 1, kind: "text", x: 80, y: 180, w: 800, h: 80, text: "Click to edit title", fontSize: 40, bold: true, color: "", align: "center", role: "title" },
          { id: 2, kind: "text", x: 160, y: 300, w: 640, h: 60, text: "Cloudex Slides", fontSize: 20, bold: false, color: "", align: "center", role: "body" },
        ],
      },
    ],
  };
}

export function slideBackground(slide: Slide, theme: SlideTheme): string {
  return slide.bg || theme.bg;
}
export function slideForeground(slide: Slide, theme: SlideTheme): string {
  // Choose readable text colour when the slide overrides the background.
  if (!slide.bg) return theme.fg;
  const m = /^#?([0-9a-f]{6})$/i.exec(slide.bg);
  if (!m) return theme.fg;
  const n = parseInt(m[1], 16);
  const lum = (n >> 16) * 0.3 + ((n >> 8) & 255) * 0.6 + (n & 255) * 0.1;
  return lum > 140 ? "#1a2733" : "#f2f6fb";
}

// ---- PPTX export (PptxGenJS, lazy) -----------------------------------------

const PX_PER_IN = 96;
const px = (v: number): number => Math.round((v / PX_PER_IN) * 100) / 100;

export async function presentationToPptx(pres: Presentation): Promise<Uint8Array> {
  const PptxGenJS = (await import("pptxgenjs")).default;
  const pptx = new PptxGenJS();
  pptx.defineLayout({ name: "CLOUDEX", width: px(SLIDE_W), height: px(SLIDE_H) });
  pptx.layout = "CLOUDEX";
  pptx.title = "Cloudex Slides presentation";
  for (const slide of pres.slides) {
    const s = pptx.addSlide();
    s.background = { color: slideBackground(slide, pres.theme).replace("#", "") };
    for (const el of slide.elements) {
      if (el.kind === "text") {
        s.addText(el.text, {
          x: px(el.x),
          y: px(el.y),
          w: px(el.w),
          h: px(el.h),
          fontSize: Math.round(el.fontSize * 0.75),
          bold: el.bold,
          color: (el.color || slideForeground(slide, pres.theme)).replace("#", ""),
          align: el.align,
          valign: "top",
        });
      } else if (el.kind === "image" && el.src.startsWith("data:")) {
        s.addImage({ data: el.src, x: px(el.x), y: px(el.y), w: px(el.w), h: px(el.h) });
      } else if (el.kind === "shape") {
        s.addShape(el.shape === "rect" ? pptx.ShapeType.rect : pptx.ShapeType.ellipse, {
          x: px(el.x),
          y: px(el.y),
          w: px(el.w),
          h: px(el.h),
          fill: { color: el.fill.replace("#", "") },
        });
      } else if (el.kind === "table") {
        s.addTable(
          el.rows.map((row) => row.map((cell) => ({ text: cell }))),
          { x: px(el.x), y: px(el.y), w: px(640), fontSize: 12, color: "1a2733".replace("0x", ""), border: { type: "solid", pt: 1, color: "999999" } },
        );
      }
    }
  }
  const blob = (await pptx.write({ outputType: "blob" })) as Blob;
  return new Uint8Array(await blob.arrayBuffer());
}

// ---- PPTX import (own parser: text boxes, images, background) ---------------

const EMU = 9525;

export async function pptxToPresentation(bytes: Uint8Array): Promise<Presentation> {
  const zip = await JSZip.loadAsync(bytes);
  const slideFiles = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.replace(/\D/g, ""), 10) - parseInt(b.replace(/\D/g, ""), 10));
  if (!slideFiles.length) throw new Error("Not a PPTX file (no slides).");
  const slides: Slide[] = [];
  let elId = 1;
  for (const name of slideFiles) {
    const xml = (await zip.file(name)?.async("string")) ?? "";
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const slide: Slide = { id: slides.length + 1, bg: "", elements: [] };
    const bg = doc.getElementsByTagName("p:bg")[0];
    if (bg) {
      const clr = bg.getElementsByTagName("a:srgbClr")[0]?.getAttribute("val");
      if (clr) slide.bg = `#${clr}`;
    }
    for (const sp of [...doc.getElementsByTagName("p:sp")]) {
      const texts = [...sp.getElementsByTagName("a:t")].map((t) => t.textContent ?? "").join("");
      if (!texts.trim()) continue;
      const off = sp.getElementsByTagName("a:off")[0];
      const ext = sp.getElementsByTagName("a:ext")[0];
      const rPr = sp.getElementsByTagName("a:rPr")[0];
      const fontSize = rPr?.getAttribute("sz") ? parseInt(rPr.getAttribute("sz") as string, 10) / 100 / 0.75 : 24;
      const bold = (rPr?.getAttribute("b") ?? "0") === "1";
      const colorEl = sp.getElementsByTagName("a:solidClr")[0] ?? sp.getElementsByTagName("a:srgbClr")[0];
      const color = colorEl?.getAttribute("val") ? `#${colorEl.getAttribute("val")}` : "";
      slide.elements.push({
        id: elId++,
        kind: "text",
        x: off ? parseInt(off.getAttribute("x") as string, 10) / EMU : 80,
        y: off ? parseInt(off.getAttribute("y") as string, 10) / EMU : 200,
        w: ext ? parseInt(ext.getAttribute("cx") as string, 10) / EMU : 700,
        h: ext ? parseInt(ext.getAttribute("cy") as string, 10) / EMU : 90,
        text: texts,
        fontSize,
        bold,
        color,
        align: "left",
      });
    }
    // Pictures: resolve r:embed → ppt/media/*.
    for (const pic of [...doc.getElementsByTagName("p:pic")]) {
      const embed = pic.getElementsByTagName("a:blip")[0]?.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "embed")
        ?? pic.getElementsByTagName("a:blip")[0]?.getAttribute("r:embed");
      if (!embed) continue;
      const relsXml = (await zip.file(name.replace("slides/", "slides/_rels/") + ".rels")?.async("string")) ?? "";
      const relDoc = new DOMParser().parseFromString(relsXml, "application/xml");
      let target = "";
      for (const rel of [...relDoc.getElementsByTagName("Relationship")]) {
        if (rel.getAttribute("Id") === embed) target = rel.getAttribute("Target") ?? "";
      }
      if (!target) continue;
      const mediaPath = `ppt/${target.replace(/^\.\.\//, "").replace(/^\//, "")}`;
      const media = zip.file(mediaPath);
      if (!media) continue;
      const b64 = await media.async("base64");
      const mime = mediaPath.endsWith(".png") ? "image/png" : mediaPath.endsWith(".gif") ? "image/gif" : "image/jpeg";
      const off = pic.getElementsByTagName("a:off")[0];
      const ext = pic.getElementsByTagName("a:ext")[0];
      slide.elements.push({
        id: elId++,
        kind: "image",
        x: off ? parseInt(off.getAttribute("x") as string, 10) / EMU : 100,
        y: off ? parseInt(off.getAttribute("y") as string, 10) / EMU : 100,
        w: ext ? parseInt(ext.getAttribute("cx") as string, 10) / EMU : 400,
        h: ext ? parseInt(ext.getAttribute("cy") as string, 10) / EMU : 300,
        src: `data:${mime};base64,${b64}`,
        name: mediaPath.split("/").pop() ?? "image",
      });
    }
    slides.push(slide);
  }
  const theme = THEMES[0];
  return { theme, slides };
}

// ---- ODP writer / parser (minimal ODF presentation) --------------------------

export async function presentationToOdp(pres: Presentation): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("mimetype", "application/vnd.oasis.opendocument.presentation", { compression: "STORE" });
  const style = pres.theme;
  let seq = 0;
  /** Distinct slide backgrounds → drawing-page automatic styles. */
  const pageStyles = new Map<string, string>();
  const pageStyleFor = (bg: string): string => {
    let name = pageStyles.get(bg);
    if (!name) {
      name = `dp${pageStyles.size + 1}`;
      pageStyles.set(bg, name);
    }
    return name;
  };
  const pages = pres.slides
    .map((slide) => {
      const bg = slideBackground(slide, style);
      const pageStyle = pageStyleFor(bg);
      const frames = slide.elements
        .map((el) => {
          const id = `fr${++seq}`;
          const geom = `svg:width="${px(el.w ?? 540)}in" svg:height="${px(el.h ?? 160)}in" svg:x="${px(el.x)}in" svg:y="${px(el.y)}in"`;
          if (el.kind === "text") {
            return `<draw:frame draw:style-name="${id}" ${geom}><draw:text-box><text:p text:style-name="Standard">${escapeXml(el.text)}</text:p></draw:text-box></draw:frame>`;
          }
          if (el.kind === "image") {
            return `<draw:frame ${geom}><draw:image xlink:href="Pictures/${el.name}" xlink:type="simple"/></draw:frame>`;
          }
          if (el.kind === "shape") {
            return `<draw:frame ${geom}><draw:custom-shape draw:engine="none" draw:kind="${el.shape === "rect" ? "rectangle" : "ellipse"}"/></draw:frame>`;
          }
          return `<draw:frame ${geom}><draw:object>${escapeXml(el.rows.map((r) => r.join("\t")).join("\n"))}</draw:object></draw:frame>`;
        })
        .join("");
      return `<draw:page draw:name="page${slide.id}" draw:style-name="${pageStyle}" draw:master-page-name="Default">${frames}</draw:page>`;
    })
    .join("");

  const images = pres.slides.flatMap((s) => s.elements).filter((e): e is SlideImage => e.kind === "image" && e.src.startsWith("data:"));
  for (const img of images) {
    const comma = img.src.indexOf(",");
    zip.file(`Pictures/${img.name}`, base64ToBytes(img.src.slice(comma + 1)));
  }
  zip.file(
    "content.xml",
    `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" office:version="1.2"><office:body><office:presentation>${pages}</office:presentation></office:body></office:document-content>`,
  );
  zip.file(
    "META-INF/manifest.xml",
    `<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/>${images
      .map((img) => `<manifest:file-entry manifest:full-path="Pictures/${img.name}" manifest:media-type="image/png"/>`)
      .join("")}</manifest:manifest>`,
  );
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

export async function odpToPresentation(bytes: Uint8Array): Promise<Presentation> {
  const zip = await JSZip.loadAsync(bytes);
  const xml = (await zip.file("content.xml")?.async("string")) ?? "";
  if (!xml) throw new Error("Not an ODP file (missing content.xml).");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const pages = [...doc.getElementsByTagName("draw:page")];
  const slides: Slide[] = [];
  let elId = 1;
  for (const page of pages) {
    const slide: Slide = { id: slides.length + 1, bg: "", elements: [] };
    for (const frame of [...page.getElementsByTagName("draw:frame")]) {
      const w = parseFloat(frame.getAttribute("svg:width") ?? "5in") * 96;
      const h = parseFloat(frame.getAttribute("svg:height") ?? "2in") * 96;
      const x = parseFloat(frame.getAttribute("svg:x") ?? "1in") * 96;
      const y = parseFloat(frame.getAttribute("svg:y") ?? "1in") * 96;
      const textBox = frame.getElementsByTagName("draw:text-box")[0];
      const image = frame.getElementsByTagName("draw:image")[0];
      if (textBox) {
        const text = [...textBox.getElementsByTagName("text:p")].map((p) => p.textContent ?? "").join("\n");
        if (text.trim()) {
          slide.elements.push({ id: elId++, kind: "text", x, y, w, h, text, fontSize: 20, bold: false, color: "", align: "left" });
        }
      } else if (image) {
        const href = (image.getAttribute("xlink:href") ?? "").replace(/^\//, "");
        const media = zip.file(href);
        if (media) {
          const b64 = await media.async("base64");
          const mime = href.endsWith(".png") ? "image/png" : "image/jpeg";
          slide.elements.push({ id: elId++, kind: "image", x, y, w, h, src: `data:${mime};base64,${b64}`, name: href.split("/").pop() ?? "image" });
        }
      }
    }
    slides.push(slide);
  }
  if (!slides.length) throw new Error("This ODP has no readable slides.");
  return { theme: THEMES[0], slides };
}

// ---- Canvas rendering (PNG / JPEG export + present mode) --------------------

export async function renderSlideToCanvas(
  pres: Presentation,
  slideIndex: number,
  canvas: HTMLCanvasElement,
): Promise<void> {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const slide = pres.slides[slideIndex];
  if (!slide) return;
  const bg = slideBackground(slide, pres.theme);
  const fg = slideForeground(slide, pres.theme);
  canvas.width = SLIDE_W;
  canvas.height = SLIDE_H;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, SLIDE_W, SLIDE_H);
  for (const el of slide.elements) {
    if (el.kind === "text") {
      ctx.fillStyle = el.color || fg;
      ctx.font = `${el.bold ? "700 " : ""}${el.fontSize}px system-ui, sans-serif`;
      ctx.textAlign = el.align === "center" ? "center" : el.align === "right" ? "right" : "left";
      const startX = el.align === "center" ? el.x + el.w / 2 : el.align === "right" ? el.x + el.w : el.x;
      // Manual word wrap.
      const words = el.text.split(/\s+/);
      let line = "";
      let lineY = el.y + el.fontSize;
      for (const word of words) {
        const test = line ? `${line} ${word}` : word;
        if (ctx.measureText(test).width > el.w && line) {
          ctx.fillText(line, startX, lineY);
          lineY += el.fontSize * 1.25;
          line = word;
        } else line = test;
      }
      if (line) ctx.fillText(line, startX, lineY);
    } else if (el.kind === "shape") {
      ctx.fillStyle = el.fill;
      if (el.shape === "rect") ctx.fillRect(el.x, el.y, el.w, el.h);
      else {
        ctx.beginPath();
        ctx.ellipse(el.x + el.w / 2, el.y + el.h / 2, el.w / 2, el.h / 2, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (el.kind === "image" && el.src.startsWith("data:")) {
      const img = await loadImage(el.src);
      ctx.drawImage(img, el.x, el.y, el.w, el.h);
    } else if (el.kind === "table") {
      const rowH = 28;
      ctx.font = "14px system-ui";
      el.rows.forEach((row, r) => {
        row.forEach((cell, c) => {
          ctx.fillStyle = r === 0 ? pres.theme.accent : fg;
          ctx.textAlign = "left";
          ctx.fillText(cell, el.x + c * 180 + 8, el.y + r * rowH + 18);
          ctx.strokeStyle = "#888";
          ctx.strokeRect(el.x + c * 180, el.y + r * rowH, 180, rowH);
        });
      });
    }
  }
}

export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Image failed to load"));
    img.src = src;
  });
}

export async function slideToImage(pres: Presentation, slideIndex: number, type: "image/png" | "image/jpeg"): Promise<Blob> {
  const canvas = document.createElement("canvas");
  await renderSlideToCanvas(pres, slideIndex, canvas);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Export failed"))), type, 0.92);
  });
}

// ---- dispatch ----------------------------------------------------------------

export async function exportSlides(pres: Presentation, ext: string, slideIndex: number): Promise<Uint8Array> {
  switch (ext) {
    case "pptx":
      return presentationToPptx(pres);
    case "odp":
      return presentationToOdp(pres);
    case "png":
    case "jpg":
    case "jpeg": {
      const blob = await slideToImage(pres, slideIndex, ext === "png" ? "image/png" : "image/jpeg");
      return new Uint8Array(await blob.arrayBuffer());
    }
    default:
      throw new Error(`Cloudex Slides cannot export .${ext} (supported: pptx, odp, png, jpg).`);
  }
}

export async function importSlides(bytes: Uint8Array, ext: string): Promise<Presentation> {
  switch (ext) {
    case "pptx":
      return pptxToPresentation(bytes);
    case "odp":
      return odpToPresentation(bytes);
    default:
      throw new Error(`Cloudex Slides cannot import .${ext} (supported: pptx, odp).`);
  }
}

function escapeXml(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c] as string);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
