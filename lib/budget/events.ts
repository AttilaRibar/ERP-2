/**
 * Browser-side notification that a version's stored content was replaced
 * outside the editor that shows it (e.g. restored from its source files).
 * Open editors of that version reload, or warn when they hold unsaved edits.
 */
export const VERSION_CONTENT_CHANGED_EVENT = "erp:version-content-changed";

export interface VersionContentChangedDetail {
  versionId: number;
}

export function notifyVersionContentChanged(versionId: number): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<VersionContentChangedDetail>(VERSION_CONTENT_CHANGED_EVENT, { detail: { versionId } }),
  );
}
