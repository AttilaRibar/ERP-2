/**
 * Shared number rules for budget items — the ONE place that decides how a
 * quantity / unit price is rounded and how a line total is computed.
 *
 * The database stores `quantity` as numeric(15,4) and the unit prices as
 * numeric(15,2); totals are always derived as quantity × unit price. Every
 * code path that shows or stores budget numbers (import preview, import
 * payload, server-side verification, storage) goes through these helpers, so
 * what the user sees before an import is exactly what gets stored.
 *
 * Pure module — safe to import from client and server code.
 */

export const QUANTITY_SCALE = 4;
export const PRICE_SCALE = 2;

/** numeric(15,4) → at most 11 integer digits. */
export const MAX_ABS_QUANTITY = 1e11;
/** numeric(15,2) → at most 13 integer digits. */
export const MAX_ABS_UNIT_PRICE = 1e13;

/**
 * Rounds half away from zero (the way Postgres rounds numeric values) and
 * neutralises binary float noise first, so 1.005 → 1.01 and not 1.00.
 */
export function roundTo(value: number, scale: number): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** scale;
  const shifted = Number((Math.abs(value) * factor).toPrecision(15));
  const rounded = (Math.sign(value) * Math.round(shifted)) / factor;
  return rounded === 0 ? 0 : rounded; // no "-0"
}

export function normalizeQuantity(value: number): number {
  return roundTo(value, QUANTITY_SCALE);
}

export function normalizeUnitPrice(value: number): number {
  return roundTo(value, PRICE_SCALE);
}

/** Canonical decimal string, identical to what Postgres returns for numeric(p, scale). */
export function toDecimalString(value: number, scale: number): string {
  if (!Number.isFinite(value)) throw new Error(`Nem véges szám: ${value}`);
  const rounded = roundTo(value, scale);
  return (rounded === 0 ? 0 : rounded).toFixed(scale);
}

/** Line total exactly as the stored version computes it (quantity × unit price). */
export function lineTotal(quantity: number, unitPrice: number): number {
  return normalizeQuantity(quantity) * normalizeUnitPrice(unitPrice);
}

export interface ItemTotals {
  itemCount: number;
  materialTotal: number;
  feeTotal: number;
}

/** Totals of a list of items, computed with the stored-value rules. */
export function computeItemTotals(
  items: ReadonlyArray<{ quantity: number; materialUnitPrice: number; feeUnitPrice: number }>,
): ItemTotals {
  let materialTotal = 0;
  let feeTotal = 0;
  for (const item of items) {
    materialTotal += lineTotal(item.quantity, item.materialUnitPrice);
    feeTotal += lineTotal(item.quantity, item.feeUnitPrice);
  }
  return { itemCount: items.length, materialTotal, feeTotal };
}

/**
 * Totals are sums of floats, so two computations over the same items can
 * differ in the last bits. Anything below a tenth of a fillér is the same amount.
 */
export const TOTALS_TOLERANCE = 0.001;

export function totalsMatch(a: ItemTotals, b: ItemTotals): boolean {
  return (
    a.itemCount === b.itemCount &&
    Math.abs(a.materialTotal - b.materialTotal) <= TOTALS_TOLERANCE &&
    Math.abs(a.feeTotal - b.feeTotal) <= TOTALS_TOLERANCE
  );
}

/** Returns an error message when a value cannot be stored in the database, otherwise null. */
export function checkStorableNumber(
  value: unknown,
  kind: "quantity" | "unitPrice",
): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return "nem érvényes szám";
  const limit = kind === "quantity" ? MAX_ABS_QUANTITY : MAX_ABS_UNIT_PRICE;
  const rounded = roundTo(value, kind === "quantity" ? QUANTITY_SCALE : PRICE_SCALE);
  if (Math.abs(rounded) >= limit) return "túl nagy érték";
  return null;
}
