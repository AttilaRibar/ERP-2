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
 */
import * as XLSX from "xlsx";

// ---- Public types ----

/** A single parsed budget line item */
export interface ParsedBudgetItem {
  sequenceNo: number;
  itemNumber: string;
  name: string;
  quantity: number;
  unit: string;
  materialUnitPrice: number;
  feeUnitPrice: number;
  /** Computed: quantity × materialUnitPrice */
  materialTotal: number;
  /** Computed: quantity × feeUnitPrice */
  feeTotal: number;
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

/** Detailed parser diagnostic tied to a concrete Excel row. */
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
  /** Grand totals */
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
 * (MAT_UNIT, FEE_UNIT or the combined UNIT_PRICE).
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
  /** Combined (anyag + díj) unit price — only used when MAT_UNIT/FEE_UNIT are absent. */
  UNIT_PRICE: number;
  /** Combined line total — only used together with UNIT_PRICE. */
  TOTAL: number;
}

/** Normalize a header cell for matching: lowercase, collapse whitespace, drop trailing ":" / "*". */
function normHeader(c: unknown): string {
  if (typeof c !== "string") return "";
  return c.replace(/\s+/g, " ").replace(/[:*]+$/, "").trim().toLowerCase();
}

const RE_ANYAG = /anyag/;
const RE_DIJ = /(d[ií]j|munkad[ií]j|b[eé]r)/;
const RE_OSSZ = /([oö]ssz|[eé]rt[eé]k)/; // összeg / összesen / érték
const RE_EGYSAR = /(egys[eé]g\s*[aá]r|egys[eé]gre|egys\.?\s*[aá]r|egys[.\s]|^egys[eé]g$|^[aá]r$|(^|\s)e\.?\s?[aá]r)/;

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

  // If NAME wasn't matched explicitly, infer it as the first unassigned non-empty header cell.
  if (map.NAME < 0) {
    const used = new Set<number>([
      map.SSZ, map.ITEM_NUM ?? -1, map.QUANTITY, map.UNIT, map.MAT_UNIT, map.FEE_UNIT,
      map.MAT_TOTAL, map.FEE_TOTAL, map.UNIT_PRICE, map.TOTAL,
    ]);
    for (let i = 0; i < cells.length; i++) {
      if (used.has(i)) continue;
      if (cells[i].length > 0) { map.NAME = i; break; }
    }
  }

  const hasSplitPrice = map.MAT_UNIT >= 0 || map.FEE_UNIT >= 0;
  if (map.NAME < 0 || map.QUANTITY < 0 || map.UNIT < 0 || (!hasSplitPrice && map.UNIT_PRICE < 0)) {
    return null;
  }
  // The combined columns only matter when there is no anyag/díj split.
  if (hasSplitPrice) {
    map.UNIT_PRICE = -1;
    map.TOTAL = -1;
  }
  return map;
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

/**
 * Parses a numeric cell. Accepts numbers and Hungarian/English formatted text:
 * "1 234,56", "1.234,56", "1,234.56", "12 500 Ft", "−3". Returns null when the
 * cell holds no number.
 */
function parseNumber(val: unknown): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val !== "string") return null;
  let s = val
    .replace(/[\s  ]/g, "")
    .replace(/[−–]/g, "-")
    .replace(/(ft|huf|eur|€|\/[a-z0-9]+)$/i, "");
  if (!s || s === "-") return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    // The separator that comes last is the decimal one.
    s = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma >= 0) {
    s = (s.match(/,/g)?.length ?? 0) > 1 ? s.replace(/,/g, "") : s.replace(",", ".");
  } else if ((s.match(/\./g)?.length ?? 0) > 1) {
    s = s.replace(/\./g, ""); // 1.234.567
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function toNumber(val: unknown): number {
  return parseNumber(val) ?? 0;
}

/** Returns true if a cell contains an explicit numeric value (including an explicit 0). */
function hasNumericValue(val: unknown): boolean {
  return parseNumber(val) !== null;
}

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

  // Zero / missing quantity: keep the row when it clearly is an item (unit + identifier),
  // so a quantity zeroed out in an offer shows up as a change instead of a missing item.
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
      // No recognizable header in this sheet — skip it
      if (!header) {
        skippedSheets.push(sheetName);
        continue;
      }

      const { col, lastHeaderRow } = header;
      const errorCells = collectErrorCells(ws);
      // sheet_to_json starts at the sheet's first used row / column
      const range = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]) : null;
      const rowOffset = range?.s.r ?? 0;
      const colOffset = range?.s.c ?? 0;

      if (col.UNIT_PRICE >= 0) {
        readErrors.push({
          sheet: sheetName,
          row: rowOffset + lastHeaderRow + 1,
          message:
            "Egyösszegű egységár (anyag/díj bontás nélkül): az ár az anyag egységár mezőbe került",
        });
      }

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
        if (detectColumnMap(row) || isSubHeaderRow(row) || isColumnNumberingRow(row)) continue;

        if (isSummaryRow(row, col)) continue;

        if (isCategoryRow(row, col)) {
          currentSubCategory = getCategoryName(row, col);
          subCategories.add(currentSubCategory);
          continue;
        }

        if (isDataRow(row, col)) {
          seqCounter++;
          const quantity = toNumber(row[col.QUANTITY]);
          const combined = col.UNIT_PRICE >= 0;
          const matUnit = toNumber(row[combined ? col.UNIT_PRICE : col.MAT_UNIT]);
          const feeUnit = combined ? 0 : toNumber(row[col.FEE_UNIT]);
          const computedMatTotal = quantity * matUnit;
          const computedFeeTotal = quantity * feeUnit;

          // Prefer the Excel-stored total when the cell explicitly contains a number
          // (including an explicit 0 — e.g. "K"-marked rows manually zeroed out).
          const matTotalCol = combined ? col.TOTAL : col.MAT_TOTAL;
          const matTotalCell = matTotalCol >= 0 ? row[matTotalCol] : undefined;
          const feeTotalCell = !combined && col.FEE_TOTAL >= 0 ? row[col.FEE_TOTAL] : undefined;
          const matTotal = hasNumericValue(matTotalCell) ? toNumber(matTotalCell) : computedMatTotal;
          const feeTotal = hasNumericValue(feeTotalCell) ? toNumber(feeTotalCell) : computedFeeTotal;

          // Warn when the stored Excel total disagrees with the computed value
          // AND the unit price is non-zero (zero-priced items legitimately have 0 totals).
          if (hasNumericValue(matTotalCell) && matUnit !== 0 && Math.abs(computedMatTotal - matTotal) > 1) {
            formulaErrors.push({
              sheet: sheetName,
              row: excelRow,
              message: `${combined ? "Összeg" : "Anyag összeg"} eltérés: számított ${computedMatTotal} vs Excel ${matTotal} (Excel érték használva)`,
              rawData: row.slice(0, 10),
            });
          }
          if (hasNumericValue(feeTotalCell) && feeUnit !== 0 && Math.abs(computedFeeTotal - feeTotal) > 1) {
            formulaErrors.push({
              sheet: sheetName,
              row: excelRow,
              message: `Díj összeg eltérés: számított ${computedFeeTotal} vs Excel ${feeTotal} (Excel érték használva)`,
              rawData: row.slice(0, 10),
            });
          }

          // Formula errors in the quantity / price cells (read back as empty → 0)
          for (const [label, c] of [
            ["mennyiség", col.QUANTITY],
            ["anyag egységár", combined ? col.UNIT_PRICE : col.MAT_UNIT],
            ["díj egységár", combined ? -1 : col.FEE_UNIT],
          ] as const) {
            const err = c >= 0 ? errorCells.get(`${rowOffset + rowIdx}:${colOffset + c}`) : undefined;
            if (err) {
              formulaErrors.push({
                sheet: sheetName,
                row: excelRow,
                message: `Hibás képlet (${err}) a(z) ${label} cellában — 0 értékkel importálva`,
                rawData: row.slice(0, 10),
              });
            }
          }

          items.push({
            sequenceNo: seqCounter,
            itemNumber: col.ITEM_NUM !== null ? cellText(row[col.ITEM_NUM]) : "",
            name: String(row[col.NAME] ?? "").trim(),
            quantity,
            unit: cellText(row[col.UNIT]),
            materialUnitPrice: matUnit,
            feeUnitPrice: feeUnit,
            materialTotal: matTotal,
            feeTotal: feeTotal,
            mainCategory: sheetName,
            subCategory: currentSubCategory,
            sourceSheet: sheetName,
            sourceRow: excelRow,
          });

          sheetItemCount++;
          sheetMaterialTotal += matTotal;
          sheetFeeTotal += feeTotal;
          continue;
        }

        // Non-empty row that's not recognized
        const nonEmpty = row.filter((c) => !isEmptyCell(c));
        if (nonEmpty.length > 1) {
          readErrors.push({
            sheet: sheetName,
            row: excelRow,
            message: "Nem felismerhető sor: nem tétel, nem kategória és nem összesítő sor — kihagyva",
            rawData: row.slice(0, 10),
          });
        }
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
