/** Batas bersama agar WebView dan host menerapkan kuota lampiran yang sama. */
export interface DesktopAttachmentSelectionDto {
  selectionId: string
  sid: string
  name: string
  sizeBytes: number
}

export const MAX_ATTACHMENT_COUNT = 10
export const MAX_ATTACHMENT_FILE_BYTES = 15 * 1024 * 1024
export const MAX_ATTACHMENT_TOTAL_BYTES = 30 * 1024 * 1024

export function validateAttachmentSizes(sizes: readonly number[]): string | null {
  if (sizes.length > MAX_ATTACHMENT_COUNT) {
    return `Maksimal ${MAX_ATTACHMENT_COUNT} berkas per pesan.`
  }
  let total = 0
  for (const size of sizes) {
    if (!Number.isSafeInteger(size) || size < 0) return "Ukuran berkas lampiran tidak valid."
    if (size > MAX_ATTACHMENT_FILE_BYTES) return "Ukuran satu lampiran maksimal 15 MiB."
    total += size
    if (total > MAX_ATTACHMENT_TOTAL_BYTES) return "Total ukuran lampiran maksimal 30 MiB."
  }
  return null
}
