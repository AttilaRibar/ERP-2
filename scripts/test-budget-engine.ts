// Regression checks for the budget import / matching / comparison engine.
//   npx tsx scripts/test-budget-engine.ts

import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { parseExcelBuffer } from "@/lib/import/excel-parser";
import { mapParsedDataToBudget } from "@/lib/import/budget-mapper";
import { alignWithParent, nameSimilarity } from "@/lib/budget/item-matcher";
import { compareVersionContents, compareManyVersionContents } from "@/lib/budget/compare";
import type { ReconstructedItem, ReconstructedSection } from "@/lib/budget/types";
import { computeItemTotals, roundTo, toDecimalString, totalsMatch } from "@/lib/budget/money";
import { validateVersionContent } from "@/lib/budget/storage";
import type { ExcelParseResult } from "@/lib/import/excel-parser";

let failures = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`ok   - ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL - ${name}\n${(err as Error).stack}`);
  }
}

function book(sheets: Record<string, { aoa: unknown[][]; origin?: string; errors?: string[]; merges?: XLSX.Range[] }>): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  for (const [name, def] of Object.entries(sheets)) {
    const ws = def.origin
      ? XLSX.utils.sheet_add_aoa({} as XLSX.WorkSheet, def.aoa, { origin: def.origin })
      : XLSX.utils.aoa_to_sheet(def.aoa);
    for (const addr of def.errors ?? []) ws[addr] = { t: "e", v: 0x17, w: "#REF!" };
    if (def.merges) ws["!merges"] = def.merges;
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

// ---------------------------------------------------------------- parser

test("parser: classic single-row header, categories, summaries, edge rows", () => {
  const buf = book({
    "Épületgépészet": {
      aoa: [
        ["Projekt: Teszt"],
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységre", "Anyag összesen", "Díj összesen"],
        [1, 2, 3, 4, 5, 6, 7, 8, 9],
        ["", "71", "Elektromosenergia-ellátás", "", "", "", "", "", ""],
        [1, "71-001", "Kábel NYM 3x1,5", 100, "m", 250, 150, 25000, 15000],
        [2, "71-002", "Szerelvények összesen 3 db dobozban", 3, "db", 1000, 500, 3000, 1500],
        [3, "71-003", "Bontás (levonás)", -2, "db", 0, 1000, 0, -2000],
        [4, "71-004", "Opcionális tétel", "", "db", 0, 0, "", ""],
        [5, "71-005", "Szöveges szám", "1 234,5", "m", "1.000,50", "2 000 Ft", "", ""],
        [6, "71-006", "Hibás képlet", 2, "db", "", 300, "", 600],
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységre", "Anyag összesen", "Díj összesen"],
        ["", "", "Fejezet összesen:", "", "", "", "", 28000, 15100],
        ["", "", "Mindösszesen", "", "", "", "", 28000, 15100],
      ],
      errors: ["F10"],
    },
    "Összesítő": { aoa: [["Fejezet", "Összeg"], ["Gépészet", 100]] },
  });
  const r = parseExcelBuffer(buf);
  assert.deepEqual(r.skippedSheets, ["Összesítő"]);
  assert.equal(r.items.length, 6, JSON.stringify(r.items.map((i) => i.name)));
  assert.deepEqual(r.items.map((i) => i.itemNumber), ["71-001", "71-002", "71-003", "71-004", "71-005", "71-006"]);
  assert.equal(r.items[0].subCategory, "71 Elektromosenergia-ellátás");
  assert.equal(r.items[1].quantity, 3, "item with 'összesen' in its text is kept");
  assert.equal(r.items[2].quantity, -2, "negative quantity kept");
  assert.equal(r.items[3].quantity, 0, "zero-quantity item kept");
  assert.equal(r.items[4].quantity, 1234.5);
  assert.equal(r.items[4].materialUnitPrice, 1000.5);
  assert.equal(r.items[4].feeUnitPrice, 2000);
  assert.equal(r.items[0].sourceRow, 5);
  assert.ok(r.formulaErrors.some((e) => e.row === 10 && /#REF!/.test(e.message)), JSON.stringify(r.formulaErrors));
  assert.equal(r.readErrors.length, 0, JSON.stringify(r.readErrors));
});

test("parser: two-row merged header (Egységár / Összesen → Anyag | Díj)", () => {
  const buf = book({
    "Munka1": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Egységár", "", "Összesen", ""],
        ["", "", "", "", "", "Anyag", "Díj", "Anyag", "Díj"],
        ["", "", "Földmunka", "", "", "", "", "", ""],
        [1, "21-001", "Gépi földkiemelés", 50, "m3", 0, 2000, 0, 100000],
        [2, "21-002", "Visszatöltés", 20, "m3", 100, 800, 2000, 16000],
      ],
      merges: [{ s: { r: 0, c: 5 }, e: { r: 0, c: 6 } }, { s: { r: 0, c: 7 }, e: { r: 0, c: 8 } }],
    },
  });
  const r = parseExcelBuffer(buf);
  assert.equal(r.items.length, 2, JSON.stringify(r));
  assert.equal(r.items[1].materialUnitPrice, 100);
  assert.equal(r.items[1].feeUnitPrice, 800);
  assert.equal(r.items[0].subCategory, "Földmunka");
});

test("parser: two-row header, group label on top (Anyag | Díj → egységár/összesen)", () => {
  const buf = book({
    "Munka1": {
      aoa: [
        ["Tételszám", "Megnevezés", "Mennyiség", "Me.", "Anyag", "", "Díj", ""],
        ["", "", "", "", "egységár", "összesen", "egységár", "összesen"],
        ["31-1", "Beton", 10, "m3", 30000, 300000, 5000, 50000],
      ],
    },
  });
  const r = parseExcelBuffer(buf);
  assert.equal(r.items.length, 1, JSON.stringify(r));
  assert.equal(r.items[0].materialUnitPrice, 30000);
  assert.equal(r.items[0].feeUnitPrice, 5000);
  assert.equal(r.items[0].unit, "m3");
});

test("parser: combined single price column, sheet starting at B3", () => {
  const buf = book({
    "Ajánlat": {
      origin: "B3",
      aoa: [
        ["Tsz.", "Megnevezés", "Menny.", "Egység", "Egységár", "Összesen"],
        ["A-1", "Ajtó beépítése", 4, "db", 85000, 340000],
        ["A-2", "Ablak beépítése", 2, "db", "", ""],
      ],
    },
  });
  const r = parseExcelBuffer(buf);
  assert.equal(r.items.length, 2, JSON.stringify(r));
  assert.equal(r.items[0].materialUnitPrice, 85000);
  assert.equal(r.items[0].feeUnitPrice, 0);
  assert.equal(r.items[0].sourceRow, 4);
  assert.ok(r.readErrors.some((e) => /Egyösszegű/.test(e.message)));
});

test("parser: abbreviated headers (Anyag Eár / Díj Eár, M.e.)", () => {
  const buf = book({
    "Munka1": {
      aoa: [
        ["T.sz.", "Megnevezés", "Menny.", "M.e.", "Anyag Eár", "Díj Eár"],
        ["1-1", "Tétel", 2, "db", 10, 5],
      ],
    },
  });
  const r = parseExcelBuffer(buf);
  assert.equal(r.items.length, 1, JSON.stringify(r));
  assert.equal(r.items[0].itemNumber, "1-1");
  assert.equal(r.items[0].materialUnitPrice, 10);
  assert.equal(r.items[0].feeUnitPrice, 5);
  assert.equal(r.items[0].materialTotal, 20, "missing total columns are computed");
});

// ---------------------------------------------------------------- money + preview/import consistency

test("money: rounding follows the database (half away from zero, no float noise)", () => {
  assert.equal(roundTo(1.005, 2), 1.01);
  assert.equal(roundTo(-1.005, 2), -1.01);
  assert.equal(roundTo(2.675, 2), 2.68);
  assert.equal(roundTo(0.00004, 4), 0);
  assert.equal(roundTo(123456789.125, 2), 123456789.13);
  assert.equal(toDecimalString(1.005, 2), "1.01");
  assert.equal(toDecimalString(-0.00001, 2), "0.00");
  assert.equal(toDecimalString(12, 4), "12.0000");
  assert.throws(() => toDecimalString(Number.NaN, 2));
});

/** The invariant behind the bug report: the preview totals ARE the imported totals. */
function assertPreviewEqualsImport(r: ExcelParseResult, label: string) {
  const mapped = mapParsedDataToBudget(r);
  const preview = { itemCount: r.totals.itemCount, materialTotal: r.totals.materialTotal, feeTotal: r.totals.feeTotal };
  const imported = computeItemTotals(mapped.items);
  assert.ok(totalsMatch(preview, imported), `${label}: preview ${JSON.stringify(preview)} ≠ import ${JSON.stringify(imported)}`);
  for (const [idx, item] of r.items.entries()) {
    const m = mapped.items[idx];
    assert.equal(m.quantity, item.quantity, `${label}: quantity of row ${item.sourceRow}`);
    assert.equal(m.materialUnitPrice, item.materialUnitPrice, `${label}: material price of row ${item.sourceRow}`);
    assert.equal(m.feeUnitPrice, item.feeUnitPrice, `${label}: fee price of row ${item.sourceRow}`);
  }
}

const allIssues = (r: ExcelParseResult) => [...r.readErrors, ...r.formulaErrors];

test("regression: fee columns of any header variant are imported, preview = import", () => {
  // Fire-alarm style sheets: the fee unit-price header varied, the "Díj összesen"
  // column was recognised. The preview showed the fee, the import stored 0.
  const variants: Record<string, string[]> = {
    "Díj": ["Anyag egységár", "Díj", "Anyag összesen", "Díj összesen"],
    "Munkadíj": ["Anyag egységár", "Munkadíj", "Anyag összesen", "Munkadíj összesen"],
    "Díj/egység": ["Anyag/egység", "Díj/egység", "Anyag összesen", "Díj összesen"],
    "Szerelési díj": ["Anyag egységár", "Szerelési díj", "Anyag összesen", "Szerelési díj összesen"],
    "Díj egységérték": ["Anyag egységár", "Díj egységérték", "Anyag összesen", "Díj összesen"],
    "Díj e.á.": ["Anyag e.ár", "Díj e.á.", "Anyag összesen", "Díj összesen"],
    "Díj Ft/db": ["Anyag egységár", "Díj Ft/db", "Anyag összesen", "Díj összesen"],
    "Díj egységre": ["Anyag egységár", "Díj egységre", "Anyag összesen", "Díj összesen"],
  };
  for (const [label, prices] of Object.entries(variants)) {
    const r = parseExcelBuffer(book({
      "Tűzjelző": {
        aoa: [
          ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", ...prices],
          [1, "TJ-01", "Optikai füstérzékelő", 10, "db", 12000, 3000, 120000, 30000],
          [2, "TJ-02", "Kézi jelzésadó", 4, "db", 8000, "2 500 Ft/db", 32000, 10000],
        ],
      },
    }));
    assert.equal(r.items.length, 2, label);
    assert.equal(r.totals.feeTotal, 40000, `${label}: fee kept`);
    assert.equal(r.items[1].feeUnitPrice, 2500, `${label}: "2 500 Ft/db" read`);
    assertPreviewEqualsImport(r, label);
  }
});

test("bare 'Anyag' / 'Díj' headers: unit price first, then total; 'Rezsióradíj' is never a price", () => {
  const r = parseExcelBuffer(book({
    "Munka1": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Rezsióradíj", "Anyag", "Díj", "Anyag", "Díj"],
        [1, "A-1", "Tétel", 2, "db", 9000, 100, 50, 200, 100],
      ],
    },
  }));
  assert.equal(r.items[0].materialUnitPrice, 100);
  assert.equal(r.items[0].feeUnitPrice, 50);
  assert.equal(r.items[0].excelMaterialTotal, 200);
  assert.equal(r.items[0].excelFeeTotal, 100);
  assert.equal(r.formulaErrors.length, 0, JSON.stringify(r.formulaErrors));
  assert.ok(r.readErrors.some((e) => /„Rezsióradíj” oszlop/.test(e.message)), "unmapped money column is reported");
  assertPreviewEqualsImport(r, "bare headers");
});

test("missing fee unit-price column: derived from 'Díj összesen' and reported", () => {
  const r = parseExcelBuffer(book({
    "Tűzjelző": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Anyag összesen", "Díj összesen"],
        [1, "TJ-01", "Hangjelző", 3, "db", 1000, 3000, 10000],
      ],
    },
  }));
  assert.equal(r.items[0].feeUnitPrice, 3333.33);
  assert.equal(r.items[0].feeTotal, 9999.99);
  assert.ok(r.readErrors.some((e) => /díj egységár oszlopa nem azonosítható/.test(e.message)), JSON.stringify(allIssues(r)));
  assertPreviewEqualsImport(r, "derived column");
});

test("empty fee unit-price cell with a filled total: derived and reported per row", () => {
  const r = parseExcelBuffer(book({
    "Munka1": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár", "Anyag összesen", "Díj összesen"],
        [1, "A-1", "Tétel", 4, "db", 100, "", 400, 2000],
      ],
    },
  }));
  assert.equal(r.items[0].feeUnitPrice, 500);
  assert.ok(r.formulaErrors.some((e) => e.row === 2 && /Díj egységár üres vagy 0/.test(e.message)), JSON.stringify(r.formulaErrors));
  assert.ok(r.items[0].priceNotes.length > 0);
  assertPreviewEqualsImport(r, "derived cell");
});

test("Excel total contradicting quantity × unit price: imported = quantity × unit price, reported", () => {
  const r = parseExcelBuffer(book({
    "Munka1": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár", "Anyag összesen", "Díj összesen"],
        [1, "K-1", "Kihúzott tétel", 2, "db", 1000, 500, 0, 0],
      ],
    },
  }));
  assert.equal(r.items[0].materialTotal, 2000);
  assert.equal(r.items[0].excelMaterialTotal, 0);
  assert.equal(r.formulaErrors.filter((e) => /eltérés az Excelben/.test(e.message)).length, 2, JSON.stringify(r.formulaErrors));
  assert.ok(r.formulaErrors.every((e) => !/Excel érték használva/.test(e.message)), "never claims the Excel value is used");
  assertPreviewEqualsImport(r, "mismatch");
});

test("unreadable numbers are reported, never silently zero", () => {
  const r = parseExcelBuffer(book({
    "Munka1": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár"],
        [1, "A-1", "Tétel", 2, "db", 100, "kb. 2000"],
        [2, "A-2", "Tétel 2", "10 db", "db", "1.000,50 Ft", "12500,-"],
      ],
    },
  }));
  assert.ok(r.readErrors.some((e) => e.row === 2 && /Nem értelmezhető díj egységár/.test(e.message)), JSON.stringify(r.readErrors));
  assert.equal(r.items[1].quantity, 10);
  assert.equal(r.items[1].materialUnitPrice, 1000.5);
  assert.equal(r.items[1].feeUnitPrice, 12500);
  assertPreviewEqualsImport(r, "unreadable");
});

test("numbers in an unmapped price-like column are reported", () => {
  const r = parseExcelBuffer(book({
    "Munka1": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár", "Szerelés"],
        [1, "A-1", "Tétel", 2, "db", 100, 0, 700],
      ],
    },
  }));
  assert.ok(r.readErrors.some((e) => /„Szerelés” oszlop/.test(e.message) && /NEM kerültek importálásra/.test(e.message)), JSON.stringify(r.readErrors));
});

test("line total column cross-check catches a fee that did not make it", () => {
  const r = parseExcelBuffer(book({
    "Munka1": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár", "Összesen"],
        [1, "A-1", "Tétel", 2, "db", 100, 50, 300],
        [2, "A-2", "Tétel", 2, "db", 100, 0, 300],
      ],
    },
  }));
  const hits = r.formulaErrors.filter((e) => /Sorösszeg eltérés/.test(e.message));
  assert.equal(hits.length, 1, JSON.stringify(r.formulaErrors));
  assert.equal(hits[0].row, 3);
});

test("a data sheet without a recognisable header is reported, not silently dropped", () => {
  const r = parseExcelBuffer(book({
    "Gépészet": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár"],
        [1, "A-1", "Tétel", 2, "db", 100, 50],
      ],
    },
    "Tűzjelző": {
      aoa: [
        ["Poz.", "Leírás", "Darab", "Ft"],
        [1, "Érzékelő", 10, 12000],
        [2, "Központ", 1, 450000],
        [3, "Kábel", 300, 400],
      ],
    },
  }));
  assert.ok(r.skippedSheets.includes("Tűzjelző"));
  assert.ok(r.readErrors.some((e) => e.sheet === "Tűzjelző" && /NEM került importálásra/.test(e.message)), JSON.stringify(r.readErrors));
});

test("chapter row with a subtotal in the total columns is still a chapter", () => {
  const r = parseExcelBuffer(book({
    "Munka1": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár", "Anyag összesen", "Díj összesen"],
        ["", "71", "Erősáram", "", "", "", "", 200, 100],
        [1, "71-1", "Kábel", 2, "m", 100, 50, 200, 100],
      ],
    },
  }));
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].subCategory, "71 Erősáram");
  assert.equal(r.readErrors.length, 0, JSON.stringify(r.readErrors));
});

// KOKI-style tender template: section title as the name header, header-less
// tételszám column, "Mért. egys.", "Menny." only in the second header row,
// "Összesen anyag+díj" cross-check, offered type + remarks columns.
function kokiSheet(title: string, body: unknown[][]): { aoa: unknown[][]; merges: XLSX.Range[] } {
  const r = (r0: number, c0: number, r1: number, c1: number): XLSX.Range => ({ s: { r: r0, c: c0 }, e: { r: r1, c: c1 } });
  return {
    aoa: [
      ["", "KOKI", "", "", "", title],
      ["", "MEGJEGYZÉSEK:", "", "", "VÁLLALKOZÓ CÉG NEVE:"],
      ["", "1. A költségtábla változtatás nélkül töltendő ki!"],
      ["", "5. Csak az egységár anyag / egységár díj tétel (SÁRGA MEZŐK) kitöltésére van szükség."],
      [],
      ["", title, "MEGAJÁNLOTT TÍPUS", "MÉRT. EGYS.", "EGYSÉGÁR ANYAG", "EGYSÉGÁR DÍJ", "", "", "", "", "Megjegyzések"],
      ["", "", "", "", "HUF", "HUF", "MENNY.", "ÖSSZESEN ANYAG", "ÖSSZESEN DÍJ", "ÖSSZESEN ANYAG+DÍJ", ""],
      ...body,
    ],
    merges: [r(5, 0, 6, 0), r(5, 1, 6, 1), r(5, 2, 6, 2), r(5, 3, 6, 3), r(5, 6, 5, 9)],
  };
}

test("KOKI template: section-title name header, header-less tételszám, notes, placeholders", () => {
  const title = "IV.7 Szerelési anyagok, egyéb tételek";
  const r = parseExcelBuffer(book({
    "Főösszesítő": {
      aoa: [["", "FŐÖSSZESÍTŐ"], ["", "", "", "", "", "", "ÖSSZESEN ANYAG", "ÖSSZESEN DÍJ"], ["IV.7", title, "", "", "", "", 1000, 500]],
    },
    "IV.7 Szerelési anyagok, egyéb t": kokiSheet(title, [
      ["", "Az elosztó berendezések Schrack vagy ezzel egyenértékű kivitelben. A gyártási műhelyterveket a gyártó cégnek kell elkészítenie, a megvalósulási tervdokumentációval együtt."],
      ["", "Kábelek, vezetékek"],
      ["1.", "NYM-J 3x1,5 mm2", "Kabelgyar Kft", "fm", 300, 800, 10, 3000, 8000, 11000, "Mennyiségi probléma!"],
      ["2.1", "Kötődoboz", "-", "db", 100, 50, 4, 400, 200, 600, ""],
      [2, "Egység nélküli tétel", "", "", 1000, 0, 1, 1000, 0, 1000, ""],
      ["", "mint előző, de IP65", "OBO-Bettermann", "db", 150, 50, 2, 300, 100, 400, ""],
      ["", "EGYÉB TÉTELEK"],
      ["", "Egyéb 1", "", "", "", "", 0, 0, 0, 0, ""],
      ["", "Egyéb 2", "", "", "", "", 0, 0, 0, 0, ""],
      [],
      ["", title, "", "", "", "", "", 4700, 8300, 13000, ""],
    ]),
  }));

  assert.deepEqual(r.skippedSheets, ["Főösszesítő"]);
  assert.equal(r.items.length, 4, JSON.stringify(r.items.map((i) => i.name)));
  assert.deepEqual(r.items.map((i) => i.itemNumber), ["1.", "2.1", "2", ""]);
  assert.deepEqual(r.items.map((i) => i.name), ["NYM-J 3x1,5 mm2", "Kötődoboz", "Egység nélküli tétel", "mint előző, de IP65"]);
  assert.deepEqual(r.items.map((i) => i.unit), ["fm", "db", "", "db"]);
  assert.equal(r.items[0].quantity, 10);
  assert.equal(r.items[0].materialUnitPrice, 300);
  assert.equal(r.items[0].feeUnitPrice, 800);
  assert.equal(r.totals.materialTotal, 4700, "every priced row is imported, the title row is the section total");
  assert.equal(r.totals.feeTotal, 8300);
  assert.deepEqual(r.items.map((i) => i.notes), [
    "Megajánlott típus: Kabelgyar Kft | Mennyiségi probléma!",
    "",
    "",
    "Megajánlott típus: OBO-Bettermann",
  ]);
  // The explanatory paragraph does not become a chapter; empty template rows are no chapters either.
  assert.ok(r.items.every((i) => i.subCategory === "Kábelek, vezetékek"), JSON.stringify(r.items.map((i) => i.subCategory)));
  assert.deepEqual(r.sheetSummaries[0].subCategories, ["Kábelek, vezetékek"]);
  // Only the row without a unit is reported; the anyag+díj column is a cross-check, not an unmapped price.
  assert.deepEqual(r.readErrors.map((e) => [e.row, e.message]), [[12, "Hiányzik a mértékegység — a tétel egység nélkül került be"]]);
  assert.equal(r.formulaErrors.length, 0, JSON.stringify(r.formulaErrors));

  const mapped = mapParsedDataToBudget(r);
  assert.equal(mapped.items[0].notes, "Megajánlott típus: Kabelgyar Kft | Mennyiségi probléma!");
});

test("two-row header: a group label is not carried onto 'Menny.' even without merge info", () => {
  const r = parseExcelBuffer(book({
    "Munka1": {
      aoa: [
        ["Tsz.", "Megnevezés", "M.e.", "Egységár anyag", "Egységár díj", "", "", ""],
        ["", "", "", "Ft", "Ft", "Menny.", "Összesen anyag", "Összesen díj"],
        ["1", "Tétel", "db", 10, 5, 3, 30, 15],
      ],
    },
  }));
  assert.equal(r.items.length, 1, JSON.stringify(r));
  assert.equal(r.items[0].quantity, 3);
  assert.equal(r.items[0].materialUnitPrice, 10);
  assert.equal(r.items[0].feeUnitPrice, 5);
  assert.equal(r.readErrors.length + r.formulaErrors.length, 0, JSON.stringify([...r.readErrors, ...r.formulaErrors]));
});

test("storage validation refuses numbers that cannot be stored", () => {
  const base = {
    itemCode: "x", sequenceNo: 1, itemNumber: "1", name: "A", quantity: 1, unit: "db",
    materialUnitPrice: 1, feeUnitPrice: 1, notes: "", sectionCode: null, alternativeOfItemCode: null,
  };
  assert.equal(validateVersionContent([base], []), null);
  assert.match(validateVersionContent([{ ...base, feeUnitPrice: Number.NaN }], []) ?? "", /díj egységár/);
  assert.match(validateVersionContent([{ ...base, quantity: 1e12 }], []) ?? "", /mennyiség/);
});

// ---------------------------------------------------------------- matcher

const SEC = { epulet: "s-epulet", gep: "s-gep", futes: "s-futes" };
const parentSections: ReconstructedSection[] = [
  { id: 1, versionId: 1, sectionCode: SEC.epulet, parentSectionCode: null, name: "Épület", sequenceNo: 1 },
  { id: 2, versionId: 1, sectionCode: SEC.gep, parentSectionCode: null, name: "Gépészet", sequenceNo: 2 },
  { id: 3, versionId: 1, sectionCode: SEC.futes, parentSectionCode: SEC.gep, name: "Fűtés", sequenceNo: 3 },
];
let pid = 0;
function pItem(code: string, itemNumber: string, name: string, unit: string, sectionCode: string, q = 1, m = 0, f = 0): ReconstructedItem {
  return { id: ++pid, versionId: 1, itemCode: code, sequenceNo: pid, itemNumber, name, quantity: q, unit,
    materialUnitPrice: m, feeUnitPrice: f, notes: "", sectionCode, alternativeOfItemCode: null };
}
const longText = "Hőszigetelés készítése homlokzaton EPS 15 cm vastag lemezzel ragasztva és dübelezve hálóval erősítve";
const parentItems = [
  pItem("p1", "11-001", "Falazás", "m2", SEC.epulet, 10),
  pItem("p2", "11-002", "Vakolás", "m2", SEC.epulet, 20),
  pItem("p3", "", longText, "m2", SEC.epulet, 100),
  pItem("p4", "82-001", "Radiátor", "db", SEC.futes, 5),
  pItem("p5", "82-001", "Radiátor", "db", SEC.epulet, 2),
  pItem("p6", "", "Takarítás", "klt", SEC.epulet, 1),
  pItem("p7", "99-1", "Kimaradó tétel", "db", SEC.gep, 1),
  pItem("p8", "KPE-110", "KPE cső Ø110", "m", SEC.gep, 10),
];

test("matcher: recognises items across reorder, edits, duplicates", () => {
  const imported = {
    sections: [
      { sectionCode: "i-gep", parentSectionCode: null, name: "Gépészet", sequenceNo: 1 },
      { sectionCode: "i-futes", parentSectionCode: "i-gep", name: "  fűtés ", sequenceNo: 2 },
      { sectionCode: "i-epulet", parentSectionCode: null, name: "Épület", sequenceNo: 3 },
    ],
    items: [
      { code: "n1", num: "82-001", name: "Radiátor", unit: "db", sec: "i-futes", q: 6 },
      { code: "n2", num: "82-001", name: "Radiátor", unit: "db", sec: "i-epulet", q: 2 },
      { code: "n3", num: "11-001.", name: "Falazás ", unit: "m2", sec: "i-epulet", q: 12 },
      { code: "n4", num: "11-002", name: "Vakolás gépi", unit: "m2", sec: "i-epulet", q: 20 },
      { code: "n5", num: "", name: longText.replace("15 cm", "16 cm"), unit: "m2", sec: "i-epulet", q: 100 },
      { code: "n6", num: "", name: "takarítás", unit: "klt", sec: "i-epulet", q: 1 },
      { code: "n7", num: "", name: "Új tétel", unit: "db", sec: "i-gep", q: 1 },
      { code: "n8", num: "KPE-160", name: "KPE cső Ø160", unit: "m", sec: "i-gep", q: 10 },
    ].map((i, idx) => ({
      itemCode: i.code, sequenceNo: idx + 1, itemNumber: i.num, name: i.name, quantity: i.q, unit: i.unit,
      materialUnitPrice: 0, feeUnitPrice: 0, notes: "", sectionCode: i.sec, alternativeOfItemCode: null,
    })),
  };
  const aligned = alignWithParent(imported, { sections: parentSections, items: parentItems });
  const code = (c: string) => aligned.items.find((_, idx) => imported.items[idx].itemCode === c)!.itemCode;
  assert.equal(code("n1"), "p4", "duplicate number disambiguated by section (Fűtés)");
  assert.equal(code("n2"), "p5", "duplicate number disambiguated by section (Épület)");
  assert.equal(code("n3"), "p1", "normalised number/name");
  assert.equal(code("n4"), "p2", "same section + number, edited name");
  assert.equal(code("n5"), "p3", "similar long text without number");
  assert.equal(code("n6"), "p6", "case-insensitive name + unit");
  assert.equal(code("n7"), "n7", "new item keeps own code");
  assert.equal(code("n8"), "n8", "different dimension / number is NOT matched");
  assert.equal(aligned.sections.find((s) => s.name === "Gépészet")!.sectionCode, SEC.gep);
  assert.equal(aligned.sections.find((s) => s.name.trim() === "fűtés")!.sectionCode, SEC.futes);
  assert.equal(aligned.sections.find((s) => s.name.trim() === "fűtés")!.parentSectionCode, SEC.gep);
  assert.equal(aligned.items.find((i) => i.itemCode === "p4")!.sectionCode, SEC.futes);
  assert.equal(aligned.summary.matchedItems, 6);
  assert.equal(aligned.summary.newItems, 2);
  assert.equal(aligned.summary.missingItems, 2);
  assert.equal(new Set(aligned.items.map((i) => i.itemCode)).size, aligned.items.length, "codes unique");
});

test("matcher: similarity sanity", () => {
  assert.ok(nameSimilarity("KPE cső Ø110", "KPE cső Ø160") < 0.85);
  assert.ok(nameSimilarity(longText, longText.replace("15 cm", "16 cm")) >= 0.85);
});

// ---------------------------------------------------------------- compare

function v(items: ReconstructedItem[], versionType: "offer" | "contracted" | "unpriced") {
  return { versionType, notes: null, items, sections: parentSections };
}

test("compare: offer vs unpriced — quantities, unpriced items, no price changes", () => {
  const base = [pItem("a", "1", "A", "db", SEC.epulet, 10), pItem("b", "2", "B", "db", SEC.epulet, 5), pItem("c", "3", "C", "db", SEC.epulet, 1)];
  const offer = [
    { ...base[0], materialUnitPrice: 100, feeUnitPrice: 50 },
    { ...base[1], quantity: 7 },
    pItem("d", "4", "D", "db", SEC.gep, 1, 10, 0),
  ];
  const r = compareVersionContents(v(base, "unpriced"), v(offer, "offer"));
  const by = (code: string) => r.items.find((i) => i.itemCode === code)!;
  assert.equal(r.ignorePrice, true);
  assert.equal(by("a").status, "unchanged", "price only change is not a modification vs unpriced");
  assert.equal(by("b").status, "changed");
  assert.deepEqual(by("b").changedFields, ["quantity"]);
  assert.equal(by("b").quantityDelta, 2);
  assert.equal(by("b").unpricedB, true, "item left without price in the offer");
  assert.equal(by("a").unpricedB, false);
  assert.equal(by("c").status, "removed");
  assert.equal(by("d").status, "added");
  assert.equal(r.totalB.unpricedCount, 1);
  assert.equal(r.totalA.unpricedCount, 0, "unpriced version items are not 'unpriced' issues");
});

test("compare: offer vs contracted — unit price and section changes", () => {
  const contracted = [pItem("a", "1", "A", "db", SEC.epulet, 10, 100, 50), pItem("b", "2", "B", "db", SEC.epulet, 1, 10, 10)];
  const alt = { ...pItem("alt", "1", "A alt", "db", SEC.epulet, 10, 1, 1), alternativeOfItemCode: "a" };
  const offer = [{ ...contracted[0], materialUnitPrice: 110 }, { ...contracted[1], sectionCode: SEC.gep }, alt];
  const r = compareVersionContents(v(contracted, "contracted"), v(offer, "offer"));
  const by = (code: string) => r.items.find((i) => i.itemCode === code)!;
  assert.deepEqual(by("a").changedFields, ["unitPrice"]);
  assert.equal(by("a").materialDelta, 100);
  assert.deepEqual(by("b").changedFields, ["section"]);
  assert.equal(by("b").sectionChanged, true);
  assert.equal(r.totalB.count, 2, "alternatives excluded from totals");
  assert.equal(r.totalB.materialTotal, 1110);
});

test("compare: multi-version table", () => {
  const base = [pItem("a", "1", "A", "db", SEC.epulet, 10), pItem("b", "2", "B", "db", SEC.epulet, 5)];
  const o1 = [{ ...base[0], materialUnitPrice: 100 }, { ...base[1], feeUnitPrice: 20 }];
  const o2 = [{ ...base[0], materialUnitPrice: 90 }];
  const r = compareManyVersionContents([
    { ...v(base, "unpriced"), versionId: 1, versionName: "Kiírás", partnerName: null },
    { ...v(o1, "offer"), versionId: 2, versionName: "A", partnerName: "A Kft" },
    { ...v(o2, "offer"), versionId: 3, versionName: "B", partnerName: "B Kft" },
  ]);
  assert.equal(r.items.length, 2);
  assert.equal(r.versions[1].totalCombined, 1100);
  assert.equal(r.items[1].perVersion[2], null, "missing item in offer B");
  assert.equal(r.items[0].perVersion[0]!.unpriced, false, "unpriced-type version never flags");
  assert.equal(r.versions[2].unpricedCount, 0);
});

// ---------------------------------------------------------------- end-to-end pure pipeline

test("pipeline: parse → map → align against parent keeps codes", () => {
  const sheet = (q: number) => book({
    "Gépészet": {
      aoa: [
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységre", "Anyag összesen", "Díj összesen"],
        ["", "", "Fűtés", "", "", "", "", "", ""],
        [1, "82-001", "Radiátor", q, "db", 0, 0, 0, 0],
        [2, "82-002", "Kazán", 1, "db", 0, 0, 0, 0],
      ],
    },
  });
  const first = mapParsedDataToBudget(parseExcelBuffer(sheet(5)));
  const asParent = {
    sections: first.sections.map((s, i) => ({ ...s, id: i, versionId: 1 })),
    items: first.items.map((it, i) => ({ ...it, id: i, versionId: 1 })),
  };
  const second = alignWithParent(mapParsedDataToBudget(parseExcelBuffer(sheet(7))), asParent);
  assert.deepEqual(second.items.map((i) => i.itemCode), first.items.map((i) => i.itemCode));
  assert.deepEqual(second.sections.map((s) => s.sectionCode), first.sections.map((s) => s.sectionCode));
  assert.equal(second.summary.matchedItems, 2);
});

if (failures > 0) {
  console.log(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log("\nall pure tests passed");
