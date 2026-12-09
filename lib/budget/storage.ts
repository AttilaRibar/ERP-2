/**
 * Database access for budget version content (items + sections).
 *
 * Every version stores its complete content, so reading a version is a plain
 * `WHERE version_id = ?` — no ancestor walk. Writes always replace the whole
 * content of a version inside the caller's transaction. Because nothing is
 * inherited, overwriting a version never changes the content of the versions
 * derived from it.
 */
import { asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { budgetItems, budgetSections, versions } from "@/lib/db/schema";
import type {
  BudgetItemInput,
  ReconstructedItem,
  ReconstructedSection,
  SectionInput,
  VersionType,
} from "./types";
import type { VersionImportIssues } from "@/types/import-issues";
import {
  PRICE_SCALE,
  QUANTITY_SCALE,
  checkStorableNumber,
  toDecimalString,
  totalsMatch,
  type ItemTotals,
} from "./money";

type Db = typeof db;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Rows per INSERT — keeps us far below Postgres' 65 535 bind-parameter limit. */
const INSERT_CHUNK = 1000;

function chunk<T>(rows: T[], size = INSERT_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

function itemLabel(item: Pick<BudgetItemInput, "itemNumber" | "name">): string {
  const text = [item.itemNumber, item.name].filter(Boolean).join(" ").trim();
  return text.length > 80 ? `${text.slice(0, 77)}…` : text || "névtelen tétel";
}

// ---- Row mapping ----

type ItemRow = typeof budgetItems.$inferSelect;
type SectionRow = typeof budgetSections.$inferSelect;

function toItem(row: ItemRow): ReconstructedItem {
  return {
    id: row.id,
    versionId: row.versionId,
    itemCode: row.itemCode,
    sequenceNo: row.sequenceNo,
    itemNumber: row.itemNumber,
    name: row.name,
    quantity: Number(row.quantity),
    unit: row.unit,
    materialUnitPrice: Number(row.materialUnitPrice),
    feeUnitPrice: Number(row.feeUnitPrice),
    notes: row.notes,
    sectionCode: row.sectionCode ?? null,
    alternativeOfItemCode: row.alternativeOfItemCode ?? null,
  };
}

function toSection(row: SectionRow): ReconstructedSection {
  return {
    id: row.id,
    versionId: row.versionId,
    sectionCode: row.sectionCode,
    parentSectionCode: row.parentSectionCode ?? null,
    name: row.name,
    sequenceNo: row.sequenceNo,
  };
}

// ---- Reads ----

export async function loadVersionItems(versionId: number): Promise<ReconstructedItem[]> {
  const rows = await db
    .select()
    .from(budgetItems)
    .where(eq(budgetItems.versionId, versionId))
    .orderBy(asc(budgetItems.sequenceNo), asc(budgetItems.id));
  return rows.map(toItem);
}

export async function loadVersionSections(versionId: number): Promise<ReconstructedSection[]> {
  const rows = await db
    .select()
    .from(budgetSections)
    .where(eq(budgetSections.versionId, versionId))
    .orderBy(asc(budgetSections.sequenceNo), asc(budgetSections.id));
  return rows.map(toSection);
}

/** Loads the content of several versions with two queries. */
export async function loadContentForVersions(versionIds: number[]): Promise<
  Map<number, { items: ReconstructedItem[]; sections: ReconstructedSection[] }>
> {
  const result = new Map<number, { items: ReconstructedItem[]; sections: ReconstructedSection[] }>();
  for (const id of versionIds) result.set(id, { items: [], sections: [] });
  if (versionIds.length === 0) return result;

  const [itemRows, sectionRows] = await Promise.all([
    db
      .select()
      .from(budgetItems)
      .where(inArray(budgetItems.versionId, versionIds))
      .orderBy(asc(budgetItems.sequenceNo), asc(budgetItems.id)),
    db
      .select()
      .from(budgetSections)
      .where(inArray(budgetSections.versionId, versionIds))
      .orderBy(asc(budgetSections.sequenceNo), asc(budgetSections.id)),
  ]);

  for (const row of itemRows) result.get(row.versionId)?.items.push(toItem(row));
  for (const row of sectionRows) result.get(row.versionId)?.sections.push(toSection(row));
  return result;
}

// ---- Writes ----

/** Returns an error message when the content cannot be stored as one version. */
export function validateVersionContent(
  items: BudgetItemInput[],
  sections: SectionInput[],
): string | null {
  const itemCodes = new Set<string>();
  for (const item of items) {
    if (itemCodes.has(item.itemCode)) {
      return `Ismétlődő tételazonosító: ${item.itemNumber || item.name}`;
    }
    itemCodes.add(item.itemCode);
    const numberError =
      (checkStorableNumber(item.quantity, "quantity") && `mennyiség: ${checkStorableNumber(item.quantity, "quantity")}`) ||
      (checkStorableNumber(item.materialUnitPrice, "unitPrice") && `anyag egységár: ${checkStorableNumber(item.materialUnitPrice, "unitPrice")}`) ||
      (checkStorableNumber(item.feeUnitPrice, "unitPrice") && `díj egységár: ${checkStorableNumber(item.feeUnitPrice, "unitPrice")}`);
    if (numberError) {
      return `Hibás számérték a(z) „${itemLabel(item)}” tételnél (${numberError})`;
    }
  }
  const sectionCodes = new Set<string>();
  for (const section of sections) {
    if (sectionCodes.has(section.sectionCode)) {
      return `Ismétlődő fejezetazonosító: ${section.name}`;
    }
    sectionCodes.add(section.sectionCode);
  }
  return null;
}

/** Replaces the full item + section content of a version. Run inside a transaction. */
export async function writeVersionContent(
  tx: Tx,
  versionId: number,
  items: BudgetItemInput[],
  sections: SectionInput[],
): Promise<void> {
  await tx.delete(budgetItems).where(eq(budgetItems.versionId, versionId));
  await tx.delete(budgetSections).where(eq(budgetSections.versionId, versionId));

  for (const part of chunk(sections)) {
    await tx.insert(budgetSections).values(
      part.map((s) => ({
        versionId,
        sectionCode: s.sectionCode,
        parentSectionCode: s.parentSectionCode ?? null,
        name: s.name,
        sequenceNo: s.sequenceNo,
      })),
    );
  }

  for (const part of chunk(items)) {
    await tx.insert(budgetItems).values(
      part.map((item) => ({
        versionId,
        itemCode: item.itemCode,
        sequenceNo: item.sequenceNo,
        itemNumber: item.itemNumber ?? "",
        name: item.name ?? "",
        // toDecimalString throws on NaN / Infinity — a bad number is never stored as 0.
        quantity: toDecimalString(item.quantity, QUANTITY_SCALE),
        unit: item.unit ?? "",
        materialUnitPrice: toDecimalString(item.materialUnitPrice, PRICE_SCALE),
        feeUnitPrice: toDecimalString(item.feeUnitPrice, PRICE_SCALE),
        notes: item.notes ?? "",
        sectionCode: item.sectionCode ?? null,
        alternativeOfItemCode: item.alternativeOfItemCode ?? null,
      })),
    );
  }
}

/**
 * Reads the freshly written content back (inside the same transaction) and
 * compares it field by field with what was meant to be written. Returns a
 * list of human readable differences — empty when the stored content is
 * exactly the intended one. The caller rolls the transaction back otherwise.
 */
export async function verifyVersionContent(
  tx: Tx,
  versionId: number,
  items: BudgetItemInput[],
  sections: SectionInput[],
): Promise<string[]> {
  const problems: string[] = [];
  const [itemRows, sectionRows] = await Promise.all([
    tx.select().from(budgetItems).where(eq(budgetItems.versionId, versionId)),
    tx.select().from(budgetSections).where(eq(budgetSections.versionId, versionId)),
  ]);

  if (itemRows.length !== items.length) {
    problems.push(`Tételszám eltérés: ${items.length} tétel helyett ${itemRows.length} került az adatbázisba`);
  }
  if (sectionRows.length !== sections.length) {
    problems.push(`Fejezetszám eltérés: ${sections.length} fejezet helyett ${sectionRows.length} került az adatbázisba`);
  }

  const storedItems = new Map(itemRows.map((r) => [r.itemCode, r]));
  for (const item of items) {
    const row = storedItems.get(item.itemCode);
    if (!row) {
      problems.push(`Hiányzó tétel az adatbázisban: ${itemLabel(item)}`);
      continue;
    }
    const diffs: string[] = [];
    const expectQty = toDecimalString(item.quantity, QUANTITY_SCALE);
    const expectMat = toDecimalString(item.materialUnitPrice, PRICE_SCALE);
    const expectFee = toDecimalString(item.feeUnitPrice, PRICE_SCALE);
    if (toDecimalString(Number(row.quantity), QUANTITY_SCALE) !== expectQty) diffs.push(`mennyiség ${row.quantity} ≠ ${expectQty}`);
    if (toDecimalString(Number(row.materialUnitPrice), PRICE_SCALE) !== expectMat) diffs.push(`anyag egységár ${row.materialUnitPrice} ≠ ${expectMat}`);
    if (toDecimalString(Number(row.feeUnitPrice), PRICE_SCALE) !== expectFee) diffs.push(`díj egységár ${row.feeUnitPrice} ≠ ${expectFee}`);
    if (row.name !== (item.name ?? "")) diffs.push("megnevezés");
    if (row.itemNumber !== (item.itemNumber ?? "")) diffs.push("tételszám");
    if (row.unit !== (item.unit ?? "")) diffs.push("egység");
    if (row.sequenceNo !== item.sequenceNo) diffs.push("sorrend");
    if ((row.sectionCode ?? null) !== (item.sectionCode ?? null)) diffs.push("fejezet");
    if ((row.alternativeOfItemCode ?? null) !== (item.alternativeOfItemCode ?? null)) diffs.push("alternatíva");
    if (diffs.length > 0) problems.push(`${itemLabel(item)}: ${diffs.join(", ")}`);
  }

  const storedSections = new Map(sectionRows.map((r) => [r.sectionCode, r]));
  for (const section of sections) {
    const row = storedSections.get(section.sectionCode);
    if (!row) {
      problems.push(`Hiányzó fejezet az adatbázisban: ${section.name}`);
      continue;
    }
    if (row.name !== section.name || (row.parentSectionCode ?? null) !== (section.parentSectionCode ?? null)) {
      problems.push(`Eltérő fejezet az adatbázisban: ${section.name}`);
    }
  }
  return problems;
}

/** Item totals of a stored version, computed by the database (exact numeric arithmetic). */
export async function storedVersionTotals(tx: Tx, versionId: number): Promise<ItemTotals> {
  const [sums] = await tx
    .select({
      itemCount: sql<number>`count(*)::int`,
      materialTotal: sql<string>`coalesce(sum(${budgetItems.quantity} * ${budgetItems.materialUnitPrice}), 0)`,
      feeTotal: sql<string>`coalesce(sum(${budgetItems.quantity} * ${budgetItems.feeUnitPrice}), 0)`,
    })
    .from(budgetItems)
    .where(eq(budgetItems.versionId, versionId));
  return {
    itemCount: Number(sums.itemCount),
    materialTotal: Number(sums.materialTotal),
    feeTotal: Number(sums.feeTotal),
  };
}

/** Thrown when stored content differs from what was meant to be stored. The transaction is rolled back. */
export class ContentVerificationError extends Error {
  constructor(message: string, readonly problems: string[] = []) {
    super(message);
    this.name = "ContentVerificationError";
  }
}

function formatFt(n: number): string {
  return `${new Intl.NumberFormat("hu-HU", { maximumFractionDigits: 2 }).format(n)} Ft`;
}

export function describeTotals(t: ItemTotals): string {
  return `${t.itemCount} tétel, anyag ${formatFt(t.materialTotal)}, díj ${formatFt(t.feeTotal)}`;
}

export interface VerifiedVersionInput {
  budgetId: number;
  parentId: number | null;
  versionName: string;
  versionType: VersionType;
  partnerId: number | null;
  importIssues: VersionImportIssues | null;
  items: BudgetItemInput[];
  sections: SectionInput[];
  /** The totals the user approved (import preview). */
  expectedTotals: ItemTotals;
}

/**
 * Writes the full content of `versionId` and proves, inside the caller's
 * transaction, that what is stored is exactly what was approved:
 *   1. every item / section is read back and compared field by field,
 *   2. the database's own totals must equal the approved totals.
 * Any difference throws a {@link ContentVerificationError}, which rolls the
 * caller's transaction back.
 */
async function writeVerifiedContent(
  tx: Tx,
  versionId: number,
  items: BudgetItemInput[],
  sections: SectionInput[],
  expectedTotals: ItemTotals,
): Promise<ItemTotals> {
  await writeVersionContent(tx, versionId, items, sections);

  const problems = await verifyVersionContent(tx, versionId, items, sections);
  if (problems.length > 0) {
    const shown = problems.slice(0, 5).join("; ");
    const more = problems.length > 5 ? ` (és további ${problems.length - 5} eltérés)` : "";
    throw new ContentVerificationError(
      `Az adatbázisba írt tartalom eltér az importálandótól, ezért az importot visszavontuk: ${shown}${more}`,
      problems,
    );
  }

  const storedTotals = await storedVersionTotals(tx, versionId);
  if (!totalsMatch(storedTotals, expectedTotals)) {
    throw new ContentVerificationError(
      `Az adatbázisban tárolt összesítés eltér az előnézettől (előnézet: ${describeTotals(expectedTotals)}; ` +
      `tárolt: ${describeTotals(storedTotals)}), ezért az importot visszavontuk.`,
    );
  }
  return storedTotals;
}

/**
 * Creates a version with its full content in ONE transaction and proves that
 * what is stored is exactly what was approved (see {@link writeVerifiedContent}).
 * Any difference rolls the whole import back — a version with wrong numbers is
 * never left behind.
 */
export async function insertVerifiedVersion(
  input: VerifiedVersionInput,
): Promise<{ versionId: number; storedTotals: ItemTotals }> {
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(versions)
      .values({
        budgetId: input.budgetId,
        parentId: input.parentId,
        versionName: input.versionName,
        versionType: input.versionType,
        partnerId: input.partnerId,
        importIssues: input.importIssues,
      })
      .returning({ id: versions.id });
    const storedTotals = await writeVerifiedContent(tx, created.id, input.items, input.sections, input.expectedTotals);
    return { versionId: created.id, storedTotals };
  });
}

export interface VerifiedOverwriteInput {
  versionId: number;
  importIssues: VersionImportIssues | null;
  items: BudgetItemInput[];
  sections: SectionInput[];
  /** The totals the user approved (import preview). */
  expectedTotals: ItemTotals;
}

/**
 * Replaces the full content of an EXISTING version in one transaction, with
 * the same read-back and totals verification as {@link insertVerifiedVersion}.
 * On any difference the old content stays untouched.
 *
 * Name, type, partner and lineage (`parent_id`) are kept. Other versions —
 * including the ones derived from this one — are not affected: every version
 * stores its own complete content.
 */
export async function overwriteVerifiedVersion(
  input: VerifiedOverwriteInput,
): Promise<{ storedTotals: ItemTotals }> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(versions)
      .set({ importIssues: input.importIssues })
      .where(eq(versions.id, input.versionId))
      .returning({ id: versions.id });
    if (updated.length === 0) throw new Error("A felülírandó verzió nem található");
    const storedTotals = await writeVerifiedContent(tx, input.versionId, input.items, input.sections, input.expectedTotals);
    return { storedTotals };
  });
}

/** Copies the full content of one version into another (server-side, single statement each). */
export async function copyVersionContent(tx: Tx, fromVersionId: number, toVersionId: number): Promise<void> {
  await tx.execute(sql`
    INSERT INTO budget_sections (version_id, section_code, parent_section_code, name, sequence_no)
    SELECT ${toVersionId}, section_code, parent_section_code, name, sequence_no
    FROM budget_sections
    WHERE version_id = ${fromVersionId}
  `);
  await tx.execute(sql`
    INSERT INTO budget_items (
      version_id, item_code, sequence_no, item_number, name, quantity, unit,
      material_unit_price, fee_unit_price, notes, section_code, alternative_of_item_code
    )
    SELECT ${toVersionId}, item_code, sequence_no, item_number, name, quantity, unit,
           material_unit_price, fee_unit_price, notes, section_code, alternative_of_item_code
    FROM budget_items
    WHERE version_id = ${fromVersionId}
  `);
}
