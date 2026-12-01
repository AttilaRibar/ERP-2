"use server";

import { db } from "@/lib/db";
import { versions } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { requirePermission } from "@/lib/auth/permissions";
import type { VersionImportIssues } from "@/types/import-issues";
import type { BudgetItemInput, SectionInput, VersionType } from "@/lib/budget/types";
import { alignWithParent, type MatchSummary } from "@/lib/budget/item-matcher";
import {
  loadVersionItems,
  loadVersionSections,
  validateVersionContent,
  writeVersionContent,
} from "@/lib/budget/storage";
import { getPartnersForVersionSelect, getVersionInfo, type VersionInfo } from "./versions";

export { getPartnersForVersionSelect };
export type { MatchSummary };

export interface ImportVersionInput {
  budgetId: number;
  parentId: number | null;
  versionName: string;
  versionType: VersionType;
  partnerId: number | null;
  sections: SectionInput[];
  items: BudgetItemInput[];
  importIssues?: VersionImportIssues | null;
}

export interface ImportVersionResult {
  success: boolean;
  data?: VersionInfo;
  /** How the imported rows were recognised against the parent version (null for a root import). */
  matchSummary?: MatchSummary | null;
  error?: string;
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
  if (input.items.length === 0) {
    return { success: false, error: "Nincsenek importálható tételek" };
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

    const createdId = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(versions)
        .values({
          budgetId,
          parentId,
          versionName: versionName.trim(),
          versionType,
          partnerId,
          importIssues,
        })
        .returning({ id: versions.id });
      await writeVersionContent(tx, created.id, items, sections);
      return created.id;
    });

    const info = await getVersionInfo(createdId);
    if (!info) throw new Error("Az importált verzió nem olvasható vissza");
    return { success: true, data: info, matchSummary };
  } catch (err) {
    console.error("Import error:", err);
    return {
      success: false,
      error: err instanceof Error ? err.message : "Ismeretlen hiba történt az importálás során",
    };
  }
}
