/**
 * Cloudex PDF Tools — merge, split, rotate, extract, compress, image→PDF.
 *
 * All operations are real pdf-lib document edits; inputs come from and
 * outputs go to Cloudex Shared storage through the system Save dialog.
 * Compression is honest: pages are re-saved with object streams and the
 * app reports the actual before/after size (it refuses to claim wins it
 * did not achieve).
 */
import { useCallback, useState } from "react";
import type { AppProps } from "../shellApi";
import { openFileDialog } from "../fileDialogs";
import { readSharedFile } from "../../shared/storage/sharedStore";
import { notify } from "../notifications";

type Tool = "merge" | "split" | "rotate" | "extract" | "compress" | "image";
const TOOLS: Array<[Tool, string, string]> = [
  ["merge", "Merge", "Combine several PDFs into one, in the order listed."],
  ["split", "Split", "Take a page range out of one PDF into a new file."],
  ["rotate", "Rotate", "Turn every page of a PDF by 90/180/270 degrees."],
  ["extract", "Extract pages", "Keep only the selected pages of a PDF."],
  ["compress", "Compress", "Re-save with object streams; reports the real size change."],
  ["image", "Images → PDF", "Build a PDF from JPG/PNG images, one per page."],
];

export function PdfToolsApp({ uid }: AppProps): JSX.Element {
  const [tool, setTool] = useState<Tool>("merge");
  const [sources, setSources] = useState<Array<{ path: string; label: string }>>([]);
  const [pages, setPages] = useState("1-3");
  const [degrees, setDegrees] = useState("90");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const addPdf = useCallback(async () => {
    const path = await openFileDialog({ uid, mode: "open", title: "Add PDF", exts: ["pdf"] });
    if (path) setSources((prev) => [...prev, { path, label: path.split("/").pop() ?? path }]);
  }, [uid]);

  const addImages = useCallback(async () => {
    const path = await openFileDialog({ uid, mode: "open", title: "Add image", exts: ["png", "jpg", "jpeg", "webp"] });
    if (path) setSources((prev) => [...prev, { path, label: path.split("/").pop() ?? path }]);
  }, [uid]);

  const parsePages = (raw: string): number[] => {
    const out: number[] = [];
    for (const part of raw.split(/[,;]/)) {
      const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(part);
      if (m) {
        const a = parseInt(m[1], 10);
        const b = parseInt(m[2], 10);
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.push(i);
      } else {
        const n = parseInt(part.trim(), 10);
        if (n > 0) out.push(n);
      }
    }
    return out;
  };

  const save = useCallback(
    async (bytes: Uint8Array, suggested: string, note: string): Promise<void> => {
      const { writeSharedFile } = await import("../../shared/storage/sharedStore");
      const path = await openFileDialog({
        uid,
        mode: "save",
        title: "Cloudex PDF Tools — Save result",
        exts: ["pdf"],
        defaultName: suggested.replace(/\.pdf$/i, ""),
        defaultExt: "pdf",
      });
      if (!path) return;
      await writeSharedFile(uid, path, bytes);
      setResult(`${note} → ${path}`);
      notify("Cloudex PDF Tools", `Saved ${path.split("/").pop() ?? path}`);
    },
    [uid],
  );

  const run = useCallback(async () => {
    if (!sources.length) return;
    setBusy(true);
    setResult(null);
    try {
      const pdfLib = await import("pdf-lib");
      const { PDFDocument, degrees: pdfDegrees } = pdfLib;
      const inputBytes = await readSharedFile(uid, sources[0].path);

      if (tool === "merge") {
        const out = await PDFDocument.create();
        for (const src of sources) {
          const doc = await PDFDocument.load(await readSharedFile(uid, src.path), { ignoreEncryption: true });
          const copied = await out.copyPages(doc, doc.getPageIndices());
          copied.forEach((p) => out.addPage(p));
        }
        await save(await out.save(), "merged.pdf", `Merged ${sources.length} PDFs (${out.getPageCount()} pages)`);
        return;
      }
      if (tool === "split" || tool === "extract") {
        const src = await PDFDocument.load(inputBytes, { ignoreEncryption: true });
        const wanted = parsePages(pages);
        if (!wanted.length) throw new Error("No valid pages in the range.");
        const out = await PDFDocument.create();
        const total = src.getPageCount();
        for (const n of wanted) {
          if (n < 1 || n > total) continue;
          const [copied] = await out.copyPages(src, [n - 1]);
          out.addPage(copied);
        }
        if (!out.getPageCount()) throw new Error(`Pages ${pages} are outside this document (1–${total}).`);
        await save(
          await out.save(),
          tool === "split" ? "split.pdf" : "extracted.pdf",
          `${tool === "split" ? "Split" : "Extracted"} pages [${wanted.join(",")}]`,
        );
        return;
      }
      if (tool === "rotate") {
        const doc = await PDFDocument.load(inputBytes, { ignoreEncryption: true });
        const deg = Number(degrees) || 90;
        doc.getPages().forEach((page) => {
          const current = page.getRotation().angle;
          page.setRotation(pdfDegrees((current + deg) % 360));
        });
        await save(await doc.save(), "rotated.pdf", `Rotated ${doc.getPageCount()} pages by ${deg}°`);
        return;
      }
      if (tool === "compress") {
        const doc = await PDFDocument.load(inputBytes, { ignoreEncryption: true });
        const before = inputBytes.byteLength;
        const saved = await doc.save({ useObjectStreams: true });
        const after = saved.byteLength;
        const note =
          after < before
            ? `Compressed ${before} → ${after} bytes (−${Math.round((1 - after / before) * 100)}%)`
            : `Re-saved at ${after} bytes (no size win — original was already efficient)`;
        await save(saved, "compressed.pdf", note);
        return;
      }
      // Images → PDF
      const out = await PDFDocument.create();
      for (const src of sources) {
        const bytes = await readSharedFile(uid, src.path);
        const isJpg = /\.jpe?g$/i.test(src.path);
        const image = isJpg ? await out.embedJpg(bytes) : await out.embedPng(bytes);
        const page = out.addPage([image.width, image.height]);
        page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
      }
      await save(await out.save(), "images.pdf", `${sources.length} image(s) → ${out.getPageCount()} page(s)`);
    } catch (err) {
      notify("Cloudex PDF Tools", `${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [tool, sources, pages, degrees, uid, save]);

  return (
    <div className="pdftools">
      <header className="pdftools-head">
        <h2>Cloudex PDF Tools</h2>
        <p className="muted small">Every operation edits the real PDF bytes with pdf-lib and saves back to your files.</p>
      </header>
      <div className="pdftools-grid" role="tablist" aria-label="PDF tools">
        {TOOLS.map(([id, label, desc]) => (
          <button
            key={id}
            type="button"
            className={`pdftools-tool ${tool === id ? "active" : ""}`}
            role="tab"
            aria-selected={tool === id}
            onClick={() => { setTool(id); setSources([]); setResult(null); }}
          >
            <strong>{label}</strong>
            <span className="muted xsmall">{desc}</span>
          </button>
        ))}
      </div>

      <div className="pdftools-setup">
        {(tool === "merge" || tool === "image") ? (
          <button className="btn btn-sm" type="button" onClick={() => (tool === "image" ? void addImages() : void addPdf())}>
            + Add {tool === "image" ? "image" : "PDF"}
          </button>
        ) : (
          <button className="btn btn-sm" type="button" onClick={() => void addPdf()} disabled={sources.length > 0}>
            {sources.length ? "Source selected" : "Choose source PDF"}
          </button>
        )}
        {tool === "split" || tool === "extract" ? (
          <label className="small">
            Pages <input value={pages} onChange={(e) => setPages(e.target.value)} placeholder="1-3, 5" aria-label="Page range" />
          </label>
        ) : null}
        {tool === "rotate" ? (
          <label className="small">
            Degrees
            <select value={degrees} onChange={(e) => setDegrees(e.target.value)} aria-label="Rotation">
              <option value="90">90° clockwise</option>
              <option value="180">180°</option>
              <option value="270">270° (90° counter-clockwise)</option>
            </select>
          </label>
        ) : null}
        <ul className="pdftools-files">
          {sources.map((s, i) => (
            <li key={i}>
              {s.label}
              <button className="link" type="button" onClick={() => setSources((prev) => prev.filter((_, j) => j !== i))}>remove</button>
            </li>
          ))}
        </ul>
        <button className="btn btn-primary" type="button" onClick={() => void run()} disabled={busy || !sources.length}>
          {busy ? "Working…" : "Run and save result"}
        </button>
        {result ? <p className="small" role="status">{result}</p> : null}
      </div>
    </div>
  );
}
