/**
 * Cloudex Paint — layered canvas drawing.
 *
 * Brush, eraser, shapes, filled shapes, text and a flood-fill tool over
 * stacked layers with undo/redo snapshots; images import from Cloudex
 * Shared storage and export back as PNG/JPEG/WebP.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppProps } from "../shellApi";
import { openFileDialog } from "../fileDialogs";
import { readSharedFile, writeSharedFile } from "../../shared/storage/sharedStore";
import { notify } from "../notifications";

type Tool = "brush" | "eraser" | "line" | "rect" | "ellipse" | "fill" | "text" | "picker";
const TOOLS: Array<[Tool, string]> = [
  ["brush", "✏ Brush"], ["eraser", "⌫ Eraser"], ["line", "／ Line"], ["rect", "▭ Rect"],
  ["ellipse", "◯ Ellipse"], ["fill", "🪣 Fill"], ["text", "T Text"], ["picker", "💧 Pick"],
];

const W = 960;
const H = 600;

interface Layer {
  id: number;
  name: string;
  canvas: HTMLCanvasElement;
  visible: boolean;
}

export function PaintApp({ uid }: AppProps): JSX.Element {
  const [tool, setTool] = useState<Tool>("brush");
  const [color, setColor] = useState("#2b6cb0");
  const [size, setSize] = useState(6);
  const [layers, setLayers] = useState<Layer[]>([]);
  const [activeLayer, setActiveLayer] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const [future, setFuture] = useState<string[]>([]);
  const [textInput, setTextInput] = useState<{ x: number; y: number; value: string } | null>(null);
  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const drawState = useRef<{ x: number; y: number; snapshot: ImageData | null } | null>(null);

  // Set up the base layer once.
  useEffect(() => {
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, W, H);
    }
    setLayers([{ id: 1, name: "Layer 1", canvas, visible: true }]);
  }, []);

  const activeCanvas = layers[activeLayer]?.canvas ?? null;

  const composite = useCallback((target: HTMLCanvasElement): void => {
    const ctx = target.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    for (const layer of layers) {
      if (layer.visible) ctx.drawImage(layer.canvas, 0, 0);
    }
  }, [layers]);

  const pushHistory = useCallback(() => {
    const comp = previewRef.current;
    if (!comp) return;
    setHistory((h) => [...h.slice(-24), comp.toDataURL()]);
    setFuture([]);
  }, []);

  const applyLayerChange = useCallback(
    (fn: (ctx: CanvasRenderingContext2D) => void) => {
      if (!activeCanvas) return;
      const ctx = activeCanvas.getContext("2d");
      if (!ctx) return;
      fn(ctx);
      if (previewRef.current) composite(previewRef.current);
    },
    [activeCanvas, composite],
  );

  // ---- pointer drawing -------------------------------------------------------
  const toCanvasPoint = (e: React.PointerEvent): { x: number; y: number } => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * W,
      y: ((e.clientY - rect.top) / rect.height) * H,
    };
  };

  const onDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!activeCanvas) return;
    const p = toCanvasPoint(e);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const ctx = activeCanvas.getContext("2d");
    if (!ctx) return;

    if (tool === "fill") {
      pushHistory();
      floodFill(Math.round(p.x), Math.round(p.y), color, ctx);
      if (previewRef.current) composite(previewRef.current);
      return;
    }
    if (tool === "text") {
      setTextInput({ x: p.x, y: p.y, value: "" });
      return;
    }
    if (tool === "picker") {
      const data = ctx.getImageData(Math.round(p.x), Math.round(p.y), 1, 1).data;
      setColor(`#${[data[0], data[1], data[2]].map((n) => n.toString(16).padStart(2, "0")).join("")}`);
      return;
    }
    pushHistory();
    drawState.current = { x: p.x, y: p.y, snapshot: tool === "line" || tool === "rect" || tool === "ellipse" ? ctx.getImageData(0, 0, W, H) : null };
    if (tool === "brush" || tool === "eraser") {
      ctx.strokeStyle = tool === "eraser" ? "#ffffff" : color;
      ctx.lineWidth = tool === "eraser" ? size * 2 : size;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x + 0.01, p.y);
      ctx.stroke();
      if (previewRef.current) composite(previewRef.current);
    }
  };

  const onMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const state = drawState.current;
    if (!state || !activeCanvas) return;
    const p = toCanvasPoint(e);
    const ctx = activeCanvas.getContext("2d");
    if (!ctx) return;
    if (tool === "brush" || tool === "eraser") {
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    } else if (state.snapshot) {
      // Shape preview: restore the snapshot, draw the preview shape.
      ctx.putImageData(state.snapshot, 0, 0);
      ctx.strokeStyle = color;
      ctx.lineWidth = size;
      ctx.beginPath();
      if (tool === "line") {
        ctx.moveTo(state.x, state.y);
        ctx.lineTo(p.x, p.y);
      } else if (tool === "rect") {
        ctx.rect(Math.min(state.x, p.x), Math.min(state.y, p.y), Math.abs(p.x - state.x), Math.abs(p.y - state.y));
      } else if (tool === "ellipse") {
        ctx.ellipse((state.x + p.x) / 2, (state.y + p.y) / 2, Math.abs(p.x - state.x) / 2, Math.abs(p.y - state.y) / 2, 0, 0, Math.PI * 2);
      }
      ctx.stroke();
    }
    if (previewRef.current) composite(previewRef.current);
  };

  const onUp = (): void => {
    drawState.current = null;
  };

  // ---- history -----------------------------------------------------------------
  const undo = useCallback(() => {
    if (!history.length || !activeCanvas || !previewRef.current) return;
    const last = history[history.length - 1];
    const img = new Image();
    img.onload = () => {
      const ctx = activeCanvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(img, 0, 0);
      composite(previewRef.current as HTMLCanvasElement);
    };
    img.src = last;
    setHistory((h) => h.slice(0, -1));
    setFuture((f) => [last, ...f]);
  }, [history, activeCanvas, composite]);

  const redo = useCallback(() => {
    if (!future.length || !activeCanvas || !previewRef.current) return;
    const nextData = future[0];
    const img = new Image();
    img.onload = () => {
      const ctx = activeCanvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(img, 0, 0);
      composite(previewRef.current as HTMLCanvasElement);
    };
    img.src = nextData;
    setFuture((f) => f.slice(1));
    setHistory((h) => [...h, nextData]);
  }, [future, activeCanvas, composite]);

  // ---- files ---------------------------------------------------------------------
  const importImage = useCallback(async () => {
    const path = await openFileDialog({ uid, mode: "open", title: "Import image", exts: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] });
    if (!path) return;
    const bytes = await readSharedFile(uid, path);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, W, H);
        const scale = Math.min(W / img.width, H / img.height, 1);
        ctx.drawImage(img, (W - img.width * scale) / 2, (H - img.height * scale) / 2, img.width * scale, img.height * scale);
      }
      pushHistory();
      setLayers((prev) => [...prev, { id: Date.now(), name: path.split("/").pop() ?? "Layer", canvas, visible: true }]);
      setActiveLayer((i) => i + 1);
    };
    img.src = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "image/png" }));
  }, [uid, pushHistory]);

  const exportAs = useCallback(async (type: "image/png" | "image/jpeg" | "image/webp") => {
    if (!previewRef.current) return;
    const blob = await new Promise<Blob | null>((res) => previewRef.current?.toBlob(res, type, 0.92));
    if (!blob) return;
    const ext = type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpg";
    const path = await openFileDialog({ uid, mode: "save", title: "Cloudex Paint — Export", exts: [ext], defaultName: "painting", defaultExt: ext });
    if (!path) return;
    await writeSharedFile(uid, path, new Uint8Array(await blob.arrayBuffer()));
    notify("Cloudex Paint", `Exported ${path.split("/").pop()}`);
  }, [uid]);

  const commitText = useCallback((): void => {
    if (!textInput?.value) { setTextInput(null); return; }
    applyLayerChange((ctx) => {
      ctx.fillStyle = color;
      ctx.font = `${Math.max(12, size * 4)}px system-ui, sans-serif`;
      ctx.fillText(textInput.value, textInput.x, textInput.y);
    });
    pushHistory();
    setTextInput(null);
  }, [textInput, color, size, applyLayerChange, pushHistory]);

  return (
    <div className="paint">
      <div className="writer-toolbar" role="toolbar" aria-label="Paint tools">
        <div className="writer-toolbar-group">
          {TOOLS.map(([t, label]) => (
            <button key={t} type="button" className={`btn btn-sm ${tool === t ? "btn-primary" : ""}`} onClick={() => setTool(t)} aria-pressed={tool === t}>{label}</button>
          ))}
        </div>
        <div className="writer-toolbar-group">
          <input type="color" value={color} onChange={(e) => setColor(e.target.value)} aria-label="Colour" title="Colour" />
          <label className="small">Size
            <input type="range" min={1} max={40} value={size} onChange={(e) => setSize(Number(e.target.value))} aria-label="Brush size" />
          </label>
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={undo} disabled={!history.length}>↩ Undo</button>
          <button className="btn btn-sm" type="button" onClick={redo} disabled={!future.length}>↪ Redo</button>
          <button className="btn btn-sm" type="button" onClick={() => { if (activeCanvas) { pushHistory(); const ctx = activeCanvas.getContext("2d"); ctx?.clearRect(0, 0, W, H); if (previewRef.current) composite(previewRef.current); } }}>Clear layer</button>
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => {
            pushHistory();
            setLayers((prev) => {
              const canvas = document.createElement("canvas");
              canvas.width = W;
              canvas.height = H;
              return [...prev, { id: Date.now(), name: `Layer ${prev.length + 1}`, canvas, visible: true }];
            });
            setActiveLayer((i) => i + 1);
          }}>+ Layer</button>
          <button className="btn btn-sm" type="button" onClick={() => void importImage()}>Import image</button>
          <button className="btn btn-sm" type="button" onClick={() => void exportAs("image/png")}>Export PNG</button>
          <button className="btn btn-sm" type="button" onClick={() => void exportAs("image/jpeg")}>JPEG</button>
          <button className="btn btn-sm" type="button" onClick={() => void exportAs("image/webp")}>WebP</button>
        </div>
      </div>

      <div className="paint-body">
        <aside className="paint-layers" aria-label="Layers">
          {layers.map((layer, i) => (
            <label key={layer.id} className={`paint-layer ${i === activeLayer ? "active" : ""}`}>
              <input type="checkbox" checked={layer.visible} onChange={() => {
                setLayers((prev) => prev.map((l, j) => (j === i ? { ...l, visible: !l.visible } : l)));
                if (previewRef.current) requestAnimationFrame(() => composite(previewRef.current as HTMLCanvasElement));
              }} />
              <button type="button" className="link" onClick={() => setActiveLayer(i)}>{layer.name}</button>
            </label>
          ))}
          <p className="muted xsmall">Layer order: bottom → top. Export composites visible layers.</p>
        </aside>

        <div className="paint-stage-wrap">
          <div
            className="paint-stage"
            style={{ width: "100%", aspectRatio: `${W} / ${H}` }}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
          >
            <canvas ref={previewRef} width={W} height={H} className="paint-canvas" aria-label="Painting" />
            {textInput ? (
              <form
                className="paint-textinput"
                style={{ left: `${(textInput.x / W) * 100}%`, top: `${(textInput.y / H) * 100}%` }}
                onSubmit={(e) => { e.preventDefault(); commitText(); }}
              >
                <input autoFocus value={textInput.value} onChange={(e) => setTextInput({ ...textInput, value: e.target.value })} placeholder="Type, then Enter" aria-label="Text to draw" />
                <button className="btn btn-sm" type="submit">Draw</button>
              </form>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Classic scanline flood fill. */
function floodFill(x: number, y: number, hex: string, ctx: CanvasRenderingContext2D): void {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const image = ctx.getImageData(0, 0, W, H);
  const data = image.data;
  const idx = (px: number, py: number): number => (py * W + px) * 4;
  const target = idx(x, y);
  const tr = data[target];
  const tg = data[target + 1];
  const tb = data[target + 2];
  const fillRgb = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!fillRgb) return;
  const n = parseInt(fillRgb[1], 16);
  const fr = (n >> 16) & 255;
  const fg = (n >> 8) & 255;
  const fb = n & 255;
  if (tr === fr && tg === fg && tb === fb) return;
  const stack: number[] = [x, y];
  while (stack.length) {
    const py = stack.pop() as number;
    const px = stack.pop() as number;
    if (px < 0 || py < 0 || px >= W || py >= H) continue;
    const i = idx(px, py);
    if (Math.abs(data[i] - tr) > 12 || Math.abs(data[i + 1] - tg) > 12 || Math.abs(data[i + 2] - tb) > 12) continue;
    data[i] = fr;
    data[i + 1] = fg;
    data[i + 2] = fb;
    data[i + 3] = 255;
    stack.push(px + 1, py, px - 1, py, px, py + 1, px, py - 1);
  }
  ctx.putImageData(image, 0, 0);
}
