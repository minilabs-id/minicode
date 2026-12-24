import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { startDaemonHostedRuntime } from "../cli/commands/daemon.ts"
import { createDaemonTuiSession, resolveDaemonTuiEligibility } from "../cli/daemon-tui-session.ts"
import { issueCapabilityFromEndpoint } from "../src/daemon/capability.ts"
import { DaemonClient } from "../src/daemon/client.ts"
import {
  discover,
  readDaemonCoreVersion,
  tryAcquireDaemonStartLock,
} from "../src/daemon/discovery.ts"
import { DAEMON_CAPABILITIES, DAEMON_SCOPES, type ServerMessage } from "../src/daemon/protocol.ts"
import { saveSession } from "../src/session/persistence.ts"

const tempDirs: string[] = []
function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "minicode-single-engine-"))
  tempDirs.push(dir)
  // Tulis config provider minimal agar buildSession di daemon dapat membuat sesi tanpa jaringan.
  const cfgDir = join(dir, ".minicode")
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, "config.json"),
    JSON.stringify({
      providers: [
        {
          id: "mock",
          baseUrl: "http://127.0.0.1:9999/v1",
          apiKey: "test-key",
          models: ["mock-1", "mock-2"],
        },
      ],
    }),
    "utf8",
  )
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe("Single-Engine Phase A: eligibility gate & cross-process spawn lock", () => {
  test("resolveDaemonTuiEligibility: mengizinkan TTY REPL standar dan menolak flag isolasi / opt-out", () => {
    expect(
      resolveDaemonTuiEligibility({
        enterRepl: true,
        standaloneFlag: false,
        stdinIsTTY: true,
        stdoutIsTTY: true,
      }),
    ).toEqual({ eligible: true })

    // Non-REPL / non-TTY = silent standalone (tidak menyentuh daemon di CI/pipe).
    expect(
      resolveDaemonTuiEligibility({
        enterRepl: false,
        standaloneFlag: false,
        stdinIsTTY: true,
        stdoutIsTTY: true,
      }),
    ).toEqual({ eligible: false, silent: true })

    expect(
      resolveDaemonTuiEligibility({
        enterRepl: true,
        standaloneFlag: true,
        stdinIsTTY: true,
        stdoutIsTTY: true,
      }),
    ).toEqual({ eligible: false, silent: true })

    expect(
      resolveDaemonTuiEligibility({
        enterRepl: true,
        standaloneFlag: false,
        stdinIsTTY: true,
        stdoutIsTTY: true,
        envDaemonTui: "0",
      }),
    ).toEqual({ eligible: false, silent: true })

    // Flag isolasi khusus tidak boleh diam-diam diabaikan → fallback standalone dengan alasan jelas.
    expect(
      resolveDaemonTuiEligibility({
        enterRepl: true,
        standaloneFlag: false,
        stdinIsTTY: true,
        stdoutIsTTY: true,
        requestedSandbox: "docker",
      }),
    ).toEqual({ eligible: false, silent: false, reason: "--sandbox" })

    expect(
      resolveDaemonTuiEligibility({
        enterRepl: true,
        standaloneFlag: false,
        stdinIsTTY: true,
        stdoutIsTTY: true,
        budget: 1.5,
      }),
    ).toEqual({ eligible: false, silent: false, reason: "--budget" })

    expect(
      resolveDaemonTuiEligibility({
        enterRepl: true,
        standaloneFlag: false,
        stdinIsTTY: true,
        stdoutIsTTY: true,
        runtimeMode: "owned",
      }),
    ).toEqual({ eligible: false, silent: false, reason: "--runtime owned" })
  })

  test("tryAcquireDaemonStartLock: eksklusif lintas pemanggil dan memulihkan lock milik PID mati", () => {
    const dir = makeTempWorkspace()
    const first = tryAcquireDaemonStartLock(dir)
    expect(first).not.toBeNull()

    // Pemanggil kedua ditolak selama pemegang pertama (PID hidup) masih menahan lock.
    const second = tryAcquireDaemonStartLock(dir)
    expect(second).toBeNull()

    first!.release()

    // Setelah dilepas, pemanggil berikutnya dapat memperoleh lock.
    const third = tryAcquireDaemonStartLock(dir)
    expect(third).not.toBeNull()
    third!.release()

    // Simulasikan lock yatim dari proses yang sudah mati (PID besar non-aktif).
    const lockPath = join(dir, ".minicode", "daemon-start.lock")
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_999, token: "dead-token", createdAt: Date.now() }),
      "utf8",
    )
    const recovered = tryAcquireDaemonStartLock(dir)
    expect(recovered).not.toBeNull()
    recovered!.release()
  })

  test("tryAcquireDaemonStartLock: menghormati marker reclaim (anti double-spawn) dan memulihkan marker basi", () => {
    const dir = makeTempWorkspace()
    const lockPath = join(dir, ".minicode", "daemon-start.lock")
    const markerPath = `${lockPath}.reclaim`
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_999, token: "stale-token", createdAt: Date.now() }),
      "utf8",
    )
    writeFileSync(
      markerPath,
      JSON.stringify({ pid: process.pid, token: "live-reclaim", createdAt: Date.now() }),
      "utf8",
    )

    // Kontender lain sedang merebut lock stale: pemanggil ini harus mundur dan
    // tidak boleh menghapus lock yang mungkin baru dibuat oleh perebut.
    expect(tryAcquireDaemonStartLock(dir)).toBeNull()
    expect(existsSync(lockPath)).toBe(true)
    expect(existsSync(markerPath)).toBe(true)

    // Marker reclaim basi (pemegang mati) boleh dibersihkan lalu takeover jalan.
    writeFileSync(
      markerPath,
      JSON.stringify({ pid: 999_999_999, token: "dead-reclaim", createdAt: Date.now() }),
      "utf8",
    )
    const lock = tryAcquireDaemonStartLock(dir)
    expect(lock).not.toBeNull()
    expect(existsSync(markerPath)).toBe(false)
    lock!.release()
  })
})

describe("Single-Engine Phase A: handshake, state_changed broadcast, idle reap & thin TUI", () => {
  test("daemon handshake menyertakan coreVersion & capabilities, dan menyiarkan state_changed dua arah ke CLI TUI + klien kedua", async () => {
    const dir = makeTempWorkspace()
    await saveSession(
      "s_shared",
      dir,
      undefined,
      [{ role: "user", content: "halo awal" }],
      undefined,
      {
        expectedEpoch: 0,
      },
    )

    const runtime = await startDaemonHostedRuntime({
      sub: ["--allow-local-config"],
      getArg: (name) => (name === "--cwd" ? dir : undefined),
      cwd: dir,
      autoRunPrompt: false,
    })

    let peerClient: DaemonClient | null = null
    let tuiSession: Awaited<ReturnType<typeof createDaemonTuiSession>> | null = null
    try {
      const disc = discover(dir)
      expect(disc.endpoint).not.toBeNull()
      expect(disc.endpoint?.coreVersion).toBe(readDaemonCoreVersion())
      for (const cap of DAEMON_CAPABILITIES) {
        expect(disc.endpoint?.capabilities).toContain(cap)
      }

      // Klien ke-2 (berperan sebagai Desktop) terhubung ke daemon yang sama.
      const peerCap = issueCapabilityFromEndpoint(disc.endpoint!, {
        scopes: [...DAEMON_SCOPES],
        who: "desktop-peer",
      })
      peerClient = await DaemonClient.connect({
        target: { host: disc.endpoint!.host, port: disc.endpoint!.port },
        capability: peerCap,
        consumer: "desktop-peer",
      })
      expect(peerClient.welcome?.coreVersion).toBe(readDaemonCoreVersion())
      expect(peerClient.welcome?.capabilities).toContain("state_broadcast")

      const peerBroadcasts: ServerMessage[] = []
      peerClient.on((e) => {
        if (e.kind === "message" && e.msg.t === "state_changed") {
          peerBroadcasts.push(e.msg)
        }
      })

      // Klien ke-1 (CLI TUI thin client) attach ke daemon yang SAMA dan membuka sesi s_shared.
      tuiSession = await createDaemonTuiSession({
        cwd: dir,
        resumeId: "s_shared",
        allowLocalConfig: true,
      })
      expect(tuiSession.daemonBridge).toBeDefined()
      expect(tuiSession.sessionId).toBe("s_shared")
      expect(tuiSession.finalizeRunOnSignal).toBeUndefined()
      expect(runtime.host.server.readyConnectionCount).toBe(2)

      let repaints = 0
      const detachUi = tuiSession.daemonBridge!.attachUi({
        repaint: () => {
          repaints++
        },
        showToast: () => {},
        onRemoteUserMessage: () => {},
        onSessionSwitched: () => {},
        onFatalDisconnect: () => {},
      })

      try {
        // 1) Desktop (peer) mengubah workMode → CLI TUI langsung menerima state_changed!
        const modeRes = await peerClient.interactive("mode.set", {
          sid: "s_shared",
          workMode: "BUILD",
          permissionMode: "ask",
        })
        expect(modeRes.ok).toBe(true)
        await new Promise((r) => setTimeout(r, 80))
        expect(tuiSession.workModeControl?.getWorkMode()).toBe("EXECUTE")
        expect(tuiSession.permissions?.getMode()).toBe("ask")
        expect(repaints).toBeGreaterThan(0)

        // 2) CLI TUI mengubah model → Desktop (peer) langsung menerima state_changed!
        peerBroadcasts.length = 0
        await tuiSession.daemonBridge!.setModel("mock::mock-2")
        await new Promise((r) => setTimeout(r, 80))
        expect(tuiSession.modelRef.current).toBe("mock::mock-2")
        const modelBroadcast = peerBroadcasts.find(
          (m) =>
            m.t === "state_changed" &&
            m.kind === "session_state" &&
            m.sid === "s_shared" &&
            (m.live as { model?: string } | undefined)?.model === "mock::mock-2",
        )
        expect(modelBroadcast).toBeDefined()

        // 3) RPC aditif session.context & scheduler.action via daemonBridge.
        const ctxRes = await tuiSession.daemonBridge!.contextCommand("")
        expect(ctxRes.ok).toBe(true)
        expect((ctxRes.lines ?? []).length).toBeGreaterThan(0)

        const schedRes = await tuiSession.daemonBridge!.schedulerCommand("status")
        expect(schedRes.ok).toBe(true)
        expect((schedRes.lines ?? []).length).toBeGreaterThan(0)

        const mcpRes = await tuiSession.daemonBridge!.mcpStatusCommand()
        expect(mcpRes.ok).toBe(true)
        expect((mcpRes.lines ?? []).length).toBeGreaterThan(0)

        // 4) Detach CLI TUI TIDAK mematikan daemon — peer tetap tersambung!
        const detachInfo = await tuiSession.daemonBridge!.detach()
        expect(detachInfo.wasRunning).toBe(false)
        expect(detachInfo.sid).toBe("s_shared")
        await new Promise((r) => setTimeout(r, 60))
        expect(peerClient.closed).toBe(false)
        expect(runtime.host.closing).toBe(false)
        expect(runtime.host.server.readyConnectionCount).toBe(1)
      } finally {
        detachUi()
      }
    } finally {
      try {
        await tuiSession?.close()
      } catch {}
      try {
        peerClient?.close("test-done")
      } catch {}
      try {
        await runtime.host.shutdown("test-done")
      } catch {}
    }
  })

  test("idle auto-reap: daemon berhenti otomatis saat 0 klien & 0 turn melebihi --idle-timeout-ms", async () => {
    const dir = makeTempWorkspace()
    let idleShutdownCalled = false

    const runtime = await startDaemonHostedRuntime({
      sub: ["--allow-local-config"],
      getArg: (name) => {
        if (name === "--cwd") return dir
        if (name === "--idle-timeout-ms") return "180"
        return undefined
      },
      cwd: dir,
      autoRunPrompt: false,
      onIdleShutdown: () => {
        idleShutdownCalled = true
      },
    })

    const disc = discover(dir)
    expect(disc.endpoint).not.toBeNull()
    expect(disc.endpoint!.workspace).toBe(resolve(dir))

    // Sambungkan 1 klien agar idle watchdog dibatalkan selama klien hidup.
    const cap = issueCapabilityFromEndpoint(disc.endpoint!, {
      scopes: ["read:session"],
      who: "idle-keeper",
    })
    const client = await DaemonClient.connect({
      target: { host: disc.endpoint!.host, port: disc.endpoint!.port },
      capability: cap,
      consumer: "idle-keeper",
    })
    await new Promise((r) => setTimeout(r, 260))
    expect(idleShutdownCalled).toBe(false)
    expect(runtime.host.closing).toBe(false)

    // Tutup klien terakhir → daemon harus shutdown otomatis dalam ~180ms.
    client.close("done")
    const deadline = Date.now() + 2_000
    while (!idleShutdownCalled && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40))
    }
    expect(idleShutdownCalled).toBe(true)
    expect(runtime.host.closing).toBe(true)
  })

  test("defaultIdleTimeoutMs berlaku saat --idle-timeout-ms tidak diisi, sedangkan --idle-timeout-ms 0 mematikan", async () => {
    const dir = makeTempWorkspace()
    let shutdownDefault = false
    const rtDefault = await startDaemonHostedRuntime({
      sub: ["--allow-local-config"],
      getArg: (name) => (name === "--cwd" ? dir : undefined),
      cwd: dir,
      autoRunPrompt: false,
      defaultIdleTimeoutMs: 120,
      onIdleShutdown: () => {
        shutdownDefault = true
      },
    })
    const deadline = Date.now() + 2_000
    while (!shutdownDefault && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30))
    }
    expect(shutdownDefault).toBe(true)
    expect(rtDefault.host.closing).toBe(true)

    const dirOptOut = makeTempWorkspace()
    let shutdownOptOut = false
    const rtOptOut = await startDaemonHostedRuntime({
      sub: ["--allow-local-config"],
      getArg: (name) => {
        if (name === "--cwd") return dirOptOut
        if (name === "--idle-timeout-ms") return "0"
        return undefined
      },
      cwd: dirOptOut,
      autoRunPrompt: false,
      defaultIdleTimeoutMs: 100,
      onIdleShutdown: () => {
        shutdownOptOut = true
      },
    })
    try {
      await new Promise((r) => setTimeout(r, 220))
      expect(shutdownOptOut).toBe(false)
      expect(rtOptOut.host.closing).toBe(false)
    } finally {
      await rtOptOut.host.shutdown("test-done")
    }
  })
})

describe("Single-Engine Phase B: multi-session daemon pool & singleton isolation", () => {
  test("isolasi singleton: pending-tools, createAskUserTool, dan registerTaskTransitionSink terpisah per sesi", async () => {
    const {
      beginToolInFlight,
      clearPendingTools,
      pendingToolsSnapshot,
      resetPendingToolsForTests,
      setPendingToolsRun,
    } = await import("../src/session/pending-tools.ts")
    const { createAskUserTool } = await import("../src/tools/ask_user.ts")
    const { registerTaskTransitionSink } = await import("../src/task/store.ts")
    const { emitTaskTransition } = await import("../src/task/db/types.ts")

    const dir = makeTempWorkspace()
    resetPendingToolsForTests()
    try {
      setPendingToolsRun("run-a", dir, "sid-a")
      setPendingToolsRun("run-b", dir, "sid-b")
      beginToolInFlight("tc-a1", "sid-a")
      beginToolInFlight("tc-b1", "sid-b")
      expect(pendingToolsSnapshot("sid-a")).toEqual(["tc-a1"])
      expect(pendingToolsSnapshot("sid-b")).toEqual(["tc-b1"])
      clearPendingTools("sid-a")
      expect(pendingToolsSnapshot("sid-a")).toEqual([])
      expect(pendingToolsSnapshot("sid-b")).toEqual(["tc-b1"])
    } finally {
      resetPendingToolsForTests()
    }

    // Dua instans createAskUserTool berjalan paralel tanpa saling menimpa callback.
    const seenA: string[] = []
    const seenB: string[] = []
    const askA = createAskUserTool({
      allowNonTty: true,
      askTextFn: async (q) => {
        seenA.push(q)
        await Bun.sleep(25)
        return "jawaban-A"
      },
    })
    const askB = createAskUserTool({
      allowNonTty: true,
      askTextFn: async (q) => {
        seenB.push(q)
        await Bun.sleep(10)
        return "jawaban-B"
      },
    })
    const dummyCtx = { signal: new AbortController().signal, cwd: dir } as Parameters<
      typeof askA.execute
    >[1]
    const [resA, resB] = await Promise.all([
      askA.execute({ question: "tanya-A" }, dummyCtx),
      askB.execute({ question: "tanya-B" }, dummyCtx),
    ])
    expect(resA).toBe("jawaban-A")
    expect(resB).toBe("jawaban-B")
    expect(seenA).toEqual(["tanya-A"])
    expect(seenB).toEqual(["tanya-B"])

    // registerTaskTransitionSink hanya menerima event milik sessionId masing-masing.
    const gotA: string[] = []
    const gotB: string[] = []
    const offA = registerTaskTransitionSink("sid-a", ({ task }) => gotA.push(task.id))
    const offB = registerTaskTransitionSink("sid-b", ({ task }) => gotB.push(task.id))
    try {
      const fakeTask = (
        sessionId: string,
        id: string,
      ): Parameters<typeof emitTaskTransition>[1] => ({
        id,
        sessionId,
        title: id,
        status: "PENDING",
        order: 0,
        parentId: null,
        dependsOn: [],
        blockedReason: null,
        verification: null,
        evidence: [],
        acceptance: null,
        provenance: { origin: "runtime", source: "test" },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        revision: 1,
      })
      emitTaskTransition("created", fakeTask("sid-a", "t1"), null)
      emitTaskTransition("created", fakeTask("sid-b", "t2"), null)
      expect(gotA).toEqual(["t1"])
      expect(gotB).toEqual(["t2"])
    } finally {
      offA()
      offB()
    }
  })

  test("2 sesi (DISCUSS & BUILD) berjalan paralel di 1 daemon; forceStop sesi A tidak mengganggu sesi B", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minicode-multi-session-"))
    const fakeHome = join(dir, "home")
    tempDirs.push(dir)

    const envKeys = ["HOME", "USERPROFILE", "MINICODE_HOME"] as const
    const prevEnv = new Map<string, string | undefined>()
    for (const k of envKeys) {
      prevEnv.set(k, process.env[k])
      process.env[k] = fakeHome
    }

    // Mock OpenAI SSE server: prompt mengandung "SLOW_TURN" menunggu 1,5 dtk; prompt "FAST_TURN" selesai ~120ms.
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json().catch(() => ({}))) as {
          messages?: Array<{ role?: string; content?: unknown }>
        }
        const userText = (body.messages ?? [])
          .filter((m) => m.role === "user")
          .map((m) => (typeof m.content === "string" ? m.content : ""))
          .join(" ")
        const isSlow = userText.includes("SLOW_TURN")
        const reply = isSlow ? "balasan lambat A" : "balasan paralel B"
        const delayMs = isSlow ? 1_200 : 120
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          async start(controller) {
            const send = (delta: Record<string, unknown>, finish?: string) => {
              const chunk = {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta, finish_reason: finish ?? null }],
              }
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
            }
            send({ role: "assistant", content: "" })
            await Bun.sleep(delayMs)
            if (req.signal.aborted) {
              try {
                controller.close()
              } catch {}
              return
            }
            send({ content: reply })
            send({}, "stop")
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller.close()
          },
        })
        return new Response(stream, {
          headers: { "content-type": "text/event-stream" },
        })
      },
    })

    const cfgDir = join(fakeHome, ".minicode")
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({
        providers: [
          {
            id: "fake",
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            apiKey: "test-key",
            models: ["fake-1"],
          },
        ],
      }),
      "utf8",
    )

    const runtime = await startDaemonHostedRuntime({
      sub: [],
      getArg: (name) => (name === "--cwd" ? dir : undefined),
      cwd: dir,
      autoRunPrompt: false,
    })

    let clientA: DaemonClient | null = null
    let clientB: DaemonClient | null = null
    try {
      const disc = discover(dir)
      expect(disc.endpoint?.capabilities).toContain("multi_session")
      const ep = disc.endpoint!

      const connectAs = async (who: string) =>
        DaemonClient.connect({
          target: { host: ep.host, port: ep.port },
          capability: issueCapabilityFromEndpoint(ep, { scopes: [...DAEMON_SCOPES], who }),
          consumer: who,
        })

      clientA = await connectAs("client-a")
      clientB = await connectAs("client-b")

      // Buka 2 sesi berbeda secara bersamaan dalam 1 daemon (DISCUSS vs BUILD).
      const openA = await clientA.interactive("session.open", {
        sid: "sess_parallel_a",
        workMode: "DISCUSS",
        permissionMode: "auto",
      })
      const openB = await clientB.interactive("session.open", {
        sid: "sess_parallel_b",
        workMode: "BUILD",
        permissionMode: "auto",
      })
      expect(openA.ok).toBe(true)
      expect(openB.ok).toBe(true)
      expect((openA.result as { workMode?: string }).workMode).toBe("DISCUSS")
      expect((openB.result as { workMode?: string }).workMode).toBe("BUILD")

      // Keduanya terdaftar serentak pada session.list!
      const listRes = await clientA.control("session.list", {}, "list-both")
      expect(listRes.ok).toBe(true)
      const hostedSids = (listRes.result as Array<{ sid: string }>).map((x) => x.sid)
      expect(hostedSids).toContain("sess_parallel_a")
      expect(hostedSids).toContain("sess_parallel_b")

      let bCompleted = false
      let bText = ""
      clientB.on((e) => {
        if (e.kind !== "message") return
        if (e.msg.t === "live_delta" && e.msg.sid === "sess_parallel_b" && e.msg.kind === "text") {
          const d = e.msg.data as { delta?: string }
          if (typeof d.delta === "string") bText += d.delta
        }
        if (e.msg.t === "event" && e.msg.sid === "sess_parallel_b") {
          const ev = e.msg.event as { type?: string }
          if (ev?.type === "turn.completed") bCompleted = true
        }
      })

      clientA.subscribe("sess_parallel_a", 0)
      clientB.subscribe("sess_parallel_b", 0)
      await Promise.all([
        clientA.next((m) => m.t === "tail_marker", 3_000),
        clientB.next((m) => m.t === "tail_marker", 3_000),
      ])

      // Kirim turn lambat ke A dan turn cepat ke B secara SERENTAK!
      const [subA, subB] = await Promise.all([
        clientA.interactive("turn.submit", { sid: "sess_parallel_a", prompt: "SLOW_TURN halo A" }),
        clientB.interactive("turn.submit", { sid: "sess_parallel_b", prompt: "FAST_TURN halo B" }),
      ])
      expect(subA.ok).toBe(true)
      expect(subB.ok).toBe(true)

      // Force-stop HANYA sesi A saat B sedang berjalan!
      await Bun.sleep(40)
      const stopA = await clientA.interactive("session.forceStop", { sid: "sess_parallel_a" })
      expect(stopA.ok).toBe(true)

      // Sesi B HARUS tetap selesai dengan jawaban lengkap tanpa terganggu forceStop A!
      const deadline = Date.now() + 4_000
      while (!bCompleted && Date.now() < deadline) {
        await Bun.sleep(30)
      }
      expect(bCompleted).toBe(true)
      expect(bText).toContain("balasan paralel B")

      // Mode kedua sesi tetap terisolasi (DISCUSS tidak bocor ke BUILD, dan sebaliknya).
      const histA = await clientA.interactive("session.history", { sid: "sess_parallel_a" })
      const histB = await clientB.interactive("session.history", { sid: "sess_parallel_b" })
      expect((histA.result as { live?: { workMode?: string } }).live?.workMode).toBe("DISCUSS")
      expect((histB.result as { live?: { workMode?: string } }).live?.workMode).toBe("BUILD")
    } finally {
      for (const [k, v] of prevEnv) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      try {
        clientA?.close("done")
      } catch {}
      try {
        clientB?.close("done")
      } catch {}
      try {
        await runtime.host.shutdown("done")
      } catch {}
      server.stop(true)
    }
  })

  test("turn audit: refreshLive rebind pasca-remount, double-submit guard, runId broadcast turn ke-2, dan thin-client remote turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minicode-turn-audit-"))
    const fakeHome = join(dir, "home")
    tempDirs.push(dir)

    const envKeys = ["HOME", "USERPROFILE", "MINICODE_HOME"] as const
    const prevEnv = new Map<string, string | undefined>()
    for (const k of envKeys) {
      prevEnv.set(k, process.env[k])
      process.env[k] = fakeHome
    }

    let reqCounter = 0
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json().catch(() => ({}))) as {
          messages?: Array<{ role?: string; content?: unknown }>
        }
        const userText = (body.messages ?? [])
          .filter((m) => m.role === "user")
          .map((m) => (typeof m.content === "string" ? m.content : ""))
          .join(" ")
        const isSlow = userText.includes("HOLD_TURN")
        const tag = `reply-${++reqCounter}`
        const delayMs = isSlow ? 1_500 : 40
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          async start(controller) {
            const send = (delta: Record<string, unknown>, finish?: string) => {
              const chunk = {
                id: `chatcmpl-${tag}`,
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta, finish_reason: finish ?? null }],
              }
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
            }
            send({ role: "assistant", content: "" })
            await Bun.sleep(delayMs)
            if (req.signal.aborted) {
              try {
                controller.close()
              } catch {}
              return
            }
            send({ content: `jawaban ${tag}` })
            send({}, "stop")
            controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            controller.close()
          },
        })
        return new Response(stream, {
          headers: { "content-type": "text/event-stream" },
        })
      },
    })

    const cfgDir = join(fakeHome, ".minicode")
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({
        providers: [
          {
            id: "fake",
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            apiKey: "test-key",
            models: ["fake-1"],
          },
        ],
      }),
      "utf8",
    )

    const runtime = await startDaemonHostedRuntime({
      sub: [],
      getArg: (name) => (name === "--cwd" ? dir : undefined),
      cwd: dir,
      autoRunPrompt: false,
    })

    let watcher: DaemonClient | null = null
    let tuiSession: Awaited<ReturnType<typeof createDaemonTuiSession>> | null = null
    try {
      const ep = discover(dir).endpoint!
      watcher = await DaemonClient.connect({
        target: { host: ep.host, port: ep.port },
        capability: issueCapabilityFromEndpoint(ep, {
          scopes: [...DAEMON_SCOPES],
          who: "desktop-audit",
        }),
        consumer: "desktop-audit",
      })

      const sid = "sess_turn_audit"
      const opened = await watcher.interactive("session.open", {
        sid,
        workMode: "BUILD",
        permissionMode: "unrestricted",
      })
      expect(opened.ok).toBe(true)
      // Bug #14: permissionMode "unrestricted" tidak boleh turun diam-diam jadi "auto".
      expect((opened.result as { permissionMode?: string }).permissionMode).toBe("unrestricted")

      const runIdsSeen: string[] = []
      let completedCount = 0
      let liveTexts: string[] = []
      watcher.on((e) => {
        if (e.kind !== "message") return
        if (
          e.msg.t === "state_changed" &&
          e.msg.kind === "session_state" &&
          e.msg.sid === sid &&
          e.msg.live
        ) {
          const rs = (
            e.msg.live as { runState?: { runId?: string | null; status?: string | null } }
          ).runState
          if (rs?.status === "RUNNING" && rs.runId && !runIdsSeen.includes(rs.runId)) {
            runIdsSeen.push(rs.runId)
          }
        }
        if (e.msg.t === "live_delta" && e.msg.sid === sid && e.msg.kind === "text") {
          const d = e.msg.data as { delta?: string }
          if (typeof d.delta === "string") liveTexts.push(d.delta)
        }
        if (e.msg.t === "event" && e.msg.sid === sid) {
          const ev = e.msg.event as { type?: string }
          if (ev?.type === "turn.completed") completedCount++
        }
      })

      watcher.subscribe(sid, 0)
      await watcher.next((m) => m.t === "tail_marker", 3_000)

      // 1) Turn 1 + double-submit bersamaan: tepat 1 diterima, 1 ditolak RUN_TERMINAL.
      const [s1, s2] = await Promise.all([
        watcher.interactive("turn.submit", { sid, prompt: "turn pertama" }),
        watcher.interactive("turn.submit", { sid, prompt: "turn duplikat balapan" }),
      ])
      expect([s1.ok, s2.ok].filter(Boolean).length).toBe(1)
      expect([s1.ok, s2.ok].filter((x) => !x).length).toBe(1)

      const waitUntil = async (pred: () => boolean, ms = 3_000) => {
        const end = Date.now() + ms
        while (!pred() && Date.now() < end) await Bun.sleep(25)
      }
      await waitUntil(() => completedCount >= 1)
      expect(completedCount).toBe(1)
      expect(runIdsSeen.length).toBeGreaterThanOrEqual(1)
      expect(liveTexts.join("")).toContain("jawaban")

      // 2) Release lalu re-open sesi TANPA re-subscribe di watcher → Bug #1 (refreshLive rebind):
      //    Turn 2 tetap WAJIB mengalirkan live_delta + turn.completed + runId baru ke watcher!
      const rel = await watcher.interactive("session.release", { sid, reason: "test-remount" })
      expect(rel.ok).toBe(true)
      const reopened = await watcher.interactive("session.open", {
        resumeId: sid,
        workMode: "BUILD",
        permissionMode: "unrestricted",
      })
      expect(reopened.ok).toBe(true)

      liveTexts = []
      const t2 = await watcher.interactive("turn.submit", {
        sid,
        prompt: "turn kedua pasca remount",
      })
      expect(t2.ok).toBe(true)
      await waitUntil(() => completedCount >= 2)
      expect(completedCount).toBe(2)
      expect(liveTexts.join("")).toContain("jawaban")
      // Bug #2: Turn ke-2 harus menyiarkan runId baru via state_changed (bukan basi dari turn 1).
      expect(runIdsSeen.length).toBeGreaterThanOrEqual(2)
      expect(runIdsSeen[1]).not.toBe(runIdsSeen[0])

      // 3) CLI thin-client (createDaemonTuiSession): jalankan turn lokal + terima & hentikan turn remote.
      tuiSession = await createDaemonTuiSession({ cwd: dir, resumeId: sid })
      const remotePrompts: string[] = []
      const remoteOutcomes: Array<{ kind: string; message?: string }> = []
      const detachUi = tuiSession.daemonBridge!.attachUi({
        repaint: () => {},
        showToast: () => {},
        onRemoteUserMessage: (text) => remotePrompts.push(text),
        onRemoteTurnSettled: (o) => remoteOutcomes.push(o),
        onSessionSwitched: () => {},
        onFatalDisconnect: () => {},
      })
      try {
        let localStreamed = ""
        const offText = tuiSession.session.events.on("provider:text", (e: { text?: string }) => {
          if (typeof e?.text === "string") localStreamed += e.text
        })
        await tuiSession.runPromptWithVerify("turn lokal dari CLI TUI")
        offText()
        expect(localStreamed).toContain("jawaban")
        // Bug #3: runState tidak boleh tertinggal RUNNING setelah turn cepat selesai.
        expect(tuiSession.runState().status).not.toBe("RUNNING")

        // Klien kedua (Desktop) memulai turn lambat; CLI TUI melihat prompt & menghentikannya.
        const remoteSub = await watcher.interactive("turn.submit", {
          sid,
          prompt: "HOLD_TURN dari desktop",
        })
        expect(remoteSub.ok).toBe(true)
        await waitUntil(() => remotePrompts.some((p) => p.includes("HOLD_TURN")))
        expect(remotePrompts.some((p) => p.includes("HOLD_TURN"))).toBe(true)

        const stopMode = await tuiSession.daemonBridge!.requestInterruptOrForceStop()
        expect(["interrupted", "force-stopped"]).toContain(stopMode)
        await waitUntil(() => remoteOutcomes.length > 0)
        expect(remoteOutcomes[0]?.kind).toBe("cancelled")
      } finally {
        detachUi()
      }
    } finally {
      for (const [k, v] of prevEnv) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      try {
        await tuiSession?.daemonBridge?.detach()
      } catch {}
      try {
        watcher?.close("done")
      } catch {}
      try {
        await runtime.host.shutdown("done")
      } catch {}
      server.stop(true)
    }
  })
})
