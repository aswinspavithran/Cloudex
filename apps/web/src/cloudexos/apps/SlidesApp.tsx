/**
 * Cloudex Slides — the presentation editor.
 *
 * Slide list + canvas editor (drag elements, edit text, themes, shapes,
 * images, tables), reorder, duplicate, present mode (fullscreen, keyboard
 * navigation), and real format support through office/slideFormats.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppProps } from "../shellApi";
import { useDocSession } from "../docSession";
import { openFileDialog } from "../fileDialogs";
import { extensionOf } from "../fileFormats";
import {
  SLIDE_H,
  SLIDE_W,
  THEMES,
  exportSlides,
  importSlides,
  newPresentation,
  slideBackground,
  slideForeground,
} from "../office/slideFormats";
import type { Presentation, Slide, SlideElement } from "../office/slideFormats";
import { notify } from "../notifications";

export function SlidesApp({ uid, openPath }: AppProps): JSX.Element {
  const [pres, setPres] = useState<Presentation>(() => newPresentation());
  const [current, setCurrent] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const [presenting, setPresenting] = useState(false);
  const [presentIndex, setPresentIndex] = useState(0);
  const [currentExt, setCurrentExt] = useState("pptx");
  const stageRef = useRef<HTMLDivElement | null>(null);

  const serialize = useCallback(async (): Promise<Uint8Array> => exportSlides(pres, currentExt, current), [pres, currentExt, current]);
  const doc = useDocSession({ uid, exts: ["pptx", "odp", "png", "jpg"], appName: "Cloudex Slides", getData: serialize, defaultExt: () => currentExt });

  const loadFrom = useCallback(
    async (path: string) => {
      try {
        const bytes = await doc.openPath(path);
        if (!bytes) return;
        const ext = extensionOf(path);
        const imported = await importSlides(bytes, ext);
        setPres(imported);
        setCurrent(0);
        setCurrentExt(ext === "png" || ext === "jpg" ? "pptx" : ext);
      } catch (err) {
        notify("Cloudex Slides", `Import failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [doc],
  );

  useEffect(() => {
    if (openPath) void loadFrom(openPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPath]);

  const slide = pres.slides[current] ?? pres.slides[0];

  const update = useCallback(
    (fn: (draft: Presentation) => void) => {
      setPres((prev) => {
        const draft: Presentation = { theme: prev.theme, slides: prev.slides.map((s) => ({ ...s, elements: s.elements.map((e) => ({ ...e })) })) };
        fn(draft);
        return draft;
      });
      doc.modify();
    },
    [doc],
  );

  const updateSlide = (fn: (s: Slide) => void): void => {
    update((draft) => {
      const target = draft.slides[current];
      if (target) fn(target);
    });
  };

  const updateElement = (id: number, fn: (el: SlideElement) => void): void => {
    updateSlide((s) => {
      const el = s.elements.find((e) => e.id === id);
      if (el) fn(el);
    });
  };

  const addSlide = (): void => {
    update((draft) => {
      draft.slides.splice(current + 1, 0, {
        id: Date.now(),
        bg: "",
        elements: [
          { id: Date.now() + 1, kind: "text", x: 80, y: 200, w: 800, h: 80, text: "New slide", fontSize: 36, bold: true, color: "", align: "center", role: "title" },
        ],
      });
    });
    setCurrent(current + 1);
    setSelected(null);
  };

  const moveSlide = (dir: -1 | 1): void => {
    const target = current + dir;
    if (target < 0 || target >= pres.slides.length) return;
    update((draft) => {
      const [s] = draft.slides.splice(current, 1);
      draft.slides.splice(target, 0, s);
    });
    setCurrent(target);
  };

  const insertImage = async (): Promise<void> => {
    const path = await openFileDialog({ uid, mode: "open", title: "Insert image", exts: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] });
    if (!path) return;
    try {
      const bytes = await (await import("../../shared/storage/sharedStore")).readSharedFile(uid, path);
      const blob = new Blob([bytes as BlobPart], { type: "image/png" });
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("read failed"));
        reader.readAsDataURL(blob);
      });
      updateSlide((s) => {
        s.elements.push({ id: Date.now(), kind: "image", x: 200, y: 120, w: 480, h: 300, src: dataUrl, name: path.split("/").pop() ?? "image.png" });
      });
      setSelected(null);
    } catch (err) {
      notify("Cloudex Slides", `Image import failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // ---- element dragging -----------------------------------------------------
  const dragRef = useRef<{ id: number; startX: number; startY: number; elX: number; elY: number } | null>(null);

  const onStagePointerDown = (e: React.PointerEvent, el: SlideElement): void => {
    if ((e.target as HTMLElement).tagName === "TEXTAREA" || (e.target as HTMLElement).tagName === "INPUT") return;
    e.preventDefault();
    setSelected(el.id);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { id: el.id, startX: e.clientX, startY: e.clientY, elX: el.x, elY: el.y };
  };
  const onStagePointerMove = (e: React.PointerEvent): void => {
    const d = dragRef.current;
    if (!d) return;
    const scale = stageRef.current ? stageRef.current.getBoundingClientRect().width / SLIDE_W : 1;
    updateElement(d.id, (el) => {
      el.x = Math.max(0, Math.min(SLIDE_W - 40, d.elX + (e.clientX - d.startX) / scale));
      el.y = Math.max(0, Math.min(SLIDE_H - 30, d.elY + (e.clientY - d.startY) / scale));
    });
  };
  const onStagePointerUp = (): void => {
    dragRef.current = null;
  };

  // ---- present mode ----------------------------------------------------------
  useEffect(() => {
    if (!presenting) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setPresenting(false);
      if (e.key === "ArrowRight" || e.key === " ") setPresentIndex((i) => Math.min(pres.slides.length - 1, i + 1));
      if (e.key === "ArrowLeft") setPresentIndex((i) => Math.max(0, i - 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [presenting, pres.slides.length]);

  if (presenting) {
    const pSlide = pres.slides[presentIndex];
    return (
      <div className="slides-present" role="presentation" onPointerDown={() => setPresentIndex((i) => Math.min(pres.slides.length - 1, i + 1))}>
        <div
          className="slides-present-stage"
          style={{ background: pSlide ? slideBackground(pSlide, pres.theme) : "#fff" }}
        >
          {pSlide?.elements.map((el) => {
            const fg = slideForeground(pSlide, pres.theme);
            if (el.kind === "text") {
              return (
                <div
                  key={el.id}
                  className="slides-el slides-el-text"
                  style={{ left: el.x, top: el.y, width: el.w, height: el.h, color: el.color || fg, fontSize: el.fontSize, fontWeight: el.bold ? 700 : undefined, textAlign: el.align, alignItems: el.align === "center" ? "center" : el.align === "right" ? "flex-end" : "flex-start" }}
                >
                  {el.text}
                </div>
              );
            }
            if (el.kind === "image") {
              return <img key={el.id} className="slides-el" src={el.src} alt={el.name} style={{ left: el.x, top: el.y, width: el.w, height: el.h, objectFit: "contain" }} />;
            }
            if (el.kind === "shape") {
              return <div key={el.id} className="slides-el" style={{ left: el.x, top: el.y, width: el.w, height: el.h, background: el.fill, borderRadius: el.shape === "ellipse" ? "50%" : undefined }} />;
            }
            return null;
          })}
        </div>
        <div className="slides-present-bar">
          <button className="btn btn-sm" type="button" onClick={(e) => { e.stopPropagation(); setPresentIndex((i) => Math.max(0, i - 1)); }}>‹ Prev</button>
          <span className="muted small">{presentIndex + 1} / {pres.slides.length} · click advances · Esc exits</span>
          <button className="btn btn-sm" type="button" onClick={(e) => { e.stopPropagation(); setPresentIndex((i) => Math.min(pres.slides.length - 1, i + 1)); }}>Next ›</button>
          <button className="btn btn-sm" type="button" onClick={(e) => { e.stopPropagation(); setPresenting(false); }}>Exit</button>
        </div>
      </div>
    );
  }

  const selEl = slide?.elements.find((e) => e.id === selected);

  return (
    <div className="slides">
      <div className="writer-toolbar" role="toolbar" aria-label="Slides commands">
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => { setPres(newPresentation()); doc.reset(); setCurrentExt("pptx"); setCurrent(0); }}>New</button>
          <button className="btn btn-sm" type="button" onClick={async () => {
            const path = await openFileDialog({ uid, mode: "open", title: "Cloudex Slides — Open", exts: ["pptx", "odp"] });
            if (path) await loadFrom(path);
          }}>Open</button>
          <button className="btn btn-sm" type="button" onClick={() => void doc.save()} disabled={doc.saving}>{doc.saving ? "Saving…" : "Save"}</button>
          <button className="btn btn-sm" type="button" onClick={() => void doc.saveAs()}>Save as</button>
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={addSlide}>+ Slide</button>
          <button className="btn btn-sm" type="button" onClick={() => moveSlide(-1)} disabled={current === 0}>↑ Move</button>
          <button className="btn btn-sm" type="button" onClick={() => moveSlide(1)} disabled={current >= pres.slides.length - 1}>↓ Move</button>
          <button className="btn btn-sm" type="button" onClick={() => {
            update((draft) => {
              draft.slides.splice(current + 1, 0, JSON.parse(JSON.stringify(draft.slides[current])) as Slide);
            });
            setCurrent(current + 1);
          }} disabled={!slide}>Duplicate</button>
          <button className="btn btn-sm" type="button" onClick={() => {
            if (pres.slides.length <= 1) return;
            update((draft) => { draft.slides.splice(current, 1); });
            setCurrent(Math.max(0, current - 1));
          }} disabled={pres.slides.length <= 1}>Delete slide</button>
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => updateSlide((s) => { s.elements.push({ id: Date.now(), kind: "text", x: 120, y: 240, w: 600, h: 60, text: "Text", fontSize: 22, bold: false, color: "", align: "left" }); })}>+ Text</button>
          <button className="btn btn-sm" type="button" onClick={() => updateSlide((s) => { s.elements.push({ id: Date.now(), kind: "shape", shape: "rect", x: 300, y: 200, w: 200, h: 120, fill: pres.theme.accent }); })}>+ Shape</button>
          <button className="btn btn-sm" type="button" onClick={() => updateSlide((s) => { s.elements.push({ id: Date.now(), kind: "shape", shape: "ellipse", x: 320, y: 200, w: 180, h: 180, fill: pres.theme.accent }); })}>+ Circle</button>
          <button className="btn btn-sm" type="button" onClick={() => void insertImage()}>+ Image</button>
          <button className="btn btn-sm" type="button" onClick={() => updateSlide((s) => { s.elements.push({ id: Date.now(), kind: "table", x: 140, y: 160, rows: [["Feature", "Status"], ["Real exports", "Yes"], ["Fake buttons", "No"]] }); })}>+ Table</button>
        </div>
        <div className="writer-toolbar-group">
          <select
            value={pres.theme.name}
            onChange={(e) => { const t = THEMES.find((x) => x.name === e.target.value); if (t) update((draft) => { draft.theme = t; }); }}
            aria-label="Theme"
          >
            {THEMES.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
          </select>
          <select value={currentExt} onChange={(e) => setCurrentExt(e.target.value)} aria-label="Save format">
            <option value="pptx">PowerPoint (.pptx)</option>
            <option value="odp">OpenDocument (.odp)</option>
            <option value="png">Current slide → PNG</option>
            <option value="jpg">Current slide → JPEG</option>
          </select>
          <button className="btn btn-sm btn-primary" type="button" onClick={() => { setPresenting(true); setPresentIndex(current); }} disabled={!slide}>▶ Present</button>
        </div>
      </div>

      <div className="slides-workbench">
        <aside className="slides-list" aria-label="Slides">
          {pres.slides.map((s, i) => (
            <button key={s.id} type="button" className={`slides-thumb ${i === current ? "active" : ""}`} onClick={() => { setCurrent(i); setSelected(null); }}>
              <div className="slides-thumb-canvas" style={{ background: slideBackground(s, pres.theme) }}>
                {s.elements.slice(0, 3).map((el) =>
                  el.kind === "text" ? (
                    <div key={el.id} className="slides-thumb-el" style={{ left: el.x / 4, top: el.y / 4, width: el.w / 4, color: el.color || slideForeground(s, pres.theme), fontSize: Math.max(4, el.fontSize / 3.2), fontWeight: el.bold ? 700 : undefined }} />
                  ) : null,
                )}
                <span className="slides-thumb-num">{i + 1}</span>
              </div>
            </button>
          ))}
        </aside>

        <div className="slides-stagewrap">
          {slide ? (
            <div
              ref={stageRef}
              className="slides-stage"
              style={{ background: slideBackground(slide, pres.theme) }}
              onPointerMove={onStagePointerMove}
              onPointerUp={onStagePointerUp}
              onPointerDown={(e) => { if (e.target === e.currentTarget) setSelected(null); }}
            >
              {slide.elements.map((el) => {
                const fg = slideForeground(slide, pres.theme);
                const isSel = el.id === selected;
                if (el.kind === "text") {
                  return (
                    <div
                      key={el.id}
                      className={`slides-el slides-el-edit ${isSel ? "selected" : ""}`}
                      style={{ left: el.x, top: el.y, width: el.w, height: el.h }}
                      onPointerDown={(e) => onStagePointerDown(e, el)}
                      onDoubleClick={(e) => { e.stopPropagation(); setSelected(el.id); }}
                    >
                      <textarea
                        className="slides-el-textarea"
                        value={el.text}
                        aria-label="Slide text"
                        style={{ color: el.color || fg, fontSize: el.fontSize, fontWeight: el.bold ? 700 : undefined, textAlign: el.align }}
                        onPointerDown={(e) => e.stopPropagation()}
                        onChange={(e) => updateElement(el.id, (t) => { if (t.kind === "text") t.text = e.target.value; })}
                        onFocus={() => setSelected(el.id)}
                      />
                    </div>
                  );
                }
                if (el.kind === "image") {
                  return (
                    <img
                      key={el.id}
                      className={`slides-el slides-el-edit ${isSel ? "selected" : ""}`}
                      src={el.src}
                      alt={el.name}
                      style={{ left: el.x, top: el.y, width: el.w, height: el.h, objectFit: "contain" }}
                      onPointerDown={(e) => onStagePointerDown(e, el)}
                    />
                  );
                }
                if (el.kind === "shape") {
                  return (
                    <div
                      key={el.id}
                      className={`slides-el slides-el-edit ${isSel ? "selected" : ""}`}
                      style={{ left: el.x, top: el.y, width: el.w, height: el.h, background: el.fill, borderRadius: el.shape === "ellipse" ? "50%" : undefined }}
                      onPointerDown={(e) => onStagePointerDown(e, el)}
                    />
                  );
                }
                return (
                  <div
                    key={el.id}
                    className={`slides-el slides-el-edit slides-table ${isSel ? "selected" : ""}`}
                    style={{ left: el.x, top: el.y }}
                    onPointerDown={(e) => onStagePointerDown(e, el)}
                  >
                    <table className="slides-mini-table">
                      <tbody>
                        {el.rows.map((row, r) => (
                          <tr key={r}>
                            {row.map((cell, c) => (
                              <td key={c}>
                                <input
                                  value={cell}
                                  aria-label={`Table cell ${r + 1},${c + 1}`}
                                  onPointerDown={(e) => e.stopPropagation()}
                                  onChange={(e) => updateElement(el.id, (t) => { if (t.kind === "table") t.rows[r][c] = e.target.value; })}
                                />
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>

        <aside className="slides-props">
          {selEl ? (
            <>
              <h3 className="small">Element</h3>
              {selEl.kind === "text" ? (
                <>
                  <label className="xsmall muted">Size <input type="number" value={selEl.fontSize} min={8} max={120} onChange={(e) => updateElement(selEl.id, (t) => { if (t.kind === "text") t.fontSize = Number(e.target.value); })} aria-label="Font size" /></label>
                  <label className="xsmall muted">Bold <input type="checkbox" checked={selEl.bold} onChange={(e) => updateElement(selEl.id, (t) => { if (t.kind === "text") t.bold = e.target.checked; })} /></label>
                  <label className="xsmall muted">Colour <input type="color" value={selEl.color || "#1a2733"} onChange={(e) => updateElement(selEl.id, (t) => { if (t.kind === "text") t.color = e.target.value; })} aria-label="Text colour" /></label>
                  <label className="xsmall muted">Align
                    <select value={selEl.align} onChange={(e) => updateElement(selEl.id, (t) => { if (t.kind === "text") t.align = e.target.value as "left" | "center" | "right"; })} aria-label="Text align">
                      <option value="left">Left</option>
                      <option value="center">Centre</option>
                      <option value="right">Right</option>
                    </select>
                  </label>
                </>
              ) : null}
              {selEl.kind === "shape" ? (
                <label className="xsmall muted">Fill <input type="color" value={selEl.fill} onChange={(e) => updateElement(selEl.id, (t) => { if (t.kind === "shape") t.fill = e.target.value; })} aria-label="Shape fill" /></label>
              ) : null}
              <label className="xsmall muted">X <input type="number" value={Math.round(selEl.x)} onChange={(e) => updateElement(selEl.id, (t) => { t.x = Number(e.target.value); })} /></label>
              <label className="xsmall muted">Y <input type="number" value={Math.round(selEl.y)} onChange={(e) => updateElement(selEl.id, (t) => { t.y = Number(e.target.value); })} /></label>
              <label className="xsmall muted">W <input type="number" value={Math.round(selEl.w ?? 540)} onChange={(e) => updateElement(selEl.id, (t) => { t.w = Number(e.target.value); })} /></label>
              <label className="xsmall muted">H <input type="number" value={Math.round(selEl.h ?? 40 + (selEl.kind === "table" ? selEl.rows.length * 28 : 0))} onChange={(e) => updateElement(selEl.id, (t) => { t.h = Number(e.target.value); })} /></label>
              <button className="btn btn-sm" type="button" onClick={() => {
                updateSlide((s) => { s.elements = s.elements.filter((e) => e.id !== selEl.id); });
                setSelected(null);
              }}>Remove element</button>
            </>
          ) : (
            <p className="muted xsmall">Select an element on the slide to edit it. Double-click the slide background to deselect.</p>
          )}
          <h3 className="small">Slide background</h3>
          <input type="color" value={slide?.bg || pres.theme.bg} onChange={(e) => updateSlide((s) => { s.bg = e.target.value; })} aria-label="Slide background colour" />
          <p className="muted xsmall">{doc.path ?? "Unsaved presentation"} {doc.dirty ? "· modified" : ""}</p>
        </aside>
      </div>
    </div>
  );
}
