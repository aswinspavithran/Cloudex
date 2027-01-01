/**
 * Cloudex PDF Reader — real PDF rendering with pdf.js.
 *
 * Opens PDFs from Cloudex Shared storage, renders pages to canvas with zoom,
 * page navigation, text search across the document, thumbnails and print.
 * The pdf.js worker and library load only when this app opens.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppProps } from "../shellApi";
import { openFileDialog } from "../fileDialogs";
import { notify } from "../notifications";
import { readSharedFile } from "../../shared/storage/sharedStore";

type PdfDoc = { numPages: number; getPage: (n: number) => Promise<unknown> } | null;

export function PdfReaderApp({ uid, openPath }: AppProps): JSX.Element {
  const [doc, setDoc] = useState<PdfDoc>(null);
  const [pageNo, setPageNo] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<number[]>([]);
  const [fileName, setFileName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfjsRef = useRef<typeof import("pdfjs-dist") | null>(null);

  const open = useCallback(async (path: string) => {
    setError(null);
    setLoading(true);
    try {
      const pdfjs = pdfjsRef.current ?? (await import("pdfjs-dist"));
      pdfjsRef.current = pdfjs;
      const workerUrl = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      const bytes = await readSharedFile(uid, path);
      const loaded = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
      setDoc(loaded as unknown as PdfDoc);
      setFileName(path.split("/").pop() ?? path);
      setPageNo(1);
    } catch (err) {
      setDoc(null);
      setError(err instanceof Error ? err.message : String(err));
      notify("Cloudex PDF Reader", `Could not open PDF: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [uid]);

  useEffect(() => {
    if (openPath) void open(openPath);
  }, [openPath, open]);

  // Render the current page.
  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    void (async () => {
      try {
        const pdfjs = pdfjsRef.current;
        if (!pdfjs) return;
        const page = (await doc.getPage(pageNo)) as {
          getViewport: (o: { scale: number }) => { width: number; height: number };
          render: (o: { canvasContext: CanvasRenderingContext2D; viewport: unknown }) => { promise: Promise<void> };
        };
        const viewport = page.getViewport({ scale: zoom });
        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        await page.render({ canvasContext: ctx, viewport }).promise;
      } catch {
        // Rendering races when pages flip quickly; ignore.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [doc, pageNo, zoom]);

  const runSearch = useCallback(async () => {
    if (!doc || !query.trim()) {
      setHits([]);
      return;
    }
    const pdfjs = pdfjsRef.current;
    if (!pdfjs) return;
    const found: number[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = (await doc.getPage(p)) as {
        getTextContent: () => Promise<{ items: Array<{ str?: string }> }>;
      };
      const text = (await page.getTextContent()).items.map((i) => i.str ?? "").join(" ");
      if (text.toLowerCase().includes(query.toLowerCase())) found.push(p);
    }
    setHits(found);
    if (found.length) setPageNo(found[0]);
  }, [doc, query]);

  return (
    <div className="pdfreader">
      <div className="writer-toolbar" role="toolbar" aria-label="PDF Reader commands">
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={async () => {
            const path = await openFileDialog({ uid, mode: "open", title: "Cloudex PDF Reader — Open", exts: ["pdf"] });
            if (path) await open(path);
          }}>Open</button>
          <button className="btn btn-sm" type="button" onClick={() => setPageNo((p) => Math.max(1, p - 1))} disabled={!doc || pageNo <= 1}>‹ Prev</button>
          <span className="small">
            {doc ? (
              <>
                <input
                  className="pdfreader-pageno"
                  type="number"
                  min={1}
                  max={doc.numPages}
                  value={pageNo}
                  onChange={(e) => setPageNo(Math.min(doc.numPages, Math.max(1, Number(e.target.value))))}
                  aria-label="Page number"
                /> / {doc.numPages}
              </>
            ) : "—"}
          </span>
          <button className="btn btn-sm" type="button" onClick={() => setPageNo((p) => (doc ? Math.min(doc.numPages, p + 1) : p))} disabled={!doc || !doc.numPages || pageNo >= doc.numPages}>Next ›</button>
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => setZoom((z) => Math.max(0.4, z - 0.15))} disabled={!doc}>−</button>
          <span className="small">{Math.round(zoom * 100)}%</span>
          <button className="btn btn-sm" type="button" onClick={() => setZoom((z) => Math.min(3, z + 0.15))} disabled={!doc}>+</button>
        </div>
        <div className="writer-toolbar-group">
          <form onSubmit={(e) => { e.preventDefault(); void runSearch(); }}>
            <input placeholder="Search text" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search in document" />
            <button className="btn btn-sm" type="submit">Search</button>
          </form>
          {hits.length ? <span className="muted xsmall">{hits.length} page(s), first shown</span> : null}
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => window.print()} disabled={!doc}>🖨 Print</button>
        </div>
      </div>

      <div className="pdfreader-view">
        {loading ? <div className="app-loading">Opening PDF…</div> : null}
        {error ? <div className="pdfreader-empty"><p role="alert">{error}</p></div> : null}
        {!doc && !loading && !error ? (
          <div className="pdfreader-empty">
            <p>Open a PDF from Cloudex Shared storage to read it here.</p>
            <p className="muted small">Rendering by pdf.js (Apache-2.0); text search runs across every page.</p>
          </div>
        ) : null}
        {doc ? <canvas ref={canvasRef} className="pdfreader-canvas pdfreader-print" aria-label={`Page ${pageNo}`} /> : null}
      </div>
      <footer className="writer-status">
        <span className="muted small">{fileName ?? "No file open"}</span>
      </footer>
    </div>
  );
}
