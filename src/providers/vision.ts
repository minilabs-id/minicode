/**
 * [Audit 2026-12-02 / R10b] Metadata kemampuan gambar per model/provider.
 *
 * KENAPA heuristik, bukan katalog: daftar model membusuk tiap minggu dan
 * gateway bisa memakai alias. Keluarga (claude/gpt/vision-lokal) stabil, dan
 * nilai bisa ditimpa operator lewat env bila keliru.
 *
 * Batas default mengikuti riset:
 * - Anthropic: sisi maks 8000 px; tidak ada batas patch.
 * - OpenAI: patch 32 px, maks 30.000 patch (gambar lebih besar DITOLAK).
 */
export type ImageEncoding = "data-url" | "base64"

export interface VisionCapability {
  /** Model bisa memanggil tool (function calling). */
  toolUse: boolean
  /** Model menerima input gambar. */
  image: boolean
  /** Bentuk payload gambar di wire. */
  imageEncoding: ImageEncoding
  maxImageBytes: number
  maxImageSide: number
  maxImagePatches: number
}

const MIB = 1024 * 1024
const OPENAI_MAX_PATCHES = 30_000
const ANTHROPIC_MAX_SIDE = 8_000

function positiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

/**
 * Capability untuk satu model. `providerKind` hanya dipakai sebagai petunjuk;
 * pemanggil yang tidak tahu kind tetap mendapat default aman.
 */
export function visionCapabilityFor(modelId?: string, providerKind?: string): VisionCapability {
  const model = (modelId ?? "").toLowerCase()
  const kind = (providerKind ?? "").toLowerCase()
  const anthropic = kind === "anthropic" || model.includes("claude")
  const localVision =
    kind === "ollama" ||
    /(llava|bakllava|moondream|minicpm-v|qwen2?-vl|llama[0-9.]*-vision|gemma3)/.test(model)

  const base: VisionCapability = {
    toolUse: true,
    image: true,
    imageEncoding: localVision ? "base64" : "data-url",
    maxImageBytes: MIB,
    maxImageSide: anthropic ? ANTHROPIC_MAX_SIDE : 8_000,
    maxImagePatches: anthropic ? Number.MAX_SAFE_INTEGER : OPENAI_MAX_PATCHES,
  }
  // Operator bisa mematikan/menanjakkan batas untuk gateway yang menyimpang.
  const disabled = process.env.MINICODE_VISION_DISABLE === "1"
  const bytes = positiveInt(process.env.MINICODE_VISION_MAX_BYTES)
  const side = positiveInt(process.env.MINICODE_VISION_MAX_SIDE)
  const patches = positiveInt(process.env.MINICODE_VISION_MAX_PATCHES)
  return {
    ...base,
    image: disabled ? false : base.image,
    ...(bytes ? { maxImageBytes: bytes } : {}),
    ...(side ? { maxImageSide: side } : {}),
    ...(patches ? { maxImagePatches: patches } : {}),
  }
}

/** Capability default saat model belum diketahui (mis. tool tanpa konteks model). */
export function defaultVisionCapability(): VisionCapability {
  return visionCapabilityFor(undefined, undefined)
}
