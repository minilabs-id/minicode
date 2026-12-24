/** Batas bersama agar WebView dan host menerapkan kuota lampiran yang sama. */
export interface DesktopAttachmentSelectionDto {
  selectionId: string
  sid: string
  name: string
  sizeBytes: number
  /** Folder direpresentasikan sebagai satu lampiran (isinya disalin saat kirim). */
  kind?: "file" | "folder"
  /** linked = path absolut dari native picker; inline = isi dikirim/dicopy. */
  mode?: "inline" | "linked"
}

export const MAX_ATTACHMENT_COUNT = 10
export const MAX_ATTACHMENT_FILE_BYTES = 15 * 1024 * 1024
export const MAX_ATTACHMENT_TOTAL_BYTES = 30 * 1024 * 1024
export const MAX_ATTACHMENT_FOLDER_FILES = 200
export const MAX_ATTACHMENT_FOLDER_DEPTH = 12

export interface AttachmentSizeEntry {
  sizeBytes: number
  kind?: "file" | "folder"
  mode?: "inline" | "linked"
}

/**
 * Kuota bersama: folder dihitung SATU lampiran dengan batas total folder
 * 30 MiB; file biasa tetap 15 MiB per lampiran. Total pesan selalu 30 MiB.
 */
export function validateAttachmentEntries(entries: readonly AttachmentSizeEntry[]): string | null {
  if (entries.length > MAX_ATTACHMENT_COUNT) {
    return `Maksimal ${MAX_ATTACHMENT_COUNT} lampiran per pesan.`
  }
  let total = 0
  for (const entry of entries) {
    const size = entry?.sizeBytes
    if (!Number.isSafeInteger(size) || size < 0) return "Ukuran lampiran tidak valid."
    if (entry.mode === "linked") continue
    if (entry.kind === "folder") {
      if (size > MAX_ATTACHMENT_TOTAL_BYTES) return "Ukuran folder maksimal 30 MiB."
    } else if (size > MAX_ATTACHMENT_FILE_BYTES) {
      return "Ukuran satu lampiran maksimal 15 MiB."
    }
    total += size
    if (total > MAX_ATTACHMENT_TOTAL_BYTES) return "Total ukuran lampiran maksimal 30 MiB."
  }
  return null
}

/** Kompatibilitas pemanggil lama yang hanya punya daftar ukuran file. */
export function validateAttachmentSizes(sizes: readonly number[]): string | null {
  return validateAttachmentEntries(sizes.map((sizeBytes) => ({ sizeBytes })))
}
