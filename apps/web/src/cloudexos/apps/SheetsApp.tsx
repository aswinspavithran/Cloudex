/**
 * Cloudex Sheets — the spreadsheet editor.
 *
 * Editing the SheetData model from office/sheetFormats.ts with a real grid
 * (keyboard navigation, formula bar, formatting, freeze panes, sorting,
 * conditional formatting, charts), multiple sheets, copy/paste via the
 * system clipboard (TSV) and Cloudex Shared storage integration.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppProps } from "../shellApi";
import { useDocSession } from "../docSession";
import { openFileDialog } from "../fileDialogs";
import { extensionOf } from "../fileFormats";
import {
  addr,
  evaluateSheet,
  exportSheets,
  importSheets,
  newSheet,
  sortSheetRange,
} from "../office/sheetFormats";
import type { CellStyle, NumFmt, SheetChart, SheetData, Workbook } from "../office/sheetFormats";
import type { CellValue } from "../office/formulas";
import { formatCellValue } from "../office/sheetFormats";
import { notify } from "../notifications";

const FORMATS: Array<[string, string]> = [
  ["xlsx", "Excel workbook (.xlsx)"],
  ["ods", "OpenDocument sheet (.ods)"],
  ["csv", "Comma-separated (.csv)"],
  ["tsv", "Tab-separated (.tsv)"],
  ["json", "Cloudex Sheets JSON"],
];

export function SheetsApp({ uid, openPath }: AppProps): JSX.Element {
  const [workbook, setWorkbook] = useState<Workbook>(() => ({ sheets: [newSheet()] }));
  const [activeSheet, setActiveSheet] = useState(0);
  const [sel, setSel] = useState<{ col: number; row: number }>({ col: 0, row: 0 });
  const [selRange, setSelRange] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editSeed, setEditSeed] = useState("");
  const [currentExt, setCurrentExt] = useState("xlsx");
  const [chart, setChart] = useState<Partial<SheetChart> | null>(null);
  const [condRule, setCondRule] = useState<{ op: ">" | "<" | ">=" | "<=" | "=" | "!="; value: string; bg: string } | null>(null);
  const [sortOpen, setSortOpen] = useState(false);
  const gridRef = useRef<HTMLDivElement | null>(null);

  const sheet = workbook.sheets[activeSheet] ?? workbook.sheets[0];

  const values = useMemo(() => evaluateSheet(sheet), [sheet]);

  const serialize = useCallback(async (): Promise<Uint8Array> => exportSheets(workbook, values, currentExt), [workbook, values, currentExt]);
  const doc = useDocSession({ uid, exts: FORMATS.map((f) => f[0]), appName: "Cloudex Sheets", getData: serialize, defaultExt: () => currentExt });

  const loadFrom = useCallback(
    async (path: string) => {
      try {
        const bytes = await doc.openPath(path);
        if (!bytes) return;
        const imported = await importSheets(bytes, extensionOf(path));
        setWorkbook(imported);
        setActiveSheet(0);
        setCurrentExt(extensionOf(path) === "xls" ? "xlsx" : extensionOf(path));
        setSel({ col: 0, row: 0 });
      } catch (err) {
        notify("Cloudex Sheets", `Import failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [doc],
  );

  useEffect(() => {
    if (openPath) void loadFrom(openPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPath]);

  const cellAt = (col: number, row: number): string => addr(col, row);

  const setCell = useCallback(
    (ref: string, patch: { v?: number | string | boolean; f?: string; delete?: boolean }) => {
      setWorkbook((prev) => {
        const sheets = prev.sheets.map((s, i) => {
          if (i !== activeSheet) return s;
          const cells = { ...s.cells };
          if (patch.delete) delete cells[ref];
          else cells[ref] = { ...(cells[ref] ?? {}), ...patch };
          return { ...s, cells };
        });
        return { ...prev, sheets };
      });
      doc.modify();
    },
    [activeSheet, doc],
  );

  const setStyle = useCallback(
    (style: Partial<CellStyle>) => {
      const ref = cellAt(sel.col, sel.row);
      setWorkbook((prev) => {
        const sheets = prev.sheets.map((s, i) => {
          if (i !== activeSheet) return s;
          const cells = { ...s.cells };
          cells[ref] = { ...cells[ref], style: { ...(cells[ref]?.style ?? {}), ...style } };
          return { ...s, cells };
        });
        return { ...prev, sheets };
      });
      doc.modify();
    },
    [activeSheet, sel, doc],
  );

  // ---- keyboard navigation ---------------------------------------------------
  const onGridKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (editing) return;
      const move = (dc: number, dr: number): void => {
        setSel((s) => ({
          col: Math.max(0, Math.min(sheet.cols - 1, s.col + dc)),
          row: Math.max(0, Math.min(sheet.rows - 1, s.row + dr)),
        }));
      };
      if (e.key === "ArrowUp") { e.preventDefault(); move(0, -1); }
      else if (e.key === "ArrowDown") { e.preventDefault(); move(0, 1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); move(-1, 0); }
      else if (e.key === "ArrowRight") { e.preventDefault(); move(1, 0); }
      else if (e.key === "Tab") { e.preventDefault(); move(e.shiftKey ? -1 : 1, 0); }
      else if (e.key === "Enter") {
        e.preventDefault();
        setEditing(cellAt(sel.col, sel.row));
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        setCell(cellAt(sel.col, sel.row), { delete: true });
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        setEditSeed(e.key);
        setEditing(cellAt(sel.col, sel.row));
      }
    },
    [editing, sheet.cols, sheet.rows, sel, setCell],
  );

  // ---- copy / paste (TSV) ----------------------------------------------------
  const onCopy = useCallback(
    (e: React.ClipboardEvent) => {
      const r = selRange ?? cellAt(sel.col, sel.row);
      const text = rangeText(r);
      e.clipboardData.setData("text/plain", text);
      e.preventDefault();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selRange, sel, values],
  );

  const onPaste = useCallback(
    (e: React.ClipboardEvent) => {
      const text = e.clipboardData.getData("text/plain");
      if (!text) return;
      e.preventDefault();
      const rows = text.replace(/\r/g, "").split("\n").filter((r) => r !== "");
      setWorkbook((prev) => {
        const sheets = prev.sheets.map((s, i) => {
          if (i !== activeSheet) return s;
          const cells = { ...s.cells };
          rows.forEach((row, ri) => {
            row.split("\t").forEach((value, ci) => {
              const ref = cellAt(sel.col + ci, sel.row + ri);
              const num = Number(value);
              cells[ref] = value !== "" && !Number.isNaN(num) && /[0-9]/.test(value)
                ? { v: num }
                : { v: value };
            });
          });
          return { ...s, cells };
        });
        return { ...prev, sheets };
      });
      doc.modify();
    },
    [activeSheet, sel, doc],
  );

  const rangeText = (rangeRef: string): string => {
    const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(rangeRef);
    if (!m) return "";
    const colOf = (letters: string): number => letters.split("").reduce((a, c) => a * 26 + (c.charCodeAt(0) - 64), 0) - 1;
    const c1 = colOf(m[1]);
    const r1 = parseInt(m[2], 10) - 1;
    const c2 = m[3] ? colOf(m[3]) : c1;
    const r2 = m[4] ? parseInt(m[4], 10) - 1 : r1;
    const lines: string[] = [];
    for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++) {
      const line: string[] = [];
      for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) {
        line.push(formatCellValue(values[addr(c, r)] ?? null, sheet.cells[addr(c, r)]?.style?.numFmt));
      }
      lines.push(line.join("\t"));
    }
    return lines.join("\n");
  };

  // ---- charts / conditional formatting ---------------------------------------
  const addChart = useCallback(() => {
    if (!chart?.range || !chart.type) return;
    const spec: SheetChart = { id: Date.now(), type: chart.type, title: chart.title || "Chart", range: chart.range };
    setWorkbook((prev) => {
      const sheets = prev.sheets.map((s, i) => (i === activeSheet ? { ...s, charts: [...s.charts, spec] } : s));
      return { ...prev, sheets };
    });
    setChart(null);
    doc.modify();
  }, [chart, activeSheet, doc]);

  const addCond = useCallback(() => {
    if (!condRule) return;
    const range = selRange ?? cellAt(sel.col, sel.row);
    setWorkbook((prev) => {
      const sheets = prev.sheets.map((s, i) => (i === activeSheet ? { ...s, cond: [...s.cond, { id: Date.now(), range, op: condRule.op, value: condRule.value, bg: condRule.bg }] } : s));
      return { ...prev, sheets };
    });
    setCondRule(null);
    doc.modify();
  }, [condRule, selRange, sel, activeSheet, doc]);

  const condStyleFor = (col: number, row: number): { bg?: string } => {
    const ref = addr(col, row);
    const v = values[ref];
    for (const rule of sheet.cond) {
      const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(rule.range);
      if (!m) continue;
      const colOf = (l: string): number => l.split("").reduce((a, c) => a * 26 + (c.charCodeAt(0) - 64), 0) - 1;
      const c1 = colOf(m[1]); const r1 = parseInt(m[2], 10) - 1;
      const c2 = m[3] ? colOf(m[3]) : c1; const r2 = m[4] ? parseInt(m[4], 10) - 1 : r1;
      if (col < Math.min(c1, c2) || col > Math.max(c1, c2) || row < Math.min(r1, r2) || row > Math.max(r1, r2)) continue;
      const cellNum = Number(v);
      const target = Number(rule.value);
      const comparable = !Number.isNaN(cellNum) && !Number.isNaN(target);
      let match = false;
      if (comparable) {
        switch (rule.op) {
          case ">": match = cellNum > target; break;
          case "<": match = cellNum < target; break;
          case ">=": match = cellNum >= target; break;
          case "<=": match = cellNum <= target; break;
          case "=": match = cellNum === target; break;
          case "!=": match = cellNum !== target; break;
        }
      } else if (rule.op === "=") match = String(v ?? "") === rule.value;
      if (match) return { bg: rule.bg };
    }
    return {};
  };

  const activeRef = cellAt(sel.col, sel.row);
  const rawContent = sheet.cells[activeRef]?.f !== undefined
    ? `=${sheet.cells[activeRef].f}`
    : sheet.cells[activeRef]?.v !== undefined
      ? String(sheet.cells[activeRef].v)
      : "";

  const displayValue = (col: number, row: number): string => {
    const ref = addr(col, row);
    const cell = sheet.cells[ref];
    return formatCellValue(values[ref] ?? null, cell?.style?.numFmt);
  };

  return (
    <div className="sheets">
      <div className="writer-toolbar" role="toolbar" aria-label="Sheets commands">
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" onClick={() => { setWorkbook({ sheets: [newSheet()] }); doc.reset(); setCurrentExt("xlsx"); }}>New</button>
          <button className="btn btn-sm" type="button" onClick={async () => {
            const path = await openFileDialog({ uid, mode: "open", title: "Cloudex Sheets — Open", exts: ["xlsx", "xls", "ods", "csv", "tsv", "json"] });
            if (path) await loadFrom(path);
          }}>Open</button>
          <button className="btn btn-sm" type="button" onClick={() => void doc.save()} disabled={doc.saving}>{doc.saving ? "Saving…" : "Save"}</button>
          <button className="btn btn-sm" type="button" onClick={() => void doc.saveAs()}>Save as</button>
        </div>
        <div className="writer-toolbar-group">
          <select value={currentExt} onChange={(e) => setCurrentExt(e.target.value)} aria-label="Save format">
            {FORMATS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
          <button className="btn btn-sm" type="button" onClick={() => setStyle({ bold: !sheet.cells[activeRef]?.style?.bold })}><b>B</b></button>
          <button className="btn btn-sm" type="button" onClick={() => setStyle({ italic: !sheet.cells[activeRef]?.style?.italic })}><i>I</i></button>
          <select value={sheet.cells[activeRef]?.style?.numFmt ?? "general"} onChange={(e) => setStyle({ numFmt: e.target.value as NumFmt })} aria-label="Number format">
            <option value="general">General</option>
            <option value="number">0.00</option>
            <option value="integer">0</option>
            <option value="percent">%</option>
            <option value="currency">$</option>
            <option value="date">Date</option>
          </select>
          <select value={sheet.cells[activeRef]?.style?.align ?? "left"} onChange={(e) => setStyle({ align: e.target.value as "left" | "center" | "right" })} aria-label="Alignment">
            <option value="left">Left</option>
            <option value="center">Centre</option>
            <option value="right">Right</option>
          </select>
          <input type="color" aria-label="Cell background" title="Cell background" onChange={(e) => setStyle({ bg: e.target.value })} />
        </div>
        <div className="writer-toolbar-group">
          <button className="btn btn-sm" type="button" title="Freeze header row" onClick={() => {
            setWorkbook((prev) => ({ ...prev, sheets: prev.sheets.map((s, i) => (i === activeSheet ? { ...s, freezeRow: s.freezeRow ? 0 : 1 } : s)) }));
            doc.modify();
          }}>{sheet.freezeRow ? "Unfreeze" : "Freeze top row"}</button>
          <button className="btn btn-sm" type="button" onClick={() => setSortOpen((o) => !o)}>Sort</button>
          <button className="btn btn-sm" type="button" onClick={() => setCondRule({ op: ">", value: "", bg: "#ffe08a" })}>Condition</button>
          <button className="btn btn-sm" type="button" onClick={() => setChart({ type: "bar", title: "", range: selRange ?? activeRef })}>Chart</button>
          <button className="btn btn-sm" type="button" onClick={() => window.print()}>🖨 Print</button>
        </div>
      </div>

      {sortOpen ? (
        <form className="writer-findbar" onSubmit={(e) => { e.preventDefault(); sortSheetRange(sheet, selRange ?? `${activeRef}:${activeRef}`, sel.col, true); setSortOpen(false); doc.modify(); }}>
          <span className="small">Sort column {activeRef.replace(/\d+/, "")} ({selRange ?? activeRef})</span>
          <button className="btn btn-sm btn-primary" type="submit">Ascending</button>
          <button className="btn btn-sm" type="button" onClick={() => { sortSheetRange(sheet, selRange ?? `${activeRef}:${activeRef}`, sel.col, false); setSortOpen(false); doc.modify(); }}>Descending</button>
          <span className="muted xsmall">Rows inside the selected range are reordered; formula text is not re-mapped.</span>
        </form>
      ) : null}

      {condRule ? (
        <form className="writer-findbar" onSubmit={(e) => { e.preventDefault(); addCond(); }}>
          <span className="small">If cell {condRule.op}</span>
          <input value={condRule.value} onChange={(e) => setCondRule({ ...condRule, value: e.target.value })} placeholder="value" aria-label="Condition value" />
          <span className="small">highlight</span>
          <input type="color" value={condRule.bg} onChange={(e) => setCondRule({ ...condRule, bg: e.target.value })} aria-label="Highlight colour" />
          <button className="btn btn-sm btn-primary" type="submit">Add</button>
          <button className="btn btn-sm" type="button" onClick={() => setCondRule(null)}>Cancel</button>
        </form>
      ) : null}

      {chart ? (
        <form className="writer-findbar" onSubmit={(e) => { e.preventDefault(); addChart(); }}>
          <select value={chart.type ?? "bar"} onChange={(e) => setChart({ ...chart, type: e.target.value as SheetChart["type"] })} aria-label="Chart type">
            <option value="bar">Bar</option>
            <option value="line">Line</option>
            <option value="pie">Pie</option>
          </select>
          <input value={chart.title ?? ""} onChange={(e) => setChart({ ...chart, title: e.target.value })} placeholder="Chart title" aria-label="Chart title" />
          <input value={chart.range ?? ""} onChange={(e) => setChart({ ...chart, range: e.target.value })} placeholder="A1:B6" aria-label="Data range (first column = labels)" />
          <button className="btn btn-sm btn-primary" type="submit">Insert</button>
          <button className="btn btn-sm" type="button" onClick={() => setChart(null)}>Cancel</button>
        </form>
      ) : null}

      <div className="sheets-formulabar">
        <span className="sheets-refbox" aria-label="Active cell">{activeRef}</span>
        <input
          value={rawContent}
          key={activeRef}
          placeholder="Value or =SUM(A1:A5)"
          aria-label="Formula bar"
          onChange={(e) => {
            const raw = e.target.value;
            if (raw.startsWith("=")) setCell(activeRef, { f: raw.slice(1) });
            else if (raw === "") setCell(activeRef, { delete: true });
            else setCell(activeRef, { v: Number.isNaN(Number(raw)) || raw.trim() === "" ? raw : Number(raw) });
          }}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        />
        {selRange && selRange !== activeRef ? <span className="muted xsmall">{selRange} selected</span> : null}
      </div>

      <div className="sheets-body">
        <div
          className="sheets-grid"
          ref={gridRef}
          tabIndex={0}
          role="grid"
          aria-label="Spreadsheet grid"
          onKeyDown={onGridKeyDown}
          onCopy={onCopy}
          onPaste={onPaste}
        >
          <div className="sheets-corner" />
          <div className="sheets-colheader" style={{ gridTemplateColumns: `repeat(${sheet.cols}, minmax(64px, ${100 / sheet.cols}%))` }}>
            {Array.from({ length: sheet.cols }, (_, c) => (
              <div key={c} className={c === sel.col ? "sheets-hcell active" : "sheets-hcell"}>{addr(c, 0).replace(/\d+/, "")}</div>
            ))}
          </div>
          <div className="sheets-rows">
            <div className="sheets-rowheader" style={{ gridTemplateRows: `repeat(${sheet.rows}, 24px)` }}>
              {Array.from({ length: sheet.rows }, (_, r) => (
                <div key={r} className={r === sel.row ? "sheets-hcell active" : "sheets-hcell"}>{r + 1}</div>
              ))}
            </div>
            <div
              className="sheets-cells"
              style={{ gridTemplateColumns: `repeat(${sheet.cols}, minmax(64px, ${100 / sheet.cols}%))`, gridTemplateRows: `repeat(${sheet.rows}, 24px)` }}
            >
              {Array.from({ length: sheet.rows }, (_, r) =>
                Array.from({ length: sheet.cols }, (_, c) => {
                  const ref = addr(c, r);
                  const cell = sheet.cells[ref];
                  const inFreeze = r < sheet.freezeRow;
                  const style: React.CSSProperties = {
                    fontWeight: cell?.style?.bold ? 700 : undefined,
                    fontStyle: cell?.style?.italic ? "italic" : undefined,
                    textAlign: cell?.style?.align,
                    color: cell?.style?.color,
                    background: inFreeze ? "var(--sheet-frozen, #eef2f7)" : condStyleFor(c, r).bg ?? cell?.style?.bg,
                  };
                  if (editing === ref) {
                    return (
                      <input
                        key={ref}
                        autoFocus
                        className="sheets-cell-input"
                        defaultValue={rawContentOf(sheet, ref) || editSeed}
                        aria-label={`Edit ${ref}`}
                        onBlur={(e) => { commitCell(e.target.value); setEditing(null); setEditSeed(""); }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") { commitCell((e.target as HTMLInputElement).value); setEditing(null); setEditSeed(""); setSel((s) => ({ ...s, row: Math.min(sheet.rows - 1, s.row + 1) })); }
                          if (e.key === "Escape") { setEditing(null); setEditSeed(""); }
                        }}
                      />
                    );
                  }
                  return (
                    <div
                      key={ref}
                      role="gridcell"
                      className={`sheets-cell ${c === sel.col && r === sel.row ? "active" : ""}`}
                      style={style}
                      onPointerDown={(e) => {
                        if (e.shiftKey) setSelRange(`${addr(Math.min(c, sel.col), Math.min(r, sel.row))}:${addr(Math.max(c, sel.col), Math.max(r, sel.row))}`);
                        else { setSel({ col: c, row: r }); setSelRange(null); }
                      }}
                      onDoubleClick={() => setEditing(ref)}
                    >
                      {displayValue(c, r)}
                    </div>
                  );
                }),
              )}
            </div>
          </div>
        </div>

        {sheet.charts.length ? (
          <div className="sheets-charts">
            {sheet.charts.map((c) => (
              <ChartCanvas key={c.id} chart={c} sheet={sheet} values={values} onRemove={() => {
                setWorkbook((prev) => ({ ...prev, sheets: prev.sheets.map((s, i) => (i === activeSheet ? { ...s, charts: s.charts.filter((x) => x.id !== c.id) } : s)) }));
                doc.modify();
              }} />
            ))}
          </div>
        ) : null}
      </div>

      <div className="sheets-tabs">
        {workbook.sheets.map((s, i) => (
          <button
            key={i}
            type="button"
            className={`sheets-tab ${i === activeSheet ? "active" : ""}`}
            onClick={() => setActiveSheet(i)}
            onDoubleClick={() => {
              const name = window.prompt("Rename sheet", s.name);
              if (name?.trim()) {
                setWorkbook((prev) => ({ ...prev, sheets: prev.sheets.map((x, j) => (j === i ? { ...x, name: name.trim() } : x)) }));
                doc.modify();
              }
            }}
          >
            {s.name}
          </button>
        ))}
        <button
          type="button"
          className="sheets-tab add"
          onClick={() => {
            setWorkbook((prev) => ({ ...prev, sheets: [...prev.sheets, newSheet(`Sheet${prev.sheets.length + 1}`)] }));
            setActiveSheet(workbook.sheets.length);
            doc.modify();
          }}
        >
          +
        </button>
        {workbook.sheets.length > 1 ? (
          <button
            type="button"
            className="sheets-tab"
            onClick={() => {
              setWorkbook((prev) => ({ ...prev, sheets: prev.sheets.filter((_, j) => j !== activeSheet) }));
              setActiveSheet(0);
              doc.modify();
            }}
          >
            Delete
          </button>
        ) : null}
        <span className="spacer" />
        <button className="btn btn-sm" type="button" onClick={() => {
          setWorkbook((prev) => ({ ...prev, sheets: prev.sheets.map((s, i) => (i === activeSheet ? { ...s, rows: Math.min(s.rows + 20, 500) } : s)) }));
        }}>+ 20 rows</button>
        <span className="muted xsmall">{doc.path ?? "Unsaved workbook"} {doc.dirty ? "· modified" : ""}</span>
      </div>
    </div>
  );

  function commitCell(raw: string): void {
    const ref = cellAt(sel.col, sel.row);
    if (raw === "") setCell(ref, { delete: true });
    else if (raw.startsWith("=")) setCell(ref, { f: raw.slice(1) });
    else {
      const num = Number(raw);
      const isNum = !Number.isNaN(num) && /[0-9]/.test(raw);
      const bool = /^(TRUE|FALSE)$/i.test(raw);
      setCell(ref, bool ? { v: raw.toUpperCase() === "TRUE" } : isNum ? { v: num } : { v: raw });
    }
  }
}

function rawContentOf(sheet: SheetData, ref: string): string {
  const cell = sheet.cells[ref];
  if (!cell) return "";
  if (cell.f !== undefined) return `=${cell.f}`;
  return String(cell.v ?? "");
}

/** Canvas chart renderer for bar / line / pie. */
function ChartCanvas({ chart, sheet, values, onRemove }: { chart: SheetChart; sheet: SheetData; values: Record<string, CellValue>; onRemove: () => void }): JSX.Element {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(chart.range);
    if (!m) return;
    const colOf = (l: string): number => l.split("").reduce((a, c) => a * 26 + (c.charCodeAt(0) - 64), 0) - 1;
    const c1 = colOf(m[1]); const r1 = parseInt(m[2], 10) - 1;
    const c2 = colOf(m[3]); const r2 = parseInt(m[4], 10) - 1;
    const labels: string[] = [];
    const series: number[][] = [];
    const colCount = Math.max(c1, c2) - Math.min(c1, c2) + 1;
    for (let c = 0; c < colCount; c++) series.push([]);
    for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++) {
      const label = values[addr(Math.min(c1, c2), r)];
      labels.push(label === null || label === undefined ? String(r + 1) : String(label));
      for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) {
        const v = values[addr(c, r)];
        series[c - Math.min(c1, c2)].push(typeof v === "number" ? v : Number(v) || 0);
      }
    }
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = "#333";
    ctx.font = "13px system-ui";
    ctx.fillText(chart.title, 10, 18);
    const all = series.flat();
    const max = Math.max(...all, 0.0001);
    const min = Math.min(...all, 0);
    const colors = ["#2b6cb0", "#c05621", "rgb(107, 161, 79)", "#9c27b0", "#00838f"];
    if (chart.type === "pie") {
      const data = series[1] ?? series[0];
      const total = data.reduce((a, b) => a + Math.max(0, b), 0) || 1;
      let angle = -Math.PI / 2;
      const cx = W / 2;
      const cy = H / 2 + 10;
      const radius = Math.min(W, H) / 2 - 30;
      data.forEach((v, i) => {
        const slice = (Math.max(0, v) / total) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, radius, angle, angle + slice);
        ctx.closePath();
        ctx.fillStyle = colors[i % colors.length];
        ctx.fill();
        angle += slice;
      });
    } else if (chart.type === "line") {
      ctx.strokeStyle = "#666";
      ctx.strokeRect(40, 30, W - 60, H - 60);
      series.forEach((s, si) => {
        ctx.beginPath();
        ctx.strokeStyle = colors[si % colors.length];
        s.forEach((v, i) => {
          const x = 40 + (i / Math.max(1, s.length - 1)) * (W - 60);
          const y = H - 30 - ((v - min) / (max - min || 1)) * (H - 60);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
      });
    } else {
      const groupW = (W - 50) / Math.max(1, labels.length);
      const barW = Math.max(4, (groupW - 8) / series.length);
      series.forEach((s, si) => {
        ctx.fillStyle = colors[si % colors.length];
        s.forEach((v, i) => {
          const h = ((v - min) / (max - min || 1)) * (H - 60);
          ctx.fillRect(45 + i * groupW + si * barW, H - 30 - h, barW - 2, Math.max(1, h));
        });
      });
    }
    ctx.fillStyle = "#555";
    ctx.font = "10px system-ui";
    labels.forEach((l, i) => {
      const x = 45 + i * ((W - 50) / Math.max(1, labels.length));
      ctx.fillText(l.slice(0, 6), x, H - 14);
    });
  }, [chart, sheet, values]);

  return (
    <figure className="sheets-chart">
      <canvas ref={ref} width={340} height={220} aria-label={`Chart of ${chart.range}`} />
      <figcaption>
        <span>{chart.title} · {chart.range}</span>
        <button className="btn btn-sm" type="button" onClick={onRemove}>Remove</button>
      </figcaption>
    </figure>
  );
}
