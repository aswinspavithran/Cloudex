/**
 * Cloudex Sheets formula engine — the functions the product promises.
 */
import { describe, expect, it } from "vitest";
import { evalFormula } from "./formulas";
import type { CellValue } from "./formulas";

/** A tiny sheet: A1=10, A2=20, A3=30, B1="hello", B2=TRUE, C1 empty. */
const sheet: Record<string, CellValue> = {
  A1: 10,
  A2: 20,
  A3: 30,
  B1: "hello",
  B2: true,
};

const getCell = (ref: string): CellValue => (ref in sheet ? sheet[ref] : null);

function evalStr(input: string): CellValue {
  return evalFormula(input, getCell);
}

describe("formula engine", () => {
  it("arithmetic, precedence and parentheses", () => {
    expect(evalStr("1+2*3")).toBe(7);
    expect(evalStr("(1+2)*3")).toBe(9);
    expect(evalStr("2^3^2")).toBe(512);
    expect(evalStr("10/4")).toBe(2.5);
    expect(evalStr("-5+2")).toBe(-3);
    expect(evalStr("50%")).toBe(0.5);
  });

  it("cell references and ranges", () => {
    expect(evalStr("A1+A2")).toBe(30);
    expect(evalStr("SUM(A1:A3)")).toBe(60);
    expect(evalStr("AVERAGE(A1:A3)")).toBe(20);
    expect(evalStr("COUNT(A1:A3)")).toBe(3);
  });

  it("COUNTA counts non-empty cells in the given range", () => {
    // Range A1:B2 = A1(10), B1(hello), A2(20), B2(TRUE) → all four non-empty.
    expect(evalStr("COUNTA(A1:B2)")).toBe(4);
    expect(evalStr("COUNT(A1:C1)")).toBe(1); // only A1 is a number; C1 empty
  });

  it("MIN / MAX / ROUND", () => {
    expect(evalStr("MIN(A1:A3)")).toBe(10);
    expect(evalStr("MAX(A1:A3)")).toBe(30);
    expect(evalStr("ROUND(3.14159, 2)")).toBe(3.14);
    expect(evalStr("ROUND(2.5)")).toBe(3);
  });

  it("IF with comparisons", () => {
    expect(evalStr('IF(A1>5, "big", "small")')).toBe("big");
    expect(evalStr('IF(A1>50, "big", "small")')).toBe("small");
    expect(evalStr('IF(A2=20, 1, 0)')).toBe(1);
    expect(evalStr('IF(B2, "yes", "no")')).toBe("yes");
  });

  it("SUMIF and COUNTIF with operator criteria", () => {
    expect(evalStr("SUMIF(A1:A3, \">15\")")).toBe(50);
    expect(evalStr("COUNTIF(A1:A3, \">=20\")")).toBe(2);
    expect(evalStr('COUNTIF(A1:B1, 10)')).toBe(1);
  });

  it("VLOOKUP and XLOOKUP", () => {
    expect(evalStr("VLOOKUP(20, A1:B2, 1)")).toBe(20);
    expect(evalStr("VLOOKUP(99, A1:B2, 1)")).toBe("#N/A");
    expect(evalStr("XLOOKUP(10, A1:A3, B1:B2)")).toBe("hello");
    expect(evalStr("XLOOKUP(20, A1:A3, B1:B2)")).toBe(true);
    expect(evalStr("XLOOKUP(99, A1:A3, A1:A3, \"none\")")).toBe("none");
  });

  it("text functions", () => {
    expect(evalStr('CONCAT("cloud", "ex")')).toBe("cloudex");
    expect(evalStr('LEFT("cloudex", 5)')).toBe("cloud");
    expect(evalStr('LEFT("cloudex", 6)')).toBe("cloude");
    expect(evalStr('RIGHT("cloudex", 2)')).toBe("ex");
    expect(evalStr('LEN(B1)')).toBe(5);
    expect(evalStr('UPPER(B1)')).toBe("HELLO");
    expect(evalStr('"a" & "b" & 1')).toBe("ab1");
  });

  it("dates", () => {
    expect(String(evalStr("TODAY()"))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(String(evalStr("NOW()"))).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it("errors", () => {
    expect(evalStr("1/0")).toBe("#DIV/0!");
    expect(evalStr("NOSUCHFN(1)")).toBe("#NAME?");
    expect(evalStr("NOTAFUNCTION")).toBe("#NAME?");
  });

  it("circular references are detected", () => {
    const cells: Record<string, string> = { A1: "=B1", B1: "=A1" };
    /** A host that pushes each ref onto the stack before evaluating it. */
    const getCellFor = (ref: string, stack: Set<string>): CellValue => {
      const raw = cells[ref];
      if (raw === undefined) return null;
      if (stack.has(ref)) return "#CIRCULAR!";
      stack.add(ref);
      const value = evalFormula(raw.slice(1), getCellFor, stack);
      stack.delete(ref);
      return value;
    };
    expect(getCellFor("A1", new Set())).toBe("#CIRCULAR!");
  });
});
