// Aksen warna per folder proyek di sidebar.
//
// Masalah yang diselesaikan: dulu semua baris yang sedang berjalan memakai satu
// gradien "pelangi" global (biru → putih → ungu). Di sidebar multi-proyek itu
// tidak membawa informasi apa pun. Sekarang setiap folder punya satu warna
// tetap, dan baris sesi yang sedang turn memakai kilau gradien warna folder itu
// (CSS var `--proj-accent`); warna = identitas proyek, bukan hiasan.
//
// Aturan pemilihan warna:
// - Cincin 24 hue × 3 varian kecerahan → 72 slot unik. Hue dipetakan ke busur
//   300° (330°→270°) sehingga rentang violet/lavender (270–330°) tidak pernah
//   dipakai; jarak antar hue 12,5° dan tetap merata.
// - Slot awal diturunkan dari hash path (deterministik), lalu diarahkan ke slot
//   bebas yang paling jauh dari slot terpakai agar warna tidak berdekatan.
// - Proyek yang sudah punya slot TIDAK pernah dipindah: pemanggil menyimpan
//   hasilnya (localStorage), jadi warna proyek stabil antar render dan restart.
// - Saturasi sengaja rendah (34–60%): warna folder adalah penanda, bukan lampu
//   neon. Nama folder sendiri tetap putih (tint 5%), lihat `label`.

export interface ProjectAccent {
  /** Indeks slot (0..71); dipakai sebagai kunci tanda tangan render. */
  slot: number
  /** Warna utama: ikon folder + stop gradien kilau turn. */
  accent: string
  /** Varian lebih terang: highlight gradien. */
  accentSoft: string
  /** Varian redup untuk aksen halus/sparkle. */
  accentDim: string
  /** Nama folder: putih + 5% warna proyek (campuran sRGB literal). */
  label: string
}

interface HueBase {
  h: number
  s: number
  l: number
}

/**
 * 12 anchor hue berjarak 30° (indeks = h/30). Saturasi sengaja DIPASANG RENDAH
 * (di-boost +2 agar jarak RGB tetap memenuhi ambang setelah busur hue dipadatkan
 * ke 300°) dan kecerahan tinggi: warna folder adalah penanda identitas, bukan
 * lampu neon — di latar gelap `--bg` warna pastel sudah cukup terbaca tanpa
 * menyilaukan mata. Intensitas persepsi antar keluarga hue disetel mirip.
 */
const HUE_ANCHORS: ReadonlyArray<HueBase> = [
  { h: 0, s: 56, l: 74 },
  { h: 30, s: 60, l: 71 },
  { h: 60, s: 48, l: 72 },
  { h: 90, s: 34, l: 70 },
  { h: 120, s: 36, l: 70 },
  { h: 150, s: 34, l: 70 },
  { h: 180, s: 38, l: 72 },
  { h: 210, s: 48, l: 76 },
  { h: 240, s: 48, l: 78 },
  { h: 270, s: 42, l: 77 },
  { h: 300, s: 40, l: 76 },
  { h: 330, s: 50, l: 75 },
]

/** Cincin hue yang dipakai: 24 posisi (15°), interpolasi linear dari anchor. */
const HUES_PER_CYCLE = 24
/** Busur hue yang diizinkan: mulai 330° (rose) melewati 0° sampai <270° —
 *  menghindari rentang violet/lavender 270–330° yang dilarang taste-skill. */
const ALLOWED_ARC_START = 330
const ALLOWED_ARC_SPAN = 300
/** Offset terang: setelah 24 hue terpakai, warna dibedakan kecerahannya. */
const LIGHT_VARIANTS: ReadonlyArray<number> = [0, -7, 7]
const VARIANTS_PER_HUE = LIGHT_VARIANTS.length

/** Jumlah slot warna unik (24 hue × 3 varian). */
export const PROJECT_ACCENT_SLOT_COUNT = HUES_PER_CYCLE * VARIANTS_PER_HUE

/**
 * Putih acuan untuk tint nama proyek (= `--text-strong` #f2eee7).
 *
 * `LABEL_TINT` adalah SATU-SATUNYA titik tuning kekuatan tint (audit P2.1):
 * 5% terukur hanya menggeser 3–5 tingkat/255 → terbaca putih polos, jadi
 * dinaikkan ke 10% (geser ±6–10 tingkat: terbaca "putih hangat/dingin", bukan
 * teks berwarna). Naikkan lagi hanya bila pemilik meminta lebih terlihat.
 */
const LABEL_WHITE: Readonly<[number, number, number]> = [242, 238, 231]
/** Porsi warna folder pada nama proyek: 10% (sisanya putih). */
const LABEL_TINT = 0.1

/** Versi skema penyimpanan slot warna (localStorage renderer). */
export const PROJECT_ACCENT_STORAGE_VERSION = 1

/**
 * Baca penyimpanan slot warna. Menerima skema ber-versi `{ v, slots }` maupun
 * bentuk lama (Record polos) supaya upgrade renderer tidak menghapus warna
 * proyek pengguna. Nilai slot tetap divalidasi di `resolveProjectAccents`.
 */
export function parseProjectAccents(raw: unknown): Record<string, number> {
  // Penanda skema = kunci `v`. Bentuk lama (Record path→slot) tidak punya itu,
  // jadi upgrade renderer tidak menghapus warna proyek pengguna.
  const isVersioned = Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && "v" in raw)
  const source = isVersioned ? (raw as { slots?: unknown }).slots : raw
  if (!source || typeof source !== "object" || Array.isArray(source)) return {}
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (!key) continue
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    out[key] = Math.trunc(value)
  }
  return out
}

/** Serialisasi slot ke bentuk ber-versi agar skema bisa berubah tanpa reset. */
export function serializeProjectAccents(slots: Readonly<Record<string, number>>): string {
  return JSON.stringify({ v: PROJECT_ACCENT_STORAGE_VERSION, slots })
}

/** FNV-1a 32-bit: hash path proyek, stabil dan cukup tersebar. */
export function hashProjectKey(key: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** Slot preferensi murni dari path — dipakai saat proyek belum punya slot tersimpan. */
export function preferredProjectAccentSlot(key: string): number {
  return (hashProjectKey(key) % HUES_PER_CYCLE) * VARIANTS_PER_HUE
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

/** Warna dasar untuk satu posisi hue (interpolasi linear antar anchor). */
function hueBase(index: number): HueBase {
  const tRaw = ((index % HUES_PER_CYCLE) / HUES_PER_CYCLE) * ALLOWED_ARC_SPAN
  const h = Math.round((ALLOWED_ARC_START + tRaw) % 360) % 360
  const pos = h / 30
  const lower = Math.floor(pos)
  const t = pos - lower
  const a = HUE_ANCHORS[lower % HUE_ANCHORS.length] ?? HUE_ANCHORS[0]!
  const b = HUE_ANCHORS[(lower + 1) % HUE_ANCHORS.length] ?? a
  // +2 saturasi: kompensasi jarak hue yang menyempit (15° → 12,5°) agar
  // ambang jarak RGB minimum antar slot (test project-accent) tetap terpenuhi.
  return { h, s: a.s + (b.s - a.s) * t + 2, l: a.l + (b.l - a.l) * t }
}

function hueIndexOf(slot: number): number {
  return Math.floor(slot / VARIANTS_PER_HUE) % HUES_PER_CYCLE
}

function variantIndexOf(slot: number): number {
  return ((slot % VARIANTS_PER_HUE) + VARIANTS_PER_HUE) % VARIANTS_PER_HUE
}

/** Slot valid 0..71; nilai di luar rentang diputar (tidak pernah melempar). */
function normalizeSlot(slot: number): number {
  const raw = Number.isFinite(slot) ? Math.trunc(slot) : 0
  return ((raw % PROJECT_ACCENT_SLOT_COUNT) + PROJECT_ACCENT_SLOT_COUNT) % PROJECT_ACCENT_SLOT_COUNT
}

/** HSL → RGB (0..255). Dipakai hanya untuk mencampur tint nama proyek. */
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const sat = s / 100
  const light = l / 100
  const c = (1 - Math.abs(2 * light - 1)) * sat
  const hp = (((h % 360) + 360) % 360) / 60
  const x = c * (1 - Math.abs((hp % 2) - 1))
  const [r1, g1, b1] =
    hp < 1
      ? [c, x, 0]
      : hp < 2
        ? [x, c, 0]
        : hp < 3
          ? [0, c, x]
          : hp < 4
            ? [0, x, c]
            : hp < 5
              ? [x, 0, c]
              : [c, 0, x]
  const m = light - c / 2
  return [(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255]
}

/**
 * Nama folder = PUTIH + 5% warna proyek. Campuran sRGB literal (bukan HSL)
 * supaya "5 persen" benar-benar 5 persen: teks terbaca putih, hanya ada
 * selisih beberapa tingkat kanal yang memberi kesan warna tipis.
 */
function labelColor(h: number, s: number, l: number): string {
  const [r, g, b] = hslToRgb(h, s, l)
  const mix = (white: number, tint: number) => Math.round(white + (tint - white) * LABEL_TINT)
  return `rgb(${mix(LABEL_WHITE[0], r)}, ${mix(LABEL_WHITE[1], g)}, ${mix(LABEL_WHITE[2], b)})`
}

/** Warna lengkap satu slot; slot di luar rentang diputar, bukan melempar. */
export function projectAccent(slot: number): ProjectAccent {
  const safe = normalizeSlot(slot)
  const hue = hueBase(hueIndexOf(safe))
  const light = clamp(hue.l + (LIGHT_VARIANTS[variantIndexOf(safe)] ?? 0), 55, 88)
  const sat = clamp(hue.s, 0, 100)
  return {
    slot: safe,
    accent: `hsl(${hue.h}, ${sat}%, ${light}%)`,
    accentSoft: `hsl(${hue.h}, ${sat}%, ${clamp(light + 8, 62, 92)}%)`,
    accentDim: `hsl(${hue.h}, ${clamp(sat - 12, 0, 100)}%, ${clamp(light - 18, 42, 78)}%)`,
    label: labelColor(hue.h, sat, light),
  }
}

/**
 * RGB tiap slot, dihitung sekali saat modul dimuat.
 *
 * Penting: pembanding "paling jauh" memakai jarak RGB terukur, bukan jarak hue.
 * Pengukuran nyata: dua varian lightness pada hue yang sama berjarak RGB ~40,
 * sedangkan hue bertetangga 15° hanya ~16. Metrik lama (hue + penalti 8) jadi
 * salah prioritas: ia menganggap hue 15° lebih jauh daripada varian yang
 * sebenarnya paling mudah dibedakan mata.
 */
const SLOT_RGB: ReadonlyArray<Readonly<[number, number, number]>> = Array.from(
  { length: PROJECT_ACCENT_SLOT_COUNT },
  (_, slot) => {
    const hue = hueBase(hueIndexOf(slot))
    const light = clamp(hue.l + (LIGHT_VARIANTS[variantIndexOf(slot)] ?? 0), 55, 88)
    return hslToRgb(hue.h, clamp(hue.s, 0, 100), light)
  },
)

/** Jarak persepsi antar slot (RGB euclidean). Dipakai alokasi & test. */
export function slotDistance(a: number, b: number): number {
  const ra = SLOT_RGB[normalizeSlot(a)] ?? SLOT_RGB[0]!
  const rb = SLOT_RGB[normalizeSlot(b)] ?? SLOT_RGB[0]!
  return Math.hypot(ra[0] - rb[0], ra[1] - rb[1], ra[2] - rb[2])
}

/**
 * Slot bebas yang paling jauh dari slot terpakai. Iterasi dimulai dari slot
 * preferensi supaya saat skor seri (mis. proyek pertama) warna hash yang dipakai.
 */
function pickFreeSlot(preferred: number, taken: ReadonlySet<number>): number {
  const total = PROJECT_ACCENT_SLOT_COUNT
  if (taken.size === 0) return preferred
  let best = -1
  let bestScore = Number.NEGATIVE_INFINITY
  for (let i = 0; i < total; i++) {
    const slot = (preferred + i) % total
    if (taken.has(slot)) continue
    let score = Number.POSITIVE_INFINITY
    for (const other of taken) score = Math.min(score, slotDistance(slot, other))
    if (score > bestScore) {
      bestScore = score
      best = slot
    }
  }
  // Semua slot terpakai (>72 proyek): pakai preferensi hash apa adanya —
  // duplikasi warna tak terhindarkan tanpa menambah hue baru.
  return best >= 0 ? best : preferred
}

/**
 * Peta aksen lengkap: slot tersimpan dipertahankan, slot baru dialokasikan ke
 * yang paling jauh. Urutan kunci baru di-sort agar hasil deterministik untuk
 * himpunan proyek yang sama, lalu entri lama dipangkas ke `maxEntries`.
 */
export function resolveProjectAccents(
  keys: ReadonlyArray<string>,
  stored: Readonly<Record<string, number>> = {},
  maxEntries = 64,
): Record<string, number> {
  const out: Record<string, number> = {}
  const taken = new Set<number>()
  for (const [key, slot] of Object.entries(stored)) {
    if (!key || !Number.isFinite(slot)) continue
    const clean = Math.trunc(slot)
    if (clean < 0 || clean >= PROJECT_ACCENT_SLOT_COUNT) continue
    // Data rusak/duplikat: entri dilewati supaya proyek itu dapat slot bebas.
    if (taken.has(clean)) continue
    out[key] = clean
    taken.add(clean)
  }
  const missing = [...new Set(keys.filter((key) => key && out[key] === undefined))].sort()
  for (const key of missing) {
    const slot = pickFreeSlot(preferredProjectAccentSlot(key), taken)
    out[key] = slot
    taken.add(slot)
  }
  return pruneProjectAccents(out, keys, maxEntries)
}

/** Batasi jumlah entri tersimpan: proyek yang masih tampil selalu dipertahankan. */
function pruneProjectAccents(
  accents: Record<string, number>,
  keys: ReadonlyArray<string>,
  maxEntries: number,
): Record<string, number> {
  const entries = Object.entries(accents)
  const limit = Math.max(1, Math.trunc(maxEntries))
  if (entries.length <= limit) return accents
  const kept: Record<string, number> = {}
  let count = 0
  for (const key of keys) {
    if (count >= limit) break
    const slot = accents[key]
    if (slot === undefined || kept[key] !== undefined) continue
    kept[key] = slot
    count++
  }
  for (const [key, slot] of entries) {
    if (count >= limit) break
    if (kept[key] !== undefined) continue
    kept[key] = slot
    count++
  }
  return kept
}
