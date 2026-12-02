"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bug,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ImageOff,
  ImagePlus,
  Lightbulb,
  ListChecks,
  Loader2,
  MessageSquarePlus,
  Send,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { submitFeedback } from "@/server/actions/feedback";
import { useFeedbackStore } from "@/stores/feedback-store";
import { useTabStore } from "@/stores/tab-store";
import {
  FEEDBACK_KIND_LABELS,
  FEEDBACK_LIMITS,
  type FeedbackContext,
  type FeedbackKind,
} from "@/types/feedback";

interface PendingImage {
  id: string;
  file: File;
  previewUrl: string;
  /** The browser could not decode the file — it is not a real image. */
  broken?: boolean;
}

const MB = 1024 * 1024;

function formatSize(bytes: number): string {
  if (bytes >= MB) return `${(bytes / MB).toFixed(1).replace(".", ",")} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} kB`;
}

/** Only primitive tab parameters (ids, flags) go into the context. */
function primitiveParams(params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!params) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
      out[key] = typeof value === "string" ? value.slice(0, 200) : value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The environment the feedback was sent from — helps reproducing a bug. */
function captureContext(): FeedbackContext {
  const { tabs, activeTabId } = useTabStore.getState();
  const active = tabs.find((t) => t.id === activeTabId);
  const tabLabel = (t: (typeof tabs)[number]) =>
    [t.typeLabel, t.title, t.subtitle].filter(Boolean).join(" · ");
  return {
    activeTab: active ? tabLabel(active) : "Nincs megnyitott fül",
    activeTabModule: active?.moduleKey,
    activeTabParams: primitiveParams(active?.params),
    openTabs: tabs.slice(0, 50).map(tabLabel),
    url: `${window.location.pathname}${window.location.search}`,
    userAgent: navigator.userAgent,
    language: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    viewport: `${window.innerWidth}×${window.innerHeight}`,
    screen: `${window.screen.width}×${window.screen.height}`,
    clientTime: new Date().toISOString(),
  };
}

export function FeedbackDialog() {
  const open = useFeedbackStore((s) => s.open);
  if (!open || typeof document === "undefined") return null;
  return createPortal(<FeedbackDialogBody />, document.body);
}

function FeedbackDialogBody() {
  const closeDialog = useFeedbackStore((s) => s.closeDialog);
  const markSubmitted = useFeedbackStore((s) => s.markSubmitted);
  const openTab = useTabStore((s) => s.openTab);

  const [kind, setKind] = useState<FeedbackKind>("bug");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [images, setImages] = useState<PendingImage[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submittedId, setSubmittedId] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [showContext, setShowContext] = useState(false);
  // Captured once when the dialog opens: the screen the user is reporting about.
  const [context] = useState<FeedbackContext>(() => captureContext());

  const titleRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imagesRef = useRef<PendingImage[]>([]);
  const headingId = useId();

  useEffect(() => {
    imagesRef.current = images;
  }, [images]);
  // Free the preview object URLs when the dialog closes.
  useEffect(() => () => imagesRef.current.forEach((img) => URL.revokeObjectURL(img.previewUrl)), []);
  useEffect(() => titleRef.current?.focus(), []);

  const dirty = title.trim() !== "" || description.trim() !== "" || images.length > 0;
  const brokenImages = images.filter((img) => img.broken);
  const totalBytes = useMemo(() => images.reduce((s, img) => s + img.file.size, 0), [images]);

  const requestClose = useCallback(() => {
    if (submitting) return;
    if (dirty && submittedId === null && !window.confirm("Elveted a megkezdett visszajelzést?")) return;
    closeDialog();
  }, [closeDialog, dirty, submittedId, submitting]);

  const addFiles = useCallback((files: File[]) => {
    setImageError(null);
    setImages((current) => {
      const next = [...current];
      const problems: string[] = [];
      let total = next.reduce((s, img) => s + img.file.size, 0);
      for (const file of files) {
        if (!FEEDBACK_LIMITS.allowedImageTypes.includes(file.type)) {
          problems.push(`„${file.name}” nem támogatott képformátum (PNG, JPG, WEBP, GIF).`);
          continue;
        }
        if (file.size > FEEDBACK_LIMITS.maxImageBytes) {
          problems.push(`„${file.name}” túl nagy (${formatSize(file.size)}, legfeljebb ${formatSize(FEEDBACK_LIMITS.maxImageBytes)}).`);
          continue;
        }
        if (next.length >= FEEDBACK_LIMITS.maxImages) {
          problems.push(`Legfeljebb ${FEEDBACK_LIMITS.maxImages} kép csatolható.`);
          break;
        }
        if (total + file.size > FEEDBACK_LIMITS.maxTotalBytes) {
          problems.push(`A képek együttes mérete legfeljebb ${formatSize(FEEDBACK_LIMITS.maxTotalBytes)} lehet.`);
          break;
        }
        total += file.size;
        next.push({ id: crypto.randomUUID(), file, previewUrl: URL.createObjectURL(file) });
      }
      if (problems.length > 0) setImageError(problems.join(" "));
      return next;
    });
  }, []);

  const removeImage = useCallback((id: string) => {
    setImages((current) => {
      const img = current.find((i) => i.id === id);
      if (img) URL.revokeObjectURL(img.previewUrl);
      return current.filter((i) => i.id !== id);
    });
  }, []);

  // Screenshots straight from the clipboard (Win+Shift+S / PrtScn, then Ctrl+V).
  useEffect(() => {
    function onPaste(event: ClipboardEvent) {
      if (submittedId !== null) return;
      const files: File[] = [];
      for (const item of Array.from(event.clipboardData?.items ?? [])) {
        if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
        const file = item.getAsFile();
        if (!file) continue;
        const ext = file.type.split("/")[1] ?? "png";
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
        files.push(new File([file], `kepernyokep-${stamp}-${files.length + 1}.${ext}`, { type: file.type }));
      }
      if (files.length > 0) {
        event.preventDefault();
        addFiles(files);
      }
    }
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [addFiles, submittedId]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") requestClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [requestClose]);

  const markBroken = useCallback((id: string) => {
    setImages((current) => current.map((img) => (img.id === id ? { ...img, broken: true } : img)));
  }, []);

  const handleSubmit = useCallback(async () => {
    setError(null);
    if (images.some((img) => img.broken)) {
      setError("Van olyan csatolt fájl, amely nem olvasható képként. Távolítsd el, mielőtt elküldöd.");
      return;
    }
    if (!title.trim()) {
      setError("Adj meg egy rövid címet.");
      titleRef.current?.focus();
      return;
    }
    if (!description.trim()) {
      setError(kind === "bug" ? "Írd le, mi történt." : "Írd le a javaslatot.");
      return;
    }
    setSubmitting(true);
    try {
      const formData = new FormData();
      formData.set("kind", kind);
      formData.set("title", title.trim());
      formData.set("description", description.trim());
      formData.set("context", JSON.stringify(context));
      for (const img of images) formData.append("files", img.file, img.file.name);
      const result = await submitFeedback(formData);
      if (result.success) {
        setSubmittedId(result.id);
        markSubmitted();
      } else {
        setError(result.error);
      }
    } catch (err) {
      setError(
        `A visszajelzés elküldése nem sikerült${err instanceof Error && err.message ? ` (${err.message})` : ""}. ` +
        "Ellenőrizd a kapcsolatot, és próbáld újra!",
      );
    } finally {
      setSubmitting(false);
    }
  }, [context, description, images, kind, markSubmitted, title]);

  const resetForm = () => {
    images.forEach((img) => URL.revokeObjectURL(img.previewUrl));
    setImages([]);
    setTitle("");
    setDescription("");
    setError(null);
    setImageError(null);
    setSubmittedId(null);
    setKind("bug");
  };

  const openList = () => {
    openTab({ moduleKey: "feedback", title: "Visszajelzések", color: "#f97316" });
    closeDialog();
  };

  return (
    <div
      className="fixed inset-0 z-[10000] flex items-start justify-center overflow-y-auto bg-[rgba(15,23,42,0.55)] px-4 py-10"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className="w-full max-w-[640px] rounded-xl bg-white shadow-2xl border border-[var(--slate-200)]"
      >
        <div className="flex items-center gap-2 px-5 py-3 border-b border-[var(--slate-200)]">
          <MessageSquarePlus size={17} className="text-[var(--indigo-600)]" />
          <h2 id={headingId} className="text-sm font-semibold text-[var(--slate-800)]">
            Visszajelzés küldése
          </h2>
          <button
            type="button"
            onClick={requestClose}
            disabled={submitting}
            className="ml-auto p-1.5 rounded-md text-[var(--slate-400)] hover:text-[var(--slate-700)] hover:bg-[var(--slate-100)] transition-colors cursor-pointer disabled:opacity-40"
            aria-label="Bezárás"
          >
            <X size={16} />
          </button>
        </div>

        {submittedId !== null ? (
          <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
            <div className="w-14 h-14 rounded-full bg-emerald-100 flex items-center justify-center">
              <CheckCircle2 size={28} className="text-emerald-600" />
            </div>
            <h3 className="text-base font-semibold text-[var(--slate-800)]">Köszönjük a visszajelzést!</h3>
            <p className="text-sm text-[var(--slate-600)] max-w-sm">
              A visszajelzést <strong>#{submittedId}</strong> számon rögzítettük. Az állapotát a
              Visszajelzések fülön követheted.
            </p>
            <div className="flex flex-wrap justify-center gap-2 mt-2">
              <button
                type="button"
                onClick={openList}
                className="flex items-center gap-1.5 px-4 py-2 rounded-lg border border-[var(--slate-200)] text-sm text-[var(--slate-700)] hover:bg-[var(--slate-50)] transition-colors cursor-pointer"
              >
                <ListChecks size={14} />
                Visszajelzéseim
              </button>
              <button
                type="button"
                onClick={resetForm}
                className="px-4 py-2 rounded-lg border border-[var(--slate-200)] text-sm text-[var(--slate-700)] hover:bg-[var(--slate-50)] transition-colors cursor-pointer"
              >
                Új visszajelzés
              </button>
              <button
                type="button"
                onClick={closeDialog}
                className="px-4 py-2 rounded-lg bg-[var(--indigo-600)] text-white text-sm font-medium hover:bg-[var(--indigo-700)] transition-colors cursor-pointer"
              >
                Bezárás
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="px-5 py-4 space-y-4">
              {/* Kind */}
              <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="A visszajelzés típusa">
                {(["bug", "improvement"] as const).map((k) => {
                  const active = kind === k;
                  const Icon = k === "bug" ? Bug : Lightbulb;
                  return (
                    <button
                      key={k}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setKind(k)}
                      className={`flex items-center gap-2 px-3 py-2.5 rounded-lg border text-left transition-colors cursor-pointer ${
                        active
                          ? k === "bug"
                            ? "border-red-300 bg-red-50 text-red-800"
                            : "border-amber-300 bg-amber-50 text-amber-900"
                          : "border-[var(--slate-200)] bg-white text-[var(--slate-600)] hover:bg-[var(--slate-50)]"
                      }`}
                    >
                      <Icon size={16} className="shrink-0" />
                      <span>
                        <span className="block text-sm font-medium">{FEEDBACK_KIND_LABELS[k]}</span>
                        <span className="block text-[11px] opacity-80">
                          {k === "bug" ? "Valami nem úgy működik, ahogy kellene" : "Ötlet, hiányzó funkció, kényelmi javítás"}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Title */}
              <div>
                <label className="flex items-baseline text-[11px] font-semibold text-[var(--slate-500)] mb-1">
                  Rövid cím *
                  <span className="ml-auto font-normal text-[var(--slate-400)] tabular-nums">
                    {title.length}/{FEEDBACK_LIMITS.titleMax}
                  </span>
                </label>
                <input
                  ref={titleRef}
                  type="text"
                  value={title}
                  maxLength={FEEDBACK_LIMITS.titleMax}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={kind === "bug" ? "pl. Import után hiányoznak a díjak a tűzjelző tételeknél" : "pl. Verziók összehasonlítása Excelbe exportálva"}
                  className="w-full h-9 px-3 text-sm border border-[var(--slate-200)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--indigo-500)] focus:border-transparent text-[var(--slate-800)]"
                />
              </div>

              {/* Description */}
              <div>
                <label className="flex items-baseline text-[11px] font-semibold text-[var(--slate-500)] mb-1">
                  Leírás *
                  <span className="ml-auto font-normal text-[var(--slate-400)] tabular-nums">
                    {description.length}/{FEEDBACK_LIMITS.descriptionMax}
                  </span>
                </label>
                <textarea
                  value={description}
                  maxLength={FEEDBACK_LIMITS.descriptionMax}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={6}
                  placeholder={
                    kind === "bug"
                      ? "Mit csináltál, mi történt, és mit vártál volna? Ha tudod, írd le a lépéseket is (melyik projekt, költségvetés, verzió)."
                      : "Mit szeretnél, és milyen munkát könnyítene meg?"
                  }
                  className="w-full px-3 py-2 text-sm border border-[var(--slate-200)] rounded-lg focus:outline-none focus:ring-2 focus:ring-[var(--indigo-500)] focus:border-transparent text-[var(--slate-800)] resize-y min-h-[110px]"
                />
              </div>

              {/* Images */}
              <div>
                <div className="flex items-baseline text-[11px] font-semibold text-[var(--slate-500)] mb-1">
                  Képek, képernyőképek
                  <span className="ml-auto font-normal text-[var(--slate-400)] tabular-nums">
                    {images.length}/{FEEDBACK_LIMITS.maxImages} · {formatSize(totalBytes)}
                  </span>
                </div>
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    addFiles(Array.from(e.dataTransfer.files));
                  }}
                  onClick={() => fileInputRef.current?.click()}
                  className={`flex items-center gap-3 px-3 py-3 rounded-lg border-2 border-dashed cursor-pointer transition-colors ${
                    dragOver
                      ? "border-[var(--indigo-400)] bg-[var(--indigo-50)]"
                      : "border-[var(--slate-200)] hover:border-[var(--slate-300)] bg-[var(--slate-50)]"
                  }`}
                >
                  <ImagePlus size={20} className="text-[var(--slate-400)] shrink-0" />
                  <div className="text-xs text-[var(--slate-600)]">
                    Húzd ide a képeket, <strong>illeszd be a vágólapról (Ctrl+V)</strong>, vagy kattints a tallózáshoz.
                    <div className="text-[10px] text-[var(--slate-400)] mt-0.5">
                      PNG, JPG, WEBP, GIF · képenként max. {formatSize(FEEDBACK_LIMITS.maxImageBytes)}
                    </div>
                  </div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={FEEDBACK_LIMITS.allowedImageTypes.join(",")}
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      addFiles(Array.from(e.target.files ?? []));
                      e.target.value = "";
                    }}
                  />
                </div>
                {imageError && <p className="mt-1.5 text-xs text-red-600">{imageError}</p>}
                {brokenImages.length > 0 && (
                  <p className="mt-1.5 text-xs text-red-600">
                    {brokenImages.length} csatolt fájl nem olvasható képként — távolítsd el, mielőtt elküldöd.
                  </p>
                )}
                {images.length > 0 && (
                  <div className="mt-2 grid grid-cols-3 sm:grid-cols-4 gap-2">
                    {images.map((img) => (
                      <div
                        key={img.id}
                        className={`relative group rounded-lg border overflow-hidden bg-[var(--slate-50)] ${
                          img.broken ? "border-red-300" : "border-[var(--slate-200)]"
                        }`}
                      >
                        {img.broken ? (
                          <div className="w-full h-20 flex flex-col items-center justify-center gap-1 bg-red-50 text-[10px] text-red-600">
                            <ImageOff size={16} />
                            Nem olvasható kép
                          </div>
                        ) : (
                          /* eslint-disable-next-line @next/next/no-img-element -- local object URL preview */
                          <img
                            src={img.previewUrl}
                            alt={img.file.name}
                            onError={() => markBroken(img.id)}
                            className="w-full h-20 object-cover"
                          />
                        )}
                        <div className="px-1.5 py-1 text-[10px] text-[var(--slate-500)] truncate" title={img.file.name}>
                          {formatSize(img.file.size)} · {img.file.name}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeImage(img.id)}
                          className="absolute top-1 right-1 p-1 rounded-md bg-white/90 text-[var(--slate-500)] hover:text-red-600 shadow cursor-pointer"
                          aria-label={`${img.file.name} eltávolítása`}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Context */}
              <div className="rounded-lg border border-[var(--slate-200)]">
                <button
                  type="button"
                  onClick={() => setShowContext((v) => !v)}
                  className="w-full flex items-center gap-1.5 px-3 py-2 text-[11px] text-[var(--slate-500)] hover:bg-[var(--slate-50)] cursor-pointer"
                >
                  {showContext ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  Automatikusan csatolt adatok
                  <span className="ml-auto truncate max-w-[60%] text-[var(--slate-400)]">{context.activeTab}</span>
                </button>
                {showContext && (
                  <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1 px-3 pb-3 text-[11px]">
                    <dt className="text-[var(--slate-400)]">Aktív fül</dt>
                    <dd className="text-[var(--slate-700)] break-words">{context.activeTab}</dd>
                    <dt className="text-[var(--slate-400)]">Nyitott fülek</dt>
                    <dd className="text-[var(--slate-700)] break-words">{context.openTabs?.length ? context.openTabs.join("; ") : "–"}</dd>
                    <dt className="text-[var(--slate-400)]">Böngésző</dt>
                    <dd className="text-[var(--slate-700)] break-words">{context.userAgent}</dd>
                    <dt className="text-[var(--slate-400)]">Ablak / képernyő</dt>
                    <dd className="text-[var(--slate-700)]">{context.viewport} / {context.screen}</dd>
                    <dt className="text-[var(--slate-400)]">Időpont</dt>
                    <dd className="text-[var(--slate-700)]">{context.clientTime ? new Date(context.clientTime).toLocaleString("hu-HU") : "–"} ({context.timeZone})</dd>
                  </dl>
                )}
              </div>

              {error && (
                <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-red-50 border border-red-200">
                  <XCircle size={15} className="text-red-500 mt-0.5 shrink-0" />
                  <p className="text-sm text-red-700">{error}</p>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 px-5 py-3 border-t border-[var(--slate-200)] bg-[var(--slate-50)] rounded-b-xl">
              <button
                type="button"
                onClick={openList}
                disabled={submitting}
                className="flex items-center gap-1.5 text-xs text-[var(--slate-500)] hover:text-[var(--indigo-700)] cursor-pointer disabled:opacity-40"
              >
                <ListChecks size={13} />
                Korábbi visszajelzések
              </button>
              <button
                type="button"
                onClick={requestClose}
                disabled={submitting}
                className="ml-auto px-4 py-2 rounded-lg border border-[var(--slate-200)] bg-white text-sm text-[var(--slate-700)] hover:bg-[var(--slate-100)] transition-colors cursor-pointer disabled:opacity-40"
              >
                Mégse
              </button>
              <button
                type="button"
                onClick={handleSubmit}
                disabled={submitting}
                className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[var(--indigo-600)] text-white text-sm font-medium hover:bg-[var(--indigo-700)] transition-colors cursor-pointer disabled:opacity-60"
              >
                {submitting ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                {submitting ? "Küldés…" : "Küldés"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
