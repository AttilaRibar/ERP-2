/**
 * Budget comparison engine (pure functions, no I/O).
 *
 * Typical workflow it supports:
 *   szerződött (contracted) → árazatlan kiírás (unpriced) → alvállalkozói ajánlatok (offer)
 *
 * - Ajánlat vs. árazatlan kiírás: mennyiségi / szöveges eltérések, új és
 *   kihagyott tételek, valamint a NEM ÁRAZOTT tételek. Az árkülönbség itt nem
 *   számít módosításnak (`ignorePrice`), mert a kiírásban nincs ár.
 * - Ajánlat vs. szerződött: egységár- és összegkülönbségek.
 * - Több ajánlat egymás mellett: tételenkénti ár-táblázat (multi-compare).
 *
 * Items are paired by `itemCode`; sections are compared by their name path so
 * that a section that merely got a new internal code does not show up as a move.
 */
import { buildSectionPaths, normalizeCode, normalizeText } from "./item-matcher";
import type {
  ReconstructedItem,
  ReconstructedSection,
  SectionTotals,
  VersionType,
} from "./types";

const QTY_EPSILON = 1e-6;
const PRICE_EPSILON = 0.005;

export type ChangeField = "quantity" | "unitPrice" | "name" | "unit" | "itemNumber" | "section";

export interface ComparisonItem {
  itemCode: string;
  status: "added" | "removed" | "changed" | "unchanged";
  /** True when the item moved to another section (by section name path). */
  sectionChanged: boolean;
  /** What changed, for "changed" items. Notes are intentionally not tracked. */
  changedFields: ChangeField[];
  itemA?: ReconstructedItem;
  itemB?: ReconstructedItem;
  /** B − A, combined totals of the item (quantity × unit price). */
  materialDelta?: number;
  feeDelta?: number;
  quantityDelta?: number;
  /** Item exists in a priced version (offer/contracted) but has 0 unit prices. */
  unpricedA: boolean;
  unpricedB: boolean;
}

export interface VersionTotals {
  /** Number of items, alternatives excluded. */
  count: number;
  materialTotal: number;
  feeTotal: number;
  /** Items without any unit price (only counted for priced versions). */
  unpricedCount: number;
}

export interface ComparisonResult {
  items: ComparisonItem[];
  sections: ReconstructedSection[];
  sectionsA: ReconstructedSection[];
  sectionsB: ReconstructedSection[];
  totalA: VersionTotals;
  totalB: VersionTotals;
  sectionTotalsA: SectionTotals[];
  sectionTotalsB: SectionTotals[];
  /** True when either compared version is "unpriced" — price deltas are not modifications. */
  ignorePrice: boolean;
  versionTypeA: VersionType;
  versionTypeB: VersionType;
  notesA: string | null;
  notesB: string | null;
}

export interface VersionContent {
  versionType: VersionType;
  notes: string | null;
  items: ReconstructedItem[];
  sections: ReconstructedSection[];
}

// ---- Helpers ----

export function isPricedVersionType(type: VersionType | null | undefined): boolean {
  return type !== "unpriced";
}

/** An item counts as unpriced when it belongs to a priced version and has no unit price at all. */
export function isUnpricedItem(
  item: Pick<ReconstructedItem, "materialUnitPrice" | "feeUnitPrice" | "alternativeOfItemCode">,
  versionType: VersionType,
): boolean {
  return (
    isPricedVersionType(versionType) &&
    !item.alternativeOfItemCode &&
    Math.abs(item.materialUnitPrice) < PRICE_EPSILON &&
    Math.abs(item.feeUnitPrice) < PRICE_EPSILON
  );
}

/** Totals of a version. Alternatives are options, not additional scope — they are excluded. */
export function computeTotals(items: ReconstructedItem[], versionType: VersionType): VersionTotals {
  let count = 0;
  let materialTotal = 0;
  let feeTotal = 0;
  let unpricedCount = 0;
  for (const item of items) {
    if (item.alternativeOfItemCode) continue;
    count++;
    materialTotal += item.quantity * item.materialUnitPrice;
    feeTotal += item.quantity * item.feeUnitPrice;
    if (isUnpricedItem(item, versionType)) unpricedCount++;
  }
  return { count, materialTotal, feeTotal, unpricedCount };
}

export function buildSectionTotals(
  sections: ReconstructedSection[],
  items: ReconstructedItem[],
  parentCode: string | null = null,
): SectionTotals[] {
  const childrenByParent = new Map<string | null, ReconstructedSection[]>();
  for (const s of sections) {
    const list = childrenByParent.get(s.parentSectionCode) ?? [];
    list.push(s);
    childrenByParent.set(s.parentSectionCode, list);
  }
  const itemsBySection = new Map<string, ReconstructedItem[]>();
  for (const i of items) {
    if (!i.sectionCode || i.alternativeOfItemCode) continue;
    const list = itemsBySection.get(i.sectionCode) ?? [];
    list.push(i);
    itemsBySection.set(i.sectionCode, list);
  }

  const build = (parent: string | null, guard: Set<string>): SectionTotals[] =>
    (childrenByParent.get(parent) ?? [])
      .filter((s) => !guard.has(s.sectionCode))
      .sort((a, b) => a.sequenceNo - b.sequenceNo)
      .map((sec) => {
        const nested = build(sec.sectionCode, new Set(guard).add(sec.sectionCode));
        const direct = itemsBySection.get(sec.sectionCode) ?? [];
        return {
          sectionCode: sec.sectionCode,
          sectionName: sec.name,
          materialTotal:
            direct.reduce((s, i) => s + i.quantity * i.materialUnitPrice, 0) +
            nested.reduce((s, n) => s + n.materialTotal, 0),
          feeTotal:
            direct.reduce((s, i) => s + i.quantity * i.feeUnitPrice, 0) +
            nested.reduce((s, n) => s + n.feeTotal, 0),
          itemCount: direct.length + nested.reduce((s, n) => s + n.itemCount, 0),
          children: nested,
        };
      });

  return build(parentCode, new Set());
}

function diffFields(
  a: ReconstructedItem,
  b: ReconstructedItem,
  sectionPathA: string,
  sectionPathB: string,
  ignorePrice: boolean,
): ChangeField[] {
  const fields: ChangeField[] = [];
  if (Math.abs(a.quantity - b.quantity) > QTY_EPSILON) fields.push("quantity");
  if (
    !ignorePrice &&
    (Math.abs(a.materialUnitPrice - b.materialUnitPrice) > PRICE_EPSILON ||
      Math.abs(a.feeUnitPrice - b.feeUnitPrice) > PRICE_EPSILON)
  ) {
    fields.push("unitPrice");
  }
  if (normalizeText(a.name) !== normalizeText(b.name)) fields.push("name");
  if (normalizeText(a.unit) !== normalizeText(b.unit)) fields.push("unit");
  if (normalizeCode(a.itemNumber) !== normalizeCode(b.itemNumber)) fields.push("itemNumber");
  if (sectionPathA !== sectionPathB) fields.push("section");
  return fields;
}

// ---- Pairwise comparison ----

export function compareVersionContents(a: VersionContent, b: VersionContent): ComparisonResult {
  const ignorePrice = !isPricedVersionType(a.versionType) || !isPricedVersionType(b.versionType);
  const pathsA = buildSectionPaths(a.sections);
  const pathsB = buildSectionPaths(b.sections);
  const pathOf = (paths: Map<string, string>, code: string | null) => (code ? paths.get(code) ?? "" : "");

  const mapA = new Map(a.items.map((i) => [i.itemCode, i]));
  const mapB = new Map(b.items.map((i) => [i.itemCode, i]));
  const allCodes = new Set([...mapA.keys(), ...mapB.keys()]);

  const items: ComparisonItem[] = [];
  for (const code of allCodes) {
    const itemA = mapA.get(code);
    const itemB = mapB.get(code);
    const unpricedA = !!itemA && isUnpricedItem(itemA, a.versionType);
    const unpricedB = !!itemB && isUnpricedItem(itemB, b.versionType);

    if (itemA && !itemB) {
      items.push({
        itemCode: code, status: "removed", sectionChanged: false, changedFields: [],
        itemA, unpricedA, unpricedB,
        materialDelta: -itemA.quantity * itemA.materialUnitPrice,
        feeDelta: -itemA.quantity * itemA.feeUnitPrice,
        quantityDelta: -itemA.quantity,
      });
      continue;
    }
    if (!itemA && itemB) {
      items.push({
        itemCode: code, status: "added", sectionChanged: false, changedFields: [],
        itemB, unpricedA, unpricedB,
        materialDelta: itemB.quantity * itemB.materialUnitPrice,
        feeDelta: itemB.quantity * itemB.feeUnitPrice,
        quantityDelta: itemB.quantity,
      });
      continue;
    }
    if (!itemA || !itemB) continue;

    const changedFields = diffFields(
      itemA, itemB, pathOf(pathsA, itemA.sectionCode), pathOf(pathsB, itemB.sectionCode), ignorePrice,
    );
    items.push({
      itemCode: code,
      status: changedFields.length > 0 ? "changed" : "unchanged",
      sectionChanged: changedFields.includes("section"),
      changedFields,
      itemA,
      itemB,
      unpricedA,
      unpricedB,
      materialDelta: itemB.quantity * itemB.materialUnitPrice - itemA.quantity * itemA.materialUnitPrice,
      feeDelta: itemB.quantity * itemB.feeUnitPrice - itemA.quantity * itemA.feeUnitPrice,
      quantityDelta: itemB.quantity - itemA.quantity,
    });
  }

  // Stable display order: by status, then by position in the newer version.
  const order: Record<ComparisonItem["status"], number> = { removed: 0, changed: 1, added: 2, unchanged: 3 };
  const seq = (i: ComparisonItem) => (i.itemB ?? i.itemA)?.sequenceNo ?? 0;
  items.sort((x, y) => order[x.status] - order[y.status] || seq(x) - seq(y));

  // Merged section list (union of both versions, B wins) — for display
  const sectionMap = new Map<string, ReconstructedSection>();
  for (const s of a.sections) sectionMap.set(s.sectionCode, s);
  for (const s of b.sections) sectionMap.set(s.sectionCode, s);

  return {
    items,
    sections: Array.from(sectionMap.values()),
    sectionsA: a.sections,
    sectionsB: b.sections,
    totalA: computeTotals(a.items, a.versionType),
    totalB: computeTotals(b.items, b.versionType),
    sectionTotalsA: buildSectionTotals(a.sections, a.items),
    sectionTotalsB: buildSectionTotals(b.sections, b.items),
    ignorePrice,
    versionTypeA: a.versionType,
    versionTypeB: b.versionType,
    notesA: a.notes,
    notesB: b.notes,
  };
}

// ---- Multi-version comparison ----

export interface MultiVersionEntry {
  versionId: number;
  versionName: string;
  versionType: VersionType;
  partnerName: string | null;
  notes: string | null;
  totalMaterial: number;
  totalFee: number;
  totalCombined: number;
  itemCount: number;
  /** Items of this version without any unit price (priced versions only). */
  unpricedCount: number;
  sectionTotals: SectionTotals[];
}

export interface MultiVersionItemPrice {
  quantity: number;
  materialUnitPrice: number;
  feeUnitPrice: number;
  combinedUnitPrice: number;
  /** Quantity × material unit price */
  materialTotal: number;
  /** Quantity × fee unit price */
  feeTotal: number;
  /** Quantity × combined unit price */
  combinedTotal: number;
  /** The version is priced, but this item got no price. */
  unpriced: boolean;
}

export interface MultiVersionItemEntry {
  itemCode: string;
  itemNumber: string;
  name: string;
  unit: string;
  sectionName: string | null;
  sectionCode: string | null;
  /** True when this row is an alternative of another item. */
  isAlternative: boolean;
  /** Per-version data: null means item doesn't exist in that version */
  perVersion: (MultiVersionItemPrice | null)[];
}

export interface MultiComparisonResult {
  versions: MultiVersionEntry[];
  /** Union of all section codes across all versions */
  allSectionCodes: string[];
  /** Item-level data across all versions (for variance analysis) */
  items: MultiVersionItemEntry[];
}

export interface NamedVersionContent extends VersionContent {
  versionId: number;
  versionName: string;
  partnerName: string | null;
}

export function compareManyVersionContents(contents: NamedVersionContent[]): MultiComparisonResult {
  const versionsOut: MultiVersionEntry[] = contents.map((c) => {
    const totals = computeTotals(c.items, c.versionType);
    return {
      versionId: c.versionId,
      versionName: c.versionName,
      versionType: c.versionType,
      partnerName: c.partnerName,
      notes: c.notes,
      totalMaterial: totals.materialTotal,
      totalFee: totals.feeTotal,
      totalCombined: totals.materialTotal + totals.feeTotal,
      itemCount: totals.count,
      unpricedCount: totals.unpricedCount,
      sectionTotals: buildSectionTotals(c.sections, c.items),
    };
  });

  const allSectionCodes = new Set<string>();
  const sectionNameMap = new Map<string, string>();
  for (const c of contents) {
    for (const s of c.sections) {
      allSectionCodes.add(s.sectionCode);
      sectionNameMap.set(s.sectionCode, s.name);
    }
  }

  const itemMaps = contents.map((c) => new Map(c.items.map((i) => [i.itemCode, i])));
  const allItemCodes: string[] = [];
  const seen = new Set<string>();
  for (const c of contents) {
    for (const i of c.items) {
      if (!seen.has(i.itemCode)) {
        seen.add(i.itemCode);
        allItemCodes.push(i.itemCode);
      }
    }
  }

  const items: MultiVersionItemEntry[] = [];
  for (const code of allItemCodes) {
    let representative: ReconstructedItem | null = null;
    const perVersion = contents.map((c, vi) => {
      const item = itemMaps[vi].get(code);
      if (!item) return null;
      representative ??= item;
      const combinedUnitPrice = item.materialUnitPrice + item.feeUnitPrice;
      return {
        quantity: item.quantity,
        materialUnitPrice: item.materialUnitPrice,
        feeUnitPrice: item.feeUnitPrice,
        combinedUnitPrice,
        materialTotal: item.quantity * item.materialUnitPrice,
        feeTotal: item.quantity * item.feeUnitPrice,
        combinedTotal: item.quantity * combinedUnitPrice,
        unpriced: isUnpricedItem(item, c.versionType),
      } satisfies MultiVersionItemPrice;
    });
    const rep = representative as ReconstructedItem | null;
    if (!rep) continue;
    items.push({
      itemCode: code,
      itemNumber: rep.itemNumber,
      name: rep.name,
      unit: rep.unit,
      sectionName: rep.sectionCode ? sectionNameMap.get(rep.sectionCode) ?? null : null,
      sectionCode: rep.sectionCode,
      isAlternative: !!rep.alternativeOfItemCode,
      perVersion,
    });
  }

  return { versions: versionsOut, allSectionCodes: Array.from(allSectionCodes), items };
}
