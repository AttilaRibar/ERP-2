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
  validateVersionContent,
} from "@/lib/budget/storage";
import { computeItemTotals, totalsMatch, type ItemTotals } from "@/lib/budget/money";
import { getPartnersForVersionSelect, getVersionInfo, type VersionInfo } from "./versions";

export { getPartnersForVersionSelect };

export interface ImportVersionInput {
  budgetId: number;
  parentId: number | null;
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
  /** How the imported rows were recognised against the parent version (null for a root import). */
  matchSummary?: MatchSummary | null;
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
 * Imports a budget as a new version.
 *
 * Every imported row is stored in the new version (full snapshot). When a
 * parent is given, items and sections are first recognised against the
 * parent's content so that the same item keeps the same `itemCode` — this is
 * what makes version-to-version comparison work.
 */
export async function importVersionWithItems(
  input: ImportVersionInput
): Promise<ImportVersionResult> {
  try {
    await requirePermission("imports:create");
    await requirePermission("versions:write");
  } catch {
    return { success: false, error: "Nincs jogosultság az importáláshoz" };
  }

  const { budgetId, parentId, versionName, versionType, partnerId } = input;

  if (!versionName || versionName.trim().length === 0) {
    return { success: false, error: "A verzió neve kötelező" };
  }
  if (!Array.isArray(input.items) || !Array.isArray(input.sections) || input.items.length === 0) {
    return { success: false, error: "Nincsenek importálható tételek" };
  }
  if (!input.expectedTotals) {
    return { success: false, error: "Hiányzik az előnézet összesítése — az import nem ellenőrizhető" };
  }
  if (!["offer", "contracted", "unpriced"].includes(versionType)) {
    return { success: false, error: "Érvénytelen verziótípus" };
  }

  if (parentId) {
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

  if (parentId) {
    const [parentItems, parentSections] = await Promise.all([
      loadVersionItems(parentId),
      loadVersionSections(parentId),
    ]);
    const aligned = alignWithParent({ sections, items }, { sections: parentSections, items: parentItems });
    sections = aligned.sections;
    items = aligned.items;
    matchSummary = aligned.summary;
  }

  const invalid = validateVersionContent(items, sections);
  if (invalid) return { success: false, error: invalid };

  try {
    const importIssues = normalizeImportIssues(input.importIssues);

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
    return { success: true, data: info, matchSummary, storedTotals };
  } catch (err) {
    console.error("Import error:", err);
    return {
      success: false,
      error: err instanceof Error ? err.message : "Ismeretlen hiba történt az importálás során",
    };
  }
}
