import type { Tool } from "#minicore"
import { LIMITS } from "../constants.ts"
import { estimateImageTokens } from "../policy/context.ts"
import { defaultVisionCapability } from "../providers/vision.ts"
import { openSafeToolReadHandle } from "./context.ts"

// Batas b64 = batas truncate kernel yang sebenarnya: toolResultMaxTokens
// (default 4096) × DEFAULT_CHARS_PER_TOKEN (4) = 16.384 chars, dengan margin
// kecil untuk header data-URL + baris metadata. Sinkron dengan komentar di
// vendor tokens.ts — angka lain (BASH_OUTPUT×5) melanggar intent anti-korup.
const IMAGE_B64_MAX_CHARS = 4096 * 4 - 200

/**
 * [Audit 2026-12-01] Turunkan resolusi gambar agar muat batas b64 kernel.
 *
 * KENAPA: `read_image` sebelumnya hanya menolak gambar >~12 KB; di sesi nyata
 * 9/15 gambar gagal padahal model hanya perlu melihat isinya. Resize memakai
 * `Bun.Image` bawaan (tanpa dependency), dicoba dari resolusi nyaman ke kecil.
 * JPEG dicoba lebih dulu (kompatibilitas provider), WebP sebagai fallback
 * karena lebih kecil untuk screenshot.
 *
 * Batas 16.184 char SENGAJA tidak dinaikkan: itu batas truncate kernel
 * (`toolResultMaxTokens × 4`); menaikkannya membuat base64 terpotong korup.
 */
interface BunImageEncoder {
  metadata(): Promise<{ width: number; height: number }>
  resize(width: number, height?: number): BunImageEncoder
  jpeg(opts?: { quality?: number }): BunImageEncoder
  webp(opts?: { quality?: number }): BunImageEncoder
  toBuffer(): Promise<Uint8Array>
}

const IMAGE_RESIZE_WIDTHS = [1024, 768, 512, 384, 320, 256, 192] as const
const IMAGE_RESIZE_QUALITIES = [70, 55, 40] as const

async function downscaleToFit(
  buf: Buffer,
  maxChars: number,
): Promise<{ buffer: Buffer; mime: string; note: string } | null> {
  if (process.env.MINICODE_IMAGE_AUTORESIZE === "0") return null
  const ImageCtor = (globalThis as { Bun?: { Image?: new (input: Uint8Array) => BunImageEncoder } })
    .Bun?.Image
  if (typeof ImageCtor !== "function") return null
  try {
    const img = new ImageCtor(buf)
    const meta = await img.metadata()
    if (!(meta.width > 0) || !(meta.height > 0)) return null
    for (const width of IMAGE_RESIZE_WIDTHS) {
      if (width >= meta.width) continue
      const height = Math.max(1, Math.round((width * meta.height) / meta.width))
      for (const quality of IMAGE_RESIZE_QUALITIES) {
        for (const format of ["jpeg", "webp"] as const) {
          try {
            const encoded = await img.resize(width, height)[format]({ quality }).toBuffer()
            if (!(encoded instanceof Uint8Array)) continue
            const est = Math.ceil((encoded.byteLength * 4) / 3) + 30
            if (est > maxChars) continue
            return {
              buffer: Buffer.from(encoded),
              mime: format === "jpeg" ? "image/jpeg" : "image/webp",
              note: `${meta.width}x${meta.height} -> ${width}x${height} (${format} q${quality})`,
            }
          } catch {
            // Format/encoder tak didukung: coba kandidat berikutnya.
          }
        }
      }
    }
  } catch {
    // Gambar korup/format tak dikenal: biarkan pemanggil memberi pesan lama.
  }
  return null
}

// [Riset 2026-12-02] Batas provider vision:
// - Anthropic: max 8000×8000 px, base64 ~5–10 MB (tergantung platform).
// - OpenAI: patch 32 px, max 30.000 patch; gambar lebih besar DITOLAK, bukan
//   di-resize otomatis. Rumus: ceil(w/32)*ceil(h/32).
// binary:true mengirim byte mentah (tanpa auto-resize R6), jadi guard ini
// mencegah provider menolak gambar yang sebenarnya bisa di-fit.
const VISION_MAX_SIDE = 8_000
const VISION_MAX_PATCHES = 30_000

export function visionPatchCount(width: number, height: number): number {
  if (!(width > 0) || !(height > 0)) return 0
  return Math.ceil(width / 32) * Math.ceil(height / 32)
}

/** [Audit 2026-12-02 / R10b] Batas bisa ditimpa capability/env per provider. */
export function exceedsVisionLimits(
  width: number,
  height: number,
  limits: { maxImageSide?: number; maxImagePatches?: number } = {},
): boolean {
  const maxSide = limits.maxImageSide ?? VISION_MAX_SIDE
  const maxPatches = limits.maxImagePatches ?? VISION_MAX_PATCHES
  return width > maxSide || height > maxSide || visionPatchCount(width, height) > maxPatches
}

/** Magic bytes gambar yang didukung provider vision. */
function hasKnownImageMagic(buf: Buffer): boolean {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return true
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
  if (buf.length >= 6 && buf.subarray(0, 6).toString("ascii") === "GIF87a") return true
  if (buf.length >= 6 && buf.subarray(0, 6).toString("ascii") === "GIF89a") return true
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return true
  return false
}

function detectImageMime(ext: string, buf: Buffer): string {
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg"
  if (ext === "webp") return "image/webp"
  if (ext === "gif") return "image/gif"
  if (ext === "png") return "image/png"
  // Fallback ke magic bytes bila ekstensi tidak dikenal/absen.
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png"
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg"
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buf.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif"
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp"
  }
  return "image/png"
}

export const readImageTool: Tool = {
  name: "read_image",
  // v7.33 (wire contract): tag family + satukan deskripsi path (workspace).
  description:
    "FILE SEARCH: Read an image (PNG/JPG/WebP/GIF) as a base64 data URL for vision review, plus a token estimate. Oversized images are auto-downscaled to fit the context limit; invalid images are rejected. " +
    "Set binary:true to send raw bytes to vision providers without the text cap (persisted as a local sidecar; if the blob is missing/corrupt, call again to reload).",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "image path in the workspace; unrestricted also accepts absolute paths and ../",
      },
      binary: {
        type: "boolean",
        description:
          "return raw image bytes instead of a data URL (vision providers; persisted as a local sidecar, reload only if missing/corrupt)",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async execute({ path, binary }, ctx) {
    ctx.signal.throwIfAborted()
    const p = path as string
    const { handle, st } = await openSafeToolReadHandle(p, ctx)
    let buf: Buffer
    let oversizedEst: number | null = null
    try {
      if (!st.isFile()) throw new Error(`refusing to read non-regular file: ${p}`)
      if (st.size > LIMITS.READ_FILE_MAX_BYTES)
        throw new Error(`image too large: ${st.size} bytes (max 2M)`)
      buf = await handle.readFile()
      // Cek b64 agar tidak terpotong diam-diam oleh serializeContent.
      // Investigasi Phase 5 (probe E-1): batas kernel truncate yang SEBENARNYA
      // = maxTokens(4096) × 4 = 16.384 chars (toolResultMaxTokens TIDAK pernah
      // dioverride). Guard lama memakai BASH_OUTPUT_MAX_CHARS×5 = 100k — 6,1×
      // di atas kernel → gambar >~12KB lolos guard lalu DIPOTONG TENGAH oleh
      // kernel = base64 korup terkirim. Guard kini memakai angka kernel.
      const estB64 = Math.ceil((buf.byteLength * 4) / 3) + 30
      if (estB64 > IMAGE_B64_MAX_CHARS) oversizedEst = estB64
    } finally {
      await handle.close().catch(() => {})
    }
    ctx.signal.throwIfAborted()
    // [Audit 2026-12-02 / R10b] Capability gambar (env/keluarga model). Bila
    // provider buta gambar, `binary:true` jatuh ke data URL teks biasa agar
    // byte tidak dikirim ke wire yang akan menolaknya.
    const vision = defaultVisionCapability()
    // [Audit 2026-12-01 / R10] binary:true = jalur image-part provider; lewati
    // batas teks 16k. Dibatasi agar estimator gambar tidak meledak konteks.
    if (binary === true && vision.image) {
      if (!hasKnownImageMagic(buf))
        throw new Error(`not a recognized image (PNG/JPG/WebP/GIF): ${p}`)
      if (buf.byteLength > vision.maxImageBytes)
        throw new Error(
          `binary image too large (max ${Math.floor(vision.maxImageBytes / 1024)}KB); ` +
            "use binary:false to auto-resize, or crop the image",
        )
      // Cek dimensi/patch bila encoder tersedia; jika tidak, batas byte tetap
      // menjadi pagar terakhir.
      const ImageCtor = (
        globalThis as {
          Bun?: {
            Image?: new (
              input: Uint8Array,
            ) => { metadata(): Promise<{ width: number; height: number }> }
          }
        }
      ).Bun?.Image
      if (typeof ImageCtor === "function") {
        let dimensionError: string | null = null
        try {
          const meta = await new ImageCtor(buf).metadata()
          if (exceedsVisionLimits(meta.width, meta.height, vision)) {
            dimensionError =
              `binary image exceeds vision limits (${meta.width}x${meta.height}, ` +
              `${visionPatchCount(meta.width, meta.height)} patches; max ${vision.maxImageSide}px / ${vision.maxImagePatches} patches) — ` +
              `use binary:false to auto-resize`
          }
        } catch {
          // Metadata gagal (format tak didukung Bun.Image): batas byte tetap.
        }
        if (dimensionError) throw new Error(dimensionError)
      }
      return buf
    }
    let resizeNote = ""
    let resizedMime: string | null = null
    if (oversizedEst !== null) {
      // [Audit 2026-12-01] Alih-alih langsung menolak, turunkan resolusi dulu
      // agar model tetap bisa melihat isi gambar. Bila gambar tak valid atau
      // encoder tak tersedia, jatuh ke pesan lama (fail-closed, bukan korup).
      const resized = await downscaleToFit(buf, IMAGE_B64_MAX_CHARS)
      if (!resized)
        throw new Error(
          `image too large: base64 ~${oversizedEst} chars exceeds the ${IMAGE_B64_MAX_CHARS}-char context limit — compress or resize it first`,
        )
      buf = resized.buffer
      resizedMime = resized.mime
      resizeNote = `; auto-resized ${resized.note}`
      ctx.signal.throwIfAborted()
    }
    const b64 = buf.toString("base64")
    const ext = p.split(".").pop()?.toLowerCase() ?? ""
    const mime = resizedMime ?? detectImageMime(ext, buf)
    const tokens = estimateImageTokens(buf.byteLength)
    // S4 — kirim utuh + laporkan bytes (dulu slice 200k diam-diam → gambar korup).
    // File sudah di-cap (READ_FILE_MAX_BYTES + IMAGE_B64_MAX_CHARS) di atas,
    // jadi b64 selalu muat anggaran truncate konteks.
    return `data:${mime};base64,${b64}\n(${buf.byteLength} bytes ${mime}, tokens ~${tokens}${resizeNote})`
  },
}
