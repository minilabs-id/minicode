// Riwayat 5 model terakhir dipakai (tab Models Pengaturan Desktop).

import { describe, expect, test } from "bun:test"
import {
  MAX_RECENT_MODELS,
  parseRecentModels,
  pushRecentModel,
} from "../src/mainview/format.ts"

describe("pushRecentModel", () => {
  test("model baru masuk teratas; duplikat dipindah ke atas, bukan digandakan", () => {
    expect(pushRecentModel(["p::a", "p::b"], "p::c")).toEqual(["p::c", "p::a", "p::b"])
    expect(pushRecentModel(["p::a", "p::b"], "p::b")).toEqual(["p::b", "p::a"])
  })

  test("dibatasi 5 entri teratas", () => {
    const five = Array.from({ length: MAX_RECENT_MODELS }, (_, i) => `p::m${i}`)
    const next = pushRecentModel(five, "p::baru")
    expect(next).toHaveLength(MAX_RECENT_MODELS)
    expect(next[0]).toBe("p::baru")
    expect(next).not.toContain("p::m4")
  })

  test("model kosong tidak menambah entri", () => {
    expect(pushRecentModel(["p::a"], "   ")).toEqual(["p::a"])
  })
})

describe("parseRecentModels", () => {
  test("JSON valid di-dedupe, di-trim, dan dibatasi 5", () => {
    expect(parseRecentModels(JSON.stringify([" a ", "a", "b", "", 3, "c", "d", "e", "f"]))).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ])
  })

  test("null / JSON rusak / bukan array → []", () => {
    expect(parseRecentModels(null)).toEqual([])
    expect(parseRecentModels("{rusak")).toEqual([])
    expect(parseRecentModels(JSON.stringify({ a: 1 }))).toEqual([])
  })
})
