/** Shared feedback types (client + server). */

export type FeedbackKind = "bug" | "improvement";
export type FeedbackStatus = "new" | "in_progress" | "resolved" | "rejected";

export const FEEDBACK_KIND_LABELS: Record<FeedbackKind, string> = {
  bug: "Hibajelzés",
  improvement: "Fejlesztési javaslat",
};

export const FEEDBACK_STATUS_LABELS: Record<FeedbackStatus, string> = {
  new: "Új",
  in_progress: "Folyamatban",
  resolved: "Megoldva",
  rejected: "Elutasítva",
};

/** Environment captured automatically when the feedback is sent. */
export interface FeedbackContext {
  /** Human readable label of the active tab, e.g. "Költségvetés · BGL-Net ajánlat". */
  activeTab?: string;
  activeTabModule?: string;
  activeTabParams?: Record<string, unknown>;
  openTabs?: string[];
  url?: string;
  userAgent?: string;
  language?: string;
  timeZone?: string;
  viewport?: string;
  screen?: string;
  clientTime?: string;
}

/** Limits shared by the dialog (early feedback) and the server (enforcement). */
export const FEEDBACK_LIMITS = {
  titleMax: 200,
  descriptionMax: 10000,
  maxImages: 6,
  maxImageBytes: 10 * 1024 * 1024,
  maxTotalBytes: 40 * 1024 * 1024,
  allowedImageTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"] as readonly string[],
} as const;

export interface FeedbackAttachmentInfo {
  id: number;
  fileName: string;
  fileSize: number;
  contentType: string;
  /** Short-lived signed URL for viewing (null if it could not be generated). */
  url: string | null;
}

export interface FeedbackEntry {
  id: number;
  kind: FeedbackKind;
  title: string;
  description: string;
  status: FeedbackStatus;
  userId: string;
  userEmail: string;
  userName: string;
  context: FeedbackContext | null;
  adminNote: string | null;
  createdAt: string;
  updatedAt: string;
  attachments: FeedbackAttachmentInfo[];
}
