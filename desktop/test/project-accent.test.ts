import { describe, expect, test } from "bun:test"
import {
  hashProjectKey,
  parseProjectAccents,
  preferredProjectAccentSlot,
  projectAccent,
  PROJECT_ACCENT_SLOT_COUNT,
  resolveProjectAccents,
  serializeProjectAccents,
  slotDistance,
} from "../src/mainview/project-accent.ts"

const keys = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `d:/github/proyek-${i}`)

/** Jarak minimum antar pasangan slot pada satu himpunan. */
const minSlotDistance = (slots: readonly number[]): number => {
  let min = Number.POSITIVE_INFINITY
  for (let i = 0; i < slots.length; i++) {
    for (let j = i + 1; j < slots.length; j++) min = Math.min(min, slotDistance(slots[i]!, slots[j]!))
  }
  return min
}

describe("project-accent: slot warna per folder proyek", () => {
  test("hash path deterministik dan tidak nol-semua", () => {
    expect(hashProjectKey("d:/github/minicode")).toBe(hashProjectKey("d:/github/minicode"))
    expect(hashProjectKey("d:/github/minicode")).not.toBe(hashProjectKey("d:/github/lain"))
    expect(hashProjectKey("a")).toBeGreaterThan(0)
  })

  test("slot preferensi selalu di dalam rentang palet", () => {
    for (const key of keys(50)) {
      const slot = preferredProjectAccentSlot(key)
      expect(slot).toBeGreaterThanOrEqual(0)
      expect(slot).toBeLessThan(PROJECT_ACCENT_SLOT_COUNT)
    }
  })

  test("setiap proyek mendapat warna berbeda (24 hue × 3 varian)", () => {
    const keys40 = keys(40)
    const map = resolveProjectAccents(keys40)
    const slots = Object.values(map)
    expect(slots).toHaveLength(keys40.length)
    expect(new Set(slots).size).toBe(keys40.length)
    for (const slot of slots) expect(slot).toBeGreaterThanOrEqual(0)
  })
})

describe("project-accent: warna berjauhan (jarak RGB terukur)", () => {
  test("dua ≥ 100, empat ≥ 70, enam ≥ 60, delapan ≥ 50", () => {
    const cases: ReadonlyArray<readonly [number, number]> = [
      [2, 100],
      [4, 70],
      [6, 60],
      [8, 50],
    ]
    for (const [count, threshold] of cases) {
      const slots = Object.values(resolveProjectAccents(keys(count)))
      expect(minSlotDistance(slots)).toBeGreaterThanOrEqual(threshold)
    }
  })

  test("varian lightness dinilai lebih jauh daripada hue bertetangga 15°", () => {
    // slot 1 = hue identik dengan slot 0 tetapi varian −7%; slot 3 = hue +15°.
    // Pengukuran: varian ±40, hue 15° ±16 — metrik harus mengikuti kenyataan ini.
    expect(slotDistance(0, 1)).toBeGreaterThan(slotDistance(0, 3))
  })
})

describe("project-accent: stabilitas warna", () => {
  test("proyek lama tidak berpindah warna saat proyek baru ditambahkan", () => {
    const before = resolveProjectAccents(keys(4))
    const after = resolveProjectAccents(["d:/github/proyek-baru", ...keys(4)], before)
    for (const [key, slot] of Object.entries(before)) expect(after[key]).toBe(slot)
    expect(after["d:/github/proyek-baru"]).toBeGreaterThanOrEqual(0)
  })

  test("resolve berulang menghasilkan peta identik", () => {
    expect(resolveProjectAccents(keys(8))).toEqual(resolveProjectAccents(keys(8)))
  })

  test("slot tersimpan tak valid/duplikat dibuang lalu dialokasikan ulang", () => {
    const stored = {
      "d:/github/a": PROJECT_ACCENT_SLOT_COUNT + 5,
      "d:/github/b": 3,
      "d:/github/c": 3,
    }
    const map = resolveProjectAccents(["d:/github/a", "d:/github/b", "d:/github/c"], stored)
    expect(map["d:/github/a"]).not.toBe(PROJECT_ACCENT_SLOT_COUNT + 5)
    expect(map["d:/github/b"]).toBe(3)
    expect(map["d:/github/c"]).not.toBe(3)
    expect(new Set(Object.values(map)).size).toBe(3)
  })

  test("pemangkasan menyisakan proyek yang masih tampil", () => {
    const all = keys(20)
    const map = resolveProjectAccents(all, {}, 4)
    expect(Object.keys(map)).toHaveLength(4)
  })
})

describe("project-accent: string warna CSS", () => {
  test("menghasilkan hsl valid dan varian yang berbeda", () => {
    const accent = projectAccent(4)
    for (const value of [accent.accent, accent.accentSoft, accent.accentDim]) {
      expect(value).toMatch(/^hsl\(\d+, \d+%, \d+%\)$/)
    }
    expect(accent.accentSoft).not.toBe(accent.accent)
    expect(accent.accentDim).not.toBe(accent.accent)
  })

  test("nama folder = putih + 10% warna proyek", () => {
    const white = [242, 238, 231]
    // Seluruh 72 slot: tint harus terlihat (bukan putih mati) tapi tetap putih.
    for (let slot = 0; slot < PROJECT_ACCENT_SLOT_COUNT; slot++) {
      const match = projectAccent(slot).label.match(/^rgb\((\d+), (\d+), (\d+)\)$/)
      expect(match).not.toBeNull()
      const channels = [Number(match![1]), Number(match![2]), Number(match![3])]
      const deltas = channels.map((channel, i) => Math.abs(channel - white[i]!))
      for (const delta of deltas) expect(delta).toBeLessThanOrEqual(12)
      const localMax = Math.max(...deltas)
      // Terukur pada tint 10%: 4–12 tingkat/255 per slot (hue bersaturasi
      // rendah memberi tint paling tipis). 4 = tetap ada jejak, 12 = batas
      // aman "masih terbaca putih, bukan teks berwarna".
      expect(localMax).toBeGreaterThanOrEqual(4)
      expect(localMax).toBeLessThanOrEqual(12)
    }
  })

  test("slot di luar rentang diputar tanpa melempar", () => {
    expect(projectAccent(PROJECT_ACCENT_SLOT_COUNT).slot).toBe(0)
    expect(projectAccent(-1).slot).toBe(PROJECT_ACCENT_SLOT_COUNT - 1)
    expect(projectAccent(Number.NaN).slot).toBe(0)
  })
})

describe("project-accent: skema penyimpanan berversi", () => {
  test("roundtrip serialisasi", () => {
    const slots = { "d:/a": 3, "d:/b": 70 }
    expect(parseProjectAccents(JSON.parse(serializeProjectAccents(slots)))).toEqual(slots)
  })

  test("bentuk lama (Record path → slot) tetap terbaca", () => {
    expect(parseProjectAccents({ "d:/a": 12 })).toEqual({ "d:/a": 12 })
  })

  test("data asing/rusak menjadi kosong, bukan melempar", () => {
    for (const raw of [null, undefined, "x", 42, [], { v: 1 }, { slots: "x" }, { slots: [1, 2] }]) {
      expect(parseProjectAccents(raw)).toEqual({})
    }
  })

  test("entri rusak dilewati tanpa membuang entri valid", () => {
    expect(parseProjectAccents({ v: 1, slots: { "d:/a": "x", "d:/b": 5, "": 7 } })).toEqual({
      "d:/b": 5,
    })
  })
})
