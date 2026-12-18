import { describe, expect, test } from "bun:test"
import {
  resolveMcpServersView,
  resolveStatusHealth,
  STATUS_TASK_LIMIT,
  statusTaskTitle,
  taskStatusLabel,
} from "../src/mainview/status-health.ts"
import type {
  DesktopDaemonInfo,
  DesktopLiveSummary,
  DesktopReadOnlyWatchDto,
} from "../src/shared/rpc.ts"

const daemon = (over: Partial<DesktopDaemonInfo> = {}): DesktopDaemonInfo => ({
  alive: true,
  cwd: "D:/kerja",
  port: 4000,
  incarnation: "inc-1",
  pid: 1234,
  connected: true,
  ...over,
})

const live = (over: Partial<DesktopLiveSummary> = {}): DesktopLiveSummary =>
  ({
    sid: "s1",
    cwd: "D:/kerja",
    workMode: "DISCUSS",
    permissionMode: "auto",
    model: "prov::m",
    contextTokens: 10,
    contextWindow: 100,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    runState: { runId: null, status: null },
    toolsCount: 3,
    openApprovals: [],
    openAsks: [],
    startupNotices: [],
    ...over,
  }) as DesktopLiveSummary

function health(over: {
  daemon?: DesktopDaemonInfo | null
  live?: DesktopLiveSummary | null
  watch?: DesktopReadOnlyWatchDto | null
  kernelPartial?: boolean
  approvals?: number
  asks?: number
  lastError?: { message: string; hint?: string } | null
  now?: number
}) {
  return resolveStatusHealth({
    daemon: over.daemon === undefined ? daemon() : over.daemon,
    live: over.live === undefined ? live() : over.live,
    readOnlyWatch: over.watch ?? null,
    kernelPartial: over.kernelPartial ?? false,
    pendingApprovals: over.approvals ?? 0,
    pendingAsks: over.asks ?? 0,
    lastError: over.lastError ?? null,
    lang: "id",
    now: over.now ?? 1_000_000,
  })
}

describe("kartu Kesehatan Status: keadaan dibedakan, bukan disamarkan", () => {
  test("daemon mati / terputus / terhubung punya kalimat dan level berbeda", () => {
    expect(health({ daemon: null }).daemon).toMatchObject({ value: "tidak diketahui", level: "warn" })

    const stopped = health({ daemon: daemon({ alive: false, connected: false, reason: "port bentrok" }) })
    expect(stopped.daemon.level).toBe("err")
    expect(stopped.daemon.value).toContain("mati")
    expect(stopped.daemon.value).toContain("port bentrok")

    const cut = health({ daemon: daemon({ connected: false, reconnectExhausted: true }) })
    expect(cut.daemon.level).toBe("err")
    expect(cut.daemon.value).toContain("terputus")
    expect(cut.daemon.value).toContain("reconnect menyerah")

    const ok = health({})
    expect(ok.daemon.level).toBe("ok")
    expect(ok.daemon.value).toContain("terhubung")
    expect(ok.daemon.value).toContain("pid 1234")
    expect(ok.daemon.value).toContain("port 4000")
  })

  test("mode pantau menyebut siapa yang memegang sesi", () => {
    expect(health({}).watch.value).toBe("—")
    expect(health({ watch: { mode: "cli-active", pid: 99 } }).watch.value).toContain("CLI memegang sesi")
    expect(health({ watch: { mode: "cli-active", pid: 99 } }).watch.value).toContain("pid 99")
    const busy = health({ watch: { mode: "daemon-busy", busySid: "abcdef123456" } })
    expect(busy.watch.value).toContain("Daemon sibuk sesi lain")
    expect(busy.watch.value).toContain("abcdef12")
    expect(busy.watch.level).toBe("warn")
  })

  test("kernel belum mount tidak dilaporkan sebagai keadaan sehat", () => {
    const partial = health({ kernelPartial: true })
    expect(partial.kernel.level).toBe("warn")
    expect(partial.kernel.value).toContain("belum termuat")
    expect(health({}).kernel.level).toBe("ok")
  })

  test("turn berjalan membawa durasi dari startedAt, status akhir memakai bahasa UI", () => {
    const running = health({
      live: live({ runState: { runId: "r1", status: "RUNNING", startedAt: 1_000_000 - 65_000 } }),
      now: 1_000_000,
    })
    expect(running.turn.value).toContain("berjalan")
    expect(running.turn.value).toContain("1m 05s")

    expect(health({}).turn.value).toBe("menganggur")
    expect(health({ live: live({ runState: { runId: "r", status: "FAILED" } }) }).turn.level).toBe("err")
    expect(health({ live: live({ runState: { runId: "r", status: "INTERRUPTED" } }) }).turn.value).toBe(
      "dihentikan",
    )
  })

  test("dialog tertunda dihitung per jenis, dan kesalahan terakhir tidak disembunyikan", () => {
    expect(health({}).queue.value).toBe("—")
    const q = health({ approvals: 2, asks: 1 })
    expect(q.queue.value).toBe("2 izin · 1 pertanyaan")
    expect(q.queue.level).toBe("warn")

    const err = health({ lastError: { message: "RPC gagal", hint: "coba lagi" } })
    expect(err.lastError.value).toBe("RPC gagal — coba lagi")
    expect(health({}).lastError.value).toBe("—")
  })

  test("en locale memakai istilah Inggris, bukan campuran", () => {
    const en = resolveStatusHealth({
      daemon: daemon({ alive: false, connected: false }),
      live: live({ runState: { runId: "r", status: "COMPLETED" } }),
      readOnlyWatch: { mode: "cli-active", pid: 7 },
      kernelPartial: true,
      pendingApprovals: 1,
      pendingAsks: 0,
      lastError: null,
      lang: "en",
      now: 1_000,
    })
    expect(en.daemon.value.startsWith("stopped")).toBe(true)
    expect(en.watch.value).toContain("CLI holds this session")
    expect(en.kernel.value).toContain("not loaded")
    expect(en.turn.value).toBe("completed")
    expect(en.queue.value).toBe("1 approval")
  })
})

describe("kartu Tugas Status: label UI dan batas tampil", () => {
  test("status mentah kernel dipetakan ke bahasa UI", () => {
    expect(taskStatusLabel("in_progress", "id")).toBe("dikerjakan")
    expect(taskStatusLabel("pending", "id")).toBe("menunggu")
    expect(taskStatusLabel("completed", "id")).toBe("selesai")
    expect(taskStatusLabel("blocked", "id")).toBe("terblokir")
    expect(taskStatusLabel("in_progress", "en")).toBe("in progress")
    expect(taskStatusLabel("weird-state", "id")).toBe("weird-state")
    expect(taskStatusLabel("  ", "id")).toBe("tidak diketahui")
  })

  test("judul jujur saat daftar dipotong", () => {
    expect(statusTaskTitle(3, 3, "id")).toBe("Tugas (3)")
    expect(statusTaskTitle(29, STATUS_TASK_LIMIT, "id")).toBe("Tugas (10 dari 29)")
    expect(statusTaskTitle(29, STATUS_TASK_LIMIT, "en")).toBe("Tasks (10 of 29)")
  })

  test("batas tampil adalah 10 baris", () => {
    expect(STATUS_TASK_LIMIT).toBe(10)
  })
})

describe("kartu Alat & server: status koneksi MCP", () => {
  const configured = [
    { id: "alpha", command: "npx alpha" },
    { id: "beta", command: "https://beta.example/mcp" },
  ]

  test("server terkonfigurasi tanpa catatan koneksi = belum terhubung (warn)", () => {
    const rows = resolveMcpServersView({ configured, statuses: [], lang: "id" })
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ id: "alpha", value: "belum terhubung", level: "warn" })
  })

  test("connected menampilkan kind, jumlah tool, extra, dan penanda reused", () => {
    const rows = resolveMcpServersView({
      configured,
      statuses: [
        { id: "alpha", state: "connected", tools: 3, kind: "stdio", extra: "12ms" },
        { id: "beta", state: "connected", tools: 1, kind: "http", reused: true },
      ],
      lang: "en",
    })
    expect(rows[0]).toMatchObject({
      id: "alpha",
      value: "connected · stdio · 3 tools · 12ms",
      level: "ok",
    })
    expect(rows[1]).toMatchObject({
      id: "beta",
      value: "connected · http · 1 tool · reused",
      level: "ok",
    })
  })

  test("failed memuat alasan galat (err), dengan fallback kesalahan tak diketahui", () => {
    const rows = resolveMcpServersView({
      configured: [configured[0]!],
      statuses: [{ id: "alpha", state: "failed", tools: 0, error: "spawn ENOENT" }],
      lang: "id",
    })
    expect(rows[0]).toMatchObject({ value: "gagal: spawn ENOENT", level: "err" })

    const unknown = resolveMcpServersView({
      configured: [configured[0]!],
      statuses: [{ id: "alpha", state: "failed", tools: 0 }],
      lang: "en",
    })
    expect(unknown[0]).toMatchObject({ value: "failed: unknown error", level: "err" })
  })

  test("status tanpa entri konfigurasi tetap ditampilkan (digabung)", () => {
    const rows = resolveMcpServersView({
      configured: [configured[0]!],
      statuses: [{ id: "gamma", state: "connected", tools: 2, kind: "stdio" }],
      lang: "en",
    })
    expect(rows.map((r) => r.id)).toEqual(["alpha", "gamma"])
    expect(rows[1]).toMatchObject({ value: "connected · stdio · 2 tools", level: "ok" })
  })
})
