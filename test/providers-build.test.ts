// Test lapisan provider: build (hybrid anthropic/openai-compat) dan jalur error router.
//
// Ini area yang paling sering diam-diam salah: id provider yang hilang membuat
// router memetakan semua provider ke satu kunci generik, dan provider tanpa
// kredensial bisa terkirim dengan header Authorization kosong.

import { describe, expect, test } from "bun:test"
import { buildProviderList, buildProviderListAsync } from "../src/providers/build.ts"

const cfg = (providers: unknown[]) => ({ providers }) as never

describe("buildProviderList", () => {
  test("id provider diteruskan — router tidak boleh melihat id generik", () => {
    const list = buildProviderList(
      cfg([
        { id: "satu", baseUrl: "https://a/v1", apiKey: "k1", models: ["m1"] },
        { id: "dua", baseUrl: "https://b/v1", apiKey: "k2", models: ["m2"] },
      ]),
    )
    expect(list.map((p) => p.id)).toEqual(["satu", "dua"])
    // Regresi: tanpa id eksplisit keduanya jadi "openai-compat" dan provider
    // terakhir menimpa yang pertama di map byId milik router.
    expect(new Set(list.map((p) => p.id)).size).toBe(2)
  })

  test("providerHint anthropic memilih provider Anthropic", () => {
    const list = buildProviderList(
      cfg([
        {
          id: "anth",
          baseUrl: "https://api.anthropic.com",
          apiKey: "k",
          models: ["claude-sonnet-4"],
          providerHint: "anthropic",
        },
      ]),
    )
    expect(list.length).toBe(1)
    expect(list[0]!.id).toBe("anth")
  })

  test("baseUrl memuat 'anthropic' juga memilih jalur Anthropic", () => {
    const list = buildProviderList(
      cfg([
        {
          id: "x",
          baseUrl: "https://gateway.example.com/anthropic/v1",
          apiKey: "k",
          models: ["claude-opus-4"],
        },
      ]),
    )
    expect(list[0]!.id).toBe("x")
  })

  test("model pertama jadi default", () => {
    const list = buildProviderList(
      cfg([{ id: "p", baseUrl: "https://a/v1", apiKey: "k", models: ["utama", "kedua"] }]),
    )
    expect(list[0]!.models).toContain("utama")
  })

  test("config kosong menghasilkan daftar kosong, bukan melempar", () => {
    expect(buildProviderList(cfg([]))).toEqual([])
  })

  test("provider tanpa model tetap dibangun (detect bisa mengisi nanti)", () => {
    const list = buildProviderList(
      cfg([{ id: "p", baseUrl: "https://a/v1", apiKey: "k", models: [] }]),
    )
    expect(list.length).toBe(1)
  })
})

describe("buildProviderListAsync: kunci wajib", () => {
  test("provider berkunci literal diteruskan apa adanya", async () => {
    const list = await buildProviderListAsync(
      cfg([{ id: "p", baseUrl: "https://a/v1", apiKey: "sk-literal", models: ["m"] }]),
    )
    expect(list.map((p) => p.id)).toEqual(["p"])
  })

  // Entri tanpa kunci (termasuk sisa config lama ber-`auth: "oauth"`) harus
  // DIBUANG: mengirim header Authorization kosong menghasilkan 401 yang
  // membingungkan alih-alih pesan jelas "API key belum diisi".
  test("provider tanpa kunci dibuang dari daftar", async () => {
    const list = await buildProviderListAsync(
      cfg([
        { id: "tanpa-kunci", baseUrl: "https://a/v1", apiKey: "", models: ["m"] },
        { id: "biasa", baseUrl: "https://b/v1", apiKey: "k", models: ["m"] },
      ]),
    )
    expect(list.map((p) => p.id)).toEqual(["biasa"])
  })

  test("semua provider tanpa kunci → daftar kosong, bukan melempar", async () => {
    const list = await buildProviderListAsync(
      cfg([{ id: "p", baseUrl: "https://a/v1", apiKey: "", models: ["m"] }]),
    )
    expect(list).toEqual([])
  })
})
