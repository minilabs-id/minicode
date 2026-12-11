import { describe, expect, test } from "bun:test"
import { isHttpsReleaseBase, verifyUpdateTrust } from "../src/bun/update-trust.ts"

describe("Desktop update trust", () => {
  test("tanpa pin mempertahankan trust Electrobun", () => {
    expect(verifyUpdateTrust({ hash: "abc" }, "")).toEqual({ ok: true })
  })

  test("pin cocok (dengan prefix sha256:) diterima", () => {
    expect(
      verifyUpdateTrust({ hash: "SHA256:ABC123" }, "abc123"),
    ).toEqual({ ok: true })
  })

  test("hash berbeda atau kosong ditolak saat dipin", () => {
    expect(verifyUpdateTrust({ hash: "deadbeef" }, "abc123").ok).toBe(false)
    expect(verifyUpdateTrust({}, "abc123").ok).toBe(false)
  })

  test("base URL rilis wajib https", () => {
    expect(isHttpsReleaseBase("https://github.com/minilabs-id/minicode/releases/download/")).toBe(
      true,
    )
    expect(isHttpsReleaseBase("http://example.test/releases/")).toBe(false)
    expect(isHttpsReleaseBase("not a url")).toBe(false)
  })
})
