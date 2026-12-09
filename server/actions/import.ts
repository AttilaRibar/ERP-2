"use server";

import { db } from "@/lib/db";
import { versions } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { requirePermission } from "@/lib/auth/permissions";
import type { VersionImportIssues } from "@/types/import-issues";
import type { BudgetItemInput, SectionInput, VersionType } from "@/lib/budget/types";
import { alignWithParent, type MatchSummary } from "@/lib/budget/item-matcher";
import {
  describeTotals,
  insertVerifiedVersion,
  loadVersionItems,
  loadVersionSections,
  overwriteVerifiedVersion,
  validateVersionContent,
} from "@/lib/budget/storage";
import { computeItemTotals, totalsMatch, type ItemTotals } from "@/lib/budget/money";
import { getPartnersForVersionSelect, getVersionInfo, type VersionInfo } from "./versions";

export { getPartnersForVersionSelect };

export interface ImportVersionInput {
  budgetId: number;
  /** Lineage of a NEW version (optional). Ignored when `overwriteVersionId` is set. */
  parentId: number | null;
  /**
   * When set, the import replaces the full content of this existing version
   * instead of creating a new one (e.g. restoring a version from its stored
   * source files). Its name, type, partner and parent are kept; versions
   * derived from it are not affected.
   */
  overwriteVersionId?: number | null;
  /** Name / type / partner of a NEW version. Ignored when `overwriteVersionId` is set. */
  versionName: string;
  versionType: VersionType;
  partnerId: number | null;
  sections: SectionInput[];
  items: BudgetItemInput[];
  importIssues?: VersionImportIssues | null;
  /**
   * Totals the user saw in the import preview, computed from exactly these
   * items. The server recomputes them and refuses the import on any mismatch.
   */
  expectedTotals: ItemTotals;
}

export interface ImportVersionResult {
  success: boolean;
  data?: VersionInfo;
  /**
   * How the imported rows were recognised against the reference content: the
   * parent version for a new version, the version's previous content for an
   * overwrite. Null for an import without a reference.
   */
  matchSummary?: MatchSummary | null;
  /** True when an existing version was overwritten (no new version was created). */
  overwritten?: boolean;
  /** Totals read back from the database after the import (verified against the preview). */
  storedTotals?: ItemTotals;
  error?: string;
}

/** Section references must resolve inside the imported content. */
function validateReferences(items: BudgetItemInput[], sections: SectionInput[]): string | null {
  const sectionCodes = new Set(sections.map((s) => s.sectionCode));
  for (const section of sections) {
    if (section.parentSectionCode && !sectionCodes.has(section.parentSectionCode)) {
      return `A(z) „${section.name}” fejezet szülő fejezete hiányzik az importból`;
    }
  }
  for (const item of items) {
    if (item.sectionCode && !sectionCodes.has(item.sectionCode)) {
      return `A(z) „${item.itemNumber || item.name}” tétel fejezete hiányzik az importból`;
    }
  }
  return null;
}

function normalizeImportIssues(
  issues: VersionImportIssues | null | undefined,
): VersionImportIssues | null {
  if (!issues) return null;
  const normalized: VersionImportIssues = {
    readErrors: issues.readErrors ?? [],
    formulaErrors: issues.formulaErrors ?? [],
    contentErrors: issues.contentErrors ?? [],
  };
  const total =
    normalized.readErrors.length +
    normalized.formulaErrors.length +
    normalized.contentErrors.length;
  return total > 0 ? normalized : null;
}

/**
 * Imports a budget as a new version, or — with `overwriteVersionId` — into an
 * existing version, replacing its full content.
 *
 * Every imported row is stored in the target version (full snapshot). Items
 * and sections are first recognised against a reference content so that the
 * same item keeps the same `itemCode` — this is what makes version-to-version
 * comparison work:
 *   - new version: the parent's content (no parent → every row gets a new code),
 *   - overwrite:   the version's own previous content, so its children and
 *                  other relatives still pair up with it item by item.
 *
 * Overwriting is allowed even when other versions were derived from the
 * target: every version stores its complete content, nothing is inherited.
 */
export async function importVersionWithItems(
  input: ImportVersionInput
): Promise<ImportVersionResult> {
  const overwriteVersionId = input.overwriteVersionId ?? null;
  try {
    await requirePermission("imports:create");
    await requirePermission("versions:write");
    // Overwriting replaces existing items — same right as saving edits into a version.
    if (overwriteVersionId) await requirePermission("budget-items:write");
  } catch {
    return { success: false, error: "Nincs jogosultság az importáláshoz" };
  }

  const { budgetId, versionName, versionType, partnerId } = input;
  const parentId = overwriteVersionId ? null : input.parentId;

  if (!overwriteVersionId && (!versionName || versionName.trim().length === 0)) {
    return { success: false, error: "A verzió neve kötelező" };
  }
  if (!Array.isArray(input.items) || !Array.isArray(input.sections) || input.items.length === 0) {
    return { success: false, error: "Nincsenek importálható tételek" };
  }
  if (!input.expectedTotals) {
    return { success: false, error: "Hiányzik az előnézet összesítése — az import nem ellenőrizhető" };
  }
  if (!overwriteVersionId && !["offer", "contracted", "unpriced"].includes(versionType)) {
    return { success: false, error: "Érvénytelen verziótípus" };
  }

  if (overwriteVersionId) {
    const [target] = await db
      .select({ budgetId: versions.budgetId })
      .from(versions)
      .where(eq(versions.id, overwriteVersionId));
    if (!target) return { success: false, error: "A felülírandó verzió nem található" };
    if (target.budgetId !== budgetId) {
      return { success: false, error: "A felülírandó verzió nem ehhez a költségvetéshez tartozik" };
    }
  } else if (parentId) {
    const [parentVersion] = await db
      .select({ budgetId: versions.budgetId })
      .from(versions)
      .where(eq(versions.id, parentId));

    if (!parentVersion || parentVersion.budgetId !== budgetId) {
      return { success: false, error: "A szülő verzió nem ehhez a költségvetéshez tartozik" };
    }
  }

  // 1) Same data as the preview? Recompute the totals from the received items
  //    with the shared rules and compare them with what the user saw.
  const contentError = validateVersionContent(input.items, input.sections) ?? validateReferences(input.items, input.sections);
  if (contentError) return { success: false, error: contentError };
  const receivedTotals = computeItemTotals(input.items);
  if (!totalsMatch(receivedTotals, input.expectedTotals)) {
    console.error("Import totals mismatch", { expected: input.expectedTotals, received: receivedTotals });
    return {
      success: false,
      error:
        `A szerverre érkezett adatok eltérnek az előnézettől (előnézet: ${describeTotals(input.expectedTotals)}; ` +
        `érkezett: ${describeTotals(receivedTotals)}). Az import nem történt meg.`,
    };
  }

  let sections = input.sections;
  let items = input.items;
  let matchSummary: MatchSummary | null = null;

  const referenceVersionId = overwriteVersionId ?? parentId;
  if (referenceVersionId) {
    const [referenceItems, referenceSections] = await Promise.all([
      loadVersionItems(referenceVersionId),
      loadVersionSections(referenceVersionId),
    ]);
    const aligned = alignWithParent({ sections, items }, { sections: referenceSections, items: referenceItems });
    sections = aligned.sections;
    items = aligned.items;
    matchSummary = aligned.summary;
  }

  const invalid = validateVersionContent(items, sections);
  if (invalid) return { success: false, error: invalid };

  try {
    const importIssues = normalizeImportIssues(input.importIssues);

    if (overwriteVersionId) {
      // Replace + read back + compare in one transaction (old content kept on any difference).
      const { storedTotals } = await overwriteVerifiedVersion({
        versionId: overwriteVersionId,
        importIssues,
        items,
        sections,
        expectedTotals: input.expectedTotals,
      });
      const info = await getVersionInfo(overwriteVersionId);
      if (!info) throw new Error("A felülírt verzió nem olvasható vissza");
      return { success: true, data: info, matchSummary, storedTotals, overwritten: true };
    }

    // Insert + read back + compare in one transaction (rolled back on any difference).
    const { versionId: createdId, storedTotals } = await insertVerifiedVersion({
      budgetId,
      parentId,
      versionName: versionName.trim(),
      versionType,
      partnerId,
      importIssues,
      items,
      sections,
      expectedTotals: input.expectedTotals,
    });

    const info = await getVersionInfo(createdId);
    if (!info) throw new Error("Az importált verzió nem olvasható vissza");
    return { success: true, data: info, matchSummary, storedTotals, overwritten: false };
  } catch (err) {
    console.error("Import error:", err);
    return {
      success: false,
      error: err instanceof Error ? err.message : "Ismeretlen hiba történt az importálás során",
    };
  }
}
