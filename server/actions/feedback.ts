"use server";

/**
 * User feedback (hibajelzés / fejlesztési javaslat) with screenshots.
 *
 * Feedback rows live in the `feedback` table, screenshots in Supabase Storage
 * (budget-files bucket, feedback/ prefix) with their metadata in
 * `feedback_attachments`. Every signed-in role may send feedback and follow its
 * own submissions; reading everyone's feedback and changing its status is
 * admin-only (feedback:read / feedback:manage).
 */
import { headers } from "next/headers";
import { and, desc, eq, inArray, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { feedback, feedbackAttachments } from "@/lib/db/schema";
import { getCurrentRoles, hasPermission, requirePermission } from "@/lib/auth/permissions";
import { getCurrentUser } from "@/lib/auth/session";
import {
  createSignedViewUrls,
  deleteStorageObjects,
  uploadStorageObject,
} from "@/lib/supabase/storage";
import {
  FEEDBACK_LIMITS,
  type FeedbackContext,
  type FeedbackEntry,
  type FeedbackKind,
  type FeedbackStatus,
} from "@/types/feedback";

const KINDS = ["bug", "improvement"] as const;
const STATUSES = ["new", "in_progress", "resolved", "rejected"] as const;

const SubmitSchema = z.object({
  kind: z.enum(KINDS, { message: "Válaszd ki a visszajelzés típusát" }),
  title: z
    .string()
    .trim()
    .min(1, "Adj meg egy rövid címet")
    .max(FEEDBACK_LIMITS.titleMax, `A cím legfeljebb ${FEEDBACK_LIMITS.titleMax} karakter lehet`),
  description: z
    .string()
    .trim()
    .min(1, "Írd le a hibát vagy a javaslatot")
    .max(FEEDBACK_LIMITS.descriptionMax, `A leírás legfeljebb ${FEEDBACK_LIMITS.descriptionMax} karakter lehet`),
});

const short = (max: number) => z.string().max(max).optional();
const ContextSchema = z
  .object({
    activeTab: short(300),
    activeTabModule: short(100),
    activeTabParams: z.record(z.string(), z.unknown()).optional(),
    openTabs: z.array(z.string().max(300)).max(50).optional(),
    url: short(2000),
    userAgent: short(1000),
    language: short(50),
    timeZone: short(100),
    viewport: short(50),
    screen: short(50),
    clientTime: short(50),
  })
  .strip();

const MAX_CONTEXT_JSON = 16 * 1024;

type SubmitResult = { success: true; id: number } | { success: false; error: string };

/** Detects the real image type from the file's first bytes (the browser-sent MIME type is not trusted). */
function sniffImageType(bytes: Uint8Array): { contentType: string; extension: string } | null {
  const starts = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { contentType: "image/png", extension: "png" };
  if (starts([0xff, 0xd8, 0xff])) return { contentType: "image/jpeg", extension: "jpg" };
  if (starts([0x47, 0x49, 0x46, 0x38])) return { contentType: "image/gif", extension: "gif" };
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) {
    return { contentType: "image/webp", extension: "webp" };
  }
  return null;
}

function safeStorageName(name: string, extension: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\.[^.]*$/, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  return `${base || "kep"}.${extension}`;
}

function displayName(name: string, index: number, extension: string): string {
  const trimmed = name.trim().slice(0, 200);
  return trimmed || `kepernyokep-${index + 1}.${extension}`;
}

function parseContext(raw: FormDataEntryValue | null, userAgent: string | null): FeedbackContext | null {
  let parsed: FeedbackContext = {};
  if (typeof raw === "string" && raw.length > 0 && raw.length <= MAX_CONTEXT_JSON) {
    try {
      const result = ContextSchema.safeParse(JSON.parse(raw));
      if (result.success) parsed = result.data;
    } catch {
      // A broken context must not block the feedback itself.
    }
  }
  if (!parsed.userAgent && userAgent) parsed.userAgent = userAgent.slice(0, 1000);
  return Object.keys(parsed).length > 0 ? parsed : null;
}

/**
 * Saves a feedback entry with its screenshots.
 *
 * FormData fields: kind ("bug" | "improvement"), title, description,
 * context (JSON, optional), files (0..n images).
 *
 * Order of operations keeps the database and Storage consistent: images are
 * uploaded first; the feedback row and its attachment rows are inserted in one
 * transaction afterwards. If anything fails, uploaded images are removed and
 * nothing is saved — the user gets an explicit error.
 */
export async function submitFeedback(formData: FormData): Promise<SubmitResult> {
  try {
    await requirePermission("feedback:create");
  } catch {
    return { success: false, error: "Nincs jogosultság visszajelzés küldéséhez" };
  }
  const session = await getCurrentUser();
  if (!session) return { success: false, error: "A visszajelzéshez be kell jelentkezni" };

  const parsed = SubmitSchema.safeParse({
    kind: formData.get("kind"),
    title: formData.get("title"),
    description: formData.get("description"),
  });
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? "Hibás adatok" };
  }

  const files = formData.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  if (files.length > FEEDBACK_LIMITS.maxImages) {
    return { success: false, error: `Legfeljebb ${FEEDBACK_LIMITS.maxImages} kép csatolható` };
  }
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > FEEDBACK_LIMITS.maxTotalBytes) {
    return {
      success: false,
      error: `A képek együttes mérete legfeljebb ${Math.round(FEEDBACK_LIMITS.maxTotalBytes / 1024 / 1024)} MB lehet`,
    };
  }

  const prepared: { name: string; path: string; bytes: Uint8Array; contentType: string; size: number }[] = [];
  const folder = `feedback/${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}`;
  for (const [index, file] of files.entries()) {
    if (file.size > FEEDBACK_LIMITS.maxImageBytes) {
      return {
        success: false,
        error: `„${file.name}” túl nagy (legfeljebb ${Math.round(FEEDBACK_LIMITS.maxImageBytes / 1024 / 1024)} MB lehet)`,
      };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const type = sniffImageType(bytes);
    if (!type) {
      return { success: false, error: `„${file.name}” nem kép (PNG, JPG, WEBP vagy GIF tölthető fel)` };
    }
    prepared.push({
      name: displayName(file.name, index, type.extension),
      path: `${folder}/${index + 1}_${safeStorageName(file.name, type.extension)}`,
      bytes,
      contentType: type.contentType,
      size: file.size,
    });
  }

  const requestHeaders = await headers();
  const context = parseContext(formData.get("context"), requestHeaders.get("user-agent"));

  const uploaded: string[] = [];
  const cleanup = async () => {
    try {
      await deleteStorageObjects(uploaded);
    } catch (err) {
      console.error("Feedback image cleanup failed:", err);
    }
  };

  try {
    for (const image of prepared) {
      await uploadStorageObject(image.path, image.bytes, image.contentType);
      uploaded.push(image.path);
    }
  } catch (err) {
    console.error("Feedback image upload failed:", err);
    await cleanup();
    return { success: false, error: "A képek feltöltése nem sikerült, a visszajelzés nem került mentésre. Próbáld újra!" };
  }

  try {
    const id = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(feedback)
        .values({
          kind: parsed.data.kind,
          title: parsed.data.title,
          description: parsed.data.description,
          userId: session.user.id,
          userEmail: session.user.email,
          userName: session.user.name,
          context,
        })
        .returning({ id: feedback.id });
      if (prepared.length > 0) {
        await tx.insert(feedbackAttachments).values(
          prepared.map((image) => ({
            feedbackId: created.id,
            fileName: image.name,
            filePath: image.path,
            fileSize: image.size,
            contentType: image.contentType,
          })),
        );
      }
      return created.id;
    });
    return { success: true, id };
  } catch (err) {
    console.error("Feedback save failed:", err);
    await cleanup();
    return { success: false, error: "A visszajelzés mentése nem sikerült. Próbáld újra!" };
  }
}

export interface FeedbackListResult {
  success: boolean;
  entries: FeedbackEntry[];
  /** True when the user sees everyone's feedback (admin). */
  canReadAll: boolean;
  /** True when the user may change status / admin note. */
  canManage: boolean;
  /** Non-fatal problem, e.g. image links could not be generated. */
  warning?: string;
  error?: string;
}

/** Lists feedback: everything for admins, the user's own submissions for everyone else. */
export async function listFeedback(filter?: {
  status?: FeedbackStatus | "all";
  kind?: FeedbackKind | "all";
  mineOnly?: boolean;
}): Promise<FeedbackListResult> {
  const empty = { entries: [], canReadAll: false, canManage: false };
  try {
    await requirePermission("feedback:create");
  } catch {
    return { success: false, ...empty, error: "Nincs jogosultság" };
  }
  const session = await getCurrentUser();
  if (!session) return { success: false, ...empty, error: "Nincs bejelentkezett felhasználó" };

  const roles = await getCurrentRoles();
  const canReadAll = hasPermission(roles, "feedback:read");
  const canManage = hasPermission(roles, "feedback:manage");

  const conditions: SQL[] = [];
  if (!canReadAll || filter?.mineOnly) conditions.push(eq(feedback.userId, session.user.id));
  if (filter?.status && filter.status !== "all" && (STATUSES as readonly string[]).includes(filter.status)) {
    conditions.push(eq(feedback.status, filter.status));
  }
  if (filter?.kind && filter.kind !== "all" && (KINDS as readonly string[]).includes(filter.kind)) {
    conditions.push(eq(feedback.kind, filter.kind));
  }

  try {
    const rows = await db
      .select()
      .from(feedback)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(feedback.createdAt), desc(feedback.id))
      .limit(500);

    const ids = rows.map((r) => r.id);
    const attachmentRows = ids.length
      ? await db
          .select()
          .from(feedbackAttachments)
          .where(inArray(feedbackAttachments.feedbackId, ids))
          .orderBy(feedbackAttachments.id)
      : [];

    let urls = new Map<string, string>();
    let warning: string | undefined;
    try {
      urls = await createSignedViewUrls(attachmentRows.map((a) => a.filePath));
    } catch (err) {
      console.error("Feedback image URLs failed:", err);
      warning = "A csatolt képek linkjei most nem érhetők el — a visszajelzések szövege ettől még teljes.";
    }

    const byFeedback = new Map<number, FeedbackEntry["attachments"]>();
    for (const a of attachmentRows) {
      const list = byFeedback.get(a.feedbackId) ?? [];
      list.push({
        id: a.id,
        fileName: a.fileName,
        fileSize: a.fileSize,
        contentType: a.contentType,
        url: urls.get(a.filePath) ?? null,
      });
      byFeedback.set(a.feedbackId, list);
    }

    return {
      success: true,
      canReadAll,
      canManage,
      warning,
      entries: rows.map((r) => ({
        id: r.id,
        kind: r.kind as FeedbackKind,
        title: r.title,
        description: r.description,
        status: r.status as FeedbackStatus,
        userId: r.userId,
        userEmail: r.userEmail,
        userName: r.userName,
        context: r.context ?? null,
        adminNote: r.adminNote,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
        attachments: byFeedback.get(r.id) ?? [],
      })),
    };
  } catch (err) {
    console.error("Feedback list failed:", err);
    return { success: false, ...empty, error: "A visszajelzések betöltése nem sikerült" };
  }
}

const UpdateSchema = z.object({
  status: z.enum(STATUSES).optional(),
  adminNote: z.string().trim().max(5000, "A megjegyzés legfeljebb 5000 karakter lehet").nullable().optional(),
});

/** Admin: change the status and/or the admin note of a feedback entry. */
export async function updateFeedback(
  id: number,
  patch: { status?: FeedbackStatus; adminNote?: string | null },
): Promise<{ success: boolean; error?: string }> {
  try {
    await requirePermission("feedback:manage");
  } catch {
    return { success: false, error: "Nincs jogosultság a visszajelzés módosításához" };
  }
  if (!Number.isInteger(id) || id <= 0) return { success: false, error: "Érvénytelen azonosító" };
  const parsed = UpdateSchema.safeParse(patch);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Hibás adatok" };

  const values: Partial<typeof feedback.$inferInsert> = { updatedAt: new Date() };
  if (parsed.data.status) values.status = parsed.data.status;
  if (parsed.data.adminNote !== undefined) values.adminNote = parsed.data.adminNote || null;

  try {
    const updated = await db.update(feedback).set(values).where(eq(feedback.id, id)).returning({ id: feedback.id });
    if (updated.length === 0) return { success: false, error: "A visszajelzés nem található" };
    return { success: true };
  } catch (err) {
    console.error("Feedback update failed:", err);
    return { success: false, error: "A módosítás mentése nem sikerült" };
  }
}
