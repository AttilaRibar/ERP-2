/**
 * Generic Excel parser module.
 * Designed for extensibility — different strategies can be plugged in to handle
 * various Excel layouts. The default strategy handles the Hungarian construction
 * budget format (költségvetés).
 *
 * Recognised layouts (header detected per sheet, column order is free):
 *  - egysoros fejléc:  Ssz | Tételszám | Tétel szövege | Menny. | Egység | Anyag egységár | Díj egységre | Anyag összesen | Díj összesen
 *  - kétsoros fejléc:  … | Egységár        | Összesen        (összevont cellák)
 *                      … | Anyag | Díj     | Anyag | Díj
 *  - egyösszegű ár:    … | Egységár | Összesen  (anyag/díj bontás nélkül → az anyag mezőbe kerül)
 * The "összesen" columns are optional; when missing they are computed.
 *
 * Data integrity rules — what the preview shows is exactly what gets stored:
 *  - Quantities and unit prices are rounded to the database precision here
 *    (see lib/budget/money.ts) and every line total is quantity × unit price.
 *    No code path ever shows an Excel-stored total as if it were imported.
 *  - When a unit price is missing but the Excel line total is filled in, the
 *    unit price is derived from the total (total / quantity) and reported.
 *  - Every discrepancy is reported as an issue: totals that disagree with
 *    quantity × unit price, unreadable numbers, price-like columns that could
 *    not be mapped, sheets that could not be read at all.
 */
import * as XLSX from "xlsx";
import {
  PRICE_SCALE,
  QUANTITY_SCALE,
  lineTotal,
  normalizeQuantity,
  normalizeUnitPrice,
} from "@/lib/budget/money";

// ---- Public types ----

/** A single parsed budget line item */
export interface ParsedBudgetItem {
  sequenceNo: number;
  itemNumber: string;
  name: string;
  /** Rounded to the stored precision (4 decimals). */
  quantity: number;
  unit: string;
  /** Rounded to the stored precision (2 decimals). */
  materialUnitPrice: number;
  /** Rounded to the stored precision (2 decimals). */
  feeUnitPrice: number;
  /** quantity × materialUnitPrice — exactly what the stored version will show. */
  materialTotal: number;
  /** quantity × feeUnitPrice — exactly what the stored version will show. */
  feeTotal: number;
  /** "Anyag összesen" as written in the Excel (null if the sheet/cell has none). Reference only. */
  excelMaterialTotal: number | null;
  /** "Díj összesen" as written in the Excel (null if the sheet/cell has none). Reference only. */
  excelFeeTotal: number | null;
  /** Short, human readable notes about price problems in this row (derived price, mismatch …). */
  priceNotes: string[];
  /** Main category (worksheet name) */
  mainCategory: string;
  /** Sub-category within the worksheet (e.g. "71 Elektromosenergia-ellátás") */
  subCategory: string | null;
  /** Original worksheet before any import-time category wrapping. */
  sourceSheet: string;
  /** 1-based Excel row number. */
  sourceRow: number;
  /** Filled by the import UI when multiple files are merged. */
  sourceFileName?: string;
}

/** Detailed parser diagnostic tied to a concrete Excel row (row 0 = whole sheet). */
export interface ParseIssue {
  sheet: string;
  row: number;
  message: string;
  fileName?: string;
  rawData?: unknown[];
}

/** Backward-compatible alias for older import UI code paths. */
export type ParseWarning = ParseIssue;

/** Full result of parsing an Excel file */
export interface ExcelParseResult {
  items: ParsedBudgetItem[];
  readErrors: ParseIssue[];
  formulaErrors: ParseIssue[];
  warnings: ParseWarning[];
  /** Sheets that were skipped (no items found) */
  skippedSheets: string[];
  /** Per-sheet summary */
  sheetSummaries: SheetSummary[];
  /** Grand totals (quantity × unit price, stored precision) */
  totals: {
    materialTotal: number;
    feeTotal: number;
    itemCount: number;
  };
}

export interface SheetSummary {
  sheetName: string;
  itemCount: number;
  materialTotal: number;
  feeTotal: number;
  subCategories: string[];
}

// ---- Strategy interface for future extensibility ----

export interface ExcelParseStrategy {
  /** Returns true if this strategy can handle the given workbook */
  canHandle(workbook: XLSX.WorkBook): boolean;
  /** Parse the workbook using this strategy */
  parse(workbook: XLSX.WorkBook): ExcelParseResult;
}

// ---- Hungarian budget format strategy ----

/**
 * Column mapping for a sheet — detected dynamically from the header row.
 * Absent columns are -1 (or null for ITEM_NUM).
 * Required: NAME, QUANTITY, UNIT and at least one price column
 * (MAT_UNIT, FEE_UNIT, MAT_TOTAL, FEE_TOTAL or the combined UNIT_PRICE).
 */
interface ColumnMap {
  /** Sequence number column. -1 if absent. */
  SSZ: number;
  /** Item number / type / code column. null if absent. */
  ITEM_NUM: number | null;
  NAME: number;
  QUANTITY: number;
  UNIT: number;
  MAT_UNIT: number;
  FEE_UNIT: number;
  MAT_TOTAL: number;
  FEE_TOTAL: number;
  /**
   * Combined (anyag + díj) unit price. Imported (as material) only when there
   * is no anyag/díj split; with a split it is a cross-check column.
   */
  UNIT_PRICE: number;
  /**
   * Combined line total. With a split it is a cross-check: anyag + díj of the
   * row must add up to it.
   */
  TOTAL: number;
  /** Header text per column (merged for two-row headers). */
  headers: string[];
}

/** Normalize a header cell for matching: lowercase, collapse whitespace, drop trailing ":" / "*". */
function normHeader(c: unknown): string {
  if (typeof c !== "string") return "";
  return c.replace(/\s+/g, " ").replace(/[:*]+$/, "").trim().toLowerCase();
}

const RE_ANYAG = /anyag/;
const RE_DIJ = /(d[ií]j|munkad[ií]j|b[eé]r(?![a-záéíóöőúüű]))/;
// összeg / összesen / érték — but "egységérték" is a unit price, not a total
const RE_OSSZ = /([oö]ssz|(?<!egys[eé]g\s?)[eé]rt[eé]k)/;
const RE_EGYSAR = new RegExp(
  [
    "egys[eé]g\\s*[aá]r",
    "egys[eé]gre",
    "egys[eé]g\\s*[eé]rt[eé]k",
    "egys[eé]gnyi",
    "egys\\.?\\s*[aá]r",
    "egys[.\\s]",
    "^egys[eé]g$",
    "^[aá]r$",
    "(^|\\s)e\\.?\\s?[aá](r|\\.|$|\\s)", // e.ár, e. ár, eár, e.á.
    "\\/\\s*(egys|db|m|me)\\b", //        díj/egység, anyag/db
    "(ft|huf|eur|€)\\s*\\/", //            Ft/db, Ft / m
  ].join("|"),
);
/** A header that is nothing but "Anyag" / "Anyagár" (optionally with a unit in brackets). */
const RE_BARE_MAT = /^anyag(\s*[aá]r)?(\s*\(.+\))?$/;
/** A header that is nothing but "Díj" / "Munkadíj" / "Szerelési díj" / "Bér" / "Munkabér". */
const RE_BARE_FEE = /^((munka|szerel[eé]si\s*)?d[ií]j|(munka)?b[eé]r)(\s*\(.+\))?$/;
/** Header words that make an unmapped column look like it carries money. */
const RE_PRICE_LIKE = /(anyag|d[ií]j|b[eé]r(?![a-záéíóöőúüű])|[aá]r(\s|$|\.)|[oö]ssz|[eé]rt[eé]k|ft|huf|eur|szerel|k[oö]lts[eé]g)/;

/**
 * Role-based header detection.
 * Each cell is classified into a role by matching against text patterns.
 * Works for any layout containing the required columns regardless of order or extra columns.
 */
function detectColumnMap(row: unknown[] | undefined): ColumnMap | null {
  if (!row || row.length < 4) return null;
  const cells = row.map(normHeader);

  // Need at least a few non-empty header-ish cells
  if (cells.filter((c) => c.length > 0).length < 4) return null;

  const map: ColumnMap = {
    SSZ: -1, ITEM_NUM: null, NAME: -1, QUANTITY: -1, UNIT: -1,
    MAT_UNIT: -1, FEE_UNIT: -1, MAT_TOTAL: -1, FEE_TOTAL: -1, UNIT_PRICE: -1, TOTAL: -1,
    headers: row.map((c) => (typeof c === "string" ? c.replace(/\s+/g, " ").trim() : "")),
  };

  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (!c) continue;

    const isAnyag = RE_ANYAG.test(c);
    const isDij = RE_DIJ.test(c);
    const isOssz = RE_OSSZ.test(c);
    const isEgys = RE_EGYSAR.test(c);

    // Totals (checked before unit prices because both contain "anyag"/"díj")
    if (map.MAT_TOTAL < 0 && isAnyag && isOssz) { map.MAT_TOTAL = i; continue; }
    if (map.FEE_TOTAL < 0 && isDij && isOssz) { map.FEE_TOTAL = i; continue; }

    // Split unit prices
    if (map.MAT_UNIT < 0 && isAnyag && !isOssz && (isEgys || /anyag\s*[aá]r/.test(c))) { map.MAT_UNIT = i; continue; }
    if (map.FEE_UNIT < 0 && isDij && !isOssz && (isEgys || /(d[ií]j|munkad[ií]j)\s*(egys|[aá]r)/.test(c))) {
      map.FEE_UNIT = i; continue;
    }

    // Unit — before quantity, so "mennyiségi egység" is not taken as quantity
    if (
      map.UNIT < 0 &&
      /^(egys[eé]g|egys\.?|m\.?\s*e\.?|m[eé]rt[eé]kegys[eé]g|menny(is[eé]gi|\.)?\s*egys(\.|[eé]g)?|unit|me)$/.test(c)
    ) { map.UNIT = i; continue; }

    // Combined price columns (no anyag/díj split)
    if (map.UNIT_PRICE < 0 && !isAnyag && !isDij && /(egys[eé]g\s*[aá]r|egys\.?\s*[aá]r|^[aá]r$|nett[oó]\s*egys)/.test(c)) {
      map.UNIT_PRICE = i; continue;
    }
    if (
      map.TOTAL < 0 && !isAnyag && !isDij &&
      /^(([oö]sszesen|[oö]sszeg|nett[oó]\s*([aá]r|[oö]sszeg|[eé]rt[eé]k)|[aá]r\s*[oö]sszesen|[eé]rt[eé]k|[oö]ssz\.?)( .*)?)$/.test(c)
    ) { map.TOTAL = i; continue; }

    // Sequence number — also match bare "Tétel" / "Sorszám" used as a sequence column
    // in shorter layouts that don't have a separate Tételszám/item-number column.
    if (map.SSZ < 0 && /^(ssz\.?|sorsz[aá]m|s\.\s?sz\.?|sor|#|t[eé]tel|no\.?|sz\.)$/.test(c)) { map.SSZ = i; continue; }

    // Item number / code / type column
    if (
      map.ITEM_NUM === null &&
      /^(t[eé]telsz[aá]m|t[eé]telsz\.?|t[eé]tel\s*sz[aá]ma|t\.?\s?sz\.?|tsz\.?|t[eé]telk[oó]d|t[eé]tel\s*azonos[ií]t[oó]|azonos[ií]t[oó]|normasz[aá]m|t[ií]pus|cikksz[aá]m|cikk\s*sz[aá]m|term[eé]k\s*k[oó]d|k[oó]d|cikk|sku)$/.test(c)
    ) { map.ITEM_NUM = i; continue; }

    // Quantity
    if (map.QUANTITY < 0 && /^(menny|m\.$|db$|darab$|qty|quantity)/.test(c)) { map.QUANTITY = i; continue; }

    // Name (prefer explicit "szöveg"/"megnevezés"/"leírás"/"tétel szövege").
    // Bare "tétel" is intentionally NOT matched here — it is treated as SSZ above.
    if (
      map.NAME < 0 &&
      /(t[eé]tel\s*sz[oö]veg|^sz[oö]veg$|megnevez[eé]s|le[ií]r[aá]s|t[eé]tel\s*neve|description|name|munkanem)/.test(c)
    ) { map.NAME = i; continue; }
  }

  const used = () => new Set<number>([
    map.SSZ, map.ITEM_NUM ?? -1, map.NAME, map.QUANTITY, map.UNIT, map.MAT_UNIT, map.FEE_UNIT,
    map.MAT_TOTAL, map.FEE_TOTAL, map.UNIT_PRICE, map.TOTAL,
  ]);

  // Bare "Anyag" / "Díj" / "Munkadíj" / "Szerelési díj" headers (no "egységár" /
  // "összesen" word): the first one is the unit price, a second one (after the
  // unit price was found) the line total. Only these exact words qualify, so a
  // "Rezsióradíj" or "Bérköltség" column is never taken for a price.
  {
    const taken = used();
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (!c || taken.has(i)) continue;
      if (RE_BARE_FEE.test(c)) {
        if (map.FEE_UNIT < 0) map.FEE_UNIT = i;
        else if (map.FEE_TOTAL < 0) map.FEE_TOTAL = i;
        else continue;
        taken.add(i);
      } else if (RE_BARE_MAT.test(c)) {
        if (map.MAT_UNIT < 0) map.MAT_UNIT = i;
        else if (map.MAT_TOTAL < 0) map.MAT_TOTAL = i;
        else continue;
        taken.add(i);
      }
    }
  }

  // If NAME wasn't matched explicitly, infer it as the first unassigned non-empty header cell.
  if (map.NAME < 0) {
    const taken = used();
    for (let i = 0; i < cells.length; i++) {
      if (taken.has(i)) continue;
      if (cells[i].length > 0 && !RE_PRICE_LIKE.test(cells[i])) { map.NAME = i; break; }
    }
  }

  const hasSplitPrice =
    map.MAT_UNIT >= 0 || map.FEE_UNIT >= 0 || map.MAT_TOTAL >= 0 || map.FEE_TOTAL >= 0;
  if (map.NAME < 0 || map.QUANTITY < 0 || map.UNIT < 0 || (!hasSplitPrice && map.UNIT_PRICE < 0)) {
    return null;
  }
  return map;
}

/** True when the sheet uses the combined (anyag + díj together) single price layout. */
function isCombinedLayout(col: ColumnMap): boolean {
  return col.MAT_UNIT < 0 && col.FEE_UNIT < 0 && col.MAT_TOTAL < 0 && col.FEE_TOTAL < 0 && col.UNIT_PRICE >= 0;
}

const RE_SUBLABEL = /(anyag|d[ií]j|munkad[ií]j|egys[eé]g\s*[aá]r|egys[eé]gre|[oö]sszesen|[oö]sszeg)/;

/**
 * A row directly under a header that only holds price labels such as
 * "Anyag | Díj" or "egységár | összesen" (the second line of a two-row header
 * with merged group cells).
 */
function isSubHeaderRow(row: unknown[] | undefined): boolean {
  if (!row) return false;
  let labels = 0;
  for (const cell of row) {
    if (typeof cell === "number" && cell !== 0) return false;
    const c = normHeader(cell);
    if (c && RE_SUBLABEL.test(c)) labels++;
  }
  return labels >= 2;
}

/**
 * Merges a two-row header into one: group labels of the top row (merged cells
 * only carry a value in their first column) are carried to the right over the
 * columns that have a sub-label, e.g. "Egységár" + "Anyag" → "Egységár Anyag".
 */
function mergeHeaderRows(top: unknown[], bottom: unknown[]): string[] {
  const len = Math.max(top.length, bottom.length);
  const merged: string[] = [];
  let group = "";
  for (let i = 0; i < len; i++) {
    const t = typeof top[i] === "string" ? (top[i] as string).trim() : "";
    const b = typeof bottom[i] === "string" ? (bottom[i] as string).trim() : "";
    if (t) group = b ? t : "";
    const label = t || (b ? group : "");
    merged.push([label, b].filter(Boolean).join(" "));
  }
  return merged;
}

/** Finds the header within the first rows. Returns the last header row index (data starts after it). */
function findHeader(data: unknown[][], maxScan = 30): { col: ColumnMap; lastHeaderRow: number } | null {
  const limit = Math.min(data.length, maxScan);
  for (let i = 0; i < limit; i++) {
    if (isSubHeaderRow(data[i + 1])) {
      const merged = detectColumnMap(mergeHeaderRows(data[i] ?? [], data[i + 1] ?? []));
      if (merged) return { col: merged, lastHeaderRow: i + 1 };
    }
    const single = detectColumnMap(data[i]);
    if (single) return { col: single, lastHeaderRow: i };
  }
  return null;
}

/** A repeated header row inside the data area (printed on every page). Never contains numbers. */
function isRepeatedHeaderRow(row: unknown[]): boolean {
  if (row.some((c) => typeof c === "number" && c !== 0)) return false;
  return detectColumnMap(row) !== null || isSubHeaderRow(row);
}

/** Sheets to skip (no budget items expected) */
const SKIP_SHEET_PATTERNS = [
  /z[aá]rad[eé]k/i,
  /fejezet\s*[oö]sszesít/i,
  /[oö]sszesít[oő]/i,
  /^munkanem\s*[oö]sszesít/i,
  /fedlap/i,
  /summary/i,
  /cover/i,
];

function shouldSkipSheet(name: string): boolean {
  return SKIP_SHEET_PATTERNS.some((p) => p.test(name));
}

function isEmptyCell(val: unknown): boolean {
  return val === "" || val === undefined || val === null || val === 0 ||
    (typeof val === "string" && val.trim() === "");
}

function cellText(val: unknown): string {
  if (val === null || val === undefined) return "";
  return String(val).replace(/\s+/g, " ").trim();
}

// ---- Numbers ----

/** Unit / currency words that may follow a number written as text ("12 500 Ft/db", "10 db"). */
const RE_NUMBER_SUFFIX =
  /^(ft\.?|huf|eur|€)?(\/?(db|m|m2|m3|m²|m³|fm|lm|klt|kg|t|l|ó|óra|pár|cs|kpl|készlet|egység|me))?$/i;

interface NumericCell {
  /** Parsed value; null when the cell is empty or unreadable. */
  value: number | null;
  /** True when the cell holds something that is not a readable number. */
  invalid: boolean;
  /** Original content, for error messages. */
  raw: string;
}

const EMPTY_CELL: NumericCell = { value: null, invalid: false, raw: "" };

/**
 * Parses a numeric cell. Accepts numbers and Hungarian/English formatted text:
 * "1 234,56", "1.234,56", "1,234.56", "12 500 Ft", "2 500 Ft/db", "12500,-",
 * "−3". Anything else that is not empty is reported as invalid — never
 * silently read as 0.
 */
function readNumericCell(val: unknown): NumericCell {
  if (val === null || val === undefined) return EMPTY_CELL;
  if (typeof val === "number") {
    return Number.isFinite(val)
      ? { value: val, invalid: false, raw: String(val) }
      : { value: null, invalid: true, raw: String(val) };
  }
  if (typeof val === "boolean") return { value: null, invalid: true, raw: String(val) };
  const raw = String(val).trim();
  if (raw === "" || /^[-–—]$/.test(raw)) return EMPTY_CELL;

  let s = raw
    .replace(/[\s   ]/g, "")
    .replace(/[−–—]/g, "-")
    .replace(/[,.]-$/, ""); // 12500,- / 12500.-
  // Leading currency: "Ft 1 000", "€12,50"
  s = s.replace(/^(ft\.?|huf|eur|€)/i, "");
  const match = s.match(/^([+-]?[\d.,]*\d[\d.,]*)(.*)$/);
  if (!match || !RE_NUMBER_SUFFIX.test(match[2])) return { value: null, invalid: true, raw };
  let n = match[1];

  const lastComma = n.lastIndexOf(",");
  const lastDot = n.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    // The separator that comes last is the decimal one.
    n = lastComma > lastDot ? n.replace(/\./g, "").replace(",", ".") : n.replace(/,/g, "");
  } else if (lastComma >= 0) {
    n = (n.match(/,/g)?.length ?? 0) > 1 ? n.replace(/,/g, "") : n.replace(",", ".");
  } else if ((n.match(/\./g)?.length ?? 0) > 1) {
    n = n.replace(/\./g, ""); // 1.234.567
  }
  const value = Number(n);
  return Number.isFinite(value) ? { value, invalid: false, raw } : { value: null, invalid: true, raw };
}

function parseNumber(val: unknown): number | null {
  return readNumericCell(val).value;
}

function toNumber(val: unknown): number {
  return parseNumber(val) ?? 0;
}

/** Unit price columns — a category row has none of these filled (totals may hold a subtotal). */
function priceColumns(col: ColumnMap): number[] {
  return [col.MAT_UNIT, col.FEE_UNIT, col.UNIT_PRICE].filter((c) => c >= 0);
}

/** "1 | 2 | 3 | 4 …" column-numbering row printed under many headers. */
function isColumnNumberingRow(row: unknown[]): boolean {
  const values = row.filter((c) => !isEmptyCell(c));
  if (values.length < 4) return false;
  let prev = 0;
  for (const v of values) {
    const n = parseNumber(v);
    if (n === null || !Number.isInteger(n) || n <= prev || n > 40) return false;
    prev = n;
  }
  return true;
}

function isSummaryRow(row: unknown[], col: ColumnMap): boolean {
  // A row with a quantity and a unit is an item, even if its text contains "összesen".
  if (toNumber(row[col.QUANTITY]) !== 0 && cellText(row[col.UNIT])) return false;

  const check = (text: string) => {
    const t = text.toLowerCase();
    return (
      /fejezet\s*[oö]sszesen/.test(t) ||
      /[oö]sszesen\s*:?/.test(t) ||
      /mind[oö]sszesen/.test(t) ||
      /^nett[oó]\b/.test(t) ||
      /^br[uú]tt[oó]\b/.test(t) ||
      /(^|[^a-záéíóöőúüű])[aá]fa(?![a-záéíóöőúüű])/.test(t) ||
      /total\b/.test(t)
    );
  };
  if (check(cellText(row[col.NAME]))) return true;
  // Some formats place the summary text in the sequence / item-number column
  if (col.SSZ >= 0 && check(cellText(row[col.SSZ]))) return true;
  if (col.ITEM_NUM !== null && check(cellText(row[col.ITEM_NUM]))) return true;
  return false;
}

/**
 * Category (sub-section) row: no quantity, no price, no unit, but some text in
 * the sequence / item-number / name columns.
 */
function isCategoryRow(row: unknown[], col: ColumnMap): boolean {
  const numericEmpty =
    isEmptyCell(row[col.QUANTITY]) &&
    priceColumns(col).every((c) => isEmptyCell(row[c]));
  if (!numericEmpty) return false;
  if (cellText(row[col.UNIT])) return false;
  return /\p{L}/u.test(getCategoryName(row, col));
}

/**
 * Category name from the sequence / item-number / name cells, e.g.
 * ["", "71", "Elektromosenergia-ellátás"] → "71 Elektromosenergia-ellátás".
 */
function getCategoryName(row: unknown[], col: ColumnMap): string {
  const parts: string[] = [];
  for (const idx of [col.SSZ, col.ITEM_NUM ?? -1, col.NAME]) {
    if (idx < 0) continue;
    const text = cellText(row[idx]);
    if (text && !parts.includes(text)) parts.push(text);
  }
  return parts.join(" ");
}

function isDataRow(row: unknown[], col: ColumnMap): boolean {
  const name = cellText(row[col.NAME]);
  if (!name) return false;

  const unit = cellText(row[col.UNIT]);
  const qty = toNumber(row[col.QUANTITY]);
  const sszText = col.SSZ >= 0 ? cellText(row[col.SSZ]) : "";
  const itemNumber = col.ITEM_NUM !== null ? cellText(row[col.ITEM_NUM]) : "";

  // A non-numeric sequence cell with a summary keyword is a summary, not data
  if (sszText && parseNumber(sszText) === null && /[oö]ssz|nett[oó]|br[uú]tt[oó]|[aá]fa/i.test(sszText)) {
    return false;
  }

  if (qty !== 0) {
    // Without a sequence column we still want a unit to be reasonably sure it is an item.
    return col.SSZ >= 0 || unit.length > 0;
  }

  // Zero / missing / unreadable quantity: keep the row when it clearly is an item
  // (unit + identifier), so a quantity zeroed out in an offer shows up as a change
  // instead of a missing item — and an unreadable quantity is reported, not dropped.
  return unit.length > 0 && (itemNumber.length > 0 || parseNumber(sszText) !== null);
}

/** Collects formula error cells (#REF!, #DIV/0! …) as "row:col" → error text. */
function collectErrorCells(ws: XLSX.WorkSheet): Map<string, string> {
  const errors = new Map<string, string>();
  for (const key of Object.keys(ws)) {
    if (key.startsWith("!")) continue;
    const cell = ws[key] as XLSX.CellObject | undefined;
    if (cell?.t !== "e") continue;
    const addr = XLSX.utils.decode_cell(key);
    errors.set(`${addr.r}:${addr.c}`, cell.w ?? "#HIBA");
  }
  return errors;
}

/** A sheet with no recognisable header but real tabular content (so it is not a cover / notes sheet). */
function looksLikeDataSheet(data: unknown[][]): boolean {
  let rows = 0;
  for (const row of data) {
    const filled = row.filter((c) => !isEmptyCell(c));
    if (filled.length >= 3 && filled.some((c) => parseNumber(c) !== null)) rows++;
    if (rows >= 3) return true;
  }
  return false;
}

// ---- Formatting for messages ----

function fmtNum(n: number, maxFraction = 2): string {
  return new Intl.NumberFormat("hu-HU", { maximumFractionDigits: maxFraction }).format(n);
}
function fmtFt(n: number): string {
  return `${fmtNum(n)} Ft`;
}

/** Tolerance for "the Excel total disagrees with quantity × unit price" (display rounding in Excel). */
const MISMATCH_TOLERANCE = 1;

interface PriceComponent {
  /** Short name for notes: "anyag" | "díj" | "ár". */
  name: string;
  /** "anyag egységár" | "díj egységár" | "egységár" */
  unitLabel: string;
  /** "anyag összeg" | "díj összeg" | "sorösszeg" */
  totalLabel: string;
  unitCol: number;
  totalCol: number;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

interface PriceResolution {
  unitPrice: number;
  /** Normalised line total that will be stored. */
  total: number;
  /** The Excel total (null when no total column / empty cell). */
  excelTotal: number | null;
  derived: boolean;
  /** Stored line total minus the Excel's own value (rounding effect only). */
  roundingDelta: number;
}

/** Per-sheet accumulator for issues that are reported once per sheet. */
interface SheetStats {
  derivedFromMissingColumn: Map<PriceComponent, { count: number; amount: number }>;
  roundingDelta: number;
  roundingRows: number;
  /** Unmapped, price-like header columns that hold numbers: col → { count, sum } */
  unmappedNumeric: Map<number, { count: number; sum: number }>;
}

export class HungarianBudgetStrategy implements ExcelParseStrategy {
  canHandle(workbook: XLSX.WorkBook): boolean {
    for (const name of workbook.SheetNames) {
      const ws = workbook.Sheets[name];
      if (!ws) continue;
      const data = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" }) as unknown[][];
      if (findHeader(data, 20)) return true;
    }
    // Also check for "Fejezet összesítő" or "Záradék" sheets
    return workbook.SheetNames.some(
      (n) => /fejezet/i.test(n) || /z[aá]rad[eé]k/i.test(n)
    );
  }

  parse(workbook: XLSX.WorkBook): ExcelParseResult {
    const items: ParsedBudgetItem[] = [];
    const readErrors: ParseIssue[] = [];
    const formulaErrors: ParseIssue[] = [];
    const skippedSheets: string[] = [];
    const sheetSummaries: SheetSummary[] = [];

    for (const sheetName of workbook.SheetNames) {
      if (shouldSkipSheet(sheetName)) {
        skippedSheets.push(sheetName);
        continue;
      }

      const ws = workbook.Sheets[sheetName];
      if (!ws) {
        skippedSheets.push(sheetName);
        continue;
      }

      const data = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", blankrows: true }) as unknown[][];
      const header = data.length > 0 ? findHeader(data) : null;
      // sheet_to_json starts at the sheet's first used row / column
      const range = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]) : null;
      const rowOffset = range?.s.r ?? 0;
      const colOffset = range?.s.c ?? 0;

      // No recognizable header in this sheet — skip it, but never silently when it holds data.
      if (!header) {
        skippedSheets.push(sheetName);
        if (looksLikeDataSheet(data)) {
          readErrors.push({
            sheet: sheetName,
            row: 0,
            message:
              "A munkalapon nem található felismerhető tételfejléc (megnevezés, mennyiség, egység és ár oszlopok), " +
              "pedig számokat tartalmazó sorok vannak rajta — a munkalap tartalma NEM került importálásra.",
          });
        }
        continue;
      }

      const { col, lastHeaderRow } = header;
      const headerRow = rowOffset + lastHeaderRow + 1;
      const errorCells = collectErrorCells(ws);
      const combined = isCombinedLayout(col);
      const colName = (c: number) => XLSX.utils.encode_col(colOffset + c);
      const headerLabel = (c: number) => col.headers[c] || `${colName(c)} oszlop`;

      if (combined) {
        readErrors.push({
          sheet: sheetName,
          row: headerRow,
          message:
            "Egyösszegű egységár (anyag/díj bontás nélkül): az ár az anyag egységár mezőbe került",
        });
      } else {
        if (col.MAT_UNIT < 0 && col.MAT_TOTAL < 0) {
          readErrors.push({
            sheet: sheetName,
            row: headerRow,
            message:
              "A fejlécben nem található anyag ár oszlop (anyag egységár / anyag összesen) — a munkalap tételeinek anyagára 0 Ft.",
          });
        }
        if (col.FEE_UNIT < 0 && col.FEE_TOTAL < 0) {
          readErrors.push({
            sheet: sheetName,
            row: headerRow,
            message:
              "A fejlécben nem található díj oszlop (díj / munkadíj egységár vagy összesen) — a munkalap tételeinek díja 0 Ft.",
          });
        }
      }

      const components: { material: PriceComponent; fee: PriceComponent | null } = combined
        ? {
            material: { name: "ár", unitLabel: "egységár", totalLabel: "sorösszeg", unitCol: col.UNIT_PRICE, totalCol: col.TOTAL },
            fee: null,
          }
        : {
            material: { name: "anyag", unitLabel: "anyag egységár", totalLabel: "anyag összeg", unitCol: col.MAT_UNIT, totalCol: col.MAT_TOTAL },
            fee: { name: "díj", unitLabel: "díj egységár", totalLabel: "díj összeg", unitCol: col.FEE_UNIT, totalCol: col.FEE_TOTAL },
          };
      // With an anyag/díj split the combined columns are cross-checks only.
      const checkTotalCol = combined ? -1 : col.TOTAL;

      // Price-like header columns that no role was assigned to.
      const assigned = new Set<number>([
        col.SSZ, col.ITEM_NUM ?? -1, col.NAME, col.QUANTITY, col.UNIT, col.MAT_UNIT, col.FEE_UNIT,
        col.MAT_TOTAL, col.FEE_TOTAL, col.UNIT_PRICE, col.TOTAL,
      ]);
      const unmappedPriceCols = col.headers
        .map((h, i) => ({ h: normHeader(h), i }))
        .filter(({ h, i }) => h && !assigned.has(i) && RE_PRICE_LIKE.test(h))
        .map(({ i }) => i);

      const stats: SheetStats = {
        derivedFromMissingColumn: new Map(),
        roundingDelta: 0,
        roundingRows: 0,
        unmappedNumeric: new Map(),
      };

      let currentSubCategory: string | null = null;
      let sheetItemCount = 0;
      let sheetMaterialTotal = 0;
      let sheetFeeTotal = 0;
      const subCategories: Set<string> = new Set();
      let seqCounter = 0;

      for (let rowIdx = lastHeaderRow + 1; rowIdx < data.length; rowIdx++) {
        const row = data[rowIdx];
        if (!row || row.every((c) => isEmptyCell(c))) continue;
        const excelRow = rowOffset + rowIdx + 1;

        // Repeated header rows (e.g. on every printed page) and column numbering
        if (isRepeatedHeaderRow(row) || isColumnNumberingRow(row)) continue;

        if (isSummaryRow(row, col)) continue;

        if (isCategoryRow(row, col)) {
          currentSubCategory = getCategoryName(row, col);
          subCategories.add(currentSubCategory);
          continue;
        }

        if (isDataRow(row, col)) {
          seqCounter++;
          const rowIssues = { read: [] as string[], formula: [] as string[] };
          const priceNotes: string[] = [];

          const qtyCell = readNumericCell(row[col.QUANTITY]);
          if (qtyCell.invalid) {
            rowIssues.read.push(`Nem értelmezhető mennyiség: „${qtyCell.raw}” — 0 mennyiséggel importálva`);
            priceNotes.push("nem értelmezhető mennyiség");
          }
          const rawQuantity = qtyCell.value ?? 0;
          const quantity = normalizeQuantity(rawQuantity);

          const resolve = (comp: PriceComponent): PriceResolution => {
            const unitCell = comp.unitCol >= 0 ? readNumericCell(row[comp.unitCol]) : EMPTY_CELL;
            const totalCell = comp.totalCol >= 0 ? readNumericCell(row[comp.totalCol]) : EMPTY_CELL;
            if (unitCell.invalid) {
              rowIssues.read.push(`Nem értelmezhető ${comp.unitLabel}: „${unitCell.raw}”`);
              priceNotes.push(`nem értelmezhető ${comp.unitLabel}`);
            }
            if (totalCell.invalid) {
              rowIssues.read.push(`Nem értelmezhető ${comp.totalLabel}: „${totalCell.raw}”`);
              priceNotes.push(`nem értelmezhető ${comp.totalLabel}`);
            }

            const rawUnit = unitCell.value ?? 0;
            const excelTotal = totalCell.value;
            let unit = rawUnit;
            let derived = false;

            if (rawUnit === 0 && excelTotal !== null && excelTotal !== 0) {
              if (rawQuantity !== 0) {
                unit = excelTotal / rawQuantity;
                derived = true;
              } else {
                rowIssues.formula.push(
                  `${capitalize(comp.totalLabel)} az Excelben ${fmtFt(excelTotal)}, de a mennyiség 0 — ${comp.unitLabel} nem számítható, ezért 0 Ft-tal került be`,
                );
                priceNotes.push(`${comp.name}: Excel összeg ${fmtFt(excelTotal)} mennyiség nélkül`);
              }
            }

            const unitPrice = normalizeUnitPrice(unit);
            const total = lineTotal(quantity, unitPrice);

            if (derived) {
              priceNotes.push(
                `${comp.unitLabel} a sorösszegből számítva (${fmtFt(excelTotal!)} / ${fmtNum(rawQuantity, 4)} = ${fmtNum(unitPrice)} Ft)`,
              );
              if (comp.unitCol >= 0) {
                rowIssues.formula.push(
                  `${capitalize(comp.unitLabel)} üres vagy 0, ezért a(z) „${headerLabel(comp.totalCol)}” értékéből számoltuk: ` +
                  `${fmtFt(excelTotal!)} / ${fmtNum(rawQuantity, 4)} = ${fmtNum(unitPrice)} Ft`,
                );
              } else {
                const agg = stats.derivedFromMissingColumn.get(comp) ?? { count: 0, amount: 0 };
                agg.count++;
                agg.amount += total;
                stats.derivedFromMissingColumn.set(comp, agg);
              }
              return { unitPrice, total, excelTotal, derived, roundingDelta: total - excelTotal! };
            }

            if (excelTotal !== null) {
              const excelComputed = rawQuantity * rawUnit;
              if (Math.abs(excelComputed - excelTotal) > MISMATCH_TOLERANCE) {
                rowIssues.formula.push(
                  `${capitalize(comp.totalLabel)} eltérés az Excelben: mennyiség × egységár = ${fmtFt(excelComputed)}, ` +
                  `a(z) „${headerLabel(comp.totalCol)}” cellában ${fmtFt(excelTotal)}. Importált érték: ${fmtFt(total)} (mennyiség × egységár)`,
                );
                priceNotes.push(`${comp.name}: Excel összeg ${fmtFt(excelTotal)}, importált ${fmtFt(total)}`);
              }
            }
            return { unitPrice, total, excelTotal, derived, roundingDelta: total - rawQuantity * rawUnit };
          };

          const material = resolve(components.material);
          const fee = components.fee
            ? resolve(components.fee)
            : { unitPrice: 0, total: 0, excelTotal: null, derived: false, roundingDelta: 0 };

          // Cross-check against the Excel's combined line total (anyag + díj), when present.
          if (checkTotalCol >= 0) {
            const lineCell = readNumericCell(row[checkTotalCol]);
            const expected = lineCell.value;
            if (expected !== null) {
              const excelOwn = (material.excelTotal ?? material.total) + (fee.excelTotal ?? fee.total);
              const imported = material.total + fee.total;
              // Some layouts put the unit price sum (anyag + díj egységár) under "Összesen".
              const isUnitPriceSum = Math.abs(material.unitPrice + fee.unitPrice - expected) <= MISMATCH_TOLERANCE;
              if (
                !isUnitPriceSum &&
                Math.abs(imported - expected) > MISMATCH_TOLERANCE &&
                Math.abs(excelOwn - expected) > MISMATCH_TOLERANCE
              ) {
                rowIssues.formula.push(
                  `Sorösszeg eltérés: a(z) „${headerLabel(checkTotalCol)}” cellában ${fmtFt(expected)}, az importált anyag + díj összesen ${fmtFt(imported)}`,
                );
                priceNotes.push(`sorösszeg: Excel ${fmtFt(expected)}, importált ${fmtFt(imported)}`);
              }
            }
          }

          // Rounding to the stored precision (reported once per sheet if it matters).
          const roundingDelta = material.roundingDelta + fee.roundingDelta;
          if (Math.abs(roundingDelta) >= 0.005) {
            stats.roundingDelta += roundingDelta;
            stats.roundingRows++;
          }

          // Numbers in price-like columns nobody imports.
          for (const c of unmappedPriceCols) {
            const v = readNumericCell(row[c]).value;
            if (v === null || v === 0) continue;
            const agg = stats.unmappedNumeric.get(c) ?? { count: 0, sum: 0 };
            agg.count++;
            agg.sum += v;
            stats.unmappedNumeric.set(c, agg);
          }

          // Formula errors in the quantity / price cells (read back as empty)
          for (const [label, c] of [
            ["mennyiség", col.QUANTITY],
            [components.material.unitLabel, components.material.unitCol],
            [components.material.totalLabel, components.material.totalCol],
            ["díj egységár", components.fee?.unitCol ?? -1],
            ["díj összeg", components.fee?.totalCol ?? -1],
          ] as const) {
            const err = c >= 0 ? errorCells.get(`${rowOffset + rowIdx}:${colOffset + c}`) : undefined;
            if (err) {
              rowIssues.formula.push(`Hibás képlet (${err}) a(z) ${label} cellában — üres értékként kezelve`);
              priceNotes.push(`hibás képlet: ${label}`);
            }
          }

          for (const message of rowIssues.read) {
            readErrors.push({ sheet: sheetName, row: excelRow, message, rawData: row.slice(0, 12) });
          }
          for (const message of rowIssues.formula) {
            formulaErrors.push({ sheet: sheetName, row: excelRow, message, rawData: row.slice(0, 12) });
          }

          items.push({
            sequenceNo: seqCounter,
            itemNumber: col.ITEM_NUM !== null ? cellText(row[col.ITEM_NUM]) : "",
            name: String(row[col.NAME] ?? "").trim(),
            quantity,
            unit: cellText(row[col.UNIT]),
            materialUnitPrice: material.unitPrice,
            feeUnitPrice: fee.unitPrice,
            materialTotal: material.total,
            feeTotal: fee.total,
            excelMaterialTotal: material.excelTotal,
            excelFeeTotal: fee.excelTotal,
            priceNotes,
            mainCategory: sheetName,
            subCategory: currentSubCategory,
            sourceSheet: sheetName,
            sourceRow: excelRow,
          });

          sheetItemCount++;
          sheetMaterialTotal += material.total;
          sheetFeeTotal += fee.total;
          continue;
        }

        // Non-empty row that's not recognized
        const nonEmpty = row.filter((c) => !isEmptyCell(c));
        if (nonEmpty.length > 1) {
          readErrors.push({
            sheet: sheetName,
            row: excelRow,
            message: "Nem felismerhető sor: nem tétel, nem kategória és nem összesítő sor — kihagyva",
            rawData: row.slice(0, 12),
          });
        }
      }

      // ---- Sheet-level reports ----
      for (const [comp, agg] of stats.derivedFromMissingColumn) {
        readErrors.push({
          sheet: sheetName,
          row: headerRow,
          message:
            `A(z) ${comp.unitLabel} oszlopa nem azonosítható a fejlécben, ezért a(z) ${comp.unitLabel}at ` +
            `a(z) „${headerLabel(comp.totalCol)}” oszlopból számoltuk (összeg / mennyiség) — ` +
            `${agg.count} tétel, összesen ${fmtFt(agg.amount)}. Ellenőrizd a fejlécet!`,
        });
      }
      for (const [c, agg] of stats.unmappedNumeric) {
        readErrors.push({
          sheet: sheetName,
          row: headerRow,
          message:
            `A(z) „${headerLabel(c)}” oszlop (${colName(c)}) ${agg.count} tételsorban számot tartalmaz ` +
            `(összesen ${fmtNum(agg.sum)}), de nem azonosítható ár- vagy mennyiségoszlopként — ` +
            `az értékei NEM kerültek importálásra.`,
        });
      }
      if (Math.abs(stats.roundingDelta) >= MISMATCH_TOLERANCE) {
        formulaErrors.push({
          sheet: sheetName,
          row: 0,
          message:
            `Kerekítés: a mennyiségeket ${QUANTITY_SCALE}, az egységárakat ${PRICE_SCALE} tizedesjegyre kerekítve tároljuk; ` +
            `ez ${stats.roundingRows} tételnél összesen ${fmtFt(stats.roundingDelta)} eltérést okoz az Excel értékeihez képest.`,
        });
      }

      if (sheetItemCount === 0) {
        skippedSheets.push(sheetName);
      } else {
        sheetSummaries.push({
          sheetName,
          itemCount: sheetItemCount,
          materialTotal: sheetMaterialTotal,
          feeTotal: sheetFeeTotal,
          subCategories: Array.from(subCategories),
        });
      }
    }

    return {
      items,
      readErrors,
      formulaErrors,
      warnings: [...readErrors, ...formulaErrors],
      skippedSheets,
      sheetSummaries,
      totals: {
        materialTotal: items.reduce((s, i) => s + i.materialTotal, 0),
        feeTotal: items.reduce((s, i) => s + i.feeTotal, 0),
        itemCount: items.length,
      },
    };
  }
}

// ---- Main parse function ----

const strategies: ExcelParseStrategy[] = [new HungarianBudgetStrategy()];

/**
 * Register an additional parse strategy.
 * Strategies are tested in registration order; first match wins.
 */
export function registerStrategy(strategy: ExcelParseStrategy): void {
  strategies.push(strategy);
}

/**
 * Parse an Excel file buffer into budget items.
 * Automatically selects the appropriate parsing strategy.
 */
export function parseExcelBuffer(buffer: ArrayBuffer): ExcelParseResult {
  const workbook = XLSX.read(buffer, { type: "array" });

  for (const strategy of strategies) {
    if (strategy.canHandle(workbook)) {
      return strategy.parse(workbook);
    }
  }

  // Fallback: try Hungarian strategy anyway (most common use case)
  return new HungarianBudgetStrategy().parse(workbook);
}
