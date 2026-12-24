// Ringkasan approval manusiawi: tier broker `[TIER] body` diringkas per tool,
// tanpa menambah data baru (body sudah di-scrub policy).

import { describe, expect, test } from "bun:test"
import { describeApproval } from "../src/mainview/format.ts"

describe("describeApproval", () => {
  test("web_fetch menonjolkan host dan URL GET", () => {
    const d = describeApproval(
      "web_fetch",
      '[PURE_READ] {"url":"https://docs.example.com/guide?x=1"}',
      "id",
    )
    expect(d.title).toBe("Izinkan akses web ke docs.example.com?")
    expect(d.subject).toBe("web_fetch · GET https://docs.example.com/guide?x=1")
    expect(d.tier).toBe("PURE_READ")
    expect(d.detail).toContain("docs.example.com")
  })

  test("web_fetch tanpa URL valid tetap aman", () => {
    const d = describeApproval("web_fetch", '[PURE_READ] {"url":"bukan url"}', "en")
    expect(d.title).toBe("Allow web access to bukan url?")
    expect(d.subject).toContain("web_fetch")
  })

  test("web_search menampilkan query ringkas", () => {
    const d = describeApproval(
      "web_search",
      '[PURE_READ] {"query":"cara mitigasi risiko migrasi database"}',
      "id",
    )
    expect(d.title).toBe("Izinkan pencarian web?")
    expect(d.subject).toContain("cara mitigasi risiko migrasi database")
  })

  test("bash menampilkan perintah tanpa prefix $", () => {
    const d = describeApproval("bash", "[LOCAL_ENV_MUTATION] $ npm test", "id")
    expect(d.title).toBe("Jalankan perintah ini?")
    expect(d.subject).toBe("bash · npm test")
    expect(d.detail).toBe("$ npm test")
  })

  test("bash multiline mempertahankan semua baris di detail", () => {
    const d = describeApproval("bash", "[LOCAL_ENV_MUTATION] $ printf ok\ncat /etc/hostname", "id")
    expect(d.subject).toBe("bash · printf ok")
    expect(d.detail).toBe("$ printf ok\ncat /etc/hostname")
  })

  test("edit mempertahankan path lengkap dan diff di detail", () => {
    const d = describeApproval(
      "edit",
      '[WORKSPACE_MUTATION] {"path":"/home/demo/outside/example.ts","oldText":"old line","newText":"new line"}',
      "id",
    )
    expect(d.title).toBe("Terapkan perubahan ke example.ts?")
    expect(d.detail).toContain("/home/demo/outside/example.ts")
    expect(d.detail).toContain("old line")
    expect(d.detail).toContain("new line")
  })

  test("edit menampilkan basename berkas", () => {
    const d = describeApproval(
      "edit",
      '[WORKSPACE_MUTATION] {"path":"D:\\\\Github\\\\minicode\\\\src\\\\app.ts"}',
      "id",
    )
    expect(d.title).toBe("Terapkan perubahan ke app.ts?")
    expect(d.tier).toBe("WORKSPACE_MUTATION")
  })

  test("fallback tool lain tetap menyebut tool dan ringkasan", () => {
    const d = describeApproval("mcp__custom", "[EXTERNAL_IRREVERSIBLE] kirim pesan", "en")
    expect(d.title).toBe("Allow mcp__custom?")
    expect(d.subject).toBe("mcp__custom · kirim pesan")
  })

  test("ringkasan kosong tidak menghasilkan judul aneh", () => {
    const d = describeApproval("read_file", "", "id")
    expect(d.title).toBe("Izinkan read_file?")
    expect(d.subject).toBe("read_file")
    expect(d.detail).toBe("")
  })
})
