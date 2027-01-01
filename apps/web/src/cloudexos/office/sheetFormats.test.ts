/**
 * Cloudex Sheets model: CSV/TSV/JSON round-trips, evaluation with formulas,
 * and range sorting. XLSX/ODS round-trips run through SheetJS in the
 * browser-level probe (this file keeps node-safe code only).
 */
import { describe, expect, it } from "vitest";
import {
  csvToSheet,
  evaluateSheet,
  exportSheets,
  importSheets,
  jsonToWorkbook,
  newSheet,
  sheetToDelimited,
  sortSheetRange,
} from "./sheetFormats";
import type { Workbook } from "./sheetFormats";

describe("CSV / TSV", () => {
  it("parses quoted CSV into cells", () => {
    const sheet = csvToSheet(`a,"b,1",c\n"x""y",2,3`, "Sheet1", ",");
    expect(sheet.cells.A1?.v).toBe("a");
    expect(sheet.cells.B1?.v).toBe("b,1");
    expect(sheet.cells.A2?.v).toBe('x"y');
    expect(sheet.cells.B2?.v).toBe(2);
  });

  it("round-trips a small sheet through CSV and back", async () => {
    const sheet = newSheet("S", 5, 4);
    sheet.cells.A1 = { v: "Name" };
    sheet.cells.B1 = { v: "Score" };
    sheet.cells.A2 = { v: "Ann" };
    sheet.cells.B2 = { v: 90 };
    const values = evaluateSheet(sheet);
    const csv = new TextDecoder().decode(await exportSheets({ sheets: [sheet] }, values, "csv"));
    expect(csv.split("\n")[0]).toBe("Name,Score");
    expect(csv).toContain("Ann,90");
    const back = await importSheets(new TextEncoder().encode(csv), "csv");
    expect(back.sheets[0].cells.B2?.v).toBe(90);
  });

  it("TSV keeps tab separation", () => {
    const sheet = csvToSheet("a\tb\n1\t2", "T", "\t");
    expect(sheet.cells.A1?.v).toBe("a");
    expect(sheet.cells.B2?.v).toBe(2);
  });
});

describe("JSON schema", () => {
  it("round-trips a workbook with formulas", async () => {
    const wb: Workbook = { sheets: [newSheet("Data", 10, 10)] };
    wb.sheets[0].cells.A1 = { v: 5 };
    wb.sheets[0].cells.A2 = { f: "A1*2" };
    const values = evaluateSheet(wb.sheets[0]);
    expect(values.A2).toBe(10);
    const json = new TextDecoder().decode(await exportSheets(wb, values, "json"));
    const back = jsonToWorkbook(json);
    expect(back.sheets[0].cells.A1?.v).toBe(5);
    expect(back.sheets[0].cells.A2?.f).toBe("A1*2");
  });
});

describe("evaluation", () => {
  it("computes chains and detects circular references", () => {
    const sheet = newSheet("S", 10, 10);
    sheet.cells.A1 = { v: 1 };
    sheet.cells.A2 = { f: "A1+1" };
    sheet.cells.A3 = { f: "A2*10" };
    sheet.cells.B1 = { f: "B2" };
    sheet.cells.B2 = { f: "B1" };
    const values = evaluateSheet(sheet);
    expect(values.A3).toBe(20);
    expect(values.B1).toBe("#CIRCULAR!");
    expect(values.B2).toBe("#CIRCULAR!");
  });

  it("handles #DIV/0! and string cells", () => {
    const sheet = newSheet("S", 10, 10);
    sheet.cells.A1 = { v: 1 };
    sheet.cells.A2 = { v: 0 };
    sheet.cells.A3 = { f: "A1/A2" };
    sheet.cells.A4 = { f: 'CONCAT("x", A1)' };
    const values = evaluateSheet(sheet);
    expect(values.A3).toBe("#DIV/0!");
    expect(values.A4).toBe("x1");
  });
});

describe("sorting", () => {
  it("sorts a range by the chosen column", () => {
    const sheet = newSheet("S", 10, 10);
    sheet.cells.A1 = { v: "C" };
    sheet.cells.B1 = { v: 3 };
    sheet.cells.A2 = { v: "A" };
    sheet.cells.B2 = { v: 1 };
    sheet.cells.A3 = { v: "B" };
    sheet.cells.B3 = { v: 2 };
    sortSheetRange(sheet, "A1:B3", 0, true);
    expect(sheet.cells.A1?.v).toBe("A");
    expect(sheet.cells.B1?.v).toBe(1);
    expect(sheet.cells.A3?.v).toBe("C");
    expect(sheet.cells.B3?.v).toBe(3);
  });
});

describe("sheetToDelimited", () => {
  it("quotes fields containing the delimiter", () => {
    const sheet = newSheet("S", 5, 5);
    sheet.cells.A1 = { v: "has,comma" };
    sheet.cells.B1 = { v: 'has "quote"' };
    const csv = sheetToDelimited(sheet, evaluateSheet(sheet), ",");
    expect(csv.split("\n")[0]).toBe('"has,comma","has ""quote"""');
  });
});
