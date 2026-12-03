// Database integration checks for the budget import write path:
// parse → map → insertVerifiedVersion (write + read-back + DB totals).
//
//   DATABASE_URL=postgres://... npx tsx scripts/test-import-db.ts
//
// Use a throw-away database: the script creates and deletes its own project.
// The schema must be present (e.g. `npx drizzle-kit push` against that database).

import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { budgetItems, budgets, projects, versions } from "@/lib/db/schema";
import { parseExcelBuffer } from "@/lib/import/excel-parser";
import { mapParsedDataToBudget } from "@/lib/import/budget-mapper";
import { computeItemTotals } from "@/lib/budget/money";
import { alignWithParent } from "@/lib/budget/item-matcher";
import { compareVersionContents } from "@/lib/budget/compare";
import {
  ContentVerificationError,
  copyVersionContent,
  insertVerifiedVersion,
  loadVersionItems,
  loadVersionSections,
  overwriteVerifiedVersion,
  verifyVersionContent,
  writeVersionContent,
} from "@/lib/budget/storage";

if (!process.env.DATABASE_URL) {
  console.log("DATABASE_URL not set — skipping database checks");
  process.exit(0);
}

let failures = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`ok   - ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL - ${name}\n${(err as Error).stack}`);
  }
}

function workbook(aoa: unknown[][]): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Tűzjelző");
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

async function main() {
  const [project] = await db.insert(projects).values({ name: "Import teszt projekt" }).returning({ id: projects.id });
  const [budget] = await db
    .insert(budgets)
    .values({ projectId: project.id, name: "Import teszt költségvetés" })
    .returning({ id: budgets.id });
  const countVersions = async () =>
    (await db.select({ id: versions.id }).from(versions).where(eq(versions.budgetId, budget.id))).length;

  const base = {
    budgetId: budget.id,
    parentId: null,
    versionType: "offer" as const,
    partnerId: null,
    importIssues: null,
  };

  try {
    await test("fire-alarm sheet with a bare 'Díj' header: fees are stored and verified", async () => {
      const parsed = parseExcelBuffer(workbook([
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj", "Anyag összesen", "Díj összesen"],
        ["", "", "Érzékelők", "", "", "", "", "", ""],
        [1, "TJ-01", "Optikai füstérzékelő", 10, "db", 12000, 3000, 120000, 30000],
        [2, "TJ-02", "Kézi jelzésadó", 4, "db", 8000, "2 500 Ft/db", 32000, 10000],
        [3, "TJ-03", "Kábel", 333.33335, "m", 1.005, 0, 335, 0],
      ]));
      const mapped = mapParsedDataToBudget(parsed);
      const expectedTotals = computeItemTotals(mapped.items);
      assert.equal(expectedTotals.feeTotal, 40000);

      const { versionId, storedTotals } = await insertVerifiedVersion({
        ...base,
        versionName: "BGL-Net ajánlat (teszt)",
        items: mapped.items,
        sections: mapped.sections,
        expectedTotals,
      });
      assert.equal(storedTotals.itemCount, 3);
      assert.equal(storedTotals.feeTotal, 40000);
      assert.ok(Math.abs(storedTotals.materialTotal - expectedTotals.materialTotal) < 0.001);

      const stored = await loadVersionItems(versionId);
      assert.deepEqual(stored.map((i) => i.feeUnitPrice), [3000, 2500, 0]);
      assert.equal(stored[2].quantity, 333.3334, "quantity stored with 4 decimals, as previewed");
      assert.equal(stored[2].materialUnitPrice, 1.01, "1.005 rounds half away from zero, as previewed");
    });

    await test("tampered expected totals: import refused and rolled back (no version left)", async () => {
      const parsed = parseExcelBuffer(workbook([
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár"],
        [1, "A-1", "Tétel", 2, "db", 100, 50],
      ]));
      const mapped = mapParsedDataToBudget(parsed);
      const before = await countVersions();
      const wrong = { ...computeItemTotals(mapped.items) };
      wrong.feeTotal += 1;
      await assert.rejects(
        insertVerifiedVersion({ ...base, versionName: "rossz", items: mapped.items, sections: mapped.sections, expectedTotals: wrong }),
        (err: unknown) => err instanceof ContentVerificationError && /eltér az előnézettől/.test(err.message),
      );
      assert.equal(await countVersions(), before, "transaction rolled back");
    });

    await test("read-back verification detects a stored value that differs from the payload", async () => {
      const parsed = parseExcelBuffer(workbook([
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár"],
        [1, "A-1", "Tétel", 2, "db", 100, 50],
        [2, "A-2", "Tétel", 3, "db", 10, 5],
      ]));
      const mapped = mapParsedDataToBudget(parsed);
      const before = await countVersions();
      await assert.rejects(
        db.transaction(async (tx) => {
          const [created] = await tx
            .insert(versions)
            .values({ budgetId: budget.id, versionName: "manipulált", versionType: "offer" })
            .returning({ id: versions.id });
          await writeVersionContent(tx, created.id, mapped.items, mapped.sections);
          await tx
            .update(budgetItems)
            .set({ feeUnitPrice: "0.00" })
            .where(eq(budgetItems.itemCode, mapped.items[1].itemCode));
          const problems = await verifyVersionContent(tx, created.id, mapped.items, mapped.sections);
          assert.equal(problems.length, 1, JSON.stringify(problems));
          assert.match(problems[0], /díj egységár 0\.00 ≠ 5\.00/);
          throw new Error("rollback");
        }),
        /rollback/,
      );
      assert.equal(await countVersions(), before);
    });

    await test("NaN never reaches the database as 0", async () => {
      const parsed = parseExcelBuffer(workbook([
        ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár"],
        [1, "A-1", "Tétel", 2, "db", 100, 50],
      ]));
      const mapped = mapParsedDataToBudget(parsed);
      const items = [{ ...mapped.items[0], feeUnitPrice: Number.NaN }];
      const before = await countVersions();
      await assert.rejects(
        insertVerifiedVersion({
          ...base, versionName: "nan", items, sections: mapped.sections,
          expectedTotals: { itemCount: 1, materialTotal: 200, feeTotal: Number.NaN },
        }),
      );
      assert.equal(await countVersions(), before);
    });

    await test("large import (5000 items) is written and verified", async () => {
      const rows: unknown[][] = [["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár"]];
      for (let i = 1; i <= 5000; i++) rows.push([i, `T-${i}`, `Tétel ${i} ${"hosszú szöveg ".repeat(10)}`, i % 17 + 0.5, "db", 1000 + i, 250 + (i % 13)]);
      const mapped = mapParsedDataToBudget(parseExcelBuffer(workbook(rows)));
      const expectedTotals = computeItemTotals(mapped.items);
      const started = Date.now();
      const { storedTotals } = await insertVerifiedVersion({
        ...base, versionName: "nagy", items: mapped.items, sections: mapped.sections, expectedTotals,
      });
      assert.equal(storedTotals.itemCount, 5000);
      console.log(`       (5000 tétel írása + ellenőrzése: ${Date.now() - started} ms)`);
    });

    await test("overwrite: a parent with a child is replaced, the child keeps its own content", async () => {
      const header = ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár"];
      const original = mapParsedDataToBudget(parseExcelBuffer(workbook([
        header,
        [1, "A-1", "Optikai füstérzékelő", 10, "db", 12000, 3000],
        [2, "A-2", "Kézi jelzésadó", 4, "db", 8000, 2500],
      ])));
      const { versionId: parentId } = await insertVerifiedVersion({
        ...base, versionName: "szülő", items: original.items, sections: original.sections,
        expectedTotals: computeItemTotals(original.items),
      });
      const [child] = await db
        .insert(versions)
        .values({ budgetId: budget.id, parentId, versionName: "gyerek", versionType: "offer" })
        .returning({ id: versions.id });
      await db.transaction((tx) => copyVersionContent(tx, parentId, child.id));
      const childBefore = await loadVersionItems(child.id);
      const versionsBefore = await countVersions();

      // Restored file: A-1 quantity changed, A-2 removed, A-3 new.
      const restored = mapParsedDataToBudget(parseExcelBuffer(workbook([
        header,
        [1, "A-1", "Optikai füstérzékelő", 12, "db", 12000, 3000],
        [2, "A-3", "Hangjelző", 2, "db", 15000, 4000],
      ])));
      const aligned = alignWithParent(restored, {
        items: await loadVersionItems(parentId),
        sections: await loadVersionSections(parentId),
      });
      assert.equal(aligned.summary.matchedItems, 1);
      const issues = { readErrors: [], formulaErrors: [], contentErrors: [] };
      const expectedTotals = computeItemTotals(aligned.items);
      const { storedTotals } = await overwriteVerifiedVersion({
        versionId: parentId, importIssues: issues, items: aligned.items, sections: aligned.sections, expectedTotals,
      });
      assert.equal(storedTotals.itemCount, 2);
      assert.equal(storedTotals.materialTotal, 12 * 12000 + 2 * 15000);

      const [parentRow] = await db.select().from(versions).where(eq(versions.id, parentId));
      assert.equal(parentRow.versionName, "szülő", "name kept");
      assert.equal(parentRow.parentId, null, "lineage kept");
      assert.deepEqual(parentRow.importIssues, issues, "import issues replaced");
      assert.equal(await countVersions(), versionsBefore, "no version created by the overwrite");

      const childAfter = await loadVersionItems(child.id);
      assert.deepEqual(childAfter, childBefore, "child content untouched");

      // Item codes survived the overwrite, so the child still pairs up with its parent.
      const parentAfter = await loadVersionItems(parentId);
      const cmp = compareVersionContents(
        { versionType: "offer", notes: null, items: parentAfter, sections: await loadVersionSections(parentId) },
        { versionType: "offer", notes: null, items: childAfter, sections: await loadVersionSections(child.id) },
      );
      const byNumber = new Map(cmp.items.map((i) => [(i.itemA ?? i.itemB)!.itemNumber, i]));
      assert.equal(byNumber.get("A-1")?.status, "changed", "A-1 paired with the child's A-1");
      assert.deepEqual(byNumber.get("A-1")?.changedFields, ["quantity"]);
      assert.equal(byNumber.get("A-2")?.status, "added", "A-2 only in the child");
      assert.equal(byNumber.get("A-3")?.status, "removed", "A-3 only in the overwritten parent");
    });

    await test("overwrite: tampered totals roll back, the old content stays", async () => {
      const header = ["Ssz.", "Tételszám", "Tétel szövege", "Menny.", "Egység", "Anyag egységár", "Díj egységár"];
      const original = mapParsedDataToBudget(parseExcelBuffer(workbook([header, [1, "B-1", "Tétel", 2, "db", 100, 50]])));
      const { versionId } = await insertVerifiedVersion({
        ...base, versionName: "felülírandó", items: original.items, sections: original.sections,
        expectedTotals: computeItemTotals(original.items),
      });
      const before = await loadVersionItems(versionId);

      const incoming = mapParsedDataToBudget(parseExcelBuffer(workbook([header, [1, "B-1", "Tétel", 3, "db", 100, 50]])));
      const wrong = { ...computeItemTotals(incoming.items) };
      wrong.materialTotal += 1;
      await assert.rejects(
        overwriteVerifiedVersion({
          versionId, importIssues: null, items: incoming.items, sections: incoming.sections, expectedTotals: wrong,
        }),
        (err: unknown) => err instanceof ContentVerificationError,
      );
      assert.deepEqual(await loadVersionItems(versionId), before, "old content intact");
    });

    await test("overwrite: unknown version is refused", async () => {
      await assert.rejects(
        overwriteVerifiedVersion({
          versionId: 2_000_000_000, importIssues: null, items: [], sections: [],
          expectedTotals: { itemCount: 0, materialTotal: 0, feeTotal: 0 },
        }),
        /nem található/,
      );
    });
  } finally {
    await db.delete(projects).where(eq(projects.id, project.id));
  }
}

main()
  .catch((err) => {
    failures++;
    console.error(err);
  })
  .finally(async () => {
    if (failures > 0) {
      console.log(`\n${failures} database test(s) failed`);
      process.exit(1);
    }
    console.log("\nall database tests passed");
    process.exit(0);
  });
