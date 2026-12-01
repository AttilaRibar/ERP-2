/**
 * Shared budget domain types.
 *
 * Storage model: every version stores its COMPLETE item and section list
 * (full snapshot). `parent_id` on `versions` only records lineage — which
 * version a new one was derived from — and is never needed to read a
 * version's content.
 *
 * Item identity across versions is the `itemCode` UUID: when a version is
 * derived from another (copy, edit, import against a parent), matching items
 * keep the same `itemCode`, so comparisons can pair them up.
 */

/**
 * - contracted: szerződött költségvetés (a projekt ár-alapja)
 * - unpriced:   árazatlan, alvállalkozóknak kiküldött kiírás
 * - offer:      ajánlat (alvállalkozói vagy belső árazott változat)
 */
export type VersionType = "offer" | "contracted" | "unpriced";

/** A stored budget item of one version. */
export interface ReconstructedItem {
  id: number;
  versionId: number;
  itemCode: string;
  sequenceNo: number;
  itemNumber: string;
  name: string;
  quantity: number;
  unit: string;
  materialUnitPrice: number;
  feeUnitPrice: number;
  notes: string;
  sectionCode: string | null;
  alternativeOfItemCode: string | null;
}

/** A stored section (fejezet) of one version. */
export interface ReconstructedSection {
  id: number;
  versionId: number;
  sectionCode: string;
  parentSectionCode: string | null;
  name: string;
  sequenceNo: number;
}

/** Item payload used when writing a version's content. */
export interface BudgetItemInput {
  itemCode: string;
  sequenceNo: number;
  itemNumber: string;
  name: string;
  quantity: number;
  unit: string;
  materialUnitPrice: number;
  feeUnitPrice: number;
  notes: string;
  sectionCode: string | null;
  alternativeOfItemCode: string | null;
}

/** Section payload used when writing a version's content. */
export interface SectionInput {
  sectionCode: string;
  parentSectionCode: string | null;
  name: string;
  sequenceNo: number;
}

export interface SectionTotals {
  sectionCode: string | null;
  sectionName: string;
  materialTotal: number;
  feeTotal: number;
  itemCount: number;
  children: SectionTotals[];
}
