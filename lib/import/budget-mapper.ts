/**
 * Maps generic parsed Excel data to budget-specific structures
 * (BudgetItemInput + SectionInput).
 *
 * Every row gets a fresh code here. Recognising rows as items of an existing
 * (parent) version happens on the server in `lib/budget/item-matcher.ts`.
 */
import type { ExcelParseResult } from "./excel-parser";
import type { BudgetItemInput, SectionInput } from "@/lib/budget/types";
import { normalizeQuantity, normalizeUnitPrice } from "@/lib/budget/money";

export interface MappedBudgetData {
  sections: SectionInput[];
  items: BudgetItemInput[];
}

/**
 * Convert ExcelParseResult into sections + items ready for import.
 * Main categories (worksheet names) → top-level sections (parentSectionCode = null)
 * Sub-categories within worksheets → child sections
 */
export function mapParsedDataToBudget(parsed: ExcelParseResult): MappedBudgetData {
  const sections: SectionInput[] = [];
  const items: BudgetItemInput[] = [];

  const mainCatCodes = new Map<string, string>();
  const subCatCodes = new Map<string, string>(); // key: "main||sub"

  let sectionSeq = 0;
  for (const summary of parsed.sheetSummaries) {
    const mainCode = crypto.randomUUID();
    mainCatCodes.set(summary.sheetName, mainCode);
    sections.push({
      sectionCode: mainCode,
      parentSectionCode: null,
      name: summary.sheetName,
      sequenceNo: ++sectionSeq,
    });

    for (const sub of summary.subCategories) {
      const subCode = crypto.randomUUID();
      subCatCodes.set(`${summary.sheetName}||${sub}`, subCode);
      sections.push({
        sectionCode: subCode,
        parentSectionCode: mainCode,
        name: sub,
        sequenceNo: ++sectionSeq,
      });
    }
  }

  let itemSeq = 0;
  for (const item of parsed.items) {
    const sectionCode =
      (item.subCategory ? subCatCodes.get(`${item.mainCategory}||${item.subCategory}`) : undefined) ??
      mainCatCodes.get(item.mainCategory) ??
      null;

    items.push({
      itemCode: crypto.randomUUID(),
      sequenceNo: ++itemSeq,
      itemNumber: item.itemNumber,
      name: item.name,
      // Already normalised by the parser; normalising again is a no-op that
      // guarantees the payload carries exactly the stored precision.
      quantity: normalizeQuantity(item.quantity),
      unit: item.unit,
      materialUnitPrice: normalizeUnitPrice(item.materialUnitPrice),
      feeUnitPrice: normalizeUnitPrice(item.feeUnitPrice),
      notes: item.notes ?? "",
      sectionCode,
      alternativeOfItemCode: null,
    });
  }

  return { sections, items };
}
