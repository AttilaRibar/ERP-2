/**
 * Database access for budget version content (items + sections).
 *
 * Every version stores its complete content, so reading a version is a plain
 * `WHERE version_id = ?` — no ancestor walk. Writes always replace the whole
 * content of a version inside the caller's transaction.
 */
import { asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { budgetItems, budgetSections } from "@/lib/db/schema";
import type {
  BudgetItemInput,
  ReconstructedItem,
  ReconstructedSection,
  SectionInput,
} from "./types";

type Db = typeof db;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Rows per INSERT — keeps us far below Postgres' 65 535 bind-parameter limit. */
const INSERT_CHUNK = 1000;

function chunk<T>(rows: T[], size = INSERT_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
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
        quantity: String(finite(item.quantity)),
        unit: item.unit ?? "",
        materialUnitPrice: String(finite(item.materialUnitPrice)),
        feeUnitPrice: String(finite(item.feeUnitPrice)),
        notes: item.notes ?? "",
        sectionCode: item.sectionCode ?? null,
        alternativeOfItemCode: item.alternativeOfItemCode ?? null,
      })),
    );
  }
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
