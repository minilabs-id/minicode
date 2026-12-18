// Draft form provider "kotor" → konfirmasi inline sebelum dibuang.

import { describe, expect, test } from "bun:test"
import { isProviderDraftDirty } from "../src/mainview/format.ts"

describe("isProviderDraftDirty", () => {
  test("baseline kosong + draft kosong → tidak kotor (tutup biasa)", () => {
    expect(isProviderDraftDirty({ baseUrl: "", apiKey: "" }, { baseUrl: "", apiKey: "" })).toBe(false)
  })

  test("pengguna mengetik Base URL atau API key → kotor", () => {
    expect(
      isProviderDraftDirty({ baseUrl: "", apiKey: "" }, { baseUrl: "https://api.example.com/v1", apiKey: "" }),
    ).toBe(true)
    expect(isProviderDraftDirty({ baseUrl: "", apiKey: "" }, { baseUrl: "", apiKey: "sk-xxx" })).toBe(true)
  })

  test("edit provider: baseUrl diubah atau key baru diketik → kotor; tak diubah → bersih", () => {
    const baseline = { baseUrl: "https://api.example.com/v1", apiKey: "" }
    expect(isProviderDraftDirty(baseline, { baseUrl: baseline.baseUrl, apiKey: "" })).toBe(false)
    expect(isProviderDraftDirty(baseline, { baseUrl: "https://other.example.com", apiKey: "" })).toBe(true)
    expect(isProviderDraftDirty(baseline, { baseUrl: baseline.baseUrl, apiKey: "sk-new" })).toBe(true)
  })
})
