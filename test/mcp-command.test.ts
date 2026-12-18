// Test perakitan baris `/mcp` (cli/mcp-command.ts): penggabungan server yang
// dikonfigurasi dengan status koneksi proses ini, tanpa I/O.
import { afterEach, describe, expect, test } from "bun:test"
import { formatMcpCommandLines } from "../cli/mcp-command.ts"
import type { McpServerStatus } from "../src/mcp/client.ts"
import { resetLocaleState, setSessionLocale } from "../src/ui/i18n/locale.ts"

afterEach(() => {
  resetLocaleState()
})

describe("formatMcpCommandLines", () => {
  test("tanpa server terkonfigurasi dan tanpa status → pesan kosong terlokalisasi", () => {
    setSessionLocale("en")
    expect(formatMcpCommandLines([], [])).toEqual([
      "No MCP servers configured (see `minicode config mcp list`).",
    ])
  })

  test("server terkonfigurasi tanpa catatan koneksi ditampilkan 'belum terhubung'", () => {
    setSessionLocale("en")
    const lines = formatMcpCommandLines(["alpha"], [])
    expect(lines[0]).toBe("MCP servers (1):")
    expect(lines[1]).toContain("[mcp] alpha not connected yet in this session")
  })

  test("status connected menampilkan kind, jumlah tool, extra, dan penanda reused", () => {
    setSessionLocale("en")
    const status: McpServerStatus[] = [
      { id: "alpha", state: "connected", tools: 3, kind: "stdio", extra: "12ms", at: 1 },
      { id: "beta", state: "connected", tools: 1, kind: "http", reused: true, at: 2 },
    ]
    const lines = formatMcpCommandLines(["alpha", "beta"], status)
    expect(lines).toHaveLength(3)
    expect(lines[1]).toContain("[mcp] alpha connected via stdio (3 tools, 12ms)")
    expect(lines[2]).toContain("[mcp] beta connected via http (1 tools)")
    expect(lines[2]).toContain("[reused]")
  })

  test("status failed memuat alasan + hint + baris hint kegagalan", () => {
    setSessionLocale("en")
    const status: McpServerStatus[] = [
      { id: "alpha", state: "failed", tools: 0, error: "spawn ENOENT", at: 1 },
    ]
    const lines = formatMcpCommandLines(["alpha"], status)
    expect(lines[1]).toContain("[mcp] alpha failed: spawn ENOENT")
    expect(lines[1]).toContain("minicode config mcp list")
    expect(lines.at(-1)).toContain("A failed server explains why its tools are missing")
  })

  test("status tanpa konfigurasi tetap ditampilkan (digabung), terurut", () => {
    setSessionLocale("en")
    const status: McpServerStatus[] = [
      { id: "zeta", state: "connected", tools: 2, kind: "stdio", at: 1 },
    ]
    const lines = formatMcpCommandLines([], status)
    expect(lines[0]).toBe("MCP servers (1):")
    expect(lines[1]).toContain("[mcp] zeta connected via stdio (2 tools)")
  })

  test("sekuens non-SGR / OSC / BEL pada id dan nama error dibuang (SGR warna tetap dibiarkan)", () => {
    setSessionLocale("en")
    const status: McpServerStatus[] = [
      {
        id: "bad\x1b[2J\x1b[Hid",
        state: "failed",
        tools: 0,
        error: "err\x1b]0;judul\x07 more\x07",
        at: 1,
      },
    ]
    const joined = formatMcpCommandLines([], status).join("\n")
    expect(joined).not.toContain("\x1b[2J")
    expect(joined).not.toContain("\x1b]")
    expect(joined).not.toContain("\x07")
    expect(joined).toContain("badid")
    expect(joined).toContain("err more")
  })

  test("locale id memakai teks Indonesia", () => {
    setSessionLocale("id")
    expect(formatMcpCommandLines([], [])[0]).toBe(
      "Belum ada server MCP yang dikonfigurasi (lihat `minicode config mcp list`).",
    )
  })
})
