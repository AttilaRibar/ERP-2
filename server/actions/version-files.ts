"use server";


import { requirePermission } from "@/lib/auth/permissions";
import { db } from "@/lib/db";
import { versions, versionFiles } from "@/lib/db/schema";
import {
  createSignedDownloadUrl,
  deleteStorageObject,
  deleteStorageObjects,
  uploadStorageObject,
} from "@/lib/supabase/storage";
import { and, asc, eq, inArray, notInArray } from "drizzle-orm";

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB

/** Metadata for a file stored against a version in the version_files table. */
export interface VersionFileInfo {
  id: number;
  versionId: number;
  fileName: string;
  fileSize: number;
  contentType: string | null;
  kind: string;
  createdAt: Date | null;
}

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

/**
 * Upload an original budget file for a version and store the reference.
 * The file is stored in Supabase Storage under: budgets/{budgetId}/{versionId}/{filename}
 */
export async function uploadVersionFile(
  versionId: number,
  formData: FormData
): Promise<{ success: boolean; error?: string }> {
  await requirePermission("versions:write");
  const file = formData.get("file") as File | null;
  if (!file || file.size === 0) {
    return { success: false, error: "Nincs kiválasztott fájl" };
  }

  // 50 MB limit
  if (file.size > 50 * 1024 * 1024) {
    return { success: false, error: "A fájl mérete nem lehet nagyobb 50 MB-nál" };
  }

  // Fetch the version to get budgetId
  const [version] = await db
    .select({ id: versions.id, budgetId: versions.budgetId })
    .from(versions)
    .where(eq(versions.id, versionId));

  if (!version) {
    return { success: false, error: "A verzió nem található" };
  }

  // Sanitize filename for storage path — Storage keys must be ASCII-safe
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const storagePath = `budgets/${version.budgetId}/${versionId}/${safeName}`;

  // Delete previous file if exists
  const [current] = await db
    .select({ originalFilePath: versions.originalFilePath })
    .from(versions)
    .where(eq(versions.id, versionId));

  if (current?.originalFilePath) {
    try {
      await deleteStorageObject(current.originalFilePath);
    } catch {
      // Ignore delete errors — file may not exist
    }
  }

  // Upload to Supabase Storage
  try {
    await uploadStorageObject(storagePath, await file.arrayBuffer(), file.type);
  } catch (err) {
    console.error("Supabase Storage upload error:", err);
    return { success: false, error: "Hiba a fájl feltöltése közben" };
  }

  // Update the version record with file metadata
  await db
    .update(versions)
    .set({
      originalFileName: file.name,
      originalFilePath: storagePath,
    })
    .where(eq(versions.id, versionId));

  return { success: true };
}

/**
 * Get a signed download URL for a version's original budget file.
 * The URL is valid for 60 seconds.
 */
export async function getVersionFileDownloadUrl(
  versionId: number
): Promise<{ success: boolean; url?: string; fileName?: string; error?: string }> {
  await requirePermission("versions:read");
  const [version] = await db
    .select({
      originalFileName: versions.originalFileName,
      originalFilePath: versions.originalFilePath,
    })
    .from(versions)
    .where(eq(versions.id, versionId));

  if (!version?.originalFilePath) {
    return { success: false, error: "Nincs feltöltött fájl ehhez a verzióhoz" };
  }

  const fileName = version.originalFileName ?? "file";
  try {
    const url = await createSignedDownloadUrl(version.originalFilePath, fileName);
    return { success: true, url, fileName };
  } catch (err) {
    console.error("Supabase Storage signed URL error:", err);
    return { success: false, error: "Hiba a letöltési link generálása közben" };
  }
}

/**
 * Remove the uploaded file from a version.
 */
export async function deleteVersionFile(
  versionId: number
): Promise<{ success: boolean; error?: string }> {
  await requirePermission("versions:write");
  const [version] = await db
    .select({ originalFilePath: versions.originalFilePath })
    .from(versions)
    .where(eq(versions.id, versionId));

  if (!version?.originalFilePath) {
    return { success: false, error: "Nincs feltöltött fájl" };
  }

  try {
    await deleteStorageObject(version.originalFilePath);
  } catch (err) {
    console.error("Supabase Storage delete error:", err);
    return { success: false, error: "Hiba a fájl törlése közben" };
  }

  await db
    .update(versions)
    .set({ originalFileName: null, originalFilePath: null })
    .where(eq(versions.id, versionId));

  return { success: true };
}

// ============================================================
// Multi-file storage (version_files) — original import sources
// ============================================================

/**
 * Uploads import-source files to Storage and records them in version_files.
 * Failures on individual files are collected and reported but do not abort the rest.
 */
async function storeImportSourceFiles(
  version: { id: number; budgetId: number },
  files: File[],
  pathPrefix = ""
): Promise<{ saved: number; savedIds: number[]; errors: string[] }> {
  const savedIds: number[] = [];
  const errors: string[] = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (file.size > MAX_FILE_SIZE) {
      errors.push(`"${file.name}": nagyobb mint 50 MB`);
      continue;
    }

    const safeName = sanitizeFileName(file.name);
    const storagePath = `budgets/${version.budgetId}/${version.id}/source/${pathPrefix}${i}_${safeName}`;

    try {
      await uploadStorageObject(storagePath, await file.arrayBuffer(), file.type);

      try {
        const [row] = await db
          .insert(versionFiles)
          .values({
            versionId: version.id,
            fileName: file.name,
            filePath: storagePath,
            fileSize: file.size,
            contentType: file.type || null,
            kind: "import_source",
          })
          .returning({ id: versionFiles.id });
        savedIds.push(row.id);
      } catch (dbErr) {
        // Roll back the just-uploaded object so it does not orphan in storage.
        await deleteStorageObject(storagePath).catch(() => {});
        throw dbErr;
      }
    } catch (err) {
      console.error("Imported file save error:", err);
      errors.push(`"${file.name}": ${err instanceof Error ? err.message : "feltöltési hiba"}`);
    }
  }

  return { saved: savedIds.length, savedIds, errors };
}

/**
 * Save the original files uploaded during an import, attached to the version.
 * Every file is kept (not just the filtered selection) so the full imported
 * state can be restored later. Files are stored in Supabase Storage under:
 *   budgets/{budgetId}/{versionId}/source/{index}_{filename}
 *
 * The FormData may contain multiple entries under the key "files".
 * Failures on individual files are collected and reported but do not abort the rest.
 */
export async function uploadImportedVersionFiles(
  versionId: number,
  formData: FormData
): Promise<{ success: boolean; saved: number; error?: string }> {
  await requirePermission("versions:write");
  const files = formData.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  if (files.length === 0) {
    return { success: false, saved: 0, error: "Nincs menthető fájl" };
  }

  const [version] = await db
    .select({ id: versions.id, budgetId: versions.budgetId })
    .from(versions)
    .where(eq(versions.id, versionId));

  if (!version) {
    return { success: false, saved: 0, error: "A verzió nem található" };
  }

  const { saved, errors } = await storeImportSourceFiles(version, files);

  if (saved === 0) {
    return { success: false, saved: 0, error: errors.join("; ") || "Nem sikerült fájlt menteni" };
  }
  return { success: true, saved, error: errors.length > 0 ? errors.join("; ") : undefined };
}

/**
 * After a version's content was overwritten from an import, makes its stored
 * import-source files match the files that content was built from:
 *   - `keepFileIds`: already stored files of THIS version that were used again
 *     (e.g. restoring the version from its own source files) — left untouched,
 *   - FormData "files": newly added files — uploaded,
 *   - every other import-source file of the version — removed.
 *
 * New files are uploaded first; old ones are removed only when every new file
 * was saved. If any upload fails, the new files are removed again and the
 * version keeps its previous sources unchanged.
 */
export async function replaceImportedVersionFiles(
  versionId: number,
  keepFileIds: number[],
  formData: FormData
): Promise<{ success: boolean; saved: number; removed: number; error?: string }> {
  await requirePermission("versions:write");
  const files = formData.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);

  const [version] = await db
    .select({ id: versions.id, budgetId: versions.budgetId })
    .from(versions)
    .where(eq(versions.id, versionId));

  if (!version) {
    return { success: false, saved: 0, removed: 0, error: "A verzió nem található" };
  }

  // A unique prefix keeps new objects apart from the stored ones (uploads overwrite same-named objects).
  const { saved, savedIds, errors } = await storeImportSourceFiles(version, files, `${Date.now()}_`);
  if (errors.length > 0) {
    // All or nothing: undo the partial upload so old and new sources never mix.
    if (savedIds.length > 0) {
      const partial = await db
        .delete(versionFiles)
        .where(inArray(versionFiles.id, savedIds))
        .returning({ filePath: versionFiles.filePath });
      await deleteStorageObjects(partial.map((f) => f.filePath)).catch((err) => {
        console.error("Supabase Storage cleanup after failed source file replace failed:", err);
      });
    }
    return {
      success: false,
      saved: 0,
      removed: 0,
      error: `${errors.join("; ")} — a korábbi forrásfájlok változatlanul megmaradtak a verziónál`,
    };
  }

  const retainedIds = [...keepFileIds.filter((id) => Number.isInteger(id)), ...savedIds];
  // Never strip a version of every source file: the content always comes from at least one.
  if (retainedIds.length === 0) return { success: true, saved, removed: 0 };

  const toRemove = await db
    .select({ id: versionFiles.id, filePath: versionFiles.filePath })
    .from(versionFiles)
    .where(
      and(
        eq(versionFiles.versionId, versionId),
        eq(versionFiles.kind, "import_source"),
        notInArray(versionFiles.id, retainedIds)
      )
    );
  if (toRemove.length === 0) return { success: true, saved, removed: 0 };

  await db.delete(versionFiles).where(inArray(versionFiles.id, toRemove.map((f) => f.id)));
  try {
    await deleteStorageObjects(toRemove.map((f) => f.filePath));
  } catch (err) {
    // Best effort: the rows are gone, an orphaned object does no harm.
    console.error("Supabase Storage cleanup after source file replace failed:", err);
  }
  return { success: true, saved, removed: toRemove.length };
}

/** List the files stored against a version (most relevant: import sources). */
export async function getVersionFiles(versionId: number): Promise<VersionFileInfo[]> {
  await requirePermission("versions:read");
  const rows = await db
    .select({
      id: versionFiles.id,
      versionId: versionFiles.versionId,
      fileName: versionFiles.fileName,
      fileSize: versionFiles.fileSize,
      contentType: versionFiles.contentType,
      kind: versionFiles.kind,
      createdAt: versionFiles.createdAt,
    })
    .from(versionFiles)
    .where(eq(versionFiles.versionId, versionId))
    .orderBy(asc(versionFiles.id));

  return rows;
}

/** Get a signed download URL (valid 60s) for a single stored version file. */
export async function getVersionFileDownloadUrlById(
  fileId: number
): Promise<{ success: boolean; url?: string; fileName?: string; contentType?: string | null; error?: string }> {
  await requirePermission("versions:read");
  const [file] = await db
    .select({
      fileName: versionFiles.fileName,
      filePath: versionFiles.filePath,
      contentType: versionFiles.contentType,
    })
    .from(versionFiles)
    .where(eq(versionFiles.id, fileId));

  if (!file) {
    return { success: false, error: "A fájl nem található" };
  }

  try {
    const url = await createSignedDownloadUrl(file.filePath, file.fileName);
    return { success: true, url, fileName: file.fileName, contentType: file.contentType };
  } catch (err) {
    console.error("Supabase Storage signed URL error:", err);
    return { success: false, error: "Hiba a letöltési link generálása közben" };
  }
}

/** Delete a single stored version file (from Storage and the table). */
export async function deleteVersionFileById(
  fileId: number
): Promise<{ success: boolean; error?: string }> {
  await requirePermission("versions:write");
  const [file] = await db
    .select({ filePath: versionFiles.filePath })
    .from(versionFiles)
    .where(eq(versionFiles.id, fileId));

  if (!file) {
    return { success: false, error: "A fájl nem található" };
  }

  try {
    await deleteStorageObject(file.filePath);
  } catch (err) {
    console.error("Supabase Storage delete error:", err);
    // Continue to remove the DB row even if the object delete failed (file may be gone).
  }

  await db.delete(versionFiles).where(eq(versionFiles.id, fileId));
  return { success: true };
}
