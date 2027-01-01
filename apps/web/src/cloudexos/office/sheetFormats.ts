/**
 * Cloudex Sheets workbook model and file-format converters.
 *
 * The app edits this model; files are converted by real parsers/writers:
 * CSV/TSV (own parser), JSON (own schema), XLSX/XLS/ODS (SheetJS community
 * build, loaded lazily). Formulas are carried as text plus computed values.
 */
import type { CellValue, FormulaError } from "./formulas";
import { evalFormula } from "./formulas";

export type NumFmt = "general" | "number" | "percent" | "currency" | "integer" | "date";

export interface CellStyle {
  bold?: boolean;
  italic?: boolean;
  align?: "left" | "center" | "right";
  color?: string;
  bg?: string;
  numFmt?: NumFmt;
}

export interface SheetCell {
  /** Literal value (absent for formula cells). */
  v?: number | string | boolean;
  /** Formula text WITHOUT the leading =. */
  f?: string;
  style?: CellStyle;
}

export interface SheetChart {
  id: number;
  type: "bar" | "line" | "pie";
  title: string;
  /** Data range, e.g. "A1:B5" (first column = labels). */
  range: string;
}

export interface CondRule {
  id: number;
  range: string;
  op: ">" | "<" | ">=" | "<=" | "=" | "!=";
  value: string;
  bg?: string;
  color?: string;
}

export interface SheetData {
  name: string;
  cells: Record<string, SheetCell>;
  rows: number;
  cols: number;
  freezeRow: number;
  freezeCol: number;
  colWidths: Record<number, number>;
  charts: SheetChart[];
  cond: CondRule[];
}

export interface Workbook {
  sheets: SheetData[];
}

export function newSheet(name = "Sheet1", rows = 60, cols = 16): SheetData {
  return { name, cells: {}, rows, cols, freezeRow: 0, freezeCol: 0, colWidths: {}, charts: [], cond: [] };
}

// ---------------------------------------------------------------------------
// Evaluation with memoisation + circular detection
// ---------------------------------------------------------------------------

/** Evaluate every cell of a sheet once (memoised); formula errors as values. */
export function evaluateSheet(sheet: SheetData): Record<string, CellValue | FormulaError> {
  const cache: Record<string, CellValue | FormulaError> = {};
  const getCell = (ref: string, stack: Set<string>): CellValue | FormulaError => {
    if (ref in cache) return cache[ref];
    const cell = sheet.cells[ref];
    if (!cell) return null;
    if (cell.f !== undefined) {
      if (stack.has(ref)) return "#CIRCULAR!" as FormulaError;
      stack.add(ref);
      const v = evalFormula(cell.f, getCell, stack);
      stack.delete(ref);
      cache[ref] = v;
      return v;
    }
    cache[ref] = (cell.v ?? null) as CellValue;
    return cache[ref];
  };
  for (const ref of Object.keys(sheet.cells)) getCell(ref, new Set());
  return cache;
}

// ---------------------------------------------------------------------------
// Display formatting
// ---------------------------------------------------------------------------

export function formatCellValue(v: CellValue | FormulaError, fmt: NumFmt = "general"): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string") return v;
  switch (fmt) {
    case "number":
      return v.toFixed(2);
    case "integer":
      return String(Math.round(v));
    case "percent":
      return `${(v * 100).toFixed(1)}%`;
    case "currency":
      return `$${v.toFixed(2)}`;
    case "date": {
      const d = new Date(Math.round((v - 25569) * 86400 * 1000));
      return Number.isNaN(d.getTime()) ? String(v) : d.toISOString().slice(0, 10);
    }
    default: {
      if (Number.isInteger(v)) return String(v);
      return String(Math.round(v * 1e10) / 1e10);
    }
  }
}

// ---------------------------------------------------------------------------
// CSV / TSV
// ---------------------------------------------------------------------------

export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
      continue;
    }
    if (c === '"') {
      inQuotes = true;
    } else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (c !== "\r") {
      field += c;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || r[0] !== "");
}

function literalOf(raw: string): number | string | boolean {
  const t = raw.trim();
  if (t === "") return "";
  if (t.toUpperCase() === "TRUE") return true;
  if (t.toUpperCase() === "FALSE") return false;
  const num = Number(t);
  return t !== "" && !Number.isNaN(num) && /[0-9]/.test(t) ? num : raw;
}

export function csvToSheet(text: string, name: string, delimiter: string): SheetData {
  const rows = parseDelimited(text, delimiter);
  const sheet = newSheet(name, Math.max(rows.length + 5, 20), Math.max(...rows.map((r) => r.length), 8) + 2);
  rows.forEach((r, ri) => {
    r.forEach((value, ci) => {
      if (value !== "") sheet.cells[addr(ci, ri)] = { v: literalOf(value) };
    });
  });
  return sheet;
}

export function sheetToDelimited(sheet: SheetData, values: Record<string, CellValue | FormulaError>, delimiter: string): string {
  let maxRow = 0;
  let maxCol = 0;
  for (const ref of Object.keys(sheet.cells)) {
    const a = /^([A-Z]+)(\d+)$/.exec(ref);
    if (!a) continue;
    maxRow = Math.max(maxRow, parseInt(a[2], 10));
    const col = a[1].split("").reduce((acc, c) => acc * 26 + (c.charCodeAt(0) - 64), 0);
    maxCol = Math.max(maxCol, col);
  }
  if (maxRow === 0) return "";
  const lines: string[] = [];
  for (let r = 1; r <= maxRow; r++) {
    const cells: string[] = [];
    for (let c = 1; c <= maxCol; c++) {
      const value = formatCellValue(values[addr(c - 1, r - 1)] ?? null, "general");
      if (value.includes(delimiter) || value.includes('"') || value.includes("\n")) {
        cells.push(`"${value.replace(/"/g, '""')}"`);
      } else cells.push(value);
    }
    lines.push(cells.join(delimiter));
  }
  return lines.join("\n");
}

export function addr(col: number, row: number): string {
  let c = col + 1;
  let letters = "";
  while (c > 0) {
    const rem = (c - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    c = Math.floor((c - 1) / 26);
  }
  return `${letters}${row + 1}`;
}

// ---------------------------------------------------------------------------
// JSON (own schema)
// ---------------------------------------------------------------------------

export function sheetToJson(workbook: Workbook, values: Record<string, CellValue | FormulaError>): string {
  return JSON.stringify(
    {
      app: "cloudex-sheets",
      sheets: workbook.sheets.map((sheet) => ({
        name: sheet.name,
        rows: sheet.rows,
        cols: sheet.cols,
        freezeRow: sheet.freezeRow,
        freezeCol: sheet.freezeCol,
        cells: Object.fromEntries(
          Object.entries(sheet.cells).map(([ref, cell]) => [ref, cell]),
        ),
        values: Object.fromEntries(Object.entries(values).filter(([ref]) => sheet.cells[ref])),
      })),
    },
    null,
    2,
  );
}

export function jsonToWorkbook(raw: string): Workbook {
  const parsed = JSON.parse(raw) as { sheets?: unknown[] };
  if (!parsed.sheets || !Array.isArray(parsed.sheets)) throw new Error("Not a Cloudex Sheets JSON file.");
  const sheets = parsed.sheets.map((rawSheet, i) => {
    const s = rawSheet as Partial<SheetData> & { cells?: Record<string, SheetCell> };
    const sheet = newSheet(s.name ?? `Sheet${i + 1}`, s.rows ?? 60, s.cols ?? 16);
    if (typeof s.freezeRow === "number") sheet.freezeRow = s.freezeRow;
    if (typeof s.freezeCol === "number") sheet.freezeCol = s.freezeCol;
    if (s.cells) sheet.cells = s.cells;
    return sheet;
  });
  return { sheets };
}

// ---------------------------------------------------------------------------
// XLSX / XLS / ODS via SheetJS (lazy)
// ---------------------------------------------------------------------------

type XlsxModule = typeof import("xlsx");

async function loadXlsx(): Promise<XlsxModule> {
  return import("xlsx");
}

export async function spreadsheetToWorkbook(bytes: Uint8Array, ext: string): Promise<Workbook> {
  const XLSX = await loadXlsx();
  const wb = XLSX.read(new Uint8Array(bytes), { type: "array", cellFormula: true, cellStyles: false, cellDates: false });
  const sheets = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const ref = (ws["!ref"] as string) ?? "A1";
    const range = XLSX.utils.decode_range(ref);
    const sheet = newSheet(name, Math.min(range.e.r + 6, 500), Math.min(range.e.c + 3, 40));
    for (let r = range.s.r; r <= range.e.r; r++) {
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })] as
          | { v?: number | string | boolean; f?: string; t?: string; z?: string }
          | undefined;
        if (!cell) continue;
        const our: SheetCell = {};
        if (cell.f) our.f = cell.f.replace(/^=/, "");
        if (cell.v !== undefined && !cell.f) our.v = cell.v;
        if (cell.t === "n" && cell.f) our.v = cell.v; // cached value for formula cells
        if (cell.z) {
          const fmt = numFmtFromSheetJs(cell.z);
          if (fmt) our.style = { numFmt: fmt };
        }
        if (our.f !== undefined || our.v !== undefined) sheet.cells[addr(c, r)] = our;
      }
    }
    return sheet;
  });
  if (!sheets.length) throw new Error(`This .${ext} file has no sheets.`);
  return { sheets };
}

function numFmtFromSheetJs(z: string): NumFmt | undefined {
  if (z.includes("%")) return "percent";
  if (z.includes("$")) return "currency";
  if (/^0\.0+$/.test(z)) return "number";
  if (z.includes("yyyy") || z.includes("mm/dd")) return "date";
  if (z === "0") return "integer";
  return undefined;
}

function numFmtToSheetJs(fmt: NumFmt): string | undefined {
  switch (fmt) {
    case "number": return "0.00";
    case "percent": return "0.00%";
    case "currency": return '"$"#,##0.00';
    case "integer": return "0";
    case "date": return "yyyy-mm-dd";
    default: return undefined;
  }
}

export async function workbookToXlsx(workbook: Workbook, values: Record<string, CellValue | FormulaError>, bookType: "xlsx" | "ods"): Promise<Uint8Array> {
  const XLSX = await loadXlsx();
  const wb = XLSX.utils.book_new();
  for (const sheet of workbook.sheets) {
    const ws: Record<string, unknown> = {};
    let maxRow = 0;
    let maxCol = 0;
    for (const [ref, cell] of Object.entries(sheet.cells)) {
      const m = /^([A-Z]+)(\d+)$/.exec(ref);
      if (!m) continue;
      const rowIdx = parseInt(m[2], 10) - 1;
      const colIdx = m[1].split("").reduce((acc, c) => acc * 26 + (c.charCodeAt(0) - 64), 0) - 1;
      maxRow = Math.max(maxRow, rowIdx);
      maxCol = Math.max(maxCol, colIdx);
      const out: Record<string, unknown> = {};
      if (cell.f !== undefined) {
        out.f = cell.f;
        const cached = values[ref];
        if (typeof cached === "number") out.v = cached;
        else if (typeof cached === "boolean") out.v = cached;
        else if (typeof cached === "string" && cached !== "") out.v = cached;
        else out.v = 0;
      } else if (typeof cell.v === "number") {
        out.t = "n";
        out.v = cell.v;
      } else if (typeof cell.v === "boolean") {
        out.t = "b";
        out.v = cell.v;
      } else {
        out.t = "s";
        out.v = cell.v ?? "";
      }
      const z = cell.style?.numFmt ? numFmtToSheetJs(cell.style.numFmt) : undefined;
      if (z) out.z = z;
      ws[XLSX.utils.encode_cell({ r: rowIdx, c: colIdx })] = out;
    }
    ws["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: maxRow, c: maxCol } });
    XLSX.utils.book_append_sheet(wb, ws, sheet.name.slice(0, 31));
  }
  const out = XLSX.write(wb, { bookType, type: "array" }) as ArrayBuffer;
  return new Uint8Array(out);
}

// ---------------------------------------------------------------------------
// Import/export dispatch
// ---------------------------------------------------------------------------

export async function importSheets(bytes: Uint8Array, ext: string): Promise<Workbook> {
  switch (ext) {
    case "csv":
      return { sheets: [csvToSheet(new TextDecoder().decode(bytes), "Sheet1", ",")] };
    case "tsv":
      return { sheets: [csvToSheet(new TextDecoder().decode(bytes), "Sheet1", "\t")] };
    case "json":
      return jsonToWorkbook(new TextDecoder().decode(bytes));
    case "xlsx":
    case "xls":
    case "ods":
      return spreadsheetToWorkbook(bytes, ext);
    default:
      throw new Error(`Cloudex Sheets cannot import .${ext} (supported: xlsx, xls, ods, csv, tsv, json).`);
  }
}

export async function exportSheets(
  workbook: Workbook,
  values: Record<string, CellValue | FormulaError>,
  ext: string,
): Promise<Uint8Array> {
  const sheet = workbook.sheets[0];
  switch (ext) {
    case "csv":
      return new TextEncoder().encode(sheetToDelimited(sheet, values, ","));
    case "tsv":
      return new TextEncoder().encode(sheetToDelimited(sheet, values, "\t"));
    case "json":
      return new TextEncoder().encode(sheetToJson(workbook, values));
    case "xlsx":
      return workbookToXlsx(workbook, values, "xlsx");
    case "ods":
      return workbookToXlsx(workbook, values, "ods");
    default:
      throw new Error(`Cloudex Sheets cannot export .${ext} (supported: xlsx, ods, csv, tsv, json).`);
  }
}

/** Sort a range (rows within it) by one column, ascending or descending. */
export function sortSheetRange(sheet: SheetData, range: string, col: number, asc: boolean): void {
  const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(range);
  if (!m) return;
  const r1 = parseInt(m[2], 10) - 1;
  const r2 = parseInt(m[4], 10) - 1;
  const c1 = m[1].split("").reduce((a, c) => a * 26 + (c.charCodeAt(0) - 64), 0) - 1;
  const c2 = m[3].split("").reduce((a, c) => a * 26 + (c.charCodeAt(0) - 64), 0) - 1;
  const values = evaluateSheet(sheet);
  const rows: { key: CellValue; refs: string[] }[] = [];
  for (let r = r1; r <= r2; r++) {
    const refs: string[] = [];
    for (let c = c1; c <= c2; c++) refs.push(addr(c, r));
    rows.push({ key: values[addr(col, r)] ?? null, refs });
  }
  rows.sort((a, b) => {
    const av = a.key;
    const bv = b.key;
    if (typeof av === "number" && typeof bv === "number") return asc ? av - bv : bv - av;
    const as = String(av ?? "");
    const bs = String(bv ?? "");
    return asc ? as.localeCompare(bs) : bs.localeCompare(as);
  });
  const next: Record<string, SheetCell> = {};
  for (const [ref, cell] of Object.entries(sheet.cells)) {
    const mm = /^([A-Z]+)(\d+)$/.exec(ref);
    if (!mm) continue;
    const r = parseInt(mm[2], 10) - 1;
    const c = mm[1].split("").reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
    if (r >= r1 && r <= r2 && c >= c1 && c <= c2) continue; // re-placed below
    next[ref] = cell;
  }
  rows.forEach((row, i) => {
    row.refs.forEach((ref, j) => {
      const sourceRef = addr(c1 + j, r1 + i);
      const cell = sheet.cells[ref];
      if (cell) next[sourceRef] = { ...cell };
    });
  });
  sheet.cells = next;
}
