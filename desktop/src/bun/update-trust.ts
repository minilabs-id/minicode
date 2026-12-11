/**
 * SEC-3: Electrobun memutuskan keaslian update dari metadata rilis + akun
 * rilis. Aplikasi tidak bisa menambah signature sendiri tanpa dukungan
 * updater, tetapi operator bisa mem-pin SHA-256 paket yang diharapkan.
 *
 * Tanpa pin, kontraknya tetap "trust Electrobun/akun rilis" dan didokumentasikan;
 * dengan pin, hash yang tidak cocok HARUS menolak update, bukan sekadar warning.
 */

export interface UpdateTrustInput {
  hash?: string
  version?: string
}

export interface UpdateTrustResult {
  ok: boolean
  reason?: string
}

function normalizeSha256(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/^sha256:/, "")
}

export function verifyUpdateTrust(
  update: UpdateTrustInput,
  expectedSha256 = process.env.MINICODE_DESKTOP_UPDATE_SHA256,
): UpdateTrustResult {
  const expected = normalizeSha256(expectedSha256)
  // Tidak ada pin = batas kepercayaan lama (Electrobun + akun rilis).
  if (!expected) return { ok: true }
  const actual = normalizeSha256(update.hash)
  if (!actual) return { ok: false, reason: "update hash missing; refusing pinned update" }
  if (actual !== expected) {
    return { ok: false, reason: "update hash does not match MINICODE_DESKTOP_UPDATE_SHA256" }
  }
  return { ok: true }
}

/** Base URL rilis harus https; http membuka jalur downgrade/MITM. */
export function isHttpsReleaseBase(raw: string | undefined): boolean {
  const value = (raw ?? "").trim()
  if (!value) return false
  try {
    return new URL(value).protocol === "https:"
  } catch {
    return false
  }
}
