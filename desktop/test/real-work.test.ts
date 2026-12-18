import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { countRealWork, deriveBackgroundWorkItems } from "../src/mainview/format.ts"

const read = (rel: string): string =>
  readFileSync(resolve(import.meta.dir, "..", rel), "utf8")

describe("countRealWork (sumber kebenaran indikator kerja)", () => {
  test("kosong → nol semua", () => {
    const w = countRealWork({ curSid: "s0", currentRunning: false, hosted: [] })
    expect(w).toEqual({ current: 0, background: 0, backgroundSessions: 0, total: 0 })
  })

  test("turn sesi aktif dihitung sebagai current, bukan background", () => {
    const w = countRealWork({ curSid: "s0", currentRunning: true, hosted: [] })
    expect(w).toEqual({ current: 1, background: 0, backgroundSessions: 0, total: 1 })
  })

  test("sesi lain: RUNNING + bg job + scheduler dijumlahkan per sesi", () => {
    const w = countRealWork({
      curSid: "s0",
      currentRunning: false,
      hosted: [
        { sid: "a", hosted: true, runStatus: "RUNNING" },
        { sid: "b", hosted: true, runStatus: null, backgroundJobs: 3 },
        { sid: "c", hosted: true, runStatus: null, schedulerActive: true },
        { sid: "d", hosted: true, runStatus: "RUNNING", backgroundJobs: 2, schedulerActive: true },
        { sid: "e", hosted: false, runStatus: "RUNNING" },
      ],
    })
    // a=1, b=1 (bg job dihitung sekali walau 3), c=1, d=3, e diabaikan (non-hosted)
    expect(w.background).toBe(6)
    expect(w.total).toBe(6)
    // Chip footer memakai angka SESI (bukan unit kerja) agar "1 sesi" tidak terbaca 3.
    expect(w.backgroundSessions).toBe(4)
  })

  test("sesi current tidak dobel dihitung dari entri hosted-nya", () => {
    const w = countRealWork({
      curSid: "s0",
      currentRunning: true,
      hosted: [{ sid: "s0", hosted: true, runStatus: "RUNNING", backgroundJobs: 1 }],
    })
    expect(w.background).toBe(0)
    expect(w.total).toBe(1)
  })

  test("daemon hidup tanpa kerja → total 0 (indikator padam)", () => {
    const w = countRealWork({
      curSid: "s0",
      currentRunning: false,
      hosted: [
        { sid: "a", hosted: true, runStatus: null },
        { sid: "b", hosted: true, runStatus: "COMPLETED", backgroundJobs: 0, schedulerActive: false },
      ],
    })
    expect(w.total).toBe(0)
  })

  test("sesi berjalan di daemon lain/CLI (externalRunning) ikut dihitung, dedup vs hosted & current", () => {
    const w = countRealWork({
      curSid: "s0",
      currentRunning: false,
      hosted: [{ sid: "a", hosted: true, runStatus: "RUNNING" }],
      externalRunning: ["a", "x", "y", "y", "s0", ""],
    })
    // a sudah dihitung dari hosted; x & y masing-masing 1; s0 (current) dilewati; duplikat dilewati.
    expect(w.background).toBe(3)
    expect(w.total).toBe(3)
    expect(w.backgroundSessions).toBe(3)
  })

  test("hosted idle tidak menelan sesi yang running di CLI (audit H4)", () => {
    const w = countRealWork({
      curSid: "s0",
      currentRunning: false,
      hosted: [{ sid: "a", hosted: true, runStatus: "COMPLETED" }],
      externalRunning: ["a"],
    })
    expect(w.background).toBe(1)
    expect(w.total).toBe(1)
  })
})

describe("deriveBackgroundWorkItems (popover chip footer)", () => {
  test("hosted: jenis kerja turn/job/scheduler; sesi aktif & idle dilewati", () => {
    const items = deriveBackgroundWorkItems({
      curSid: "cur",
      currentCwd: "/p1",
      lang: "id",
      hosted: [
        { sid: "a", cwd: "/p1", runStatus: "RUNNING", backgroundJobs: 2, schedulerActive: true },
        { sid: "cur", cwd: "/p1", runStatus: "RUNNING" },
        { sid: "idle", cwd: "/p1", runStatus: "COMPLETED" },
      ],
      stored: [],
    })
    expect(items.map((i) => i.sid)).toEqual(["a"])
    expect(items[0]!.kinds).toEqual(["turn", "job", "scheduler"])
    // Run di proyek yang sama tidak perlu label proyek.
    expect(items[0]!.projectLabel).toBe("")
  })

  test("sesi daemon lain/CLI via activeOwner: dedup hosted + label proyek lain", () => {
    const items = deriveBackgroundWorkItems({
      curSid: "cur",
      currentCwd: "/p1",
      lang: "id",
      hosted: [{ sid: "h", cwd: "/p1", runStatus: "RUNNING" }],
      stored: [
        { sid: "h", cwd: "/p1", title: "Refactor auth", activeOwner: { alive: true, running: true, source: "daemon" } },
        { sid: "x", cwd: "/p2", title: "X", activeOwner: { alive: true, running: true, source: "cli" } },
        { sid: "dead", cwd: "/p2", title: "D", activeOwner: { alive: false, running: false, source: "cli" } },
      ],
    })
    expect(items.map((i) => i.sid)).toEqual(["h", "x"])
    expect(items.find((i) => i.sid === "h")!.title).toBe("Refactor auth")
    expect(items.find((i) => i.sid === "x")!.cliOwned).toBe(true)
    expect(items.find((i) => i.sid === "x")!.projectLabel).toBe("P2")
  })
})

describe("indikator kerja berbasis kerja nyata (pola integrasi)", () => {
  test("dot berdenyut DIHAPUS (footer & Live); Settings tetap pakai daemonStatusText(kerja)", () => {
    const html = read("src/mainview/index.html")
    expect(html).not.toContain('id="f-work-dot"')
    const css = read("src/mainview/styles.css")
    expect(css).not.toContain(".f-work-dot")
    expect(css).not.toContain("f-work-dot-pulse")
    const ts = read("src/mainview/index.ts")
    expect(ts).not.toContain("f-work-dot")
    expect(ts).toContain("function currentRealWork()")
    expect(ts).toContain("daemonStatusText(currentRealWork())")
    expect(ts).toContain("Siap · hemat")
  })

  test("chip footer sinkron dengan Live; klik chip menjangkau bg-job-only; poll idle tetap jalan", () => {
    const ts = read("src/mainview/index.ts")
    expect(ts).toContain("externalRunning,")
    expect(ts).toContain(
      's.activeOwner?.alive && s.activeOwner.source === "cli" && s.activeOwner.running',
    )
    expect(ts).toContain("BG_POLL_IDLE_MS = 12_000")
    expect(ts).toContain("bgSessionPollMs === ms")
    // Popover chip: satu sumber turunan untuk angka chip, popover, dan Live.
    expect(ts).toContain("deriveBackgroundWorkItems({")
    // Satu run = buka langsung; banyak run = menu daftar di anchor chip.
    expect(ts).toContain("if (items.length === 1)")
    expect(ts).toContain("openContextMenu(")
    // Ikon chip statis (tanpa animasi berulang) + aria-label kontekstual.
    expect(ts).not.toContain('biIcon("arrow-repeat", "spin")')
    expect(ts).toContain("buka sesi latar")
    // Timestamp hosted-only memakai cap render bersama, bukan Date.now() per baris.
    expect(ts).toContain("const renderNow = Date.now()")
    expect(ts).toContain("(h.sid === curSid ? lastTurnStartedAt : 0) || renderNow")
    // Live memakai keyed-diff: node baris tidak dibuang, jadi scroll & fokus tidak perlu
    // dipulihkan manual (dulu `prevScroll`/`focusedSid` disimpan karena innerHTML rebuild).
    expect(ts).toContain("liveRowEls")
    expect(ts).not.toContain("const prevScroll = elSidebarLiveList.scrollTop")
  })

  test("daemon desktop stay alive (tanpa auto-exit idle-koneksi)", () => {
    const mgr = read("src/bun/daemon-manager.ts")
    expect(mgr).toContain("idleTimeoutMs: 0")
    expect(mgr).not.toContain("idleTimeoutMs: DEFAULT_AUTO_DAEMON_IDLE_MS")
    // Launcher harus mengirim flag 0 eksplisit — di-skip = daemon kembali ke default 30 mnt.
    const launcher = read("../src/daemon/launcher.ts")
    expect(launcher).toContain('"--idle-timeout-ms",\n      String(idleTimeoutMs),')
    expect(launcher).not.toContain("idleTimeoutMs > 0 ? [\"--idle-timeout-ms\"")
  })

  test("daemon punya watchdog rilis berbasis kerja + guard approval/ask", () => {
    const daemon = read("../cli/commands/daemon.ts")
    expect(daemon).toContain("refreshWorkRelease")
    expect(daemon).toContain("hasRealWork")
    expect(daemon).toContain("MINICODE_DAEMON_WORK_IDLE_MS")
    expect(read("../src/daemon/approvals.ts")).toContain("get pendingCount()")
    expect(read("../src/daemon/ask.ts")).toContain("get pendingCount()")
  })

  test("model.set ditolak saat turn berjalan (ganti model tidak membunuh turn)", () => {
    const interactive = read("../cli/commands/daemon-interactive.ts")
    expect(interactive).toContain("tidak dapat ganti model saat turn berjalan")
    expect(interactive).toContain("dctx.isRunning(current.sessionId) || current.runState().status === \"RUNNING\"")
  })
})