"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  ArrowLeft,
  Search,
  Plus,
  Save,
  X,
  Pencil,
  Trash2,
  Check,
  Undo2,
  GitBranch,
  ChevronRight,
  ChevronDown,
  FolderOpen,
  Folder,
  FolderPlus,
  FileText,
  FileSignature,
  GitFork,
  Layers,
  Eye,
  EyeOff,
  MessageSquare,
  CheckSquare,
  Square,
  MinusSquare,
  Calculator,
  Percent,
  SlidersHorizontal,
  Target,
  LayoutList,
} from "lucide-react";
import {
  getVersionItems,
  getVersionSections,
  getVersionsByBudgetId,
  saveItemsToVersion,
  saveItemsAsNewVersion,
  createScaledBudgetVersion,
  type CreateScaledVersionInput,
  type PriceScalingMode,
  type ReconstructedItem,
  type ReconstructedSection,
  type BudgetItemInput,
  type SectionInput,
  type VersionInfo,
  type VersionType,
} from "@/server/actions/versions";
import { ImportIssuesIndicator } from "./ImportIssuesIndicator";
import { VERSION_CONTENT_CHANGED_EVENT, type VersionContentChangedDetail } from "@/lib/budget/events";

interface BudgetItemsPanelProps {
  versionId: number;
  versionName: string;
  versionType: VersionType;
  partnerName: string | null;
  budgetId: number;
  onBack: () => void;
  onVersionCreated: (versionId: number, versionName: string, versionType: VersionType, partnerName: string | null) => void;
}

function fmt(n: number): string {
  return new Intl.NumberFormat("hu-HU", { maximumFractionDigits: 2 }).format(n);
}

function fmtFactor(n: number): string {
  return new Intl.NumberFormat("hu-HU", { maximumFractionDigits: 6 }).format(n);
}

function parseDecimalInput(value: string): number | null {
  const normalized = value.trim().replace(/\s/g, "").replace(",", ".");
  if (!normalized) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function roundUnitPrice(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function calculateScaledTotals(
  items: ReconstructedItem[],
  materialMultiplier: number,
  feeMultiplier: number
) {
  return items.reduce(
    (totals, item) => {
      totals.material += item.quantity * roundUnitPrice(item.materialUnitPrice * materialMultiplier);
      totals.fee += item.quantity * roundUnitPrice(item.feeUnitPrice * feeMultiplier);
      return totals;
    },
    { material: 0, fee: 0 }
  );
}

function comparableItem(item: ReconstructedItem) {
  const { id, versionId, ...rest } = item;
  void id;
  void versionId;
  return rest;
}

function comparableSection(section: ReconstructedSection) {
  const { id, versionId, ...rest } = section;
  void id;
  void versionId;
  return rest;
}

type DisplayRow =
  | { type: "section"; section: ReconstructedSection; depth: number }
  | { type: "item"; item: ReconstructedItem; displayIndex: number; isAlternative: boolean; altLabel: string };

interface ConsolidatedItem {
  key: string;
  itemNumber: string;
  name: string;
  unit: string;
  totalQuantity: number;
  materialTotal: number;
  feeTotal: number;
  avgMaterialUnitPrice: number;
  avgFeeUnitPrice: number;
  hasMultipleMatPrices: boolean;
  hasMultipleFeePrices: boolean;
  matPriceBreakdown: Array<{ price: number; quantity: number }>;
  feePriceBreakdown: Array<{ price: number; quantity: number }>;
  itemCodes: string[];
  displayIndex: number;
  occurrences: Array<{ sectionName: string | null; quantity: number }>;
}

/**
 * Build display rows: sections → original items only (no alternatives).
 * Alternatives are inserted separately in displayRows based on visibility state.
 */
function buildSectionTree(
  sections: ReconstructedSection[],
  items: ReconstructedItem[],
  collapsed: Set<string>,
  parentCode: string | null = null,
  depth = 0,
): DisplayRow[] {
  const rows: DisplayRow[] = [];
  const childSections = sections
    .filter((s) => s.parentSectionCode === parentCode)
    .sort((a, b) => a.sequenceNo - b.sequenceNo);

  for (const sec of childSections) {
    rows.push({ type: "section", section: sec, depth });
    if (!collapsed.has(sec.sectionCode)) {
      rows.push(...buildSectionTree(sections, items, collapsed, sec.sectionCode, depth + 1));
      const sectionItems = items
        .filter((i) => i.sectionCode === sec.sectionCode && !i.alternativeOfItemCode)
        .sort((a, b) => a.sequenceNo - b.sequenceNo);
      for (const item of sectionItems) {
        rows.push({ type: "item", item, displayIndex: 0, isAlternative: false, altLabel: "" });
      }
    }
  }
  return rows;
}

/** Build alternatives lookup map: originalItemCode → sorted alternatives[] */
function buildAltsMap(items: ReconstructedItem[]): Map<string, ReconstructedItem[]> {
  const map = new Map<string, ReconstructedItem[]>();
  for (const item of items) {
    if (item.alternativeOfItemCode) {
      const list = map.get(item.alternativeOfItemCode) ?? [];
      list.push(item);
      map.set(item.alternativeOfItemCode, list);
    }
  }
  // Sort each group
  for (const [, list] of map) {
    list.sort((a, b) => a.sequenceNo - b.sequenceNo);
  }
  return map;
}

/** Tooltip component for alternatives hover preview */
function AltTooltip({ alts, originalName }: { alts: ReconstructedItem[]; originalName: string }) {
  return (
    <div className="absolute left-0 top-full mt-1 z-50 bg-white border border-purple-200 rounded-lg shadow-lg p-3 min-w-[340px] max-w-[500px]">
      <div className="text-[10px] font-semibold text-purple-700 uppercase tracking-wide mb-2 flex items-center gap-1">
        <Layers size={10} />
        Alternatívák — {originalName}
      </div>
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-[9px] text-[var(--slate-400)] uppercase">
            <th className="text-left pb-1 pr-2">#</th>
            <th className="text-left pb-1 pr-2">Megnevezés</th>
            <th className="text-right pb-1 pr-2">Anyag e.ár</th>
            <th className="text-right pb-1 pr-2">Díj e.ár</th>
            <th className="text-right pb-1">Össz.</th>
          </tr>
        </thead>
        <tbody>
          {alts.map((alt, i) => (
            <tr key={alt.itemCode} className="border-t border-purple-100">
              <td className="py-1 pr-2 text-purple-500 font-medium">{String.fromCharCode(97 + i)}</td>
              <td className="py-1 pr-2 text-[var(--slate-700)] max-w-[200px] truncate">{alt.name}</td>
              <td className="py-1 pr-2 text-right text-[var(--slate-600)]">{fmt(alt.materialUnitPrice)}</td>
              <td className="py-1 pr-2 text-right text-[var(--slate-600)]">{fmt(alt.feeUnitPrice)}</td>
              <td className="py-1 text-right font-medium text-[var(--slate-700)]">{fmt(alt.quantity * (alt.materialUnitPrice + alt.feeUnitPrice))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SectionOccurrencesTooltip({ occurrences }: { occurrences: Array<{ sectionName: string | null; quantity: number }> }) {
  const grouped = new Map<string, number>();
  for (const occ of occurrences) {
    const key = occ.sectionName ?? "Kategória nélkül";
    grouped.set(key, (grouped.get(key) ?? 0) + occ.quantity);
  }
  return (
    <div className="absolute left-0 top-full mt-1 z-50 bg-white border border-teal-200 rounded-lg shadow-lg p-3 min-w-[220px] max-w-[360px] pointer-events-none">
      <div className="text-[10px] font-semibold text-teal-700 uppercase tracking-wide mb-2">
        Előfordul ezekben
      </div>
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-[9px] text-[var(--slate-400)] uppercase">
            <th className="text-left pb-1 pr-3">Kategória</th>
            <th className="text-right pb-1">Menny.</th>
          </tr>
        </thead>
        <tbody>
          {Array.from(grouped.entries()).map(([name, qty], i) => (
            <tr key={i} className="border-t border-teal-100">
              <td className="py-1 pr-3 text-[var(--slate-700)] max-w-[260px] truncate">{name}</td>
              <td className="py-1 text-right text-[var(--slate-600)] whitespace-nowrap">{fmt(qty)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MultiPriceTooltip({ breakdown, label }: { breakdown: Array<{ price: number; quantity: number }>; label: string }) {
  return (
    <div className="absolute right-0 top-full mt-1 z-50 bg-white border border-amber-200 rounded-lg shadow-lg p-3 min-w-[220px] pointer-events-none">
      <div className="text-[10px] font-semibold text-amber-700 uppercase tracking-wide mb-2">
        {label} — több féle áron
      </div>
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-[9px] text-[var(--slate-400)] uppercase">
            <th className="text-right pb-1 pr-3">Egységár</th>
            <th className="text-right pb-1">Mennyiség</th>
          </tr>
        </thead>
        <tbody>
          {breakdown.map((b, i) => (
            <tr key={i} className="border-t border-amber-100">
              <td className="py-1 pr-3 text-right font-medium text-[var(--slate-700)]">{fmt(b.price)}</td>
              <td className="py-1 text-right text-[var(--slate-600)]">{fmt(b.quantity)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function countSectionItems(
  sections: ReconstructedSection[],
  items: ReconstructedItem[],
  sectionCode: string
): number {
  const direct = items.filter((i) => i.sectionCode === sectionCode).length;
  const children = sections.filter((s) => s.parentSectionCode === sectionCode);
  return direct + children.reduce((s, c) => s + countSectionItems(sections, items, c.sectionCode), 0);
}

function sectionMaterialTotal(
  sections: ReconstructedSection[],
  items: ReconstructedItem[],
  sectionCode: string
): number {
  const direct = items
    .filter((i) => i.sectionCode === sectionCode)
    .reduce((s, i) => s + i.quantity * i.materialUnitPrice, 0);
  const children = sections.filter((s) => s.parentSectionCode === sectionCode);
  return direct + children.reduce((s, c) => s + sectionMaterialTotal(sections, items, c.sectionCode), 0);
}

function sectionFeeTotal(
  sections: ReconstructedSection[],
  items: ReconstructedItem[],
  sectionCode: string
): number {
  const direct = items
    .filter((i) => i.sectionCode === sectionCode)
    .reduce((s, i) => s + i.quantity * i.feeUnitPrice, 0);
  const children = sections.filter((s) => s.parentSectionCode === sectionCode);
  return direct + children.reduce((s, c) => s + sectionFeeTotal(sections, items, c.sectionCode), 0);
}

export function BudgetItemsPanel({
  versionId,
  versionName,
  versionType,
  partnerName,
  budgetId,
  onBack,
  onVersionCreated,
}: BudgetItemsPanelProps) {
  const [originalItems, setOriginalItems] = useState<ReconstructedItem[]>([]);
  const [workingItems, setWorkingItems] = useState<ReconstructedItem[]>([]);
  const [originalSections, setOriginalSections] = useState<ReconstructedSection[]>([]);
  const [workingSections, setWorkingSections] = useState<ReconstructedSection[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [editingCode, setEditingCode] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<Partial<ReconstructedItem>>({});
  const [showAddForm, setShowAddForm] = useState(false);
  const [showNewVersionDialog, setShowNewVersionDialog] = useState(false);
  const [newVersionName, setNewVersionName] = useState("");
  const [showScaleDialog, setShowScaleDialog] = useState(false);
  const [scaleMode, setScaleMode] = useState<PriceScalingMode>("target-total");
  const [scaledVersionName, setScaledVersionName] = useState("");
  const [scaleTargetTotal, setScaleTargetTotal] = useState("");
  const [scaleReductionPercent, setScaleReductionPercent] = useState("10");
  const [scaleMaterialMultiplier, setScaleMaterialMultiplier] = useState("0.9");
  const [scaleFeeMultiplier, setScaleFeeMultiplier] = useState("0.9");
  const [scaleError, setScaleError] = useState<string | null>(null);
  const [creatingScaledVersion, setCreatingScaledVersion] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  const [editingSectionCode, setEditingSectionCode] = useState<string | null>(null);
  const [editSectionName, setEditSectionName] = useState("");
  const [addSectionParent, setAddSectionParent] = useState<string | null | "root">(null);
  const [newSectionName, setNewSectionName] = useState("");
  const [showAllAlts, setShowAllAlts] = useState(false);
  const [expandedAlts, setExpandedAlts] = useState<Set<string>>(new Set());
  const [hoveredAltBadge, setHoveredAltBadge] = useState<string | null>(null);
  const [versionNotes, setVersionNotes] = useState<string | null>(null);
  /** Number of versions derived from this one (for the overwrite confirmation). */
  const [childVersionCount, setChildVersionCount] = useState(0);
  /** The version was overwritten elsewhere while this editor held unsaved edits. */
  const [overwrittenElsewhere, setOverwrittenElsewhere] = useState(false);
  const [versionImportIssues, setVersionImportIssues] = useState<VersionInfo["importIssues"]>(null);
  const [selMatItems, setSelMatItems] = useState<Set<string>>(new Set());
  const [selFeeItems, setSelFeeItems] = useState<Set<string>>(new Set());
  const [selMatSections, setSelMatSections] = useState<Set<string>>(new Set());
  const [selFeeSections, setSelFeeSections] = useState<Set<string>>(new Set());
  const [showConsolidated, setShowConsolidated] = useState(false);

  const [addForm, setAddForm] = useState({
    itemNumber: "",
    name: "",
    quantity: "1",
    unit: "",
    materialUnitPrice: "0",
    feeUnitPrice: "0",
    notes: "",
    sectionCode: null as string | null,
  });

  const loadItems = useCallback(async () => {
    setLoading(true);
    const [items, sections, versionsList] = await Promise.all([
      getVersionItems(versionId),
      getVersionSections(versionId),
      getVersionsByBudgetId(budgetId),
    ]);
    const currentVersion = versionsList.find((v) => v.id === versionId);
    setVersionNotes(currentVersion?.notes ?? null);
    setChildVersionCount(currentVersion?.childCount ?? 0);
    setVersionImportIssues(currentVersion?.importIssues ?? null);
    setOriginalItems(items);
    setWorkingItems(items);
    setOriginalSections(sections);
    setWorkingSections(sections);
    setOverwrittenElsewhere(false);
    // Collapse all sections by default
    setCollapsedSections(new Set(sections.map((s) => s.sectionCode)));
    setLoading(false);
  }, [versionId, budgetId]);

  useEffect(() => {
    loadItems();
  }, [loadItems]);

  const isDirty = useMemo(() => {
    if (originalItems.length !== workingItems.length) return true;
    if (originalSections.length !== workingSections.length) return true;
    const itemsMatch =
      JSON.stringify(originalItems.map(comparableItem)) ===
      JSON.stringify(workingItems.map(comparableItem));
    const sectionsMatch =
      JSON.stringify(originalSections.map(comparableSection)) ===
      JSON.stringify(workingSections.map(comparableSection));
    return !itemsMatch || !sectionsMatch;
  }, [originalItems, workingItems, originalSections, workingSections]);

  // The version's content can be replaced outside this editor (restore from
  // source files). Reload right away, or warn if there are unsaved edits.
  const isDirtyRef = useRef(isDirty);
  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);
  useEffect(() => {
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<VersionContentChangedDetail>).detail;
      if (detail?.versionId !== versionId) return;
      if (isDirtyRef.current) setOverwrittenElsewhere(true);
      else void loadItems();
    };
    window.addEventListener(VERSION_CONTENT_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(VERSION_CONTENT_CHANGED_EVENT, onChanged);
  }, [versionId, loadItems]);

  const altsMap = useMemo(() => buildAltsMap(workingItems), [workingItems]);

  const consolidatedItems = useMemo((): ConsolidatedItem[] => {
    const sectionNameMap = new Map(workingSections.map((s) => [s.sectionCode, s.name]));

    type GroupData = {
      itemNumber: string;
      name: string;
      unit: string;
      itemCodes: string[];
      totalQuantity: number;
      materialTotal: number;
      feeTotal: number;
      matPriceMap: Map<number, number>;
      feePriceMap: Map<number, number>;
      occurrences: Array<{ sectionName: string | null; quantity: number }>;
    };
    const map = new Map<string, GroupData>();

    for (const item of workingItems) {
      if (item.alternativeOfItemCode) continue;
      const key = `${item.itemNumber}\x00${item.name}`;
      let group = map.get(key);
      if (!group) {
        group = {
          itemNumber: item.itemNumber,
          name: item.name,
          unit: item.unit,
          itemCodes: [],
          totalQuantity: 0,
          materialTotal: 0,
          feeTotal: 0,
          matPriceMap: new Map(),
          feePriceMap: new Map(),
          occurrences: [],
        };
        map.set(key, group);
      }
      group.itemCodes.push(item.itemCode);
      group.totalQuantity += item.quantity;
      group.materialTotal += item.quantity * item.materialUnitPrice;
      group.feeTotal += item.quantity * item.feeUnitPrice;
      group.matPriceMap.set(item.materialUnitPrice, (group.matPriceMap.get(item.materialUnitPrice) ?? 0) + item.quantity);
      group.feePriceMap.set(item.feeUnitPrice, (group.feePriceMap.get(item.feeUnitPrice) ?? 0) + item.quantity);
      group.occurrences.push({
        sectionName: item.sectionCode ? (sectionNameMap.get(item.sectionCode) ?? null) : null,
        quantity: item.quantity,
      });
    }

    let displayIndex = 0;
    return Array.from(map.entries()).map(([key, group]) => {
      displayIndex++;
      const avgMat = group.totalQuantity > 0 ? group.materialTotal / group.totalQuantity : 0;
      const avgFee = group.totalQuantity > 0 ? group.feeTotal / group.totalQuantity : 0;
      return {
        key,
        itemNumber: group.itemNumber,
        name: group.name,
        unit: group.unit,
        totalQuantity: group.totalQuantity,
        materialTotal: group.materialTotal,
        feeTotal: group.feeTotal,
        avgMaterialUnitPrice: avgMat,
        avgFeeUnitPrice: avgFee,
        hasMultipleMatPrices: group.matPriceMap.size > 1,
        hasMultipleFeePrices: group.feePriceMap.size > 1,
        matPriceBreakdown: Array.from(group.matPriceMap.entries()).map(([price, quantity]) => ({ price, quantity })),
        feePriceBreakdown: Array.from(group.feePriceMap.entries()).map(([price, quantity]) => ({ price, quantity })),
        itemCodes: group.itemCodes,
        displayIndex,
        occurrences: group.occurrences,
      };
    });
  }, [workingItems, workingSections]);

  const consolidatedFiltered = useMemo(() => {
    if (!searchQuery.trim()) return consolidatedItems;
    const q = searchQuery.toLowerCase();
    return consolidatedItems.filter(
      (ci) => ci.name.toLowerCase().includes(q) || ci.itemNumber.toLowerCase().includes(q)
    );
  }, [consolidatedItems, searchQuery]);

  const totalAltCount = useMemo(
    () => workingItems.filter((i) => i.alternativeOfItemCode).length,
    [workingItems]
  );

  const toggleItemAlts = useCallback((itemCode: string) => {
    setExpandedAlts((prev) => {
      const next = new Set(prev);
      if (next.has(itemCode)) next.delete(itemCode);
      else next.add(itemCode);
      return next;
    });
  }, []);

  const displayRows = useMemo((): DisplayRow[] => {
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const filtered = workingItems.filter(
        (item) =>
          !item.alternativeOfItemCode &&
          (item.name.toLowerCase().includes(q) ||
           item.itemNumber.toLowerCase().includes(q))
      );
      const result: DisplayRow[] = [];
      let idx = 0;
      for (const item of filtered) {
        idx++;
        result.push({ type: "item" as const, item, displayIndex: idx, isAlternative: false, altLabel: "" });
        // Show alternatives if expanded
        const isExpanded = showAllAlts || expandedAlts.has(item.itemCode);
        if (isExpanded) {
          const alts = altsMap.get(item.itemCode);
          if (alts) {
            alts.forEach((alt, ai) => {
              result.push({ type: "item" as const, item: alt, displayIndex: idx, isAlternative: true, altLabel: String.fromCharCode(97 + ai) });
            });
          }
        }
      }
      return result;
    }

    const rows = buildSectionTree(workingSections, workingItems, collapsedSections);

    // Uncategorized items (no section, not an alternative)
    const uncategorized = workingItems.filter((i) => !i.sectionCode && !i.alternativeOfItemCode);
    for (const item of uncategorized) {
      rows.push({ type: "item", item, displayIndex: 0, isAlternative: false, altLabel: "" });
    }

    // Assign displayIndex to originals, then insert alternatives
    let idx = 0;
    for (const row of rows) {
      if (row.type === "item") {
        row.displayIndex = ++idx;
      }
    }

    // Insert alternatives after their originals
    const withAlts: DisplayRow[] = [];
    for (const row of rows) {
      withAlts.push(row);
      if (row.type === "item" && !row.isAlternative) {
        const isExpanded = showAllAlts || expandedAlts.has(row.item.itemCode);
        if (isExpanded) {
          const alts = altsMap.get(row.item.itemCode);
          if (alts) {
            alts.forEach((alt, ai) => {
              withAlts.push({ type: "item", item: alt, displayIndex: row.displayIndex, isAlternative: true, altLabel: String.fromCharCode(97 + ai) });
            });
          }
        }
      }
    }

    return withAlts;
  }, [workingItems, workingSections, collapsedSections, searchQuery, showAllAlts, expandedAlts, altsMap]);

  // Alternatives are options, not extra scope — keep them out of the totals
  // (same rule as the section totals and the comparison engine).
  const materialTotal = useMemo(
    () => workingItems.reduce((sum, i) => (i.alternativeOfItemCode ? sum : sum + i.quantity * i.materialUnitPrice), 0),
    [workingItems]
  );
  const feeTotal = useMemo(
    () => workingItems.reduce((sum, i) => (i.alternativeOfItemCode ? sum : sum + i.quantity * i.feeUnitPrice), 0),
    [workingItems]
  );
  const grandTotal = materialTotal + feeTotal;

  const sourceMaterialTotal = useMemo(
    () => originalItems.reduce((sum, item) => (item.alternativeOfItemCode ? sum : sum + item.quantity * item.materialUnitPrice), 0),
    [originalItems]
  );
  const sourceFeeTotal = useMemo(
    () => originalItems.reduce((sum, item) => (item.alternativeOfItemCode ? sum : sum + item.quantity * item.feeUnitPrice), 0),
    [originalItems]
  );
  const sourceGrandTotal = sourceMaterialTotal + sourceFeeTotal;

  const scalePreview = useMemo(() => {
    let materialMultiplier: number | null = null;
    let feeMultiplier: number | null = null;
    let targetTotal: number | null = null;

    if (scaleMode === "target-total") {
      targetTotal = parseDecimalInput(scaleTargetTotal);
      if (targetTotal === null) return { valid: false, error: "Adjon meg cél végösszeget" } as const;
      if (targetTotal < 0) return { valid: false, error: "A cél végösszeg nem lehet negatív" } as const;
      if (sourceGrandTotal <= 0) return { valid: false, error: "Nulla forrás végösszeg nem skálázható célösszegre" } as const;
      const multiplier = targetTotal / sourceGrandTotal;
      materialMultiplier = multiplier;
      feeMultiplier = multiplier;
    }

    if (scaleMode === "total-percent") {
      const reductionPercent = parseDecimalInput(scaleReductionPercent);
      if (reductionPercent === null) return { valid: false, error: "Adjon meg csökkentési százalékot" } as const;
      if (reductionPercent < 0 || reductionPercent > 100) return { valid: false, error: "A csökkentés 0 és 100% között lehet" } as const;
      const multiplier = (100 - reductionPercent) / 100;
      materialMultiplier = multiplier;
      feeMultiplier = multiplier;
    }

    if (scaleMode === "material-fee-multiplier") {
      materialMultiplier = parseDecimalInput(scaleMaterialMultiplier);
      feeMultiplier = parseDecimalInput(scaleFeeMultiplier);
      if (materialMultiplier === null || feeMultiplier === null) return { valid: false, error: "Adja meg az anyag és díj szorzót" } as const;
      if (materialMultiplier < 0 || feeMultiplier < 0) return { valid: false, error: "A szorzó nem lehet negatív" } as const;
    }

    if (materialMultiplier === null || feeMultiplier === null) {
      return { valid: false, error: "Hiányzó skálázási adat" } as const;
    }

    const projectedTotals = calculateScaledTotals(originalItems, materialMultiplier, feeMultiplier);
    const projectedGrandTotal = projectedTotals.material + projectedTotals.fee;
    const expectedTotal = targetTotal ?? projectedGrandTotal;

    return {
      valid: true,
      materialMultiplier,
      feeMultiplier,
      projectedMaterialTotal: projectedTotals.material,
      projectedFeeTotal: projectedTotals.fee,
      projectedGrandTotal,
      roundingDelta: expectedTotal - projectedGrandTotal,
    } as const;
  }, [
    originalItems,
    scaleFeeMultiplier,
    scaleMaterialMultiplier,
    scaleMode,
    scaleReductionPercent,
    scaleTargetTotal,
    sourceGrandTotal,
  ]);

  // --- Selection helpers ---
  const hasSelection = selMatItems.size > 0 || selFeeItems.size > 0;

  /** All item codes belonging to a section (recursively including child sections) */
  const getItemCodesForSection = useCallback((sectionCode: string): string[] => {
    const direct = workingItems.filter((i) => i.sectionCode === sectionCode).map((i) => i.itemCode);
    const childSections = workingSections.filter((s) => s.parentSectionCode === sectionCode);
    return [...direct, ...childSections.flatMap((c) => getItemCodesForSection(c.sectionCode))];
  }, [workingItems, workingSections]);

  /** All descendant section codes (recursive) */
  const getDescendantSectionCodes = useCallback((sectionCode: string): string[] => {
    const children = workingSections.filter((s) => s.parentSectionCode === sectionCode);
    return children.flatMap((c) => [c.sectionCode, ...getDescendantSectionCodes(c.sectionCode)]);
  }, [workingSections]);

  type SelChannel = "mat" | "fee";
  const selItemsFor = useCallback(
    (ch: SelChannel) => ch === "mat" ? selMatItems : selFeeItems,
    [selFeeItems, selMatItems]
  );
  const setSelItemsFor = useCallback(
    (ch: SelChannel) => ch === "mat" ? setSelMatItems : setSelFeeItems,
    []
  );
  const selSectionsFor = useCallback(
    (ch: SelChannel) => ch === "mat" ? selMatSections : selFeeSections,
    [selFeeSections, selMatSections]
  );
  const setSelSectionsFor = useCallback(
    (ch: SelChannel) => ch === "mat" ? setSelMatSections : setSelFeeSections,
    []
  );

  const toggleSelectItem = useCallback((itemCode: string, ch: SelChannel) => {
    const setter = ch === "mat" ? setSelMatItems : setSelFeeItems;
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(itemCode)) next.delete(itemCode);
      else next.add(itemCode);
      return next;
    });
  }, []);

  const toggleSelectSection = useCallback((sectionCode: string, ch: SelChannel) => {
    const itemCodes = getItemCodesForSection(sectionCode);
    const descendantSections = getDescendantSectionCodes(sectionCode);
    const allSections = [sectionCode, ...descendantSections];
    const secSet = selSectionsFor(ch);
    const isCurrentlySelected = secSet.has(sectionCode);
    const setSec = setSelSectionsFor(ch);
    const setItm = setSelItemsFor(ch);

    if (isCurrentlySelected) {
      setSec((prev) => { const next = new Set(prev); allSections.forEach((c) => next.delete(c)); return next; });
      setItm((prev) => { const next = new Set(prev); itemCodes.forEach((c) => next.delete(c)); return next; });
    } else {
      setSec((prev) => { const next = new Set(prev); allSections.forEach((c) => next.add(c)); return next; });
      setItm((prev) => { const next = new Set(prev); itemCodes.forEach((c) => next.add(c)); return next; });
    }
  }, [getDescendantSectionCodes, getItemCodesForSection, selSectionsFor, setSelItemsFor, setSelSectionsFor]);

  const toggleSelectAll = useCallback((ch: SelChannel) => {
    const nonAltItems = workingItems.filter((i) => !i.alternativeOfItemCode);
    const items = selItemsFor(ch);
    if (items.size >= nonAltItems.length) {
      setSelItemsFor(ch)(new Set());
      setSelSectionsFor(ch)(new Set());
    } else {
      setSelItemsFor(ch)(new Set(nonAltItems.map((i) => i.itemCode)));
      setSelSectionsFor(ch)(new Set(workingSections.map((s) => s.sectionCode)));
    }
  }, [selItemsFor, setSelItemsFor, setSelSectionsFor, workingItems, workingSections]);

  const clearSelection = useCallback(() => {
    setSelMatItems(new Set());
    setSelFeeItems(new Set());
    setSelMatSections(new Set());
    setSelFeeSections(new Set());
  }, []);

  const getConsolidatedSelState = useCallback((itemCodes: string[], ch: SelChannel): "all" | "partial" | "none" => {
    const selSet = ch === "mat" ? selMatItems : selFeeItems;
    const count = itemCodes.filter((c) => selSet.has(c)).length;
    if (count === 0) return "none";
    if (count === itemCodes.length) return "all";
    return "partial";
  }, [selFeeItems, selMatItems]);

  const toggleSelectConsolidated = useCallback((itemCodes: string[], ch: SelChannel) => {
    const setter = ch === "mat" ? setSelMatItems : setSelFeeItems;
    setter((prev) => {
      const next = new Set(prev);
      const allSelected = itemCodes.every((c) => next.has(c));
      if (allSelected) {
        itemCodes.forEach((c) => next.delete(c));
      } else {
        itemCodes.forEach((c) => next.add(c));
      }
      return next;
    });
  }, []);

  /** Check if a section is partially selected for a channel */
  const isSectionPartial = useCallback((sectionCode: string, ch: SelChannel): boolean => {
    const itemCodes = getItemCodesForSection(sectionCode);
    if (itemCodes.length === 0) return false;
    const items = selItemsFor(ch);
    const selectedCount = itemCodes.filter((c) => items.has(c)).length;
    return selectedCount > 0 && selectedCount < itemCodes.length;
  }, [getItemCodesForSection, selItemsFor]);

  const selectionMaterialTotal = useMemo(
    () => workingItems.filter((i) => selMatItems.has(i.itemCode)).reduce((sum, i) => sum + i.quantity * i.materialUnitPrice, 0),
    [workingItems, selMatItems]
  );
  const selectionFeeTotal = useMemo(
    () => workingItems.filter((i) => selFeeItems.has(i.itemCode)).reduce((sum, i) => sum + i.quantity * i.feeUnitPrice, 0),
    [workingItems, selFeeItems]
  );
  const selectionGrandTotal = selectionMaterialTotal + selectionFeeTotal;
  const selectionMatCount = selMatItems.size;
  const selectionFeeCount = selFeeItems.size;

  const toInputItems = (): BudgetItemInput[] =>
    workingItems.map((i, idx) => ({
      itemCode: i.itemCode,
      sequenceNo: idx + 1,
      itemNumber: i.itemNumber,
      name: i.name,
      quantity: i.quantity,
      unit: i.unit,
      materialUnitPrice: i.materialUnitPrice,
      feeUnitPrice: i.feeUnitPrice,
      notes: i.notes,
      sectionCode: i.sectionCode,
      alternativeOfItemCode: i.alternativeOfItemCode,
    }));

  const toInputSections = (): SectionInput[] =>
    workingSections.map((s, idx) => ({
      sectionCode: s.sectionCode,
      parentSectionCode: s.parentSectionCode,
      name: s.name,
      sequenceNo: idx + 1,
    }));

  const handleDiscard = () => {
    if (overwrittenElsewhere) {
      // The loaded original is outdated — discard means: load the new content.
      setEditingCode(null);
      void loadItems();
      return;
    }
    setWorkingItems([...originalItems]);
    setWorkingSections([...originalSections]);
    setEditingCode(null);
  };

  const handleSaveToCurrent = async () => {
    const lines = [
      `Biztosan felülírja a(z) „${versionName}” verzió tartalmát a módosításokkal?`,
      "",
      "A felülírás nem vonható vissza. Ha a jelenlegi állapotot is meg szeretné tartani, válassza a „Mentés új verzióként” lehetőséget.",
    ];
    if (childVersionCount > 0) {
      lines.push(
        `A belőle készült ${childVersionCount} verzió tartalma nem változik, mert minden verzió a saját teljes tétellistáját tárolja.`,
      );
    }
    if (!confirm(lines.join("\n"))) return;
    setSaving(true);
    const result = await saveItemsToVersion(versionId, toInputItems(), toInputSections());
    setSaving(false);
    if (result.success) {
      await loadItems();
    } else {
      alert(result.error);
    }
  };

  const handleSaveAsNew = async () => {
    if (!newVersionName.trim()) return;
    setSaving(true);
    const result = await saveItemsAsNewVersion(
      versionId,
      newVersionName.trim(),
      toInputItems(),
      toInputSections()
    );
    setSaving(false);
    if (result.success && result.data) {
      setShowNewVersionDialog(false);
      setNewVersionName("");
      onVersionCreated(result.data.id, result.data.versionName, result.data.versionType, result.data.partnerName);
    } else {
      alert(result.error);
    }
  };

  const openScaleDialog = () => {
    setScaleError(null);
    setShowScaleDialog(true);
    setScaledVersionName((current) => current || `${versionName} - skálázott`);
    if (!scaleTargetTotal && sourceGrandTotal > 0) {
      setScaleTargetTotal(String(Math.round(sourceGrandTotal * 0.9)));
    }
  };

  const handleCreateScaledVersion = async () => {
    if (!scaledVersionName.trim()) {
      setScaleError("Az új verzió neve kötelező");
      return;
    }
    if (!scalePreview.valid) {
      setScaleError(scalePreview.error);
      return;
    }

    let payload: CreateScaledVersionInput;
    if (scaleMode === "target-total") {
      payload = {
        versionName: scaledVersionName.trim(),
        mode: scaleMode,
        targetTotal: parseDecimalInput(scaleTargetTotal) ?? 0,
      };
    } else if (scaleMode === "total-percent") {
      payload = {
        versionName: scaledVersionName.trim(),
        mode: scaleMode,
        reductionPercent: parseDecimalInput(scaleReductionPercent) ?? 0,
      };
    } else {
      payload = {
        versionName: scaledVersionName.trim(),
        mode: scaleMode,
        materialMultiplier: parseDecimalInput(scaleMaterialMultiplier) ?? 0,
        feeMultiplier: parseDecimalInput(scaleFeeMultiplier) ?? 0,
      };
    }

    setCreatingScaledVersion(true);
    setScaleError(null);
    const result = await createScaledBudgetVersion(versionId, payload);
    setCreatingScaledVersion(false);

    if (result.success && result.data) {
      setShowScaleDialog(false);
      setScaledVersionName("");
      await loadItems();
      onVersionCreated(result.data.id, result.data.versionName, result.data.versionType, result.data.partnerName);
    } else {
      setScaleError(result.error ?? "Nem sikerült létrehozni a skálázott verziót");
    }
  };

  // ---- Section actions ----

  const toggleSection = (code: string) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  };

  const startAddSection = (parentCode: string | null) => {
    setAddSectionParent(parentCode === null ? "root" : parentCode);
    setNewSectionName("");
  };

  const confirmAddSection = () => {
    if (!newSectionName.trim()) return;
    const maxSeq = workingSections.reduce((m, s) => Math.max(m, s.sequenceNo), 0);
    const parentSectionCode = addSectionParent === "root" ? null : addSectionParent;
    const newSection: ReconstructedSection = {
      id: 0,
      versionId,
      sectionCode: crypto.randomUUID(),
      parentSectionCode,
      name: newSectionName.trim(),
      sequenceNo: maxSeq + 1,
    };
    setWorkingSections((prev) => [...prev, newSection]);
    setAddSectionParent(null);
    setNewSectionName("");
  };

  const startEditSection = (sec: ReconstructedSection) => {
    setEditingSectionCode(sec.sectionCode);
    setEditSectionName(sec.name);
  };

  const confirmEditSection = () => {
    if (!editingSectionCode || !editSectionName.trim()) return;
    setWorkingSections((prev) =>
      prev.map((s) =>
        s.sectionCode === editingSectionCode ? { ...s, name: editSectionName.trim() } : s
      )
    );
    setEditingSectionCode(null);
    setEditSectionName("");
  };

  const deleteSection = (sectionCode: string) => {
    // Collect all descendant section codes recursively
    const collectDescendants = (code: string): string[] => {
      const children = workingSections.filter((s) => s.parentSectionCode === code);
      return children.flatMap((c) => [c.sectionCode, ...collectDescendants(c.sectionCode)]);
    };
    const allCodes = new Set([sectionCode, ...collectDescendants(sectionCode)]);

    const childSectionCount = allCodes.size - 1;
    const itemCount = workingItems.filter((i) => i.sectionCode && allCodes.has(i.sectionCode)).length;

    if (childSectionCount === 0 && itemCount === 0) {
      // Empty section — delete without extra warning
      setWorkingSections((prev) => prev.filter((s) => s.sectionCode !== sectionCode));
      return;
    }

    const parts: string[] = [];
    if (childSectionCount > 0) parts.push(`${childSectionCount} alfejezet`);
    if (itemCount > 0) parts.push(`${itemCount} tétel`);
    const msg = `A fejezet tartalmaz: ${parts.join(" és ")}.\nBiztosan törölni szeretné a fejezetet az összes tartalmával együtt?`;
    if (!confirm(msg)) return;

    setWorkingSections((prev) => prev.filter((s) => !allCodes.has(s.sectionCode)));
    setWorkingItems((prev) => prev.filter((i) => !i.sectionCode || !allCodes.has(i.sectionCode)));
  };

  // ---- Item actions ----

  const startEdit = (item: ReconstructedItem) => {
    setEditingCode(item.itemCode);
    setEditForm({ ...item });
  };

  const cancelEdit = () => {
    setEditingCode(null);
    setEditForm({});
  };

  const saveEdit = () => {
    if (!editingCode || !editForm.name) return;
    const newSectionCode = editForm.sectionCode ?? null;
    setWorkingItems((prev) => {
      const editedItem = prev.find((i) => i.itemCode === editingCode);
      const sectionChanged = editedItem && !editedItem.alternativeOfItemCode && editedItem.sectionCode !== newSectionCode;
      return prev.map((item) => {
        if (item.itemCode === editingCode) {
          return {
            ...item,
            itemNumber: editForm.itemNumber ?? item.itemNumber,
            name: editForm.name ?? item.name,
            quantity: Number(editForm.quantity) || item.quantity,
            unit: editForm.unit ?? item.unit,
            materialUnitPrice: Number(editForm.materialUnitPrice) || 0,
            feeUnitPrice: Number(editForm.feeUnitPrice) || 0,
            notes: editForm.notes ?? item.notes,
            sectionCode: item.alternativeOfItemCode ? item.sectionCode : newSectionCode,
          };
        }
        // Move alternatives along when their parent's section changes
        if (sectionChanged && item.alternativeOfItemCode === editingCode) {
          return { ...item, sectionCode: newSectionCode };
        }
        return item;
      });
    });
    setEditingCode(null);
    setEditForm({});
  };

  const deleteItem = (itemCode: string) => {
    const alts = workingItems.filter((i) => i.alternativeOfItemCode === itemCode);
    const altWarning = alts.length > 0 ? ` Ez a tétel ${alts.length} alternatívával rendelkezik, amelyek szintén törlődnek.` : "";
    if (!confirm(`Biztosan törölni szeretné ezt a tételt?${altWarning}`)) return;
    // Remove the item and all alternatives that reference it
    setWorkingItems((prev) =>
      prev.filter((i) => i.itemCode !== itemCode && i.alternativeOfItemCode !== itemCode)
    );
  };

  const addItem = () => {
    if (!addForm.name.trim()) return;
    const maxSeq = workingItems.reduce((max, i) => Math.max(max, i.sequenceNo), 0);
    const newItem: ReconstructedItem = {
      id: 0,
      versionId,
      itemCode: crypto.randomUUID(),
      sequenceNo: maxSeq + 1,
      itemNumber: addForm.itemNumber,
      name: addForm.name,
      quantity: Number(addForm.quantity) || 1,
      unit: addForm.unit,
      materialUnitPrice: Number(addForm.materialUnitPrice) || 0,
      feeUnitPrice: Number(addForm.feeUnitPrice) || 0,
      notes: addForm.notes,
      sectionCode: addForm.sectionCode,
      alternativeOfItemCode: null,
    };
    setWorkingItems((prev) => [...prev, newItem]);
    setAddForm({
      itemNumber: "",
      name: "",
      quantity: "1",
      unit: "",
      materialUnitPrice: "0",
      feeUnitPrice: "0",
      notes: "",
      sectionCode: addForm.sectionCode, // retain last section
    });
    setShowAddForm(false);
  };

  const createAlternative = (originalItem: ReconstructedItem) => {
    const maxSeq = workingItems.reduce((max, i) => Math.max(max, i.sequenceNo), 0);
    const altItem: ReconstructedItem = {
      id: 0,
      versionId,
      itemCode: crypto.randomUUID(),
      sequenceNo: maxSeq + 1,
      itemNumber: originalItem.itemNumber,
      name: originalItem.name,
      quantity: originalItem.quantity,
      unit: originalItem.unit,
      materialUnitPrice: originalItem.materialUnitPrice,
      feeUnitPrice: originalItem.feeUnitPrice,
      notes: "",
      sectionCode: originalItem.sectionCode,
      alternativeOfItemCode: originalItem.itemCode,
    };
    setWorkingItems((prev) => [...prev, altItem]);
    // Expand this item's alternatives so the edit form is visible
    setExpandedAlts((prev) => new Set(prev).add(originalItem.itemCode));
    startEdit(altItem);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-32 text-sm text-[var(--slate-400)]">
        Betöltés…
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      {/* Header */}
      <div className="flex items-center gap-2 px-4 py-[10px] bg-white border-b border-[var(--slate-200)] shrink-0">
        <button
          onClick={onBack}
          className="p-1 text-[var(--slate-500)] hover:text-[var(--slate-800)] cursor-pointer"
        >
          <ArrowLeft size={14} />
        </button>
        <span className="text-sm font-semibold text-[var(--slate-800)]">{versionName}</span>
        {versionType === "offer" ? (
          <span className="flex items-center gap-0.5 px-1.5 py-[1px] text-[10px] font-medium rounded bg-[var(--blue-100)] text-[var(--blue-700)]">
            <FileText size={10} />
            Ajánlati
          </span>
        ) : versionType === "contracted" ? (
          <span className="flex items-center gap-0.5 px-1.5 py-[1px] text-[10px] font-medium rounded bg-[var(--amber-100)] text-[var(--amber-800)]">
            <FileSignature size={10} />
            Szerződött
          </span>
        ) : (
          <span className="flex items-center gap-0.5 px-1.5 py-[1px] text-[10px] font-medium rounded bg-[var(--slate-100)] text-[var(--slate-600)]">
            <FileText size={10} />
            Árazatlan
          </span>
        )}
        {partnerName && (
          <span className="px-1.5 py-[1px] text-[10px] font-medium rounded bg-[var(--slate-100)] text-[var(--slate-600)]">
            {partnerName}
          </span>
        )}
        {versionNotes && (
          <span className="group/note relative">
            <MessageSquare size={12} className="text-[var(--amber-500)]" />
            <span className="absolute left-1/2 -translate-x-1/2 top-full mt-1.5 hidden group-hover/note:block z-50 w-max max-w-[260px] px-2.5 py-1.5 rounded-md bg-[var(--slate-800)] text-[10px] text-white shadow-lg whitespace-pre-wrap pointer-events-none">
              {versionNotes}
            </span>
          </span>
        )}
        <ImportIssuesIndicator issues={versionImportIssues} />
        <div className="flex-1" />
        <div className="relative">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 text-[var(--slate-400)]" size={12} />
          <input
            type="text"
            placeholder="Keresés…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="h-7 bg-[var(--slate-50)] border border-[var(--slate-200)] rounded-[6px] pl-7 pr-3 text-xs text-[var(--slate-700)] outline-none focus:border-[var(--indigo-600)] transition-colors w-[200px]"
          />
        </div>
        {totalAltCount > 0 && (
          <button
            onClick={() => { setShowAllAlts((v) => !v); if (showAllAlts) setExpandedAlts(new Set()); }}
            className={`flex items-center gap-1.5 px-3 py-[5px] rounded-[6px] text-xs border cursor-pointer transition-colors ${
              showAllAlts
                ? "border-purple-400 bg-purple-50 text-purple-700"
                : "border-purple-300 text-purple-500 hover:bg-purple-50"
            }`}
            title={showAllAlts ? "Alternatívák elrejtése" : "Összes alternatíva megjelenítése"}
          >
            {showAllAlts ? <EyeOff size={12} /> : <Eye size={12} />}
            {totalAltCount} alt.
          </button>
        )}
        <button
          onClick={() => setShowConsolidated((v) => !v)}
          className={`flex items-center gap-1.5 px-3 py-[5px] rounded-[6px] text-xs border cursor-pointer transition-colors ${
            showConsolidated
              ? "border-teal-400 bg-teal-50 text-teal-700"
              : "border-[var(--slate-300)] text-[var(--slate-600)] hover:bg-[var(--slate-50)]"
          }`}
          title={showConsolidated ? "Visszatérés kategória nézetbe" : "Összesített nézet: minden tétel egyszer, kategóriák nélkül"}
        >
          <LayoutList size={12} />
          Összesített
        </button>
        <button
          onClick={openScaleDialog}
          disabled={originalItems.length === 0 || isDirty}
          className="flex items-center gap-1.5 px-3 py-[5px] rounded-[6px] text-xs border border-emerald-300 text-emerald-700 hover:bg-emerald-50 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
          title={isDirty ? "Mentetlen módosítások mellett előbb mentse a verziót" : "Skálázott új verzió létrehozása"}
        >
          <SlidersHorizontal size={12} />
          Árskálázás
        </button>
        <>
          <button
            onClick={() => startAddSection(null)}
            className="flex items-center gap-1.5 px-3 py-[5px] rounded-[6px] text-xs border border-[var(--amber-400)] text-[var(--amber-700)] hover:bg-amber-50 cursor-pointer transition-colors"
          >
            <FolderPlus size={12} />
            Új fejezet
          </button>
          <button
            onClick={() => setShowAddForm(!showAddForm)}
            className="flex items-center gap-1.5 px-3 py-[5px] rounded-[6px] text-xs bg-[var(--indigo-600)] text-white hover:bg-[var(--indigo-700)] cursor-pointer transition-colors"
          >
            <Plus size={12} />
            Új tétel
          </button>
        </>
      </div>

      {/* Unsaved changes banner */}
      {isDirty && (
        <div className="flex items-center gap-2 px-4 py-2 bg-blue-50 border-b border-blue-200 shrink-0">
          <span className="text-xs text-blue-700 font-medium">Mentetlen módosítások</span>
          {overwrittenElsewhere && (
            <span className="text-xs text-amber-700">
              — a verziót közben fájlból felülírták, a módosítások a korábbi tartalomra épülnek. Az elvetés betölti az új tartalmat.
            </span>
          )}
          <div className="flex-1" />
          <button
            onClick={handleDiscard}
            className="flex items-center gap-1 px-3 py-[4px] rounded-[6px] text-xs border border-[var(--slate-200)] text-[var(--slate-600)] hover:bg-[var(--slate-50)] cursor-pointer transition-colors"
          >
            <Undo2 size={11} />
            Elvetés
          </button>
          <button
            onClick={handleSaveToCurrent}
            disabled={saving}
            className="flex items-center gap-1 px-3 py-[4px] rounded-[6px] text-xs bg-[var(--indigo-600)] text-white hover:bg-[var(--indigo-700)] disabled:opacity-50 cursor-pointer transition-colors"
          >
            <Save size={11} />
            {saving ? "Mentés…" : "Mentés jelenlegi verzióba"}
          </button>
          <button
            onClick={() => setShowNewVersionDialog(true)}
            className="flex items-center gap-1 px-3 py-[4px] rounded-[6px] text-xs border border-[var(--indigo-600)] text-[var(--indigo-600)] hover:bg-[var(--indigo-50)] cursor-pointer transition-colors"
          >
            <GitBranch size={11} />
            Mentés új verzióként
          </button>
        </div>
      )}

      {/* New version dialog */}
      {showNewVersionDialog && (
        <div className="flex items-center gap-2 px-4 py-2 bg-[var(--indigo-50)] border-b border-[var(--indigo-200)] shrink-0">
          <span className="text-xs text-[var(--slate-600)]">Új verzió neve:</span>
          <input
            autoFocus
            value={newVersionName}
            onChange={(e) => setNewVersionName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleSaveAsNew()}
            placeholder="pl. v2.0"
            className="h-7 px-2 border border-[var(--slate-200)] rounded-[6px] text-xs outline-none focus:border-[var(--indigo-600)] w-40"
          />
          <button
            onClick={handleSaveAsNew}
            disabled={saving}
            className="flex items-center gap-1 px-3 py-[5px] rounded-[6px] text-xs bg-[var(--indigo-600)] text-white hover:bg-[var(--indigo-700)] disabled:opacity-50 cursor-pointer transition-colors"
          >
            <Check size={12} />
            {saving ? "Mentés…" : "Létrehozás"}
          </button>
          <button
            onClick={() => { setShowNewVersionDialog(false); setNewVersionName(""); }}
            className="p-1 text-[var(--slate-400)] hover:text-[var(--slate-700)] cursor-pointer"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Scaled version dialog */}
      {showScaleDialog && (
        <div className="px-4 py-3 bg-emerald-50 border-b border-emerald-200 shrink-0">
          <div className="flex items-center gap-2 flex-wrap">
            <SlidersHorizontal size={13} className="text-emerald-700" />
            <span className="text-xs font-semibold text-emerald-800">Skálázott új verzió</span>
            <input
              autoFocus
              value={scaledVersionName}
              onChange={(event) => setScaledVersionName(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && handleCreateScaledVersion()}
              placeholder="Új verzió neve…"
              className="h-7 px-2 border border-emerald-200 rounded-[6px] text-xs outline-none focus:border-emerald-500 bg-white w-48"
            />
            <div className="flex items-center gap-1 rounded-[6px] border border-emerald-200 bg-white p-0.5">
              <button
                onClick={() => { setScaleMode("target-total"); setScaleError(null); }}
                className={`flex items-center gap-1 px-2 py-1 rounded-[5px] text-[11px] cursor-pointer transition-colors ${scaleMode === "target-total" ? "bg-emerald-600 text-white" : "text-emerald-700 hover:bg-emerald-50"}`}
              >
                <Target size={11} />
                Célösszeg
              </button>
              <button
                onClick={() => { setScaleMode("total-percent"); setScaleError(null); }}
                className={`flex items-center gap-1 px-2 py-1 rounded-[5px] text-[11px] cursor-pointer transition-colors ${scaleMode === "total-percent" ? "bg-emerald-600 text-white" : "text-emerald-700 hover:bg-emerald-50"}`}
              >
                <Percent size={11} />
                %-os
              </button>
              <button
                onClick={() => { setScaleMode("material-fee-multiplier"); setScaleError(null); }}
                className={`flex items-center gap-1 px-2 py-1 rounded-[5px] text-[11px] cursor-pointer transition-colors ${scaleMode === "material-fee-multiplier" ? "bg-emerald-600 text-white" : "text-emerald-700 hover:bg-emerald-50"}`}
              >
                <Calculator size={11} />
                Anyag/Díj
              </button>
            </div>

            {scaleMode === "target-total" && (
              <label className="flex items-center gap-1 text-[11px] text-emerald-800">
                Cél végösszeg
                <input
                  value={scaleTargetTotal}
                  onChange={(event) => setScaleTargetTotal(event.target.value)}
                  inputMode="decimal"
                  className="h-7 w-28 px-2 border border-emerald-200 rounded-[6px] text-xs outline-none focus:border-emerald-500 bg-white text-right"
                />
              </label>
            )}

            {scaleMode === "total-percent" && (
              <label className="flex items-center gap-1 text-[11px] text-emerald-800">
                Csökkentés %
                <input
                  value={scaleReductionPercent}
                  onChange={(event) => setScaleReductionPercent(event.target.value)}
                  inputMode="decimal"
                  className="h-7 w-20 px-2 border border-emerald-200 rounded-[6px] text-xs outline-none focus:border-emerald-500 bg-white text-right"
                />
              </label>
            )}

            {scaleMode === "material-fee-multiplier" && (
              <>
                <label className="flex items-center gap-1 text-[11px] text-emerald-800">
                  Anyag
                  <input
                    value={scaleMaterialMultiplier}
                    onChange={(event) => setScaleMaterialMultiplier(event.target.value)}
                    inputMode="decimal"
                    className="h-7 w-20 px-2 border border-emerald-200 rounded-[6px] text-xs outline-none focus:border-emerald-500 bg-white text-right"
                  />
                </label>
                <label className="flex items-center gap-1 text-[11px] text-emerald-800">
                  Díj
                  <input
                    value={scaleFeeMultiplier}
                    onChange={(event) => setScaleFeeMultiplier(event.target.value)}
                    inputMode="decimal"
                    className="h-7 w-20 px-2 border border-emerald-200 rounded-[6px] text-xs outline-none focus:border-emerald-500 bg-white text-right"
                  />
                </label>
              </>
            )}

            <div className="flex-1" />

            {scalePreview.valid && (
              <div className="flex items-center gap-3 text-[11px] text-emerald-800">
                <span>Szorzó: A {fmtFactor(scalePreview.materialMultiplier)} / D {fmtFactor(scalePreview.feeMultiplier)}</span>
                <span>Végösszeg: <strong>{fmt(scalePreview.projectedGrandTotal)}</strong></span>
                {Math.abs(scalePreview.roundingDelta) >= 0.01 && (
                  <span className="text-amber-700">Eltérés: {fmt(scalePreview.roundingDelta)}</span>
                )}
              </div>
            )}

            <button
              onClick={handleCreateScaledVersion}
              disabled={creatingScaledVersion || !scaledVersionName.trim() || !scalePreview.valid}
              className="flex items-center gap-1 px-3 py-[5px] rounded-[6px] text-xs bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
            >
              <Check size={12} />
              {creatingScaledVersion ? "Létrehozás…" : "Létrehozás"}
            </button>
            <button
              onClick={() => { setShowScaleDialog(false); setScaleError(null); }}
              className="p-1 text-emerald-600 hover:text-emerald-900 cursor-pointer"
            >
              <X size={14} />
            </button>
          </div>
          {(scaleError || !scalePreview.valid) && (
            <div className="mt-2 text-[11px] text-red-600">
              {scaleError ?? scalePreview.error}
            </div>
          )}
        </div>
      )}

      {/* Add section inline bar */}
      {addSectionParent !== null && (
        <div className="flex items-center gap-2 px-4 py-2 bg-amber-50 border-b border-amber-200 shrink-0">
          <FolderPlus size={13} className="text-amber-600" />
          <span className="text-xs text-[var(--slate-600)]">
            {addSectionParent === "root" ? "Új főfejezet:" : "Új alfejezet:"}
          </span>
          <input
            autoFocus
            value={newSectionName}
            onChange={(e) => setNewSectionName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") confirmAddSection(); if (e.key === "Escape") setAddSectionParent(null); }}
            placeholder="Fejezet neve…"
            className="h-7 px-2 border border-[var(--slate-200)] rounded-[6px] text-xs outline-none focus:border-[var(--amber-500)] w-48"
          />
          <button onClick={confirmAddSection} className="flex items-center gap-1 px-3 py-[5px] rounded-[6px] text-xs bg-amber-500 text-white hover:bg-amber-600 cursor-pointer transition-colors">
            <Check size={12} />
            Hozzáadás
          </button>
          <button onClick={() => setAddSectionParent(null)} className="p-1 text-[var(--slate-400)] hover:text-[var(--slate-700)] cursor-pointer">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Add item form */}
      {showAddForm && (
        <div className="px-4 py-3 bg-green-50 border-b border-green-200 shrink-0">
          <div className="text-xs font-semibold text-[var(--slate-700)] mb-2">Új tétel hozzáadása</div>
          <div className="grid grid-cols-[80px_1fr_80px_60px_100px_100px_140px_auto] gap-2 items-end">
            <div>
              <label className="text-[10px] text-[var(--slate-500)]">Tételszám</label>
              <input value={addForm.itemNumber} onChange={(e) => setAddForm((p) => ({ ...p, itemNumber: e.target.value }))} className="h-7 w-full px-2 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
            </div>
            <div>
              <label className="text-[10px] text-[var(--slate-500)]">Megnevezés *</label>
              <input value={addForm.name} onChange={(e) => setAddForm((p) => ({ ...p, name: e.target.value }))} className="h-7 w-full px-2 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
            </div>
            <div>
              <label className="text-[10px] text-[var(--slate-500)]">Menny.</label>
              <input type="number" step="any" value={addForm.quantity} onChange={(e) => setAddForm((p) => ({ ...p, quantity: e.target.value }))} className="h-7 w-full px-2 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
            </div>
            <div>
              <label className="text-[10px] text-[var(--slate-500)]">Egység</label>
              <input value={addForm.unit} onChange={(e) => setAddForm((p) => ({ ...p, unit: e.target.value }))} className="h-7 w-full px-2 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
            </div>
            <div>
              <label className="text-[10px] text-[var(--slate-500)]">Anyag egységár</label>
              <input type="number" step="any" value={addForm.materialUnitPrice} onChange={(e) => setAddForm((p) => ({ ...p, materialUnitPrice: e.target.value }))} className="h-7 w-full px-2 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
            </div>
            <div>
              <label className="text-[10px] text-[var(--slate-500)]">Díj egységár</label>
              <input type="number" step="any" value={addForm.feeUnitPrice} onChange={(e) => setAddForm((p) => ({ ...p, feeUnitPrice: e.target.value }))} className="h-7 w-full px-2 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
            </div>
            <div>
              <label className="text-[10px] text-[var(--slate-500)]">Fejezet</label>
              <select
                value={addForm.sectionCode ?? ""}
                onChange={(e) => setAddForm((p) => ({ ...p, sectionCode: e.target.value || null }))}
                className="h-7 w-full px-2 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)] bg-white"
              >
                <option value="">— Nincs fejezet —</option>
                {workingSections.map((s) => (
                  <option key={s.sectionCode} value={s.sectionCode}>
                    {s.parentSectionCode ? "  · " : ""}{s.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-end gap-1">
              <button onClick={addItem} className="h-7 px-3 rounded text-xs bg-green-600 text-white hover:bg-green-700 cursor-pointer transition-colors">Hozzáadás</button>
              <button onClick={() => setShowAddForm(false)} className="h-7 px-2 rounded text-xs text-[var(--slate-500)] hover:bg-[var(--slate-100)] cursor-pointer transition-colors">Mégse</button>
            </div>
          </div>
        </div>
      )}

      {/* Items table */}
      <div className="flex-1 overflow-y-auto">
        {workingItems.length === 0 && workingSections.length === 0 ? (
          <div className="flex items-center justify-center h-32 text-sm text-[var(--slate-400)]">
            Nincsenek tételek ebben a verzióban
          </div>
        ) : (showConsolidated ? consolidatedFiltered.length === 0 : displayRows.length === 0) ? (
          <div className="flex items-center justify-center h-32 text-sm text-[var(--slate-400)]">
            Nincs találat: &ldquo;{searchQuery}&rdquo;
          </div>
        ) : (
          <table className="w-full border-collapse text-[12px]">
            <thead className="sticky top-0 bg-[var(--slate-50)] z-[1]">
              <tr>
                <th className="px-1 py-2 border-b border-[var(--slate-200)] w-14">
                  <div className="flex items-center gap-0.5 justify-center">
                    <button onClick={() => toggleSelectAll("mat")} className="text-[var(--slate-400)] hover:text-[var(--indigo-600)] cursor-pointer flex items-center" title="Anyag kijelölés">
                      {selMatItems.size > 0 && selMatItems.size >= workingItems.filter((i) => !i.alternativeOfItemCode).length
                        ? <CheckSquare size={13} />
                        : selMatItems.size > 0
                          ? <MinusSquare size={13} />
                          : <Square size={13} />
                      }
                      <span className="text-[9px] font-bold ml-[1px]">A</span>
                    </button>
                    <button onClick={() => toggleSelectAll("fee")} className="text-[var(--slate-400)] hover:text-[var(--indigo-600)] cursor-pointer flex items-center" title="Díj kijelölés">
                      {selFeeItems.size > 0 && selFeeItems.size >= workingItems.filter((i) => !i.alternativeOfItemCode).length
                        ? <CheckSquare size={13} />
                        : selFeeItems.size > 0
                          ? <MinusSquare size={13} />
                          : <Square size={13} />
                      }
                      <span className="text-[9px] font-bold ml-[1px]">D</span>
                    </button>
                  </div>
                </th>
                {["#", "Tételszám", "Megnevezés", "Menny.", "Egys.", "Anyag egyságár", "Díj egyságár", "Anyag össz.", "Díj össz.", "Megjegyzés", ""].map((h) => (
                  <th key={h} className="px-3 py-2 text-left text-[10px] font-semibold text-[var(--slate-400)] uppercase tracking-[0.5px] border-b border-[var(--slate-200)] whitespace-nowrap">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {showConsolidated ? consolidatedFiltered.map((ci) => {
                const matSelState = getConsolidatedSelState(ci.itemCodes, "mat");
                const feeSelState = getConsolidatedSelState(ci.itemCodes, "fee");
                const isAnySelected = matSelState !== "none" || feeSelState !== "none";
                return (
                  <tr key={ci.key} className={`hover:[&_td]:bg-[#fafbff] ${isAnySelected ? "[&_td]:bg-indigo-50/60" : ""}`}>
                    <td className="px-1 py-2 border-b border-[var(--slate-100)] w-14">
                      <div className="flex items-center gap-0.5 justify-center">
                        <button onClick={() => toggleSelectConsolidated(ci.itemCodes, "mat")} className="text-[var(--slate-400)] hover:text-[var(--indigo-600)] cursor-pointer flex items-center" title="Anyag">
                          {matSelState === "all" ? <CheckSquare size={13} className="text-[var(--indigo-600)]" /> : matSelState === "partial" ? <MinusSquare size={13} /> : <Square size={13} />}
                          <span className="text-[9px] font-bold ml-[1px]">A</span>
                        </button>
                        <button onClick={() => toggleSelectConsolidated(ci.itemCodes, "fee")} className="text-[var(--slate-400)] hover:text-[var(--indigo-600)] cursor-pointer flex items-center" title="Díj">
                          {feeSelState === "all" ? <CheckSquare size={13} className="text-[var(--indigo-600)]" /> : feeSelState === "partial" ? <MinusSquare size={13} /> : <Square size={13} />}
                          <span className="text-[9px] font-bold ml-[1px]">D</span>
                        </button>
                      </div>
                    </td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-[var(--slate-400)]">{ci.displayIndex}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] font-mono text-[11px]">{ci.itemNumber || "—"}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)]">
                      <span className="flex items-center gap-1.5">
                        {ci.name}
                        {ci.itemCodes.length > 1 && (
                          <span className="group/seclist relative inline-block shrink-0">
                            <span className="px-1.5 py-[1px] text-[9px] font-medium rounded bg-teal-100 text-teal-700 cursor-default">
                              {ci.itemCodes.length}×
                            </span>
                            <span className="absolute left-0 top-full mt-1 z-50 hidden group-hover/seclist:block">
                              <SectionOccurrencesTooltip occurrences={ci.occurrences} />
                            </span>
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right">{fmt(ci.totalQuantity)}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)]">{ci.unit}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right">
                      {ci.hasMultipleMatPrices ? (
                        <span className="group/matprice relative inline-block">
                          <span className="text-amber-700 bg-amber-50 px-1 py-0.5 rounded cursor-default underline decoration-dotted decoration-amber-400" title="Több féle egységáron szerepel — hover a részletekért">
                            ~{fmt(ci.avgMaterialUnitPrice)}
                          </span>
                          <span className="absolute right-0 top-full mt-1 z-50 hidden group-hover/matprice:block">
                            <MultiPriceTooltip breakdown={ci.matPriceBreakdown} label="Anyag egységár" />
                          </span>
                        </span>
                      ) : fmt(ci.avgMaterialUnitPrice)}
                    </td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right">
                      {ci.hasMultipleFeePrices ? (
                        <span className="group/feeprice relative inline-block">
                          <span className="text-amber-700 bg-amber-50 px-1 py-0.5 rounded cursor-default underline decoration-dotted decoration-amber-400" title="Több féle egységáron szerepel — hover a részletekért">
                            ~{fmt(ci.avgFeeUnitPrice)}
                          </span>
                          <span className="absolute right-0 top-full mt-1 z-50 hidden group-hover/feeprice:block">
                            <MultiPriceTooltip breakdown={ci.feePriceBreakdown} label="Díj egységár" />
                          </span>
                        </span>
                      ) : fmt(ci.avgFeeUnitPrice)}
                    </td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right font-medium">{fmt(ci.materialTotal)}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right font-medium">{fmt(ci.feeTotal)}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)]" />
                    <td className="px-3 py-2 border-b border-[var(--slate-100)]" />
                  </tr>
                );
              }) : displayRows.map((row) => {
                if (row.type === "section") {
                  const sec = row.section;
                  const isCollapsed = collapsedSections.has(sec.sectionCode);
                  const isEditing = editingSectionCode === sec.sectionCode;
                  const matT = sectionMaterialTotal(workingSections, workingItems, sec.sectionCode);
                  const feeT = sectionFeeTotal(workingSections, workingItems, sec.sectionCode);
                  const cnt = countSectionItems(workingSections, workingItems, sec.sectionCode);
                  const indent = row.depth * 16;

                  return (
                    <tr key={`sec-${sec.sectionCode}`} className="bg-amber-50 hover:bg-amber-100">
                      <td className="px-1 py-1.5 border-b border-amber-200 w-14">
                        <div className="flex items-center gap-0.5 justify-center">
                          <button onClick={() => toggleSelectSection(sec.sectionCode, "mat")} className="text-amber-500 hover:text-amber-700 cursor-pointer flex items-center" title="Anyag">
                            {selMatSections.has(sec.sectionCode)
                              ? <CheckSquare size={13} />
                              : isSectionPartial(sec.sectionCode, "mat")
                                ? <MinusSquare size={13} />
                                : <Square size={13} />
                            }
                            <span className="text-[9px] font-bold ml-[1px]">A</span>
                          </button>
                          <button onClick={() => toggleSelectSection(sec.sectionCode, "fee")} className="text-amber-500 hover:text-amber-700 cursor-pointer flex items-center" title="Díj">
                            {selFeeSections.has(sec.sectionCode)
                              ? <CheckSquare size={13} />
                              : isSectionPartial(sec.sectionCode, "fee")
                                ? <MinusSquare size={13} />
                                : <Square size={13} />
                            }
                            <span className="text-[9px] font-bold ml-[1px]">D</span>
                          </button>
                        </div>
                      </td>
                      <td className="px-3 py-1.5 border-b border-amber-200" colSpan={isEditing ? 1 : 3}>
                        <div className="flex items-center gap-1" style={{ paddingLeft: indent }}>
                          <button
                            onClick={() => toggleSection(sec.sectionCode)}
                            className="text-amber-600 hover:text-amber-800 cursor-pointer"
                          >
                            {isCollapsed
                              ? <ChevronRight size={13} />
                              : <ChevronDown size={13} />}
                          </button>
                          {isCollapsed
                            ? <Folder size={13} className="text-amber-500" />
                            : <FolderOpen size={13} className="text-amber-500" />}
                          {isEditing ? (
                            <input
                              autoFocus
                              value={editSectionName}
                              onChange={(e) => setEditSectionName(e.target.value)}
                              onKeyDown={(e) => { if (e.key === "Enter") confirmEditSection(); if (e.key === "Escape") setEditingSectionCode(null); }}
                              className="h-6 px-1 border border-amber-300 rounded text-xs outline-none focus:border-amber-500 bg-white w-40"
                            />
                          ) : (
                            <span className="text-xs font-semibold text-amber-900">{sec.name}</span>
                          )}
                          <span className="text-[10px] text-amber-600 ml-1">({cnt} tétel)</span>
                        </div>
                      </td>
                      {!isEditing && (
                        <>
                          <td className="px-3 py-1.5 border-b border-amber-200" colSpan={4} />
                          <td className="px-3 py-1.5 border-b border-amber-200 text-right text-xs font-semibold text-amber-800">{fmt(matT)}</td>
                          <td className="px-3 py-1.5 border-b border-amber-200 text-right text-xs font-semibold text-amber-800">{fmt(feeT)}</td>
                          <td className="px-3 py-1.5 border-b border-amber-200" />
                        </>
                      )}
                      <td className="px-3 py-1.5 border-b border-amber-200">
                        {isEditing ? (
                          <div className="flex items-center gap-1">
                            <button onClick={confirmEditSection} className="p-0.5 text-green-600 hover:text-green-800 cursor-pointer"><Check size={13} /></button>
                            <button onClick={() => setEditingSectionCode(null)} className="p-0.5 text-[var(--slate-400)] hover:text-[var(--slate-700)] cursor-pointer"><X size={13} /></button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1">
                            <button onClick={() => startAddSection(sec.sectionCode)} title="Alfejezet hozzáadása" className="p-0.5 text-amber-500 hover:text-amber-700 cursor-pointer"><FolderPlus size={12} /></button>
                            <button onClick={() => startEditSection(sec)} className="p-0.5 text-[var(--slate-400)] hover:text-[var(--indigo-600)] cursor-pointer"><Pencil size={12} /></button>
                            <button onClick={() => deleteSection(sec.sectionCode)} className="p-0.5 text-[var(--slate-400)] hover:text-red-600 cursor-pointer"><Trash2 size={12} /></button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                }

                // Item row
                const item = row.item;
                const isEditing = editingCode === item.itemCode;
                const matTotal = item.quantity * item.materialUnitPrice;
                const feeTotal = item.quantity * item.feeUnitPrice;
                const isAlt = row.isAlternative;
                const altCount = isAlt ? 0 : (altsMap.get(item.itemCode)?.length ?? 0);
                const isAltExpanded = showAllAlts || expandedAlts.has(item.itemCode);

                if (isEditing) {
                  const editMatTotal = (Number(editForm.quantity) || 0) * (Number(editForm.materialUnitPrice) || 0);
                  const editFeeTotal = (Number(editForm.quantity) || 0) * (Number(editForm.feeUnitPrice) || 0);
                  return (
                    <tr key={item.itemCode} className={isAlt ? "bg-purple-200/80" : "bg-blue-50"}>
                      <td className="px-1 py-2 border-b border-[var(--slate-100)] w-14" />
                      <td className="px-3 py-2 border-b border-[var(--slate-100)] text-[var(--slate-400)]">
                        {isAlt ? (
                          <span className="text-purple-400 text-[10px] font-mono pl-3">{row.altLabel}</span>
                        ) : row.displayIndex}
                      </td>
                      <td className="px-3 py-1 border-b border-[var(--slate-100)]">
                        <input value={editForm.itemNumber ?? ""} onChange={(e) => setEditForm((p) => ({ ...p, itemNumber: e.target.value }))} className="h-6 w-full px-1 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
                      </td>
                      <td className="px-3 py-1 border-b border-[var(--slate-100)]">
                        <input value={editForm.name ?? ""} onChange={(e) => setEditForm((p) => ({ ...p, name: e.target.value }))} className="h-6 w-full px-1 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
                      </td>
                      <td className="px-3 py-1 border-b border-[var(--slate-100)]">
                        <input type="number" step="any" value={editForm.quantity ?? 0} onChange={(e) => setEditForm((p) => ({ ...p, quantity: Number(e.target.value) }))} className="h-6 w-16 px-1 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
                      </td>
                      <td className="px-3 py-1 border-b border-[var(--slate-100)]">
                        <input value={editForm.unit ?? ""} onChange={(e) => setEditForm((p) => ({ ...p, unit: e.target.value }))} className="h-6 w-14 px-1 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
                      </td>
                      <td className="px-3 py-1 border-b border-[var(--slate-100)]">
                        <input type="number" step="any" value={editForm.materialUnitPrice ?? 0} onChange={(e) => setEditForm((p) => ({ ...p, materialUnitPrice: Number(e.target.value) }))} className="h-6 w-20 px-1 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
                      </td>
                      <td className="px-3 py-1 border-b border-[var(--slate-100)]">
                        <input type="number" step="any" value={editForm.feeUnitPrice ?? 0} onChange={(e) => setEditForm((p) => ({ ...p, feeUnitPrice: Number(e.target.value) }))} className="h-6 w-20 px-1 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" />
                      </td>
                      <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right text-[var(--slate-400)]">{fmt(editMatTotal)}</td>
                      <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right text-[var(--slate-400)]">{fmt(editFeeTotal)}</td>
                      <td className="px-3 py-1 border-b border-[var(--slate-100)]">
                        <input value={editForm.notes ?? ""} onChange={(e) => setEditForm((p) => ({ ...p, notes: e.target.value }))} className="h-6 w-full px-1 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)]" placeholder="Megjegyzés…" />
                      </td>
                      <td className="px-3 py-1 border-b border-[var(--slate-100)]">
                        <div className="flex items-center gap-1">
                          {!isAlt && (
                            <select
                              value={editForm.sectionCode ?? ""}
                              onChange={(e) => setEditForm((p) => ({ ...p, sectionCode: e.target.value || null }))}
                              className="h-6 px-1 border border-[var(--slate-200)] rounded text-xs outline-none focus:border-[var(--indigo-600)] bg-white"
                            >
                              <option value="">— Nincs fejezet —</option>
                              {workingSections.map((s) => (
                                <option key={s.sectionCode} value={s.sectionCode}>
                                  {s.parentSectionCode ? "  · " : ""}{s.name}
                                </option>
                              ))}
                            </select>
                          )}
                          <button onClick={saveEdit} className="p-0.5 text-green-600 hover:text-green-800 cursor-pointer"><Check size={13} /></button>
                          <button onClick={cancelEdit} className="p-0.5 text-[var(--slate-400)] hover:text-[var(--slate-700)] cursor-pointer"><X size={13} /></button>
                        </div>
                      </td>
                    </tr>
                  );
                }

                // Alternative row — distinct visual with left purple border
                if (isAlt) {
                  return (
                    <tr key={item.itemCode} className="bg-purple-200/80 border-l-3 border-l-purple-500">
                      <td className="px-1 py-1.5 border-b border-purple-100 w-14">
                        <div className="flex items-center gap-0.5 justify-center">
                          <button onClick={() => toggleSelectItem(item.itemCode, "mat")} className="text-purple-400 hover:text-purple-700 cursor-pointer flex items-center" title="Anyag">
                            {selMatItems.has(item.itemCode) ? <CheckSquare size={13} /> : <Square size={13} />}
                            <span className="text-[9px] font-bold ml-[1px]">A</span>
                          </button>
                          <button onClick={() => toggleSelectItem(item.itemCode, "fee")} className="text-purple-400 hover:text-purple-700 cursor-pointer flex items-center" title="Díj">
                            {selFeeItems.has(item.itemCode) ? <CheckSquare size={13} /> : <Square size={13} />}
                            <span className="text-[9px] font-bold ml-[1px]">D</span>
                          </button>
                        </div>
                      </td>
                      <td className="px-3 py-1.5 border-b border-purple-100 text-purple-400">
                        <span className="text-[10px] font-mono pl-3">{row.altLabel}</span>
                      </td>
                      <td className="px-3 py-1.5 border-b border-purple-100 font-mono text-[11px] text-purple-600/70">{item.itemNumber || "—"}</td>
                      <td className="px-3 py-1.5 border-b border-purple-100 text-purple-900">
                        <span className="flex items-center gap-1.5">
                          <span className="shrink-0 px-1 py-[1px] text-[9px] font-bold rounded bg-purple-200 text-purple-700 uppercase tracking-wide">ALT</span>
                          {item.name}
                        </span>
                      </td>
                      <td className="px-3 py-1.5 border-b border-purple-100 text-right text-purple-700">{fmt(item.quantity)}</td>
                      <td className="px-3 py-1.5 border-b border-purple-100 text-purple-600">{item.unit}</td>
                      <td className="px-3 py-1.5 border-b border-purple-100 text-right text-purple-700">{fmt(item.materialUnitPrice)}</td>
                      <td className="px-3 py-1.5 border-b border-purple-100 text-right text-purple-700">{fmt(item.feeUnitPrice)}</td>
                      <td className="px-3 py-1.5 border-b border-purple-100 text-right font-medium text-purple-800">{fmt(matTotal)}</td>
                      <td className="px-3 py-1.5 border-b border-purple-100 text-right font-medium text-purple-800">{fmt(feeTotal)}</td>
                      <td className="px-3 py-1.5 border-b border-purple-100 text-purple-500 max-w-[120px] truncate">{item.notes}</td>
                      <td className="px-3 py-1.5 border-b border-purple-100">
                        <div className="flex items-center gap-1">
                          <button onClick={() => startEdit(item)} className="p-0.5 text-purple-400 hover:text-purple-700 cursor-pointer"><Pencil size={12} /></button>
                          <button onClick={() => deleteItem(item.itemCode)} className="p-0.5 text-purple-400 hover:text-red-600 cursor-pointer"><Trash2 size={12} /></button>
                        </div>
                      </td>
                    </tr>
                  );
                }

                // Original item row
                return (
                  <tr key={item.itemCode} className={`hover:[&_td]:bg-[#fafbff] ${selMatItems.has(item.itemCode) || selFeeItems.has(item.itemCode) ? "[&_td]:bg-indigo-50/60" : ""}`}>
                    <td className="px-1 py-2 border-b border-[var(--slate-100)] w-14">
                      <div className="flex items-center gap-0.5 justify-center">
                        <button onClick={() => toggleSelectItem(item.itemCode, "mat")} className="text-[var(--slate-400)] hover:text-[var(--indigo-600)] cursor-pointer flex items-center" title="Anyag">
                          {selMatItems.has(item.itemCode) ? <CheckSquare size={13} className="text-[var(--indigo-600)]" /> : <Square size={13} />}
                          <span className="text-[9px] font-bold ml-[1px]">A</span>
                        </button>
                        <button onClick={() => toggleSelectItem(item.itemCode, "fee")} className="text-[var(--slate-400)] hover:text-[var(--indigo-600)] cursor-pointer flex items-center" title="Díj">
                          {selFeeItems.has(item.itemCode) ? <CheckSquare size={13} className="text-[var(--indigo-600)]" /> : <Square size={13} />}
                          <span className="text-[9px] font-bold ml-[1px]">D</span>
                        </button>
                      </div>
                    </td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-[var(--slate-400)]">{row.displayIndex}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] font-mono text-[11px]">{item.itemNumber || "—"}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)]">
                      <span className="flex items-center gap-1.5">
                        {item.name}
                        {altCount > 0 && (
                          <span className="relative inline-flex">
                            <button
                              onClick={() => toggleItemAlts(item.itemCode)}
                              onMouseEnter={() => setHoveredAltBadge(item.itemCode)}
                              onMouseLeave={() => setHoveredAltBadge(null)}
                              className={`shrink-0 flex items-center gap-0.5 px-1.5 py-[1px] text-[9px] font-medium rounded cursor-pointer transition-colors ${
                                isAltExpanded
                                  ? "bg-purple-200 text-purple-800"
                                  : "bg-purple-100 text-purple-600 hover:bg-purple-200"
                              }`}
                            >
                              <Layers size={9} />
                              {altCount} alt.
                            </button>
                            {hoveredAltBadge === item.itemCode && !isAltExpanded && (
                              <AltTooltip alts={altsMap.get(item.itemCode) ?? []} originalName={item.name} />
                            )}
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right">{fmt(item.quantity)}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)]">{item.unit}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right">{fmt(item.materialUnitPrice)}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right">{fmt(item.feeUnitPrice)}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right font-medium">{fmt(matTotal)}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-right font-medium">{fmt(feeTotal)}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)] text-[var(--slate-500)] max-w-[120px] truncate">{item.notes}</td>
                    <td className="px-3 py-2 border-b border-[var(--slate-100)]">
                      <div className="flex items-center gap-1">
                        <button onClick={() => createAlternative(item)} title="Alternatíva létrehozása" className="p-0.5 text-purple-400 hover:text-purple-700 cursor-pointer"><GitFork size={12} /></button>
                        <button onClick={() => startEdit(item)} className="p-0.5 text-[var(--slate-400)] hover:text-[var(--indigo-600)] cursor-pointer"><Pencil size={12} /></button>
                        <button onClick={() => deleteItem(item.itemCode)} className="p-0.5 text-[var(--slate-400)] hover:text-red-600 cursor-pointer"><Trash2 size={12} /></button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Selection summary bar */}
      {hasSelection && (
        <div className="flex items-center gap-3 px-4 py-[8px] bg-indigo-50 border-t border-indigo-200 shrink-0">
          <Calculator size={13} className="text-[var(--indigo-600)]" />
          <span className="text-xs font-semibold text-[var(--indigo-700)]">
            Kijelölés
          </span>
          <div className="flex-1" />
          {selectionMatCount > 0 && (
            <span className="text-xs text-[var(--indigo-600)] mr-3">
              Anyag ({selectionMatCount}): <strong>{fmt(selectionMaterialTotal)}</strong>
            </span>
          )}
          {selectionFeeCount > 0 && (
            <span className="text-xs text-[var(--indigo-600)] mr-3">
              Díj ({selectionFeeCount}): <strong>{fmt(selectionFeeTotal)}</strong>
            </span>
          )}
          <span className="text-xs text-[var(--indigo-700)] font-semibold mr-3">
            Összesen: <strong>{fmt(selectionGrandTotal)}</strong>
          </span>
          <button
            onClick={clearSelection}
            className="flex items-center gap-1 px-2 py-[3px] rounded text-[10px] text-[var(--indigo-600)] hover:bg-indigo-100 cursor-pointer transition-colors"
          >
            <X size={11} />
            Kijelölés törlése
          </button>
        </div>
      )}

      {/* Footer */}
      <div className="flex items-center px-4 py-[10px] bg-white border-t border-[var(--slate-200)] shrink-0">
        <span className="text-xs text-[var(--slate-400)]">
          {showConsolidated
            ? <>{consolidatedItems.length} egyedi tétel</>
            : <>
                {workingItems.filter((i) => !i.alternativeOfItemCode).length} tétel
                {workingItems.some((i) => i.alternativeOfItemCode) && (
                  <> · {workingItems.filter((i) => i.alternativeOfItemCode).length} alternatíva</>
                )}
                {" "}· {workingSections.length} fejezet
              </>
          }
        </span>
        <div className="flex-1" />
        <span className="text-xs text-[var(--slate-600)] mr-4">
          Anyag: <strong>{fmt(materialTotal)}</strong>
        </span>
        <span className="text-xs text-[var(--slate-600)] mr-4">
          Díj: <strong>{fmt(feeTotal)}</strong>
        </span>
        <span className="text-xs text-[var(--slate-800)] font-semibold">
          Összesen: <strong>{fmt(grandTotal)}</strong>
        </span>
      </div>
    </div>
  );
}
