"use server";

import { db } from "@/lib/db";
import { versions, partners, versionFiles, settlementContracts } from "@/lib/db/schema";
import { requirePermission } from "@/lib/auth/permissions";
import { asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { deleteStorageObjects } from "@/lib/supabase/storage";
import type { VersionImportIssues } from "@/types/import-issues";
import {
  copyVersionContent,
  loadContentForVersions,
  loadVersionItems,
  loadVersionSections,
  validateVersionContent,
  writeVersionContent,
} from "@/lib/budget/storage";
import {
  compareManyVersionContents,
  compareVersionContents,
  type ComparisonResult,
  type MultiComparisonResult,
} from "@/lib/budget/compare";
import type {
  BudgetItemInput,
  ReconstructedItem,
  ReconstructedSection,
  SectionInput,
  VersionType,
} from "@/lib/budget/types";

export type {
  BudgetItemInput,
  ReconstructedItem,
  ReconstructedSection,
  SectionInput,
  SectionTotals,
  VersionType,
} from "@/lib/budget/types";
export type {
  ChangeField,
  ComparisonItem,
  ComparisonResult,
  MultiComparisonResult,
  MultiVersionEntry,
  MultiVersionItemEntry,
  MultiVersionItemPrice,
} from "@/lib/budget/compare";

// ---- Types ----

export type PriceScalingMode = "target-total" | "total-percent" | "material-fee-multiplier";

export interface CreateScaledVersionInput {
  versionName: string;
  mode: PriceScalingMode;
  targetTotal?: number;
  reductionPercent?: number;
  materialMultiplier?: number;
  feeMultiplier?: number;
}

export interface ScaledVersionSummary {
  sourceMaterialTotal: number;
  sourceFeeTotal: number;
  sourceGrandTotal: number;
  materialMultiplier: number;
  feeMultiplier: number;
  projectedMaterialTotal: number;
  projectedFeeTotal: number;
  projectedGrandTotal: number;
  roundingDelta: number;
}

export interface VersionInfo {
  id: number;
  budgetId: number;
  parentId: number | null;
  versionName: string;
  versionType: VersionType;
  partnerId: number | null;
  partnerName: string | null;
  originalFileName: string | null;
  originalFilePath: string | null;
  importIssues: VersionImportIssues | null;
  notes: string | null;
  createdAt: Date | null;
  /** Other versions were derived from this one. Informational only: it never blocks editing or overwriting. */
  hasChildren: boolean;
  /** Number of versions derived directly from this one. */
  childCount: number;
  /** Number of original import-source files stored against this version (for restore). */
  sourceFileCount: number;
  /** Item count (alternatives excluded). */
  itemCount: number;
  /** Material + fee total (alternatives excluded). */
  grandTotal: number;
}

export interface CreateScaledVersionResult {
  success: boolean;
  data?: VersionInfo;
  summary?: ScaledVersionSummary;
  error?: string;
}

type ActionResult<T = undefined> = { success: true; data?: T; error?: undefined } | { success: false; error: string; data?: undefined };

// ---- Helpers ----

async function checkPermission(...permissions: string[]): Promise<string | null> {
  try {
    for (const p of permissions) await requirePermission(p);
    return null;
  } catch {
    return "Nincs jogosultság ehhez a művelethez";
  }
}

function toUserError(err: unknown, fallback: string): string {
  console.error(fallback, err);
  return err instanceof Error && err.message ? `${fallback}: ${err.message}` : fallback;
}

async function selectVersionInfos(where: SQL): Promise<VersionInfo[]> {
  const rows = await db
    .select({
      id: versions.id,
      budgetId: versions.budgetId,
      parentId: versions.parentId,
      versionName: versions.versionName,
      versionType: versions.versionType,
      partnerId: versions.partnerId,
      partnerName: partners.name,
      originalFileName: versions.originalFileName,
      originalFilePath: versions.originalFilePath,
      importIssues: versions.importIssues,
      notes: versions.notes,
      createdAt: versions.createdAt,
      childCount: sql<number>`(SELECT COUNT(*)::int FROM versions c WHERE c.parent_id = ${versions.id})`,
      sourceFileCount: sql<number>`(
        SELECT COUNT(*)::int FROM version_files vf
        WHERE vf.version_id = ${versions.id} AND vf.kind = 'import_source'
      )`,
      itemCount: sql<number>`(
        SELECT COUNT(*)::int FROM budget_items bi
        WHERE bi.version_id = ${versions.id} AND bi.alternative_of_item_code IS NULL
      )`,
      grandTotal: sql<string>`(
        SELECT COALESCE(SUM(bi.quantity * (bi.material_unit_price + bi.fee_unit_price)), 0)::text
        FROM budget_items bi
        WHERE bi.version_id = ${versions.id} AND bi.alternative_of_item_code IS NULL
      )`,
    })
    .from(versions)
    .leftJoin(partners, eq(versions.partnerId, partners.id))
    .where(where)
    .orderBy(asc(versions.createdAt), asc(versions.id));

  return rows.map((r) => ({
    ...r,
    versionType: (r.versionType ?? "offer") as VersionType,
    importIssues: (r.importIssues as VersionImportIssues | null) ?? null,
    notes: r.notes ?? null,
    childCount: Number(r.childCount ?? 0),
    hasChildren: Number(r.childCount ?? 0) > 0,
    sourceFileCount: Number(r.sourceFileCount ?? 0),
    itemCount: Number(r.itemCount ?? 0),
    grandTotal: Number(r.grandTotal ?? 0),
  }));
}

export async function getVersionInfo(versionId: number): Promise<VersionInfo | undefined> {
  await requirePermission("versions:read");
  const [info] = await selectVersionInfos(eq(versions.id, versionId));
  return info;
}

// ---- Queries ----

export async function getVersionsByBudgetId(budgetId: number): Promise<VersionInfo[]> {
  await requirePermission("versions:read");
  return selectVersionInfos(eq(versions.budgetId, budgetId));
}

export async function getVersionSections(versionId: number): Promise<ReconstructedSection[]> {
  await requirePermission("versions:read");
  return loadVersionSections(versionId);
}

export async function getVersionItems(versionId: number): Promise<ReconstructedItem[]> {
  await requirePermission("versions:read");
  return loadVersionItems(versionId);
}

export async function getPartnersForVersionSelect() {
  await requirePermission("partners:read");
  return db
    .select({ id: partners.id, name: partners.name })
    .from(partners)
    .orderBy(partners.name);
}

// ---- Mutations ----

const VersionNameSchema = z.string().trim().min(1, "A verzió neve kötelező").max(100);
const VersionTypeSchema = z.enum(["offer", "contracted", "unpriced"]);

const NonNegativeNumberSchema = z.coerce
  .number()
  .refine((value) => Number.isFinite(value), "Érvénytelen szám")
  .min(0, "Negatív érték nem adható meg");

const CreateScaledVersionSchema = z.discriminatedUnion("mode", [
  z.object({
    versionName: VersionNameSchema,
    mode: z.literal("target-total"),
    targetTotal: NonNegativeNumberSchema,
  }),
  z.object({
    versionName: VersionNameSchema,
    mode: z.literal("total-percent"),
    reductionPercent: NonNegativeNumberSchema.max(100, "A csökkentés legfeljebb 100% lehet"),
  }),
  z.object({
    versionName: VersionNameSchema,
    mode: z.literal("material-fee-multiplier"),
    materialMultiplier: NonNegativeNumberSchema,
    feeMultiplier: NonNegativeNumberSchema,
  }),
]);

function roundUnitPrice(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function calculateItemTotals(items: { quantity: number; materialUnitPrice: number; feeUnitPrice: number; alternativeOfItemCode: string | null }[]) {
  return items.reduce(
    (totals, item) => {
      if (item.alternativeOfItemCode) return totals;
      totals.material += item.quantity * item.materialUnitPrice;
      totals.fee += item.quantity * item.feeUnitPrice;
      return totals;
    },
    { material: 0, fee: 0 }
  );
}

function toInputItem(item: ReconstructedItem): BudgetItemInput {
  return {
    itemCode: item.itemCode,
    sequenceNo: item.sequenceNo,
    itemNumber: item.itemNumber,
    name: item.name,
    quantity: item.quantity,
    unit: item.unit,
    materialUnitPrice: item.materialUnitPrice,
    feeUnitPrice: item.feeUnitPrice,
    notes: item.notes,
    sectionCode: item.sectionCode,
    alternativeOfItemCode: item.alternativeOfItemCode,
  };
}

function toInputSection(section: ReconstructedSection): SectionInput {
  return {
    sectionCode: section.sectionCode,
    parentSectionCode: section.parentSectionCode,
    name: section.name,
    sequenceNo: section.sequenceNo,
  };
}

function resolveScalingMultipliers(
  input: z.infer<typeof CreateScaledVersionSchema>,
  sourceGrandTotal: number
): { success: true; materialMultiplier: number; feeMultiplier: number } | { success: false; error: string } {
  if (input.mode === "target-total") {
    if (sourceGrandTotal <= 0) {
      return {
        success: false,
        error: "Nulla forrás végösszegből nem számolható célösszeg alapú szorzó",
      };
    }

    const multiplier = input.targetTotal / sourceGrandTotal;
    return { success: true, materialMultiplier: multiplier, feeMultiplier: multiplier };
  }

  if (input.mode === "total-percent") {
    const multiplier = (100 - input.reductionPercent) / 100;
    return { success: true, materialMultiplier: multiplier, feeMultiplier: multiplier };
  }

  return {
    success: true,
    materialMultiplier: input.materialMultiplier,
    feeMultiplier: input.feeMultiplier,
  };
}

/**
 * Creates a version. With a parent, the new version starts as a full copy of
 * the parent's content; without one it starts empty.
 */
export async function createVersion(
  budgetId: number,
  parentId: number | null,
  name: string,
  versionType: VersionType = "offer",
  partnerId: number | null = null
): Promise<ActionResult<VersionInfo>> {
  const denied = await checkPermission("versions:write");
  if (denied) return { success: false, error: denied };

  const parsed = VersionNameSchema.safeParse(name);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const parsedType = VersionTypeSchema.safeParse(versionType);
  if (!parsedType.success) return { success: false, error: "Érvénytelen verziótípus" };

  if (parentId) {
    const [parent] = await db.select({ budgetId: versions.budgetId }).from(versions).where(eq(versions.id, parentId));
    if (!parent || parent.budgetId !== budgetId) {
      return { success: false, error: "A szülő verzió nem ehhez a költségvetéshez tartozik" };
    }
  }

  try {
    const createdId = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(versions)
        .values({ budgetId, parentId, versionName: parsed.data, versionType: parsedType.data, partnerId })
        .returning({ id: versions.id });
      if (parentId) await copyVersionContent(tx, parentId, created.id);
      return created.id;
    });
    return { success: true, data: await getVersionInfo(createdId) };
  } catch (err) {
    return { success: false, error: toUserError(err, "A verzió létrehozása nem sikerült") };
  }
}

export async function updateVersionNotes(
  versionId: number,
  notes: string | null
): Promise<{ success: boolean; error?: string }> {
  const denied = await checkPermission("versions:write");
  if (denied) return { success: false, error: denied };

  await db.update(versions).set({ notes: notes?.trim() || null }).where(eq(versions.id, versionId));
  return { success: true };
}

export async function renameVersion(
  versionId: number,
  name: string
): Promise<{ success: boolean; error?: string }> {
  const denied = await checkPermission("versions:write");
  if (denied) return { success: false, error: denied };

  const parsed = VersionNameSchema.safeParse(name);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };

  await db.update(versions).set({ versionName: parsed.data }).where(eq(versions.id, versionId));
  return { success: true };
}

/**
 * Deletes a version. Its children are re-attached to its parent, so the
 * version tree stays connected (content is self-contained, nothing is lost).
 * Versions used by a settlement contract cannot be deleted.
 */
export async function deleteVersionAction(
  versionId: number
): Promise<{ success: boolean; error?: string }> {
  const denied = await checkPermission("versions:delete");
  if (denied) return { success: false, error: denied };

  const [version] = await db
    .select({ parentId: versions.parentId, originalFilePath: versions.originalFilePath })
    .from(versions)
    .where(eq(versions.id, versionId));
  if (!version) return { success: false, error: "Verzió nem található" };

  const [contract] = await db
    .select({ id: settlementContracts.id })
    .from(settlementContracts)
    .where(eq(settlementContracts.versionId, versionId))
    .limit(1);
  if (contract) {
    return { success: false, error: "Nem törölhető: a verzióhoz elszámolási szerződés tartozik" };
  }

  const storedFiles = await db
    .select({ filePath: versionFiles.filePath })
    .from(versionFiles)
    .where(eq(versionFiles.versionId, versionId));

  try {
    await db.transaction(async (tx) => {
      await tx.update(versions).set({ parentId: version.parentId }).where(eq(versions.parentId, versionId));
      // Items, sections and version_files rows go with ON DELETE CASCADE.
      await tx.delete(versions).where(eq(versions.id, versionId));
    });
  } catch (err) {
    return { success: false, error: toUserError(err, "A verzió törlése nem sikerült") };
  }

  // Best-effort: remove stored objects from Supabase Storage after the DB delete succeeded.
  try {
    await deleteStorageObjects([
      ...storedFiles.map((f) => f.filePath),
      ...(version.originalFilePath ? [version.originalFilePath] : []),
    ]);
  } catch (err) {
    console.error("Supabase Storage cleanup on version delete failed:", err);
  }

  return { success: true };
}

/**
 * Replaces the full content of an existing version.
 *
 * Allowed even when other versions were derived from this one: every version
 * stores its complete content, so the children keep theirs unchanged. The UI
 * asks the user to confirm every overwrite before calling this.
 */
export async function saveItemsToVersion(
  versionId: number,
  newItems: BudgetItemInput[],
  newSections: SectionInput[] = []
): Promise<{ success: boolean; error?: string }> {
  const denied = await checkPermission("budget-items:write");
  if (denied) return { success: false, error: denied };

  const [version] = await db.select({ id: versions.id }).from(versions).where(eq(versions.id, versionId));
  if (!version) return { success: false, error: "Verzió nem található" };

  const invalid = validateVersionContent(newItems, newSections);
  if (invalid) return { success: false, error: invalid };

  try {
    await db.transaction((tx) => writeVersionContent(tx, versionId, newItems, newSections));
    return { success: true };
  } catch (err) {
    return { success: false, error: toUserError(err, "A mentés nem sikerült") };
  }
}

/** Saves the given content as a new child version of `parentVersionId`. */
export async function saveItemsAsNewVersion(
  parentVersionId: number,
  versionName: string,
  newItems: BudgetItemInput[],
  newSections: SectionInput[] = [],
  versionType: VersionType = "offer",
  partnerId: number | null = null
): Promise<ActionResult<VersionInfo>> {
  const denied = await checkPermission("versions:write", "budget-items:write");
  if (denied) return { success: false, error: denied };

  const parsed = VersionNameSchema.safeParse(versionName);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const parsedType = VersionTypeSchema.safeParse(versionType);
  if (!parsedType.success) return { success: false, error: "Érvénytelen verziótípus" };

  const [parent] = await db
    .select({ budgetId: versions.budgetId })
    .from(versions)
    .where(eq(versions.id, parentVersionId));
  if (!parent) return { success: false, error: "Szülő verzió nem található" };

  const invalid = validateVersionContent(newItems, newSections);
  if (invalid) return { success: false, error: invalid };

  try {
    const createdId = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(versions)
        .values({
          budgetId: parent.budgetId,
          parentId: parentVersionId,
          versionName: parsed.data,
          versionType: parsedType.data,
          partnerId,
        })
        .returning({ id: versions.id });
      await writeVersionContent(tx, created.id, newItems, newSections);
      return created.id;
    });
    return { success: true, data: await getVersionInfo(createdId) };
  } catch (err) {
    return { success: false, error: toUserError(err, "Az új verzió mentése nem sikerült") };
  }
}

/**
 * Creates a child budget version by scaling the source version's material and
 * fee unit prices. The scaling parameters are not persisted; the new version
 * stores the resulting prices.
 */
export async function createScaledBudgetVersion(
  sourceVersionId: number,
  input: CreateScaledVersionInput
): Promise<CreateScaledVersionResult> {
  const denied = await checkPermission("versions:write", "budget-items:write");
  if (denied) return { success: false, error: "Nincs jogosultság új verzió létrehozásához" };

  const parsed = CreateScaledVersionSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? "Érvénytelen adatok" };
  }

  const [sourceVersion] = await db
    .select()
    .from(versions)
    .where(eq(versions.id, sourceVersionId));
  if (!sourceVersion) return { success: false, error: "Forrás verzió nem található" };

  const [sourceItems, sourceSections] = await Promise.all([
    loadVersionItems(sourceVersionId),
    loadVersionSections(sourceVersionId),
  ]);

  const sourceTotals = calculateItemTotals(sourceItems);
  const sourceGrandTotal = sourceTotals.material + sourceTotals.fee;
  const multipliers = resolveScalingMultipliers(parsed.data, sourceGrandTotal);
  if (!multipliers.success) return multipliers;

  const scaledItems = sourceItems.map((item) => ({
    ...toInputItem(item),
    materialUnitPrice: roundUnitPrice(item.materialUnitPrice * multipliers.materialMultiplier),
    feeUnitPrice: roundUnitPrice(item.feeUnitPrice * multipliers.feeMultiplier),
  }));
  const projectedTotals = calculateItemTotals(scaledItems);
  const projectedGrandTotal = projectedTotals.material + projectedTotals.fee;
  const targetTotal = parsed.data.mode === "target-total" ? parsed.data.targetTotal : projectedGrandTotal;

  try {
    const createdId = await db.transaction(async (tx) => {
      const [newVersion] = await tx
        .insert(versions)
        .values({
          budgetId: sourceVersion.budgetId,
          parentId: sourceVersionId,
          versionName: parsed.data.versionName,
          versionType: sourceVersion.versionType,
          partnerId: sourceVersion.partnerId,
        })
        .returning({ id: versions.id });
      await writeVersionContent(tx, newVersion.id, scaledItems, sourceSections.map(toInputSection));
      return newVersion.id;
    });

    return {
      success: true,
      data: await getVersionInfo(createdId),
      summary: {
        sourceMaterialTotal: sourceTotals.material,
        sourceFeeTotal: sourceTotals.fee,
        sourceGrandTotal,
        materialMultiplier: multipliers.materialMultiplier,
        feeMultiplier: multipliers.feeMultiplier,
        projectedMaterialTotal: projectedTotals.material,
        projectedFeeTotal: projectedTotals.fee,
        projectedGrandTotal,
        roundingDelta: targetTotal - projectedGrandTotal,
      },
    };
  } catch (err) {
    return { success: false, error: toUserError(err, "A skálázott verzió létrehozása nem sikerült") };
  }
}

// ---- Comparison ----

async function loadVersionMeta(versionIds: number[]) {
  const rows = await db
    .select({
      id: versions.id,
      versionName: versions.versionName,
      versionType: versions.versionType,
      partnerName: partners.name,
      notes: versions.notes,
    })
    .from(versions)
    .leftJoin(partners, eq(versions.partnerId, partners.id))
    .where(inArray(versions.id, versionIds));
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Pairwise comparison: A is the base (e.g. the sent-out unpriced budget or the
 * contracted one), B is the compared version (e.g. a subcontractor offer).
 */
export async function compareVersions(
  versionAId: number,
  versionBId: number
): Promise<ComparisonResult> {
  await requirePermission("versions:read");
  const [meta, content] = await Promise.all([
    loadVersionMeta([versionAId, versionBId]),
    loadContentForVersions([versionAId, versionBId]),
  ]);
  const side = (id: number) => ({
    versionType: (meta.get(id)?.versionType ?? "offer") as VersionType,
    notes: meta.get(id)?.notes ?? null,
    items: content.get(id)?.items ?? [],
    sections: content.get(id)?.sections ?? [],
  });
  return compareVersionContents(side(versionAId), side(versionBId));
}

/** Side-by-side comparison of several versions (e.g. subcontractor offers). */
export async function compareMultipleVersions(
  versionIds: number[]
): Promise<MultiComparisonResult> {
  await requirePermission("versions:read");
  if (versionIds.length < 2) throw new Error("Legalább 2 verzió szükséges");

  const [meta, content] = await Promise.all([
    loadVersionMeta(versionIds),
    loadContentForVersions(versionIds),
  ]);

  return compareManyVersionContents(
    versionIds.map((id) => ({
      versionId: id,
      versionName: meta.get(id)?.versionName ?? `Verzió #${id}`,
      versionType: (meta.get(id)?.versionType ?? "offer") as VersionType,
      partnerName: meta.get(id)?.partnerName ?? null,
      notes: meta.get(id)?.notes ?? null,
      items: content.get(id)?.items ?? [],
      sections: content.get(id)?.sections ?? [],
    })),
  );
}
