import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs"
import { mkdir, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * [Audit 2026-12-02 / R10b] Content-addressed sidecar untuk gambar binary.
 *
 * Byte TIDAK disimpan di kolom `messages.content` (TEXT, cap 32k). Sidecar
 * `.minicode/blobs/<sha256>` 0600 + marker JSON di content. DB hanya berisi
 * marker; resume membaca file. File hilang/korup → descriptor actionable.
 */
export const MAX_BLOB_BYTES = 1024 * 1024
export const IMAGE_MARKER_KEY = "$minicodeImage"

export interface ImageMarker {
  hash: string
  mime: string
  bytes: number
}

export function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function imageMimeOfBytes(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e)
    return "image/png"
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg"
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)
    return "image/gif"
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp"
  return undefined
}

export function makeImageMarker(bytes: Uint8Array, mime?: string): ImageMarker {
  return {
    hash: hashBytes(bytes),
    mime: mime ?? imageMimeOfBytes(bytes) ?? "application/octet-stream",
    bytes: bytes.byteLength,
  }
}

export function markerJson(marker: ImageMarker): string {
  return JSON.stringify({ [IMAGE_MARKER_KEY]: marker })
}

export function isImageMarker(value: unknown): value is ImageMarker {
  if (!value || typeof value !== "object") return false
  const m = value as Partial<ImageMarker>
  return typeof m.hash === "string" && typeof m.mime === "string" && typeof m.bytes === "number"
}

export function markerObject(value: unknown): ImageMarker | null {
  if (!value || typeof value !== "object") return null
  const inner = (value as Record<string, unknown>)[IMAGE_MARKER_KEY]
  return isImageMarker(inner) ? inner : null
}

export function blobPath(cwd: string | undefined, hash: string): string {
  return join(cwd ?? process.cwd(), ".minicode", "blobs", hash)
}

const HASH_RE = /^[0-9a-f]{64}$/

/** Tulis sidecar atomik (0600). Gagal/cap → null; pemanggil memakai descriptor. */
export async function writeBlob(
  cwd: string | undefined,
  bytes: Uint8Array,
  mime?: string,
  opts?: { remainingBytes?: number },
): Promise<ImageMarker | null> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BLOB_BYTES) return null
  const marker = makeImageMarker(bytes, mime)
  if (!HASH_RE.test(marker.hash)) return null
  const path = blobPath(cwd, marker.hash)
  // File yang sudah ada harus berisi byte yang SAMA. Kalau korup (mis. crash
  // saat rename), tulis ulang; jangan percaya keberadaan file saja.
  if (existsSync(path) && fileMatchesHash(path, marker.hash)) return marker
  // Kuota per sesi: tolak byte BARU; jangan menghapus gambar lama.
  if (opts?.remainingBytes !== undefined && bytes.byteLength > opts.remainingBytes) return null
  const dir = join(cwd ?? process.cwd(), ".minicode", "blobs")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, bytes, { mode: 0o600 })
  await renameWithRetry(tmp, path)
  return marker
}

function fileMatchesHash(path: string, hash: string): boolean {
  try {
    return hashBytes(readFileSync(path)) === hash
  } catch {
    return false
  }
}

/**
 * Windows: antivirus/indexer bisa memegang file sesaat sehingga
 * `MoveFileExW` gagal EPERM/EACCES/EBUSY. libuv memakai REPLACE_EXISTING, jadi
 * target-sudah-ada bukan masalah; yang perlu di-retry adalah sharing violation.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  const retryable = new Set(["EPERM", "EACCES", "EBUSY"])
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (attempt >= 3 || !code || !retryable.has(code)) {
        // Target mungkin sudah ditulis proses lain dengan byte identik.
        if (existsSync(to)) {
          await unlink(from).catch(() => {})
          return
        }
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)))
    }
  }
}

/** Baca sidecar sinkron (dipakai decode persistence). Null bila hilang/korup. */
export function readBlobSync(cwd: string | undefined, hash: string): Uint8Array | null {
  if (!HASH_RE.test(hash)) return null
  try {
    const path = blobPath(cwd, hash)
    if (!existsSync(path)) return null
    const bytes = readFileSync(path)
    // Content-addressed: nama file = sha256 isi. File korup harus menjadi
    // descriptor actionable, bukan byte salah yang dikirim ke provider.
    if (hashBytes(bytes) !== hash) return null
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  } catch {
    return null
  }
}

/** Kumpulkan marker unik (hash/mime/bytes) dari content JSON atau parts. */
export function collectImageMarkers(content: unknown): ImageMarker[] {
  const byHash = new Map<string, ImageMarker>()
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      try {
        visit(JSON.parse(value))
      } catch {}
      return
    }
    if (Array.isArray(value)) {
      for (const part of value) visit(part)
      return
    }
    const marker = markerObject(value)
    if (marker && HASH_RE.test(marker.hash)) byHash.set(marker.hash, marker)
  }
  visit(content)
  return [...byHash.values()]
}

/** Kumpulkan hash dari marker di content (string JSON atau array parts). */
export function collectImageHashes(content: unknown): string[] {
  return collectImageMarkers(content).map((m) => m.hash)
}

/**
 * Hapus file sidecar yang tidak ada di `referenced`.
 * `graceMs` mencegah sweep membunuh blob yang baru ditulis proses lain sebelum
 * baris DB-nya commit (race lintas proses).
 */
export function gcOrphanBlobs(
  cwd: string | undefined,
  referenced: Set<string>,
  opts?: { graceMs?: number },
): number {
  const dir = join(cwd ?? process.cwd(), ".minicode", "blobs")
  if (!existsSync(dir)) return 0
  const graceMs = Math.max(0, opts?.graceMs ?? 0)
  const cutoff = Date.now() - graceMs
  let removed = 0
  try {
    for (const name of readdirSync(dir)) {
      if (!HASH_RE.test(name) || referenced.has(name)) continue
      try {
        const st = statSync(join(dir, name))
        if (!st.isFile()) continue
        if (graceMs > 0 && st.mtimeMs > cutoff) continue
        unlinkSync(join(dir, name))
        removed++
      } catch {}
    }
  } catch {}
  return removed
}
