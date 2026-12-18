// Keputusan patch DOM turn: struktur berubah → rebuild penuh; selain itu hanya
// blok yang HTML-nya berbeda yang diganti, supaya seleksi teks di blok lama
// tidak hancur tiap chunk streaming.

import { describe, expect, test } from "bun:test"

import { planTurnPatch } from "../src/mainview/turn-patch.ts"

describe("planTurnPatch", () => {
  test("first render (tanpa cache) → rebuild", () => {
    expect(planTurnPatch(undefined, ["a", "b"], 2)).toEqual({ mode: "rebuild" })
  })

  test("jumlah blok berubah → rebuild (struktur baru)", () => {
    expect(planTurnPatch(["a", "b"], ["a", "b", "c"], 2)).toEqual({ mode: "rebuild" })
    expect(planTurnPatch(["a", "b"], ["a"], 2)).toEqual({ mode: "rebuild" })
  })

  test("jumlah anak DOM tidak cocok → rebuild (jaring aman)", () => {
    expect(planTurnPatch(["a", "b"], ["a", "b"], 1)).toEqual({ mode: "rebuild" })
  })

  test("streaming: hanya blok terakhir yang berubah", () => {
    expect(planTurnPatch(["user", "teks lama"], ["user", "teks lama + baru"], 2)).toEqual({
      mode: "patch",
      indices: [1],
    })
  })

  test("tidak ada perubahan → patch kosong (tidak menyentuh DOM)", () => {
    expect(planTurnPatch(["a", "b"], ["a", "b"], 2)).toEqual({ mode: "patch", indices: [] })
  })

  test("perubahan di tengah (panel dibuka) hanya mengganti blok itu", () => {
    expect(planTurnPatch(["user", "cluster", "teks"], ["user", "cluster-buka", "teks"], 3)).toEqual({
      mode: "patch",
      indices: [1],
    })
  })
})
