import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { probeDaemon } from "../../src/daemon/client.ts"
import { DaemonHost } from "../../src/daemon/host.ts"
import { readConsumerOffset } from "../../src/daemon/store.ts"
import { startFakeProvider } from "../../test/helpers/fake-provider.ts"
import {
  appendSharedPromptHistory,
  DaemonManager,
  discardStagedClipboardImage,
  formatWindowTitle,
  loadLastReportedUpdateTxId,
  loadRecentDesktopWorkspaces,
  loadSharedPromptHistory,
  loadWindowFrame,
  readWorkspaceSessionsSnapshotReadOnly,
  recordRecentDesktopCwd,
  removeRecentDesktopCwd,
  resolveDaemonCommand,
  resolveDefaultDesktopCwd,
  sanitizeWindowFrame,
  saveLastReportedUpdateTxId,
  saveWindowFrame,
  stageClipboardImage,
  stagePromptAttachments,
} from "../src/bun/daemon-manager.ts"
import {
  isPathInsideWindowsDir,
  listExternalProcessesInAppDir,
  readPendingDesktopUpdateFailure,
  resolveWindowsAppInstallRoot,
  stopAppInstallLockProcesses,
} from "../src/bun/win-update-locks.ts"

setDefaultTimeout(35_000)

const dirs: string[] = []
const envBackup = new Map<string, string | undefined>()

const ISOLATED_CLEAR_KEYS = [
  "OPENAI_API_KEY",
  "AGENT_API_KEY",
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GROQ_API_KEY",
  "TOKENHARBOR_API_KEY",
  "TH_API_KEY",
  "MINICODE_PROVIDER",
  "MINICODE_MODEL",
  "MINICODE_API_KEY",
  "MINICODE_BASE_URL",
  "MINICODE_ALLOW_LOCAL_CONFIG",
] as const

function makeEnv(): { dir: string; home: string } {
  const dir = mkdtempSync(join(tmpdir(), "mc-desktop-dm-"))
  const home = join(dir, "home")
  mkdirSync(join(home, ".minicode"), { recursive: true })
  dirs.push(dir)
  for (const key of ["HOME", "USERPROFILE", "MINICODE_HOME"]) {
    envBackup.set(key, process.env[key])
    process.env[key] = home
  }
  // Bersihkan env provider agar uji `noProvider` tetap hermetis di CI maupun saat berjalan pasca-suite penuh.
  for (const key of ISOLATED_CLEAR_KEYS) {
    if (!envBackup.has(key)) envBackup.set(key, process.env[key])
    delete process.env[key]
  }
  return { dir, home }
}

afterEach(() => {
  for (const [k, v] of envBackup) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  envBackup.clear()
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {}
  }
})

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > end) throw new Error("waitUntil timeout")
    await Bun.sleep(30)
  }
}

describe("DaemonManager — background daemon lifecycle", () => {
  test("auto-spawn daemon → stream turn → disconnect tetap hidup → reconnect → stop bersih", async () => {
    const { dir, home } = makeEnv()
    const provider = startFakeProvider([
      { kind: "text", text: "Balasan desktop dari background daemon!" },
    ])
    writeFileSync(
      join(home, ".minicode", "config.json"),
      JSON.stringify({
        providers: [{ id: "fake", baseUrl: provider.baseUrl, apiKey: "sk-test", models: ["m1"] }],
      }),
      "utf8",
    )

    const sinkEvents: Array<{ kind: string; payload: unknown }> = []
    const mgr1 = new DaemonManager(
      {
        daemonStatus: (info) => sinkEvents.push({ kind: "status", payload: info }),
        streamReset: (p) => sinkEvents.push({ kind: "reset", payload: p }),
        domainEvent: (p) => sinkEvents.push({ kind: "event", payload: p }),
        streamPhase: (p) => sinkEvents.push({ kind: "phase", payload: p }),
        liveDelta: (p) => sinkEvents.push({ kind: "delta", payload: p }),
        approvalRequested: (a) => sinkEvents.push({ kind: "approval", payload: a }),
        askRequested: (a) => sinkEvents.push({ kind: "ask", payload: a }),
      },
      dir,
    )

    try {
      const state = await mgr1.openWorkspaceAndSession({ cwd: dir })
      expect(state.daemon.alive).toBe(true)
      expect(state.daemon.connected).toBe(true)
      expect(state.live.sid).toBeTruthy()
      expect(state.meta?.cwd).toBeTruthy()
      expect(state.meta?.providers).toHaveLength(1)
      expect(state.sessions?.hosted.some((h) => h.sid === state.live.sid)).toBe(true)

      const sub = await mgr1.submitPrompt({ sid: state.live.sid, prompt: "tes" })
      expect(sub.ok).toBe(true)

      await waitUntil(() =>
        sinkEvents.some(
          (e) =>
            e.kind === "event" &&
            (e.payload as { event?: { type?: string } }).event?.type === "turn.completed",
        ),
      )

      const deltas = sinkEvents
        .filter((e) => e.kind === "delta")
        .map((e) => (e.payload as { textDelta?: string }).textDelta ?? "")
        .join("")
      expect(deltas).toContain("Balasan desktop")

      // Tutup jendela desktop (disconnect client) — daemon WAJIB tetap hidup di background & offset ack tersimpan!
      mgr1.disconnect()
      await waitUntil(() => readConsumerOffset("desktop", state.live.sid, dir) >= 0)
      const stillAlive = await probeDaemon(dir)
      expect(stillAlive.alive).toBe(true)

      // Reconnect dengan manager baru ke daemon yang sama.
      const replayed: unknown[] = []
      const mgr2 = new DaemonManager(
        {
          daemonStatus: () => {},
          streamReset: () => {},
          domainEvent: (p) => replayed.push(p),
          streamPhase: () => {},
          liveDelta: () => {},
          approvalRequested: () => {},
          askRequested: () => {},
        },
        dir,
      )
      const state2 = await mgr2.openWorkspaceAndSession({ cwd: dir })
      expect(state2.live.sid).toBe(state.live.sid)
      expect(state2.messages.length).toBeGreaterThanOrEqual(2)
      await waitUntil(() => replayed.length >= 2)

      // Stop eksplisit dari menu Settings mematikan daemon bersih.
      const stopped = await mgr2.stopBackgroundDaemon()
      expect(stopped.alive).toBe(false)
    } finally {
      try {
        await mgr1.stopBackgroundDaemon()
      } catch {}
      provider.close()
    }
  })

  test("resolveDefaultDesktopCwd tidak pernah terjebak di folder build/.../bin", () => {
    // Gunakan env home terisolasi agar tidak terbaca `lastCwd` dari penggunaan desktop asli di host.
    makeEnv()
    const repoRoot = resolve(import.meta.dir, "..", "..")
    const fakeBin = join(repoRoot, "desktop", "build", "dev-win-x64", "MiniCode-dev", "bin")
    expect(resolveDefaultDesktopCwd(fakeBin, undefined, undefined)).toBe(repoRoot)
    expect(resolveDefaultDesktopCwd(fakeBin, fakeBin, undefined)).toBe(repoRoot)
  })

  test("windowFrame & judul dinamis disanitasi dan disimpan aman", () => {
    makeEnv()
    const bad = sanitizeWindowFrame({ x: -32000, y: -32000, width: 100, height: 9999 })
    expect(bad).toEqual({ width: 360, height: 2160 })

    saveWindowFrame({ x: 120, y: 80, width: 1280, height: 820 })
    saveWindowFrame({ x: 0, y: 0, width: 1920, height: 1080, maximized: true })
    const loaded = loadWindowFrame()
    expect(loaded).toEqual({ x: 120, y: 80, width: 1280, height: 820, maximized: true })
    expect(formatWindowTitle("D:\\Github\\minicode")).toBe("Minicode")
  })

  test("recentWorkspaces tersimpan terdeduplikasi dan pemanggilan paralel tidak men-spawn daemon ganda", async () => {
    const { dir, home } = makeEnv()
    const repoA = join(dir, "repo-alpha")
    const repoB = join(dir, "repo-beta")
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })
    writeFileSync(
      join(home, ".minicode", "config.json"),
      JSON.stringify({
        providers: [{ id: "fake", baseUrl: "http://127.0.0.1:1/v1", apiKey: "sk-test", models: ["m1"] }],
      }),
      "utf8",
    )

    recordRecentDesktopCwd(repoA)
    recordRecentDesktopCwd(repoB)
    recordRecentDesktopCwd(repoA)
    expect(loadRecentDesktopWorkspaces().map((w) => w.name)).toEqual(["repo-alpha", "repo-beta"])
    expect(removeRecentDesktopCwd(repoB).map((w) => w.name)).toEqual(["repo-alpha"])

    const mgr = new DaemonManager(
      {
        daemonStatus: () => {},
        streamReset: () => {},
        domainEvent: () => {},
        streamPhase: () => {},
        liveDelta: () => {},
        approvalRequested: () => {},
        askRequested: () => {},
      },
      repoA,
    )
    try {
      const [opened, listed] = await Promise.all([
        mgr.openWorkspaceAndSession({ cwd: repoA }),
        mgr.listSessions(),
      ])
      expect(opened.live.sid).toBeTruthy()
      expect(opened.recentWorkspaces?.some((w) => w.name === "repo-alpha")).toBe(true)
      expect(Array.isArray(listed.stored)).toBe(true)
      const p1 = await probeDaemon(repoA)
      expect(p1.alive).toBe(true)

      const restarted = await mgr.daemonAction("restart")
      expect(restarted.ok).toBe(true)
      expect(restarted.daemon.alive).toBe(true)
      expect(restarted.daemon.incarnation).not.toBe(opened.daemon.incarnation)
    } finally {
      try {
        await mgr.stopBackgroundDaemon()
      } catch {}
    }
  })

  test("stagePromptAttachments menyalin semua jenis lampiran ke workspace dan bootstrap tanpa provider mengembalikan noProvider", async () => {
    const { dir, home } = makeEnv()
    writeFileSync(join(home, ".minicode", "config.json"), JSON.stringify({ providers: [] }), "utf8")

    const onePxPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    const staged = stageClipboardImage({ mimeType: "image/png", base64: onePxPngBase64, name: "clip" })
    expect(staged.ok).toBe(true)
    expect(staged.path).toBeTruthy()

    const wsInner = join(dir, "in-ws.png")
    writeFileSync(wsInner, Buffer.from(onePxPngBase64, "base64"))

    const moved = stagePromptAttachments(dir, "s-img", [staged.path!, wsInner])
    expect(moved.error).toBeUndefined()
    expect(moved.paths).toHaveLength(2)
    expect(resolve(moved.paths[0]!).startsWith(resolve(join(dir, ".minicode", "attachments", "s-img")))).toBe(true)
    expect(existsSync(moved.paths[0]!)).toBe(true)
    expect(existsSync(staged.path!)).toBe(false)
    expect(resolve(moved.paths[1]!)).toBe(resolve(wsInner))

    const missing = stagePromptAttachments(dir, "s-img", [join(dir, "not-found.png")])
    expect(missing.paths).toEqual([])
    expect(missing.error).toContain("Gagal menyiapkan lampiran berkas")

    const blockedRoot = join(dir, "blocked")
    writeFileSync(blockedRoot, "not-a-directory", "utf8")
    const blocked = stagePromptAttachments(blockedRoot, "s-img", [wsInner])
    expect(blocked.paths).toEqual([])
    expect(blocked.error).toContain("Gagal menyiapkan lampiran berkas")
    expect(blocked.error).not.toContain(wsInner)

    const wsText = join(home, "notes.txt")
    writeFileSync(wsText, "lampiran uji", "utf8")
    const movedText = stagePromptAttachments(dir, "s-files", [wsText])
    expect(movedText.error).toBeUndefined()
    expect(movedText.paths).toHaveLength(1)
    expect(movedText.paths[0]).toEndWith(".txt")
    expect(existsSync(movedText.paths[0]!)).toBe(true)

    // discardStagedClipboardImage hanya boleh menghapus berkas di folder temp desktop.
    expect(discardStagedClipboardImage(wsInner).ok).toBe(false)
    expect(existsSync(wsInner)).toBe(true)

    const mgr = new DaemonManager(
      {
        daemonStatus: () => {},
        streamReset: () => {},
        domainEvent: () => {},
        streamPhase: () => {},
        liveDelta: () => {},
        approvalRequested: () => {},
        askRequested: () => {},
      },
      dir,
    )
    try {
      const dto = await mgr.openWorkspaceAndSession({ cwd: dir })
      expect(dto.noProvider).toBe(true)
      expect(dto.live.sid).toBe("")
      expect(dto.daemon.connected).toBe(true)
    } finally {
      try {
        await mgr.stopBackgroundDaemon()
      } catch {}
    }
  })

  test("resolveDaemonCommand mendukung bundled minicode-core/cli/index.ts & resolveDefaultDesktopCwd menolak folder Resources/app", () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-desktop-core-"))
    dirs.push(dir)
    const entry = join(dir, "minicode-core", "cli", "index.ts")
    mkdirSync(join(dir, "minicode-core", "cli"), { recursive: true })
    writeFileSync(entry, "// stub\n", "utf8")

    const prevEntry = process.env.MINICODE_CLI_ENTRY
    try {
      process.env.MINICODE_CLI_ENTRY = entry
      const cmd = resolveDaemonCommand(dir)
      expect(cmd.argsPrefix).toEqual([entry])
    } finally {
      if (prevEntry === undefined) delete process.env.MINICODE_CLI_ENTRY
      else process.env.MINICODE_CLI_ENTRY = prevEntry
    }

    const appDir = join(dir, "MiniCode", "Resources", "app", "bun")
    mkdirSync(appDir, { recursive: true })
    expect(resolveDefaultDesktopCwd(appDir, undefined, "")).not.toBe(resolve(appDir))

    // Pada dev build (`desktop/build/dev-*`), resolveDaemonCommand wajib menghindari `build/dev-*/bin/bun.exe`
    // agar proses daemon latar tidak mengunci executable Windows (`error: AccessDenied` saat `electrobun dev`).
    const repoRoot = resolve(import.meta.dir, "..", "..")
    const fakeDevBin = join(
      repoRoot,
      "desktop",
      "build",
      "dev-win-x64",
      "MiniCode-dev",
      "bin",
      process.platform === "win32" ? "bun.exe" : "bun",
    )
    const fakeDevModDir = join(
      repoRoot,
      "desktop",
      "build",
      "dev-win-x64",
      "MiniCode-dev",
      "Resources",
      "app",
      "bun",
    )
    const prevPath = process.env.PATH
    process.env.PATH = `${dirname(fakeDevBin)}${delimiter}${prevPath ?? ""}`
    try {
      const devResolved = resolveDaemonCommand(repoRoot, {
        execPath: fakeDevBin,
        moduleDir: fakeDevModDir,
      })
      expect(devResolved.cmd).not.toContain("dev-win-x64")
      expect(devResolved.argsPrefix[0]).toBe(join(repoRoot, "cli", "index.ts"))
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  })

  test("post-turn.completed immediate session switch tidak gagal race & daemon warisan tanpa interactive otomatis di-upgrade", async () => {
    const { dir, home } = makeEnv()
    const provider = startFakeProvider([{ kind: "text", text: "Selesai instan!" }])
    writeFileSync(
      join(home, ".minicode", "config.json"),
      JSON.stringify({
        providers: [{ id: "fake", baseUrl: provider.baseUrl, apiKey: "sk-test", models: ["m1"] }],
      }),
      "utf8",
    )

    // 1. Jalankan daemon warisan tanpa handler `interactive` (simulasi v0.53.4) pada `dir`.
    let legacyShutdownRequested = false
    let legacyHost: DaemonHost | null = null
    legacyHost = await DaemonHost.start({
      cwd: dir,
      port: 0,
      feeds: { get: () => undefined, known: () => [] },
      actions: {
        listSessions: () => [],
        sessionStatus: () => null,
        interrupt: () => ({ ok: false, code: "RUN_TERMINAL", message: "none" }),
        cancel: () => ({ ok: false, code: "RUN_TERMINAL", message: "none" }),
        shutdown: (reason) => {
          legacyShutdownRequested = true
          setTimeout(() => void legacyHost?.shutdown(reason), 10)
        },
      },
      // Tanpa `interactive` => `welcome.interactive` tidak diset.
    })

    let turnDone = false
    const mgr = new DaemonManager(
      {
        daemonStatus: () => {},
        streamReset: () => {},
        domainEvent: (p) => {
          if ((p.event as { type?: string })?.type === "turn.completed") turnDone = true
        },
        streamPhase: () => {},
        liveDelta: () => {},
        approvalRequested: () => {},
        askRequested: () => {},
      },
      dir,
    )

    try {
      // Desktop harus mendeteksi daemon warisan tanpa interactive, mematikannya bersih, lalu spawn daemon kompatibel.
      const boot = await mgr.openWorkspaceAndSession({ cwd: dir })
      expect(legacyShutdownRequested).toBe(true)
      expect(boot.daemon.alive).toBe(true)
      expect(boot.daemon.connected).toBe(true)
      expect(boot.live.sid).toBeTruthy()

      // 2. Uji bebas race pasca `turn.completed`: langsung panggil `createNew` tanpa jeda sleep!
      const sub = await mgr.submitPrompt({ sid: boot.live.sid, prompt: "uji race" })
      expect(sub.ok).toBe(true)
      await waitUntil(() => turnDone)
      const created = await mgr.openWorkspaceAndSession({ cwd: dir, createNew: true })
      expect(created.live.sid).toBeTruthy()
      expect(created.live.sid).not.toBe(boot.live.sid)
    } finally {
      try {
        await mgr.stopBackgroundDaemon()
      } catch {}
      try {
        await legacyHost?.shutdown("cleanup")
      } catch {}
      provider.close()
    }
  })

  test("replayBatch membundel event replay, pool koneksi menjaga perpindahan lintas proyek, dan rapid switch latest-wins", async () => {
    const { dir, home } = makeEnv()
    const repoA = join(dir, "repo-a")
    const repoB = join(dir, "repo-b")
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })
    const provider = startFakeProvider([
      { kind: "text", text: "Halo dari repo A!" },
      { kind: "text", text: "Halo dari repo B!" },
    ])
    writeFileSync(
      join(home, ".minicode", "config.json"),
      JSON.stringify({
        providers: [{ id: "fake", baseUrl: provider.baseUrl, apiKey: "sk-test", models: ["gpt-4o-mini"] }],
      }),
      "utf8",
    )

    const replayBatches: Array<{ sid: string; count: number }> = []
    let singleEventsDuringReplay = 0
    let currentPhase: "replay" | "live" = "live"
    const completedSids = new Set<string>()
    const mgr = new DaemonManager(
      {
        daemonStatus: () => {},
        streamReset: (p) => {
          currentPhase = p.phase
        },
        domainEvent: (p) => {
          if (currentPhase === "replay") singleEventsDuringReplay++
          const ev = p.event as { type?: string }
          if (ev?.type === "turn.completed") completedSids.add(p.sid)
        },
        replayBatch: (p) => {
          replayBatches.push({ sid: p.sid, count: p.events.length })
        },
        streamPhase: (p) => {
          currentPhase = p.phase
        },
        liveDelta: () => {},
        approvalRequested: () => {},
        askRequested: () => {},
      },
      repoA,
    )

    try {
      const sA = await mgr.openWorkspaceAndSession({ cwd: repoA })
      const sidA = sA.live.sid
      expect(sidA).toBeTruthy()
      const subRes = await mgr.submitPrompt({ sid: sidA, prompt: "uji replay batch" })
      expect(subRes.ok).toBe(true)
      const deadline = Date.now() + 10_000
      while (!completedSids.has(sidA) && Date.now() < deadline) {
        await Bun.sleep(30)
      }
      expect(completedSids.has(sidA)).toBe(true)

      // Pindah ke repoB lalu kembali ke repoA: replay event harus masuk lewat replayBatch, bukan satu per satu.
      const sB = await mgr.openWorkspaceAndSession({ cwd: repoB })
      expect(sB.superseded).toBeUndefined()
      expect(sB.live.cwd.toLowerCase()).toContain("repo-b")

      replayBatches.length = 0
      singleEventsDuringReplay = 0
      const backA = await mgr.openWorkspaceAndSession({ cwd: repoA })
      expect(backA.superseded).toBeUndefined()
      expect(backA.live.sid).toBe(sidA)
      const replayWait = Date.now() + 5_000
      while (replayBatches.length === 0 && Date.now() < replayWait) {
        await Bun.sleep(25)
      }
      expect(replayBatches.some((b) => b.sid === sidA && b.count >= 2)).toBe(true)
      expect(singleEventsDuringReplay).toBe(0)

      // Rapid switch latest-wins: panggilan lebih dulu yang antre dilewati (`superseded: true`).
      const [first, second] = await Promise.all([
        mgr.openWorkspaceAndSession({ cwd: repoB }),
        mgr.openWorkspaceAndSession({ cwd: repoA, resumeId: sidA }),
      ])
      expect(first.superseded).toBe(true)
      expect(second.superseded).toBeUndefined()
      expect(second.live.sid).toBe(sidA)
    } finally {
      try {
        await mgr.openWorkspaceAndSession({ cwd: repoB })
        await mgr.stopBackgroundDaemon()
      } catch {}
      try {
        await mgr.openWorkspaceAndSession({ cwd: repoA })
        await mgr.stopBackgroundDaemon()
      } catch {}
      mgr.disconnect()
      provider.close()
    }
  })

  test("readWorkspaceSessionsSnapshotReadOnly tidak membuat .minicode pada folder kosong & shared prompt history sinkron", () => {
    const { dir } = makeEnv()
    const emptyProj = join(dir, "empty-proj")
    mkdirSync(emptyProj, { recursive: true })

    const snap = readWorkspaceSessionsSnapshotReadOnly(emptyProj)
    expect(snap.stored).toEqual([])
    expect(snap.hosted).toEqual([])
    expect(existsSync(join(emptyProj, ".minicode"))).toBe(false)

    appendSharedPromptHistory("prompt pertama dari desktop")
    appendSharedPromptHistory("prompt kedua\ndengan baris baru")
    appendSharedPromptHistory("prompt pertama dari desktop")
    const hist = loadSharedPromptHistory(10)
    expect(hist).toEqual(["prompt kedua\ndengan baris baru", "prompt pertama dari desktop"])
  })

  test("prepareForAppUpdate menghentikan daemon aktif dan helper win-update-locks mendeteksi AccessDenied/lock folder app", async () => {
    const appRoot = resolveWindowsAppInstallRoot({
      platform: "win32",
      execPath: "C:\\Users\\demo\\AppData\\Local\\id.minilabs.minicode\\stable\\app\\bin\\bun.exe",
      existsFn: (p) => p.replace(/\\/g, "/").endsWith("/stable/app/Resources"),
    })
    expect(appRoot?.replace(/\\/g, "/")).toBe(
      "C:/Users/demo/AppData/Local/id.minilabs.minicode/stable/app",
    )
    expect(
      isPathInsideWindowsDir(
        "c:\\users\\demo\\appdata\\local\\id.minilabs.minicode\\stable\\app\\bin\\bun.exe",
        "C:\\Users\\demo\\AppData\\Local\\id.minilabs.minicode\\stable\\app",
      ),
    ).toBe(true)
    expect(
      isPathInsideWindowsDir(
        "C:\\Users\\demo\\AppData\\Local\\id.minilabs.minicode\\stable\\app.previous\\bin\\bun.exe",
        "C:\\Users\\demo\\AppData\\Local\\id.minilabs.minicode\\stable\\app",
      ),
    ).toBe(false)

    // Simulasikan penghentian proses pengunci via killFn injeksi.
    let activeLocks = [
      { pid: 41001, imagePath: "C:\\app\\bin\\bun.exe" },
      { pid: 41002, imagePath: "C:\\app\\bin\\bun.exe" },
    ]
    const killed: number[] = []
    const lockStop = await stopAppInstallLockProcesses({
      appRoot: "C:\\app",
      waitMs: 500,
      listFn: async () => activeLocks,
      killFn: (pid) => {
        killed.push(pid)
        activeLocks = activeLocks.filter((p) => p.pid !== pid)
      },
      sleepFn: async () => {},
    })
    expect(killed).toEqual([41001, 41002])
    expect(lockStop).toEqual({ stoppedPids: [41001, 41002], remainingPids: [] })

    if (process.platform === "win32") {
      // Pastikan enumerasi FFI kernel32 tidak melempar dan selalu mengecualikan proses saat ini.
      const selfDirList = await listExternalProcessesInAppDir(dirname(process.execPath))
      expect(selfDirList.some((p) => p.pid === process.pid)).toBe(false)
    }

    const fakeFiles = new Map<string, string>([
      [
        "C:\\stable\\.electrobun-observed-update-result.json".replace(/\\/g, "/"),
        JSON.stringify({ schema_version: 1, transaction_id: "tx-abc-123" }),
      ],
      [
        "C:\\stable\\.electrobun-update-tx-abc-123.result.json".replace(/\\/g, "/"),
        JSON.stringify({
          success: false,
          phase: "swapping",
          message: "AccessDenied",
          version: "0.80.0",
        }),
      ],
    ])
    const failure = readPendingDesktopUpdateFailure({
      appRoot: "C:\\stable\\app",
      readFileFn: (p) => {
        const key = p.replace(/\\/g, "/")
        const val = fakeFiles.get(key)
        if (!val) throw new Error("ENOENT")
        return val
      },
    })
    expect(failure).toEqual({
      transactionId: "tx-abc-123",
      version: "0.80.0",
      phase: "swapping",
      message: "AccessDenied",
    })

    // Uji integrasi nyata DaemonManager.prepareForAppUpdate() menghentikan daemon hidup.
    const { dir } = makeEnv()
    expect(loadLastReportedUpdateTxId()).toBeUndefined()
    saveLastReportedUpdateTxId("tx-abc-123")
    expect(loadLastReportedUpdateTxId()).toBe("tx-abc-123")

    const mgr = new DaemonManager(
      {
        daemonStatus: () => {},
        streamReset: () => {},
        domainEvent: () => {},
        streamPhase: () => {},
        liveDelta: () => {},
        approvalRequested: () => {},
        askRequested: () => {},
      },
      dir,
    )
    try {
      const boot = await mgr.openWorkspaceAndSession({ cwd: dir })
      expect(boot.daemon.alive).toBe(true)
      await mgr.prepareForAppUpdate()
      const afterProbe = await probeDaemon(dir, 300)
      expect(afterProbe.alive).toBe(false)
      await expect(mgr.openWorkspaceAndSession({ cwd: dir })).rejects.toThrow(/pembaruan/i)
      mgr.cancelAppUpdatePreparation()
    } finally {
      try {
        await mgr.stopBackgroundDaemon()
      } catch {}
      mgr.disconnect()
    }
  })

  test("auto-reap mematikan daemon proyek lama yang idle segera setelah pindah proyek (tanpa menunggu 15 menit)", async () => {
    const { dir, home } = makeEnv()
    const repoA = join(dir, "reap-a")
    const repoB = join(dir, "reap-b")
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })
    const provider = startFakeProvider([{ kind: "text", text: "ok" }])
    writeFileSync(
      join(home, ".minicode", "config.json"),
      JSON.stringify({
        providers: [{ id: "fake", baseUrl: provider.baseUrl, apiKey: "sk-test", models: ["gpt-4o-mini"] }],
      }),
      "utf8",
    )

    const mgr = new DaemonManager(
      {
        daemonStatus: () => {},
        streamReset: () => {},
        domainEvent: () => {},
        streamPhase: () => {},
        liveDelta: () => {},
        approvalRequested: () => {},
        askRequested: () => {},
      },
      repoA,
      { pooledIdleReapMs: 120 },
    )

    try {
      await mgr.openWorkspaceAndSession({ cwd: repoA })
      expect((await probeDaemon(repoA, 300)).alive).toBe(true)

      await mgr.openWorkspaceAndSession({ cwd: repoB })
      expect((await probeDaemon(repoB, 300)).alive).toBe(true)

      // Proyek repoA idle (tanpa turn & tanpa skrip latar): harus langsung dimatikan segera setelah grace.
      const deadDeadline = Date.now() + 5_000
      let repoAAlive = true
      while (Date.now() < deadDeadline) {
        if (!(await probeDaemon(repoA, 200)).alive) {
          repoAAlive = false
          break
        }
        await Bun.sleep(50)
      }
      expect(repoAAlive).toBe(false)
      expect((await probeDaemon(repoB, 300)).alive).toBe(true)
    } finally {
      try {
        await mgr.openWorkspaceAndSession({ cwd: repoB })
        await mgr.stopBackgroundDaemon()
      } catch {}
      mgr.disconnect()
      provider.close()
    }
  })
})
