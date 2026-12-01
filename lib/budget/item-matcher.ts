/**
 * Aligns freshly imported budget content with a reference (parent) version.
 *
 * Imported rows get random UUIDs. To compare versions item-by-item we need the
 * same physical item to carry the same `itemCode` in every version, so this
 * module re-keys imported sections/items to the parent's codes wherever it can
 * recognise them.
 *
 * Matching runs in passes from strict to loose. Every pass only considers
 * items not matched yet, so a strict match is never overridden by a looser one:
 *
 *   1. fejezet + tételszám + megnevezés   (ismétlődés esetén sorrend szerint)
 *   2. fejezet + tételszám                (csak egyértelmű)
 *   3. fejezet + megnevezés + egység      (csak egyértelmű)
 *   4. tételszám + megnevezés             (fejezettől függetlenül, sorrend szerint)
 *   5. tételszám                          (csak egyértelmű)
 *   6. megnevezés + egység                (csak egyértelmű)
 *   7. hasonló megnevezés                 (azonos fejezet és egység, ≥ 85% szóegyezés)
 *
 * Pure module — no I/O — so it can be unit-tested and reused by any import path.
 */
import type {
  BudgetItemInput,
  ReconstructedItem,
  ReconstructedSection,
  SectionInput,
} from "./types";

// ---- Normalisation ----

/** Whitespace/case-insensitive text key. Trailing punctuation is ignored. */
export function normalizeText(value: string): string {
  return value
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\s ]+/g, " ")
    .replace(/[\s.,;:]+$/, "")
    .trim();
}

/** Item-number key: case-insensitive, no whitespace, no trailing dots. */
export function normalizeCode(value: string): string {
  return value.normalize("NFC").toLowerCase().replace(/[\s ]+/g, "").replace(/\.+$/, "");
}

function tokenize(value: string): string[] {
  return normalizeText(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

/** Dice coefficient on word multisets (0..1). */
export function nameSimilarity(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1);
  let common = 0;
  for (const t of tb) {
    const c = counts.get(t) ?? 0;
    if (c > 0) {
      common++;
      counts.set(t, c - 1);
    }
  }
  return (2 * common) / (ta.length + tb.length);
}

const SIMILARITY_THRESHOLD = 0.85;

// ---- Sections ----

/** Normalised "Fő fejezet / Alfejezet" path for every section code. */
export function buildSectionPaths(
  sections: { sectionCode: string; parentSectionCode: string | null; name: string }[],
): Map<string, string> {
  const byCode = new Map(sections.map((s) => [s.sectionCode, s]));
  const paths = new Map<string, string>();

  const resolve = (code: string, guard: Set<string>): string => {
    const cached = paths.get(code);
    if (cached !== undefined) return cached;
    const section = byCode.get(code);
    if (!section) return "";
    let path = normalizeText(section.name);
    if (section.parentSectionCode && !guard.has(section.parentSectionCode)) {
      guard.add(code);
      const parentPath = resolve(section.parentSectionCode, guard);
      if (parentPath) path = `${parentPath} / ${path}`;
    }
    paths.set(code, path);
    return path;
  };

  for (const s of sections) resolve(s.sectionCode, new Set());
  return paths;
}

// ---- Public API ----

export type MatchRule =
  | "section+number+name"
  | "section+number"
  | "section+name+unit"
  | "number+name"
  | "number"
  | "name+unit"
  | "similar-name";

export interface MatchSummary {
  /** Imported items recognised as an item of the parent version. */
  matchedItems: number;
  /** Imported items with no counterpart in the parent (new items). */
  newItems: number;
  /** Parent items with no counterpart in the import (left out / deleted). */
  missingItems: number;
  matchedSections: number;
  byRule: Partial<Record<MatchRule, number>>;
}

export interface AlignedContent {
  sections: SectionInput[];
  items: BudgetItemInput[];
  summary: MatchSummary;
}

interface Candidate {
  code: string;
  section: string;
  number: string;
  name: string;
  unit: string;
  rawName: string;
}

/**
 * Re-keys imported sections and items to the parent's codes where they can be
 * recognised. Unmatched rows keep their own (new) codes.
 */
export function alignWithParent(
  imported: { sections: SectionInput[]; items: BudgetItemInput[] },
  parent: { sections: ReconstructedSection[]; items: ReconstructedItem[] },
): AlignedContent {
  // 1) Sections by full path
  const importedPaths = buildSectionPaths(imported.sections);
  const parentPaths = buildSectionPaths(parent.sections);
  const parentCodesByPath = new Map<string, string[]>();
  for (const s of parent.sections) {
    const path = parentPaths.get(s.sectionCode) ?? "";
    const list = parentCodesByPath.get(path) ?? [];
    list.push(s.sectionCode);
    parentCodesByPath.set(path, list);
  }

  const sectionRemap = new Map<string, string>();
  for (const s of imported.sections) {
    const list = parentCodesByPath.get(importedPaths.get(s.sectionCode) ?? "");
    const code = list?.shift();
    if (code) sectionRemap.set(s.sectionCode, code);
  }
  const remapSection = (code: string | null) => (code ? sectionRemap.get(code) ?? code : null);

  // Items are compared by section PATH, so a section matched by name on both
  // sides lines up even when its code could not be remapped.
  const sectionKeyOfImported = (code: string | null) => (code ? importedPaths.get(code) ?? "" : "");
  const sectionKeyOfParent = (code: string | null) => (code ? parentPaths.get(code) ?? "" : "");

  const toCandidate = (
    item: { itemCode: string; itemNumber: string; name: string; unit: string },
    section: string,
  ): Candidate => ({
    code: item.itemCode,
    section,
    number: normalizeCode(item.itemNumber),
    name: normalizeText(item.name),
    unit: normalizeText(item.unit),
    rawName: item.name,
  });

  const importedCands = imported.items
    .filter((i) => !i.alternativeOfItemCode)
    .map((i) => toCandidate(i, sectionKeyOfImported(i.sectionCode)));
  const parentCands = parent.items
    .filter((i) => !i.alternativeOfItemCode)
    .map((i) => toCandidate(i, sectionKeyOfParent(i.sectionCode)));

  const itemRemap = new Map<string, string>();
  const usedParent = new Set<string>();
  const byRule: Partial<Record<MatchRule, number>> = {};

  const runPass = (
    rule: MatchRule,
    keyOf: (c: Candidate) => string | null,
    mode: "ordered" | "unique",
  ) => {
    const group = (cands: Candidate[], used: (c: Candidate) => boolean) => {
      const map = new Map<string, Candidate[]>();
      for (const c of cands) {
        if (used(c)) continue;
        const key = keyOf(c);
        if (key === null) continue;
        const list = map.get(key) ?? [];
        list.push(c);
        map.set(key, list);
      }
      return map;
    };

    const importedGroups = group(importedCands, (c) => itemRemap.has(c.code));
    const parentGroups = group(parentCands, (c) => usedParent.has(c.code));

    for (const [key, importedList] of importedGroups) {
      const parentList = parentGroups.get(key);
      if (!parentList) continue;
      if (mode === "unique" && (importedList.length !== 1 || parentList.length !== 1)) continue;
      const n = Math.min(importedList.length, parentList.length);
      for (let i = 0; i < n; i++) {
        itemRemap.set(importedList[i].code, parentList[i].code);
        usedParent.add(parentList[i].code);
        byRule[rule] = (byRule[rule] ?? 0) + 1;
      }
    }
  };

  const k = (...parts: string[]) => parts.join("\u0001");

  runPass("section+number+name", (c) => (c.number ? k(c.section, c.number, c.name) : null), "ordered");
  runPass("section+number", (c) => (c.number ? k(c.section, c.number) : null), "unique");
  runPass("section+name+unit", (c) => (c.name ? k(c.section, c.name, c.unit) : null), "unique");
  runPass("number+name", (c) => (c.number ? k(c.number, c.name) : null), "ordered");
  runPass("number", (c) => (c.number ? c.number : null), "unique");
  runPass("name+unit", (c) => (c.name ? k(c.name, c.unit) : null), "unique");

  // 7) Similar names within the same section and unit (edited/truncated texts).
  //    Items whose item numbers are both present but differ are never paired.
  const openParents = parentCands.filter((c) => !usedParent.has(c.code));
  for (const c of importedCands) {
    if (itemRemap.has(c.code)) continue;
    let best: Candidate | null = null;
    let bestScore = 0;
    for (const p of openParents) {
      if (usedParent.has(p.code)) continue;
      if (p.section !== c.section || p.unit !== c.unit) continue;
      if (p.number && c.number && p.number !== c.number) continue;
      const score = nameSimilarity(p.rawName, c.rawName);
      if (score > bestScore) {
        best = p;
        bestScore = score;
      }
    }
    if (best && bestScore >= SIMILARITY_THRESHOLD) {
      itemRemap.set(c.code, best.code);
      usedParent.add(best.code);
      byRule["similar-name"] = (byRule["similar-name"] ?? 0) + 1;
    }
  }

  // 2) Apply remaps
  const sections: SectionInput[] = imported.sections.map((s) => ({
    ...s,
    sectionCode: remapSection(s.sectionCode)!,
    parentSectionCode: remapSection(s.parentSectionCode),
  }));

  const items: BudgetItemInput[] = imported.items.map((i) => ({
    ...i,
    itemCode: itemRemap.get(i.itemCode) ?? i.itemCode,
    sectionCode: remapSection(i.sectionCode),
    alternativeOfItemCode: i.alternativeOfItemCode
      ? itemRemap.get(i.alternativeOfItemCode) ?? i.alternativeOfItemCode
      : null,
  }));

  const matchedItems = itemRemap.size;
  return {
    sections,
    items,
    summary: {
      matchedItems,
      newItems: importedCands.length - matchedItems,
      missingItems: parentCands.length - usedParent.size,
      matchedSections: sectionRemap.size,
      byRule,
    },
  };
}
