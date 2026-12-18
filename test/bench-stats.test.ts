import { describe, expect, test } from "bun:test"
import { median, medianOf } from "../bench/stats.ts"

describe("bench/stats: median benar untuk n genap & ganjil", () => {
  test("n=1 mengembalikan nilai itu", () => {
    expect(median([7])).toBe(7)
  })

  test("n=2 = rata-rata dua nilai (bukan elemen atas)", () => {
    // Inilah bug lama: sort()[floor(2/2)] = elemen ke-1 = 20.
    expect(median([10, 20])).toBe(15)
  })

  test("n=3 = nilai tengah", () => {
    expect(median([30, 10, 20])).toBe(20)
  })

  test("n=4 = rata-rata dua tengah", () => {
    expect(median([4, 1, 3, 2])).toBe(2.5)
  })

  test("tidak memodifikasi input", () => {
    const input = [3, 1, 2]
    median(input)
    expect(input).toEqual([3, 1, 2])
  })

  test("kosong = 0 (bukan NaN yang menyusup ke artifact)", () => {
    expect(median([])).toBe(0)
    expect(medianOf([], "medianTokens")).toBe(0)
  })

  test("medianOf mengabaikan nilai non-angka dan memakai fallback", () => {
    const rows = [{ medianTokens: 10 }, { medianTokens: "x" }, { medianTokens: 30 }]
    expect(medianOf(rows, "medianTokens")).toBe(20)
    expect(medianOf([{ medianTokens: null }], "medianTokens", -1)).toBe(-1)
  })
})
