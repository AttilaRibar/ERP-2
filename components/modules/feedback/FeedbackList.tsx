"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bug,
  ChevronDown,
  ChevronRight,
  ImageOff,
  Lightbulb,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Save,
  XCircle,
} from "lucide-react";
import { listFeedback, updateFeedback, type FeedbackListResult } from "@/server/actions/feedback";
import { useFeedbackStore } from "@/stores/feedback-store";
import {
  FEEDBACK_KIND_LABELS,
  FEEDBACK_STATUS_LABELS,
  type FeedbackEntry,
  type FeedbackKind,
  type FeedbackStatus,
} from "@/types/feedback";

const STATUS_STYLES: Record<FeedbackStatus, string> = {
  new: "bg-blue-50 text-blue-700 border-blue-200",
  in_progress: "bg-amber-50 text-amber-800 border-amber-200",
  resolved: "bg-emerald-50 text-emerald-700 border-emerald-200",
  rejected: "bg-slate-100 text-slate-600 border-slate-200",
};

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString("hu-HU", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function FeedbackList() {
  const openDialog = useFeedbackStore((s) => s.openDialog);
  const submissionCount = useFeedbackStore((s) => s.submissionCount);

  const [kind, setKind] = useState<FeedbackKind | "all">("all");
  const [status, setStatus] = useState<FeedbackStatus | "all">("all");
  const [mineOnly, setMineOnly] = useState(false);
  const [result, setResult] = useState<FeedbackListResult | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [reloadToken, setReloadToken] = useState(0);
  // The list is "loading" until the response for the current filters has arrived.
  const requestKey = JSON.stringify({ kind, status, mineOnly, reloadToken, submissionCount });
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loading = loadedKey !== requestKey;

  useEffect(() => {
    let active = true;
    listFeedback({ kind, status, mineOnly })
      .catch((err): FeedbackListResult => ({
        success: false,
        entries: [],
        canReadAll: false,
        canManage: false,
        error: err instanceof Error ? err.message : "A visszajelzések betöltése nem sikerült",
      }))
      .then((res) => {
        if (!active) return;
        setResult(res);
        setLoadedKey(requestKey);
      });
    return () => {
      active = false;
    };
  }, [requestKey, kind, status, mineOnly]);

  const reload = () => setReloadToken((t) => t + 1);

  const toggle = (id: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const entries = result?.entries ?? [];

  return (
    <div className="flex flex-col h-full w-full bg-[var(--slate-50)]">
      <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-[var(--slate-200)] bg-white">
        <MessageSquarePlus size={17} className="text-[var(--indigo-600)]" />
        <h2 className="text-sm font-semibold text-[var(--slate-800)]">Visszajelzések</h2>
        <span className="text-xs text-[var(--slate-400)]">
          {result?.canReadAll ? "minden felhasználó visszajelzése" : "a saját visszajelzéseid"} · {entries.length} db
        </span>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as FeedbackKind | "all")}
            className="h-8 px-2 text-xs border border-[var(--slate-200)] rounded-lg bg-white text-[var(--slate-700)]"
            aria-label="Típus szűrő"
          >
            <option value="all">Minden típus</option>
            <option value="bug">{FEEDBACK_KIND_LABELS.bug}</option>
            <option value="improvement">{FEEDBACK_KIND_LABELS.improvement}</option>
          </select>
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as FeedbackStatus | "all")}
            className="h-8 px-2 text-xs border border-[var(--slate-200)] rounded-lg bg-white text-[var(--slate-700)]"
            aria-label="Állapot szűrő"
          >
            <option value="all">Minden állapot</option>
            {(Object.keys(FEEDBACK_STATUS_LABELS) as FeedbackStatus[]).map((s) => (
              <option key={s} value={s}>{FEEDBACK_STATUS_LABELS[s]}</option>
            ))}
          </select>
          {result?.canReadAll && (
            <label className="flex items-center gap-1.5 text-xs text-[var(--slate-600)] cursor-pointer">
              <input type="checkbox" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} />
              Csak a sajátjaim
            </label>
          )}
          <button
            type="button"
            onClick={reload}
            disabled={loading}
            className="h-8 w-8 flex items-center justify-center rounded-lg border border-[var(--slate-200)] bg-white text-[var(--slate-500)] hover:text-[var(--slate-800)] cursor-pointer disabled:opacity-50"
            title="Frissítés"
            aria-label="Frissítés"
          >
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
          </button>
          <button
            type="button"
            onClick={openDialog}
            className="h-8 flex items-center gap-1.5 px-3 rounded-lg bg-[var(--indigo-600)] text-white text-xs font-medium hover:bg-[var(--indigo-700)] cursor-pointer"
          >
            <MessageSquarePlus size={13} />
            Új visszajelzés
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-3">
        {result?.error && (
          <div className="flex items-start gap-2 px-4 py-3 rounded-lg bg-red-50 border border-red-200">
            <XCircle size={16} className="text-red-500 mt-0.5 shrink-0" />
            <p className="text-sm text-red-700">{result.error}</p>
          </div>
        )}
        {result?.warning && (
          <div className="flex items-start gap-2 px-4 py-3 rounded-lg bg-amber-50 border border-amber-200">
            <AlertTriangle size={16} className="text-amber-500 mt-0.5 shrink-0" />
            <p className="text-sm text-amber-800">{result.warning}</p>
          </div>
        )}
        {loading && !result && (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-[var(--slate-500)]">
            <Loader2 size={18} className="animate-spin" />
            Visszajelzések betöltése…
          </div>
        )}
        {result?.success && entries.length === 0 && (
          <div className="py-16 text-center text-sm text-[var(--slate-500)]">
            Nincs a szűrésnek megfelelő visszajelzés.
          </div>
        )}
        {entries.map((entry) => (
          <FeedbackCard
            key={entry.id}
            entry={entry}
            expanded={expanded.has(entry.id)}
            onToggle={() => toggle(entry.id)}
            canManage={result?.canManage ?? false}
            showSender={result?.canReadAll ?? false}
            onSaved={reload}
          />
        ))}
      </div>
    </div>
  );
}

function FeedbackCard({
  entry,
  expanded,
  onToggle,
  canManage,
  showSender,
  onSaved,
}: {
  entry: FeedbackEntry;
  expanded: boolean;
  onToggle: () => void;
  canManage: boolean;
  showSender: boolean;
  onSaved: () => void;
}) {
  const KindIcon = entry.kind === "bug" ? Bug : Lightbulb;
  const sender = entry.userName || entry.userEmail || "ismeretlen felhasználó";

  return (
    <div className="rounded-lg border border-[var(--slate-200)] bg-white overflow-hidden">
      <button
        type="button"
        onClick={onToggle}
        className="w-full flex items-start gap-3 px-4 py-3 text-left hover:bg-[var(--slate-50)] cursor-pointer"
      >
        {expanded ? (
          <ChevronDown size={14} className="mt-1 text-[var(--slate-400)] shrink-0" />
        ) : (
          <ChevronRight size={14} className="mt-1 text-[var(--slate-400)] shrink-0" />
        )}
        <KindIcon size={16} className={`mt-0.5 shrink-0 ${entry.kind === "bug" ? "text-red-500" : "text-amber-500"}`} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-[var(--slate-800)] break-words">{entry.title}</div>
          <div className="mt-0.5 text-[11px] text-[var(--slate-400)]">
            #{entry.id} · {FEEDBACK_KIND_LABELS[entry.kind]} · {formatDate(entry.createdAt)}
            {showSender && <> · {sender}</>}
            {entry.attachments.length > 0 && <> · {entry.attachments.length} kép</>}
          </div>
        </div>
        <span className={`shrink-0 px-2 py-0.5 rounded-full border text-[11px] font-medium ${STATUS_STYLES[entry.status]}`}>
          {FEEDBACK_STATUS_LABELS[entry.status]}
        </span>
      </button>

      {expanded && (
        <div className="px-4 pb-4 pl-[52px] space-y-3">
          <p className="text-sm text-[var(--slate-700)] whitespace-pre-wrap break-words">{entry.description}</p>

          {entry.attachments.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
              {entry.attachments.map((a) =>
                a.url ? (
                  <a
                    key={a.id}
                    href={a.url}
                    target="_blank"
                    rel="noreferrer"
                    className="block rounded-lg border border-[var(--slate-200)] overflow-hidden hover:ring-2 hover:ring-[var(--indigo-400)]"
                    title={`${a.fileName} — megnyitás teljes méretben`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- signed Storage URL */}
                    <img src={a.url} alt={a.fileName} className="w-full h-28 object-cover bg-[var(--slate-50)]" />
                    <div className="px-2 py-1 text-[10px] text-[var(--slate-500)] truncate">{a.fileName}</div>
                  </a>
                ) : (
                  <div
                    key={a.id}
                    className="flex flex-col items-center justify-center gap-1 h-28 rounded-lg border border-dashed border-[var(--slate-300)] text-[10px] text-[var(--slate-500)]"
                  >
                    <ImageOff size={16} />
                    <span className="px-2 truncate max-w-full">{a.fileName}</span>
                  </div>
                ),
              )}
            </div>
          )}

          {entry.context && (
            <dl className="grid grid-cols-[130px_1fr] gap-x-3 gap-y-1 rounded-lg bg-[var(--slate-50)] border border-[var(--slate-200)] px-3 py-2 text-[11px]">
              <dt className="text-[var(--slate-400)]">Aktív fül</dt>
              <dd className="text-[var(--slate-700)] break-words">{entry.context.activeTab ?? "–"}</dd>
              {entry.context.activeTabParams && (
                <>
                  <dt className="text-[var(--slate-400)]">Fül paraméterei</dt>
                  <dd className="text-[var(--slate-700)] font-mono break-all">{JSON.stringify(entry.context.activeTabParams)}</dd>
                </>
              )}
              <dt className="text-[var(--slate-400)]">Nyitott fülek</dt>
              <dd className="text-[var(--slate-700)] break-words">{entry.context.openTabs?.join("; ") || "–"}</dd>
              <dt className="text-[var(--slate-400)]">Böngésző</dt>
              <dd className="text-[var(--slate-700)] break-words">{entry.context.userAgent ?? "–"}</dd>
              <dt className="text-[var(--slate-400)]">Ablak / képernyő</dt>
              <dd className="text-[var(--slate-700)]">{entry.context.viewport ?? "–"} / {entry.context.screen ?? "–"}</dd>
              {showSender && (
                <>
                  <dt className="text-[var(--slate-400)]">Beküldő</dt>
                  <dd className="text-[var(--slate-700)] break-words">
                    {entry.userName ? `${entry.userName} · ` : ""}{entry.userEmail}
                  </dd>
                </>
              )}
            </dl>
          )}

          {canManage ? (
            <AdminControls key={entry.updatedAt} entry={entry} onSaved={onSaved} />
          ) : (
            entry.adminNote && (
              <div className="rounded-lg border border-[var(--indigo-100)] bg-[var(--indigo-50)] px-3 py-2 text-sm text-[var(--slate-700)]">
                <div className="text-[11px] font-semibold text-[var(--indigo-700)] mb-0.5">Válasz</div>
                <div className="whitespace-pre-wrap break-words">{entry.adminNote}</div>
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
}

function AdminControls({ entry, onSaved }: { entry: FeedbackEntry; onSaved: () => void }) {
  const [status, setStatus] = useState<FeedbackStatus>(entry.status);
  const [note, setNote] = useState(entry.adminNote ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = status !== entry.status || note !== (entry.adminNote ?? "");

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const result = await updateFeedback(entry.id, { status, adminNote: note });
      if (!result.success) {
        setError(result.error ?? "A mentés nem sikerült");
        return;
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "A mentés nem sikerült");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-lg border border-[var(--slate-200)] px-3 py-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] font-semibold text-[var(--slate-500)]">Állapot</span>
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value as FeedbackStatus)}
          className="h-8 px-2 text-xs border border-[var(--slate-200)] rounded-lg bg-white text-[var(--slate-700)]"
        >
          {(Object.keys(FEEDBACK_STATUS_LABELS) as FeedbackStatus[]).map((s) => (
            <option key={s} value={s}>{FEEDBACK_STATUS_LABELS[s]}</option>
          ))}
        </select>
        <span className="text-[11px] text-[var(--slate-400)]">utoljára módosítva: {formatDate(entry.updatedAt)}</span>
      </div>
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={3}
        maxLength={5000}
        placeholder="Válasz / megjegyzés a beküldőnek (ő is látja)"
        className="w-full px-3 py-2 text-sm border border-[var(--slate-200)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--indigo-500)] focus:border-transparent text-[var(--slate-800)]"
      />
      {error && <p className="text-xs text-red-600">{error}</p>}
      <div className="flex justify-end">
        <button
          type="button"
          onClick={save}
          disabled={!dirty || saving}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--indigo-600)] text-white text-xs font-medium hover:bg-[var(--indigo-700)] cursor-pointer disabled:opacity-40"
        >
          {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
          Mentés
        </button>
      </div>
    </div>
  );
}
