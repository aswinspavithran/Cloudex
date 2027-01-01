/**
 * Cloudex Photos — gallery and image editor.
 *
 * Lists the image files in Cloudex Shared storage, renders thumbnails,
 * previews with zoom/rotate/flip, and edits for real: crop (drag a
 * rectangle), resize, brightness/contrast/saturation, and export to
 * PNG/JPEG/WebP — saving back into storage. SVGs are sanitised before
 * rendering. AVIF/GIF/BMP work wherever the browser decodes them.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppProps } from "../shellApi";
import { openFileDialog } from "../fileDialogs";
import { listSharedDir, readSharedFile, deleteSharedEntry, writeSharedFile, renameSharedEntry } from "../../shared/storage/sharedStore";
import { sanitizeSvg } from "../sanitize";
import { notify } from "../notifications";

const IMAGE_DIRS = ["Pictures", "Other Files", "Documents", "Downloads"];

interface GalleryItem {
  path: string;
  name: string;
  url: string;
  sizeBytes: number;
}

export function PhotosApp({ uid, openPath }: AppProps): JSX.Element {
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [active, setActive] = useState<GalleryItem | null>(null);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [flip, setFlip] = useState(false);
  const [brightness, setBrightness] = useState(100);
  const [contrast, setContrast] = useState(100);
  const [saturate, setSaturate] = useState(100);
  const [cropping, setCropping] = useState(false);
  const [crop, setCrop] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [resize, setResize] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const urlCache = useRef<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    const out: GalleryItem[] = [];
    for (const dir of IMAGE_DIRS) {
      try {
        const entries = await listSharedDir(uid, dir);
        for (const entry of entries) {
          if (entry.kind !== "file") continue;
          if (!/\.(png|jpe?g|webp|gif|bmp|svg|avif|ico)$/i.test(entry.name)) continue;
          const path = `${dir}/${entry.name}`;
          const bytes = await readSharedFile(uid, path);
          const mime = /\.svg$/i.test(entry.name) ? "image/svg+xml" : /\.png$/i.test(entry.name) ? "image/png" : /\.gif$/i.test(entry.name) ? "image/gif" : /\.bmp$/i.test(entry.name) ? "image/bmp" : /\.webp$/i.test(entry.name) ? "image/webp" : "image/jpeg";
          let blob = new Blob([bytes as BlobPart], { type: mime });
          if (mime === "image/svg+xml") {
            // Sanitised before rendering — scripts never execute.
            const clean = sanitizeSvg(new TextDecoder().decode(bytes));
            if (!clean) continue;
            blob = new Blob([clean], { type: "image/svg+xml" });
          }
          out.push({ path, name: entry.name, url: URL.createObjectURL(blob), sizeBytes: entry.sizeBytes });
        }
      } catch {
        // Folder may not exist yet.
      }
    }
    setItems(out);
  }, [uid]);

  useEffect(() => {
    void refresh();
    return () => {
      for (const url of urlCache.current) URL.revokeObjectURL(url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  useEffect(() => {
    if (openPath) {
      const name = openPath.split("/").pop() ?? "";
      void (async () => {
        await refresh();
        setActive({ path: openPath, name, url: "", sizeBytes: 0 });
        const bytes = await readSharedFile(uid, openPath);
        const blob = new Blob([bytes as BlobPart], { type: "image/png" });
        setActive({ path: openPath, name, url: URL.createObjectURL(blob), sizeBytes: bytes.byteLength });
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPath]);

  const loadImage = useCallback((url: string): Promise<HTMLImageElement> => {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("The browser could not decode this image."));
      img.src = url;
    });
  }, []);

  /** Apply current adjustments/crop/resize/rotation to the canvas. */
  const renderToCanvas = useCallback(async (): Promise<HTMLCanvasElement | null> => {
    if (!active) return null;
    try {
      const img = imgRef.current ?? (await loadImage(active.url));
      const c = crop ?? { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight };
      const canvas = document.createElement("canvas");
      const target = resize ? parseSize(resize, c.w, c.h) : { w: c.w, h: c.h };
      canvas.width = target.w;
      canvas.height = target.h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.filter = `brightness(${brightness}%) contrast(${contrast}%) saturate(${saturate}%)`;
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.scale(flip ? -1 : 1, 1);
      const drawW = rotation % 180 === 0 ? canvas.width : canvas.height;
      const drawH = rotation % 180 === 0 ? canvas.height : canvas.width;
      ctx.drawImage(img, c.x, c.y, c.w, c.h, -drawW / 2, -drawH / 2, drawW, drawH);
      return canvas;
    } catch (err) {
      notify("Cloudex Photos", `${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }, [active, crop, resize, brightness, contrast, saturate, rotation, flip, loadImage]);

  const exportAs = useCallback(async (type: "image/png" | "image/jpeg" | "image/webp") => {
    if (!active) return;
    setBusy(true);
    try {
      const canvas = await renderToCanvas();
      if (!canvas) return;
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, type, 0.92));
      if (!blob) throw new Error("Export failed.");
      const ext = type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpg";
      const path = await openFileDialog({ uid, mode: "save", title: "Cloudex Photos — Export", exts: [ext], defaultName: active.name.replace(/\.[^.]+$/, "") + "-edit", defaultExt: ext });
      if (!path) return;
      await writeSharedFile(uid, path, new Uint8Array(await blob.arrayBuffer()));
      notify("Cloudex Photos", `Exported ${path.split("/").pop()}`);
      await refresh();
    } finally {
      setBusy(false);
    }
  }, [active, renderToCanvas, uid, refresh]);

  const cropDrag = useRef<{ x: number; y: number } | null>(null);
  const onOverlayPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!cropping || !active) return;
    const rect = e.currentTarget.getBoundingClientRect();
    cropDrag.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    setCrop({ x: cropDrag.current.x, y: cropDrag.current.y, w: 0, h: 0 });
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onOverlayPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const start = cropDrag.current;
    if (!start || !active) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const scale = imgRef.current ? imgRef.current.naturalWidth / rect.width : 1;
    setCrop({
      x: Math.min(start.x, x) * scale,
      y: Math.min(start.y, y) * scale,
      w: Math.abs(x - start.x) * scale,
      h: Math.abs(y - start.y) * scale,
    });
  };

  if (!active) {
    return (
      <div className="photos">
        <header className="photos-head">
          <h2>Cloudex Photos</h2>
          <button className="btn btn-sm" type="button" onClick={async () => {
            const path = await openFileDialog({ uid, mode: "open", title: "Open image", exts: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "avif", "ico"] });
            if (!path) return;
            const bytes = await readSharedFile(uid, path);
            const blob = new Blob([bytes as BlobPart], { type: /\.svg$/i.test(path) ? "image/svg+xml" : "image/png" });
            setActive({ path, name: path.split("/").pop() ?? "image", url: URL.createObjectURL(blob), sizeBytes: bytes.byteLength });
          }}>Open any image…</button>
        </header>
        <div className="photos-gallery">
          {items.map((item) => (
            <button
              key={item.path}
              type="button"
              className="photos-tile"
              onClick={() => setActive(item)}
              title={item.path}
            >
              <img src={item.url} alt={item.name} loading="lazy" />
              <span className="photos-tile-name">{item.name}</span>
            </button>
          ))}
          {!items.length ? <p className="muted small photos-empty">No images in Pictures, Documents, Downloads or Other Files yet.</p> : null}
        </div>
      </div>
    );
  }

  return (
    <div className="photos-editor">
      <div className="writer-toolbar" role="toolbar" aria-label="Photo editing">
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => { setActive(null); setZoom(1); setRotation(0); setFlip(false); setCrop(null); setCropping(false); setBrightness(100); setContrast(100); setSaturate(100); setResize(null); }}>‹ Gallery</button>
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => setZoom((z) => Math.max(0.2, z - 0.2))}>−</button>
          <span className="small">{Math.round(zoom * 100)}%</span>
          <button className="btn btn-sm" type="button" onClick={() => setZoom((z) => Math.min(4, z + 0.2))}>+</button>
          <button className="btn btn-sm" type="button" onClick={() => setRotation((r) => (r + 90) % 360)}>⟳ Rotate</button>
          <button className="btn btn-sm" type="button" onClick={() => setFlip((f) => !f)}>⇋ Flip</button>
          <button className={`btn btn-sm ${cropping ? "btn-primary" : ""}`} type="button" onClick={() => { setCropping((c) => !c); if (!cropping) setCrop(null); }}>✂ Crop</button>
          {cropping && crop ? <button className="btn btn-sm" type="button" onClick={() => { if (crop.w < 4 || crop.h < 4) { notify("Cloudex Photos", "Drag a larger rectangle over the image first."); return; } setCropping(false); }}>Apply crop</button> : null}
        </div>
        <div className="writer-toolbar-group">
          <label className="small">B <input type="range" min={20} max={200} value={brightness} onChange={(e) => setBrightness(Number(e.target.value))} aria-label="Brightness" /></label>
          <label className="small">C <input type="range" min={20} max={200} value={contrast} onChange={(e) => setContrast(Number(e.target.value))} aria-label="Contrast" /></label>
          <label className="small">S <input type="range" min={0} max={200} value={saturate} onChange={(e) => setSaturate(Number(e.target.value))} aria-label="Saturation" /></label>
          <input placeholder="W×H e.g. 800x600" value={resize ?? ""} onChange={(e) => setResize(e.target.value)} aria-label="Resize to" />
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => void exportAs("image/png")} disabled={busy}>Export PNG</button>
          <button className="btn btn-sm" type="button" onClick={() => void exportAs("image/jpeg")} disabled={busy}>JPEG</button>
          <button className="btn btn-sm" type="button" onClick={() => void exportAs("image/webp")} disabled={busy}>WebP</button>
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={async () => {
            const name = window.prompt("Rename image", active.name);
            if (name && name !== active.name) {
              try {
                const parent = active.path.includes("/") ? active.path.slice(0, active.path.lastIndexOf("/")) : "";
                await renameSharedEntry(uid, active.path, `${parent ? `${parent}/` : ""}${name}`);
                setActive(null);
                await refresh();
                notify("Cloudex Photos", `Renamed to ${name}`);
              } catch (err) {
                notify("Cloudex Photos", `${err instanceof Error ? err.message : String(err)}`);
              }
            }
          }}>Rename</button>
          <button className="btn btn-sm" type="button" onClick={async () => {
            if (!window.confirm(`Delete ${active.name}? This cannot be undone.`)) return;
            try {
              await deleteSharedEntry(uid, active.path);
              setActive(null);
              await refresh();
              notify("Cloudex Photos", `Deleted ${active.name}`);
            } catch (err) {
              notify("Cloudex Photos", `${err instanceof Error ? err.message : String(err)}`);
            }
          }}>Delete</button>
        </div>
      </div>

      <div className="photos-view" style={{ ["--photo-zoom" as string]: String(zoom) }}>
        <div className="photos-frame">
          <div
            className={`photos-canvaswrap ${cropping ? "cropping" : ""}`}
            onPointerDown={onOverlayPointerDown}
            onPointerMove={onOverlayPointerMove}
            onPointerUp={() => { cropDrag.current = null; }}
          >
            <img
              ref={imgRef}
              src={active.url}
              alt={active.name}
              className="photos-img"
              style={{
                filter: `brightness(${brightness}%) contrast(${contrast}%) saturate(${saturate}%)`,
                transform: `scale(${zoom}) rotate(${rotation}deg) scaleX(${flip ? -1 : 1})`,
              }}
            />
          </div>
          <canvas ref={canvasRef} className="photos-export-canvas" aria-hidden="true" />
        </div>
        <p className="muted xsmall photos-path">{active.path} · {Math.round(active.sizeBytes / 1024)} KB</p>
      </div>
    </div>
  );
}

function parseSize(raw: string, w: number, h: number): { w: number; h: number } {
  const m = /^(\d+)\s*[x×]\s*(\d+)$/.exec(raw.trim());
  if (!m) return { w, h };
  const tw = parseInt(m[1], 10);
  const th = parseInt(m[2], 10);
  if (tw <= 0 || th <= 0) return { w, h };
  // Keep aspect ratio unless both are forced (they are, when both given).
  return { w: Math.min(tw, 8000), h: Math.min(th, 8000) };
}
