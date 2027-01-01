/**
 * Cloudex Sheets formula engine.
 *
 * A real recursive-descent parser and evaluator for the spreadsheet formula
 * language: numbers, strings, booleans, cell refs, ranges, arithmetic and
 * comparison operators, string concatenation, and the functions listed in
 * FUNCTIONS below. Circular references are detected and surface as
 * #CIRCULAR! errors.
 */

export type CellValue = number | string | boolean | null;
/** A formula error value, e.g. "#DIV/0!". */
export type FormulaError = `#${string}!`;

export interface RangeRef {
  start: string;
  end: string;
}

interface Token {
  kind: "num" | "str" | "ref" | "range" | "name" | "op" | "lparen" | "rparen" | "comma";
  value: string;
}

export interface CellAddress {
  col: number;
  row: number;
}

export function parseAddress(ref: string): CellAddress | null {
  const m = /^\$?([A-Za-z]{1,2})\$?(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const col = m[1].toUpperCase().split("").reduce((acc, c) => acc * 26 + (c.charCodeAt(0) - 64), 0) - 1;
  const row = parseInt(m[2], 10) - 1;
  if (col < 0 || row < 0) return null;
  return { col, row };
}

export function formatAddress(col: number, row: number): string {
  let c = col + 1;
  let letters = "";
  while (c > 0) {
    const rem = (c - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    c = Math.floor((c - 1) / 26);
  }
  return `${letters}${row + 1}`;
}

/** Formula error values: #DIV/0!, #NAME?, #VALUE!, #N/A, … */
const IS_ERROR = /^#[A-Z0-9/]+[!?]?$|^#N\/A$/;

export function isFormulaError(v: unknown): v is FormulaError {
  return typeof v === "string" && IS_ERROR.test(v);
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const s = input;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(s[i + 1] ?? ""))) {
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j])) j++;
      tokens.push({ kind: "num", value: s.slice(i, j) });
      i = j;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let out = "";
      while (j < s.length && s[j] !== '"') {
        out += s[j];
        j++;
      }
      tokens.push({ kind: "str", value: out });
      i = j + 1;
      continue;
    }
    const refMatch = /^\$?[A-Za-z]{1,2}\$?\d+(?=\s*:\s*\$?[A-Za-z]{1,2}\$?\d+)/.exec(s.slice(i));
    if (refMatch) {
      const colon = s.indexOf(":", i + refMatch[0].length);
      const rest = /^\s*:\s*(\$?[A-Za-z]{1,2}\$?\d+)/.exec(s.slice(colon));
      if (rest) {
        tokens.push({ kind: "range", value: `${refMatch[0].replace(/\$/g, "")}:${rest[1].replace(/\$/g, "")}` });
        i = colon + rest[0].length;
        continue;
      }
    }
    const singleRef = /^\$?[A-Za-z]{1,2}\$?\d+(?![A-Za-z0-9_(])/.exec(s.slice(i));
    if (singleRef) {
      tokens.push({ kind: "ref", value: singleRef[0].replace(/\$/g, "") });
      i += singleRef[0].length;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(s.slice(i));
    if (name) {
      tokens.push({ kind: "name", value: name[0].toUpperCase() });
      i += name[0].length;
      continue;
    }
    const twoChar = s.slice(i, i + 2);
    if (twoChar === "<=" || twoChar === ">=" || twoChar === "<>") {
      tokens.push({ kind: "op", value: twoChar });
      i += 2;
      continue;
    }
    if ("+-*/^&=<>%".includes(c)) {
      tokens.push({ kind: "op", value: c });
      i++;
      continue;
    }
    if (c === "(") {
      tokens.push({ kind: "lparen", value: c });
      i++;
      continue;
    }
    if (c === ")") {
      tokens.push({ kind: "rparen", value: c });
      i++;
      continue;
    }
    if (c === "," || c === ";") {
      tokens.push({ kind: "comma", value: "," });
      i++;
      continue;
    }
    throw new Error("#NAME?");
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Parser → AST
// ---------------------------------------------------------------------------

type Node =
  | { type: "num"; value: number }
  | { type: "str"; value: string }
  | { type: "bool"; value: boolean }
  | { type: "ref"; ref: string }
  | { type: "range"; start: string; end: string }
  | { type: "unary"; op: string; operand: Node }
  | { type: "postfix%"; operand: Node }
  | { type: "bin"; op: string; left: Node; right: Node }
  | { type: "call"; fn: string; args: Node[] };

class Parser {
  private pos = 0;

  constructor(private tokens: Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token {
    const t = this.tokens[this.pos++];
    if (!t) throw new Error("#VALUE!");
    return t;
  }

  parse(): Node {
    const node = this.parseCompare();
    if (this.pos < this.tokens.length) throw new Error("#VALUE!");
    return node;
  }

  private parseCompare(): Node {
    let left = this.parseConcat();
    while (this.peek()?.kind === "op" && ["=", "<", ">", "<=", ">=", "<>"].includes(this.peek()!.value)) {
      const op = this.next().value;
      const right = this.parseConcat();
      left = { type: "bin", op, left, right };
    }
    return left;
  }

  private parseConcat(): Node {
    let left = this.parseAdd();
    while (this.peek()?.kind === "op" && this.peek()!.value === "&") {
      this.next();
      const right = this.parseAdd();
      left = { type: "bin", op: "&", left, right };
    }
    return left;
  }

  private parseAdd(): Node {
    let left = this.parseMul();
    while (this.peek()?.kind === "op" && ["+", "-"].includes(this.peek()!.value)) {
      const op = this.next().value;
      const right = this.parseMul();
      left = { type: "bin", op, left, right };
    }
    return left;
  }

  private parseMul(): Node {
    let left = this.parsePow();
    while (this.peek()?.kind === "op" && ["*", "/"].includes(this.peek()!.value)) {
      const op = this.next().value;
      const right = this.parsePow();
      left = { type: "bin", op, left, right };
    }
    return left;
  }

  private parsePow(): Node {
    const base = this.parseUnary();
    if (this.peek()?.kind === "op" && this.peek()!.value === "^") {
      this.next();
      const exp = this.parsePow();
      return { type: "bin", op: "^", left: base, right: exp };
    }
    return base;
  }

  private parseUnary(): Node {
    const t = this.peek();
    if (t?.kind === "op" && (t.value === "-" || t.value === "+")) {
      this.next();
      return { type: "unary", op: t.value, operand: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Node {
    let node = this.parseAtom();
    while (this.peek()?.kind === "op" && this.peek()!.value === "%") {
      this.next();
      node = { type: "postfix%", operand: node };
    }
    return node;
  }

  private parseAtom(): Node {
    const t = this.next();
    if (t.kind === "num") return { type: "num", value: parseFloat(t.value) };
    if (t.kind === "str") return { type: "str", value: t.value };
    if (t.kind === "ref") return { type: "ref", ref: t.value };
    if (t.kind === "range") {
      const [start, end] = t.value.split(":");
      return { type: "range", start, end };
    }
    if (t.kind === "name") {
      if (t.value === "TRUE" || t.value === "FALSE") return { type: "bool", value: t.value === "TRUE" };
      if (this.peek()?.kind === "lparen") {
        this.next();
        const args: Node[] = [];
        if (this.peek()?.kind !== "rparen") {
          args.push(this.parseCompare());
          while (this.peek()?.kind === "comma") {
            this.next();
            args.push(this.parseCompare());
          }
        }
        const close = this.next();
        if (close.kind !== "rparen") throw new Error("#VALUE!");
        return { type: "call", fn: t.value, args };
      }
      throw new Error("#NAME?");
    }
    if (t.kind === "lparen") {
      const inner = this.parseCompare();
      const close = this.next();
      if (close.kind !== "rparen") throw new Error("#VALUE!");
      return inner;
    }
    throw new Error("#VALUE!");
  }
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

export interface FormulaHost {
  /**
   * The evaluated value of a cell. The host pushes `ref` onto `stack`
   * before evaluating a formula cell and pops after — that is how the
   * engine detects circular references across cells.
   */
  getCell(ref: string, stack: Set<string>): CellValue | FormulaError;
}

function evalNode(node: Node, host: FormulaHost, stack: Set<string>): CellValue | FormulaError | (CellValue | FormulaError)[] {
  switch (node.type) {
    case "num":
      return node.value;
    case "str":
      return node.value;
    case "bool":
      return node.value;
    case "ref":
      return evalRef(node.ref, host, stack);
    case "range": {
      const a = parseAddress(node.start);
      const b = parseAddress(node.end);
      if (!a || !b) return "#REF!" as FormulaError;
      const out: (CellValue | FormulaError)[] = [];
      const addresses: string[] = [];
      for (let r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r++) {
        for (let c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c++) {
          const ref = formatAddress(c, r);
          addresses.push(ref);
          out.push(evalRef(ref, host, stack));
        }
      }
      void addresses;
      return out;
    }
    case "unary": {
      const v = evalNode(node.operand, host, stack);
      if (isFormulaError(v)) return v;
      const num = toNumber(v);
      if (num === null) return "#VALUE!" as FormulaError;
      return node.op === "-" ? -num : num;
    }
    case "postfix%": {
      const v = evalNode(node.operand, host, stack);
      if (isFormulaError(v)) return v;
      const num = toNumber(v);
      return num === null ? ("#VALUE!" as FormulaError) : num / 100;
    }
    case "bin": {
      const left = evalNode(node.left, host, stack);
      if (isFormulaError(left)) return left;
      const right = evalNode(node.right, host, stack);
      if (isFormulaError(right)) return right;
      switch (node.op) {
        case "&":
          return `${toText(left)}${toText(right)}`;
        case "=":
          return compare(left, right) === 0;
        case "<>":
          return compare(left, right) !== 0;
        case "<":
          return compare(left, right) < 0;
        case ">":
          return compare(left, right) > 0;
        case "<=":
          return compare(left, right) <= 0;
        case ">=":
          return compare(left, right) >= 0;
      }
      const l = toNumber(left);
      const r = toNumber(right);
      if (l === null || r === null) return "#VALUE!" as FormulaError;
      switch (node.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? ("#DIV/0!" as FormulaError) : l / r;
        case "^":
          return Math.pow(l, r);
      }
      return "#VALUE!" as FormulaError;
    }
    case "call":
      return callFunction(node.fn, node.args, host, stack);
  }
}

function evalRef(ref: string, host: FormulaHost, stack: Set<string>): CellValue | FormulaError {
  if (stack.has(ref)) return "#CIRCULAR!" as FormulaError;
  return host.getCell(ref, stack);
}

function toNumber(v: CellValue | FormulaError | (CellValue | FormulaError)[] | undefined): number | null {
  if (Array.isArray(v)) return null;
  if (v === null || v === "" || v === undefined) return 0;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (isFormulaError(v)) return null;
  const trimmed = v.trim();
  if (trimmed === "") return 0;
  const num = Number(trimmed);
  return Number.isNaN(num) ? null : num;
}

function toText(v: CellValue | FormulaError | (CellValue | FormulaError)[] | undefined): string {
  if (Array.isArray(v)) return v.map((x) => String(x)).join(" ");
  if (v === null || v === undefined) return "";
  return String(v);
}

function compare(a: CellValue | (CellValue | FormulaError)[], b: CellValue | (CellValue | FormulaError)[]): number {
  if (Array.isArray(a) || Array.isArray(b)) {
    const av = Array.isArray(a) ? (a[0] ?? null) : a;
    const bv = Array.isArray(b) ? (b[0] ?? null) : b;
    return compare(isFormulaError(av) ? "#VALUE!" : av, isFormulaError(bv) ? "#VALUE!" : bv);
  }
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

function numbersOf(values: (CellValue | FormulaError)[]): number[] {
  const out: number[] = [];
  for (const v of values) {
    if (isFormulaError(v)) continue;
    if (typeof v === "number") out.push(v);
    else if (typeof v === "boolean") continue;
    else if (v !== null && v.trim() !== "" && !Number.isNaN(Number(v))) out.push(Number(v));
  }
  return out;
}

type Fn = (args: Node[], host: FormulaHost, stack: Set<string>) => CellValue | FormulaError;

const FUNCTIONS: Record<string, Fn> = {
  SUM: (args, host, stack) => sumValues(flattenAll(args, host, stack)),
  AVERAGE: (args, host, stack) => {
    const nums = numbersOf(flattenAll(args, host, stack));
    return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : ("#DIV/0!" as FormulaError);
  },
  COUNT: (args, host, stack) => numbersOf(flattenAll(args, host, stack)).length,
  COUNTA: (args, host, stack) => flattenAll(args, host, stack).filter((v) => v !== null && v !== "").length,
  COUNTBLANK: (args, host, stack) => flattenAll(args, host, stack).filter((v) => v === null || v === "").length,
  MIN: (args, host, stack) => {
    const nums = numbersOf(flattenAll(args, host, stack));
    return nums.length ? Math.min(...nums) : 0;
  },
  MAX: (args, host, stack) => {
    const nums = numbersOf(flattenAll(args, host, stack));
    return nums.length ? Math.max(...nums) : 0;
  },
  IF: (args, host, stack) => {
    const cond = evalNode(args[0], host, stack);
    if (isFormulaError(cond)) return cond;
    const truthy = typeof cond === "boolean" ? cond : toNumber(cond) !== null ? (toNumber(cond) as number) !== 0 : String(cond).toUpperCase() === "TRUE";
    const chosen = truthy ? evalNode(args[1], host, stack) : args.length > 2 ? evalNode(args[2], host, stack) : false;
    return Array.isArray(chosen) ? ("#VALUE!" as FormulaError) : chosen;
  },
  IFERROR: (args, host, stack) => {
    const v = evalNode(args[0], host, stack);
    const fallback = isFormulaError(v) ? evalNode(args[1], host, stack) : v;
    return Array.isArray(fallback) ? ("#VALUE!" as FormulaError) : fallback;
  },
  SUMIF: (args, host, stack) => {
    const range = rangeValues(args[0], host, stack);
    const criterion = collapse(evalNode(args[1], host, stack));
    const sumRange = args.length > 2 ? rangeValues(args[2], host, stack) : range;
    return sumValues(matchingCells(range, criterion, sumRange));
  },
  COUNTIF: (args, host, stack) => {
    const range = rangeValues(args[0], host, stack);
    const criterion = collapse(evalNode(args[1], host, stack));
    return matchingCells(range, criterion, range).length;
  },
  AVERAGEIF: (args, host, stack) => {
    const range = rangeValues(args[0], host, stack);
    const criterion = collapse(evalNode(args[1], host, stack));
    const avgRange = args.length > 2 ? rangeValues(args[2], host, stack) : range;
    const nums = numbersOf(matchingCells(range, criterion, avgRange));
    return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : ("#DIV/0!" as FormulaError);
  },
  ROUND: (args, host, stack) => {
    const v = toNumber(evalNode(args[0], host, stack) as CellValue);
    const digits = args.length > 1 ? (toNumber(evalNode(args[1], host, stack) as CellValue) ?? 0) : 0;
    if (v === null) return "#VALUE!" as FormulaError;
    const f = Math.pow(10, digits);
    return Math.round(v * f) / f;
  },
  ABS: (args, host, stack) => {
    const v = toNumber(evalNode(args[0], host, stack) as CellValue);
    return v === null ? ("#VALUE!" as FormulaError) : Math.abs(v);
  },
  SQRT: (args, host, stack) => {
    const v = toNumber(evalNode(args[0], host, stack) as CellValue);
    return v === null || v < 0 ? ("#NUM!" as FormulaError) : Math.sqrt(v);
  },
  POWER: (args, host, stack) => {
    const a = toNumber(evalNode(args[0], host, stack) as CellValue);
    const b = toNumber(evalNode(args[1], host, stack) as CellValue);
    return a === null || b === null ? ("#VALUE!" as FormulaError) : Math.pow(a, b);
  },
  MOD: (args, host, stack) => {
    const a = toNumber(evalNode(args[0], host, stack) as CellValue);
    const b = toNumber(evalNode(args[1], host, stack) as CellValue);
    if (a === null || b === null || b === 0) return "#DIV/0!" as FormulaError;
    return a % b;
  },
  INT: (args, host, stack) => {
    const v = toNumber(evalNode(args[0], host, stack) as CellValue);
    return v === null ? ("#VALUE!" as FormulaError) : Math.floor(v);
  },
  AND: (args, host, stack) => flattenAll(args, host, stack).every((v) => toNumber(v) !== null && (toNumber(v) as number) !== 0),
  OR: (args, host, stack) => flattenAll(args, host, stack).some((v) => toNumber(v) !== null && (toNumber(v) as number) !== 0),
  NOT: (args, host, stack) => {
    const v = toNumber(evalNode(args[0], host, stack) as CellValue);
    return v === null ? ("#VALUE!" as FormulaError) : v === 0;
  },
  CONCAT: (args, host, stack) => flattenAll(args, host, stack).map((v) => toText(v)).join(""),
  CONCATENATE: (args, host, stack) => flattenAll(args, host, stack).map((v) => toText(v)).join(""),
  LEN: (args, host, stack) => toText(evalNode(args[0], host, stack) as CellValue).length,
  LEFT: (args, host, stack) => {
    const t = toText(evalNode(args[0], host, stack) as CellValue);
    const n = args.length > 1 ? (toNumber(evalNode(args[1], host, stack) as CellValue) ?? 1) : 1;
    return t.slice(0, n);
  },
  RIGHT: (args, host, stack) => {
    const t = toText(evalNode(args[0], host, stack) as CellValue);
    const n = args.length > 1 ? (toNumber(evalNode(args[1], host, stack) as CellValue) ?? 1) : 1;
    return n <= 0 ? "" : t.slice(-n);
  },
  MID: (args, host, stack) => {
    const t = toText(evalNode(args[0], host, stack) as CellValue);
    const start = (toNumber(evalNode(args[1], host, stack) as CellValue) ?? 1) - 1;
    const len = toNumber(evalNode(args[2], host, stack) as CellValue) ?? 0;
    return t.slice(Math.max(0, start), Math.max(0, start) + Math.max(0, len));
  },
  UPPER: (args, host, stack) => toText(evalNode(args[0], host, stack) as CellValue).toUpperCase(),
  LOWER: (args, host, stack) => toText(evalNode(args[0], host, stack) as CellValue).toLowerCase(),
  TRIM: (args, host, stack) => toText(evalNode(args[0], host, stack) as CellValue).trim(),
  TODAY: () => new Date().toISOString().slice(0, 10),
  NOW: () => new Date().toISOString().replace("T", " ").slice(0, 19),
  YEAR: (args, host, stack) => {
    const d = new Date(toText(evalNode(args[0], host, stack) as CellValue));
    return Number.isNaN(d.getTime()) ? ("#VALUE!" as FormulaError) : d.getFullYear();
  },
  MONTH: (args, host, stack) => {
    const d = new Date(toText(evalNode(args[0], host, stack) as CellValue));
    return Number.isNaN(d.getTime()) ? ("#VALUE!" as FormulaError) : d.getMonth() + 1;
  },
  DAY: (args, host, stack) => {
    const d = new Date(toText(evalNode(args[0], host, stack) as CellValue));
    return Number.isNaN(d.getTime()) ? ("#VALUE!" as FormulaError) : d.getDate();
  },
  VLOOKUP: (args, host, stack) => {
    const needle = evalNode(args[0], host, stack) as CellValue;
    const table = tableOf(args[1], host, stack);
    const colIdx = toNumber(evalNode(args[2], host, stack) as CellValue) ?? 1;
    const rows = table.addressRows;
    for (let r = 0; r < rows.length; r++) {
      if (compare(rows[r][0], needle) === 0) {
        const target = rows[r][colIdx - 1];
        return target === undefined ? ("#N/A" as FormulaError) : target;
      }
    }
    return "#N/A" as FormulaError;
  },
  XLOOKUP: (args, host, stack) => {
    const needle = evalNode(args[0], host, stack) as CellValue;
    const lookup = rangeValues(args[1], host, stack);
    const result = rangeValues(args[2], host, stack);
    for (let i = 0; i < lookup.length; i++) {
      if (compare(lookup[i], needle) === 0) {
        const found = result[i];
        return found === undefined ? ("#N/A" as FormulaError) : found;
      }
    }
    return args.length > 3 ? (evalNode(args[3], host, stack) as CellValue) : ("#N/A" as FormulaError);
  },
};

function flattenAll(args: Node[], host: FormulaHost, stack: Set<string>): (CellValue | FormulaError)[] {
  const out: (CellValue | FormulaError)[] = [];
  for (const arg of args) {
    const v = evalNode(arg, host, stack);
    if (Array.isArray(v)) out.push(...v);
    else out.push(v);
  }
  return out;
}

/** An evaluated node with ranges collapsed to its first cell. */
function collapse(v: CellValue | FormulaError | (CellValue | FormulaError)[]): CellValue | FormulaError {
  return Array.isArray(v) ? (v[0] ?? null) : v;
}

function rangeValues(node: Node, host: FormulaHost, stack: Set<string>): (CellValue | FormulaError)[] {
  const v = evalNode(node, host, stack);
  return Array.isArray(v) ? v : [v];
}

function tableOf(node: Node, host: FormulaHost, stack: Set<string>): { addressRows: CellValue[][] } {
  if (node.type !== "range") return { addressRows: [rangeValues(node, host, stack)] };
  const a = parseAddress(node.start);
  const b = parseAddress(node.end);
  if (!a || !b) return { addressRows: [] };
  const rows: CellValue[][] = [];
  for (let r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r++) {
    const row: CellValue[] = [];
    for (let c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c++) {
      row.push(evalRef(formatAddress(c, r), host, stack));
    }
    rows.push(row);
  }
  return { addressRows: rows };
}

function sumValues(values: (CellValue | FormulaError)[]): number {
  return numbersOf(values).reduce((a, b) => a + b, 0);
}

/** criterion can be a number, string, or text like ">5" */
function criterionMatches(v: CellValue | FormulaError, criterion: CellValue | FormulaError): boolean {
  if (isFormulaError(v)) return false;
  const crit = toText(criterion);
  const opMatch = /^(>=|<=|<>|=|>|<)(.*)$/.exec(crit);
  if (opMatch) {
    const [, op, rest] = opMatch;
    const num = Number(rest);
    const target: CellValue = rest !== "" && !Number.isNaN(num) ? num : rest;
    const cmp = compare(v, target);
    switch (op) {
      case ">": return cmp > 0;
      case "<": return cmp < 0;
      case ">=": return cmp >= 0;
      case "<=": return cmp <= 0;
      case "=": return cmp === 0;
      case "<>": return cmp !== 0;
    }
  }
  return compare(v, criterion) === 0;
}

function matchingCells(
  range: (CellValue | FormulaError)[],
  criterion: CellValue | FormulaError,
  valueRange: (CellValue | FormulaError)[],
): (CellValue | FormulaError)[] {
  const out: (CellValue | FormulaError)[] = [];
  for (let i = 0; i < range.length; i++) {
    if (criterionMatches(range[i], criterion)) out.push(valueRange[i] ?? null);
  }
  return out;
}

function callFunction(fn: string, args: Node[], host: FormulaHost, stack: Set<string>): CellValue | FormulaError {
  const impl = FUNCTIONS[fn];
  if (!impl) return "#NAME?" as FormulaError;
  try {
    return impl(args, host, stack);
  } catch (err) {
    return (typeof err === "object" && err instanceof Error && IS_ERROR.test(err.message) ? err.message : "#VALUE!") as FormulaError;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Evaluate a formula (without the leading `=`).
 * `getCell` receives canonical refs like "A1" plus the current recursion
 * stack; when evaluating another formula cell the host must push that ref,
 * evaluate, then pop — that is how circular references are detected.
 */
export function evalFormula(
  input: string,
  getCell: (ref: string, stack: Set<string>) => CellValue | FormulaError,
  stack: Set<string> = new Set(),
): CellValue | FormulaError {
  try {
    const tokens = tokenize(input);
    const ast = new Parser(tokens).parse();
    const v = evalNode(ast, { getCell }, stack);
    if (Array.isArray(v)) return v[0] ?? null;
    return v;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return (IS_ERROR.test(msg) ? msg : "#VALUE!") as FormulaError;
  }
}
