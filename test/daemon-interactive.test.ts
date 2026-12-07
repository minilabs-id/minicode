// Test Fase 0: ekstensi interaktif `minicode daemon` untuk konsumen Desktop.
//
// Hermetic: temp workspace + HOME, fake provider lokal, loopback TCP.
// Memastikan daemon tetap kompatibel dengan guard P2.12 sambil melayani
// multi-turn interaktif, `live_delta`, bridge `ask_user`, `allowAlways`,
// dan reconnect tanpa mematikan daemon.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { startDaemonHostedRuntime } from "../cli/commands/daemon.ts"
import { ApprovalBroker } from "../src/daemon/approvals.ts"
import { AskBroker } from "../src/daemon/ask.ts"
import { issueCapabilityFromEndpoint } from "../src/daemon/capability.ts"
import { DaemonClient, probeDaemon } from "../src/daemon/client.ts"
import { readEndpoint } from "../src/daemon/discovery.ts"
import type { ServerMessage } from "../src/daemon/protocol.ts"
import { withSessionDb } from "../src/session/db/schema.ts"
import { purgeExpired } from "../src/session/persistence.ts"
import { askUserTool, setAskTextFn } from "../src/tools/ask_user.ts"
import { startFakeProvider } from "./helpers/fake-provider.ts"

setDefaultTimeout(30_000)

const dirs: string[] = []
const envBackup = new Map<string, string | undefined>()

function workspace(): { dir: string; home: string } {
  const dir = mkdtempSync(join(tmpdir(), "mc-daemon-int-"))
  const home = join(dir, "home")
  mkdirSync(join(home, ".minicode"), { recursive: true })
  dirs.push(dir)
  return { dir, home }
}

function writeProvider(home: string, baseUrl: string): void {
  writeFileSync(
    join(home, ".minicode", "config.json"),
    JSON.stringify({
      providers: [{ id: "fake", baseUrl, apiKey: "sk-test", models: ["gpt-4o-mini", "gpt-4o"] }],
    }),
    "utf8",
  )
}

function isolateHome(home: string): void {
  for (const key of ["HOME", "USERPROFILE", "MINICODE_HOME"]) {
    envBackup.set(key, process.env[key])
    process.env[key] = home
  }
}

function restoreHome(): void {
  for (const [key, value] of envBackup) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  envBackup.clear()
}

const noArg = () => undefined

async function waitUntil(pred: () => boolean, timeoutMs = 6_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > end) throw new Error("waitUntil timeout")
    await Bun.sleep(25)
  }
}

afterEach(() => {
  setAskTextFn(undefined)
  restoreHome()
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe("Fase 0 — daemon interaktif untuk Desktop", () => {
  test("connect menutup socket bila hello timeout", async () => {
    const sockets = new Set<Socket>()
    let connectionObserved!: () => void
    const connected = new Promise<void>((resolve) => {
      connectionObserved = resolve
    })
    let closeObserved!: () => void
    let endObserved!: () => void
    let dataObserved!: () => void
    const dataReceived = new Promise<void>((resolve) => {
      dataObserved = resolve
    })
    const closed = new Promise<void>((resolve) => {
      closeObserved = resolve
    })
    const ended = new Promise<void>((resolve) => {
      endObserved = resolve
    })
    const server = createServer((socket) => {
      connectionObserved()
      sockets.add(socket)
      socket.once("end", endObserved)
      socket.once("data", dataObserved)
      socket.once("close", () => {
        sockets.delete(socket)
        closeObserved()
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("server tidak mendapat port TCP")
    try {
      await expect(
        DaemonClient.connect({
          target: { host: "127.0.0.1", port: address.port },
          capability: "synthetic-test-capability",
          consumer: "hello-timeout-test",
          helloTimeoutMs: 100,
        }),
      ).rejects.toThrow("hello timeout")
      await connected
      await dataReceived
      await Promise.race([
        closed,
        Bun.sleep(1_000).then(() => Promise.reject(new Error("socket tidak ditutup"))),
      ])
      await Promise.race([
        ended,
        Bun.sleep(1_000).then(() => Promise.reject(new Error("FIN tidak diterima"))),
      ])
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("start tanpa --prompt → openSession → turn.submit → live_delta → reconnect replay", async () => {
    const { dir, home } = workspace()
    isolateHome(home)
    const provider = startFakeProvider([
      { kind: "text", text: "Halo dari daemon latar belakang!" },
      { kind: "text", text: "Turn kedua tetap jalan." },
    ])
    writeProvider(home, provider.baseUrl)
    try {
      const started = await startDaemonHostedRuntime({
        sub: [],
        getArg: noArg,
        cwd: dir,
      })
      expect(started.session).toBeNull()

      const cap = started.host.issueCapability({
        scopes: ["subscribe", "read:session", "control:session", "approve"],
        who: "desktop",
      })
      const client = await DaemonClient.connect({
        target: { host: "127.0.0.1", port: started.host.port },
        capability: cap,
        consumer: "desktop",
      })

      try {
        const opened = await client.interactive("session.open", {
          workMode: "DISCUSS",
          permissionMode: "auto",
        })
        expect(opened.ok).toBe(true)
        const summary = opened.result as { sid: string; workMode: string; permissionMode: string }
        const sid = summary.sid
        expect(summary.workMode).toBe("DISCUSS")
        expect(summary.permissionMode).toBe("auto")

        const seen: ServerMessage[] = []
        client.on((e) => {
          if (e.kind === "message") seen.push(e.msg)
        })
        client.subscribe(sid, 0)
        await client.next((m) => m.t === "tail_marker", 5_000)

        const submitted = await client.interactive("turn.submit", {
          sid,
          prompt: "uji salam",
        })
        expect(submitted.ok).toBe(true)

        await waitUntil(() =>
          seen.some(
            (m) => m.t === "event" && (m.event as { type?: string }).type === "turn.completed",
          ),
        )

        const deltas = seen
          .filter((m): m is Extract<ServerMessage, { t: "live_delta" }> => m.t === "live_delta")
          .filter((d) => d.kind === "text")
          .map((d) => String((d.data as { delta?: string }).delta ?? ""))
          .join("")
        expect(deltas).toContain("Halo dari daemon")

        const modeRes = await client.interactive("mode.set", {
          sid,
          workMode: "BUILD",
          permissionMode: "ask",
        })
        expect(modeRes.ok).toBe(true)
        const modeSummary = modeRes.result as { workMode: string; permissionMode: string }
        expect(modeSummary.workMode).toBe("BUILD")
        expect(modeSummary.permissionMode).toBe("ask")

        const extraRoot = mkdtempSync(join(tmpdir(), "mc-daemon-extra-root-"))
        dirs.push(extraRoot)
        const unrestricted = await client.interactive("mode.set", {
          sid,
          workMode: "BUILD",
          permissionMode: "unrestricted",
        })
        expect(unrestricted.ok).toBe(true)
        const secondRoot = mkdtempSync(join(tmpdir(), "mc-daemon-extra-root-"))
        dirs.push(secondRoot)
        const [rootsSet, rootsAdded] = await Promise.all([
          client.interactive("workspace.roots.set", {
            sid,
            roots: [{ id: "extra", path: extraRoot }],
          }),
          client.interactive("workspace.roots.set", {
            sid,
            roots: [{ id: "second", path: secondRoot }],
          }),
        ])
        expect(rootsSet.ok).toBe(true)
        expect(rootsAdded.ok).toBe(true)
        expect(
          (rootsAdded.result as { workspaceRoots: Array<{ id: string; path: string }> })
            .workspaceRoots,
        ).toHaveLength(2)

        const backToAuto = await client.interactive("mode.set", {
          sid,
          workMode: "BUILD",
          permissionMode: "auto",
        })
        expect(backToAuto.ok).toBe(true)
        const rootsReadOnly = await client.interactive("workspace.roots.set", {
          sid,
          roots: [{ id: "extra", path: extraRoot }],
        })
        expect(rootsReadOnly.ok).toBe(false)

        const modelRes = await client.interactive("model.set", { sid, model: "gpt-4o" })
        expect(modelRes.ok).toBe(true)
        expect((modelRes.result as { model: string }).model).toBe("gpt-4o")

        // Disconnect client lalu reconnect client baru: daemon tetap hidup & replay tersedia.
        client.close()

        const client2 = await DaemonClient.connect({
          target: { host: "127.0.0.1", port: started.host.port },
          capability: cap,
          consumer: "desktop",
        })
        try {
          const hist = await client2.interactive("session.history", { sid })
          expect(hist.ok).toBe(true)
          const h = hist.result as {
            messages: unknown[]
            turns: Array<Record<string, unknown>>
            live?: { model: string }
          }
          expect(h.messages.length).toBeGreaterThanOrEqual(2)
          expect(h.live?.model).toBe("gpt-4o")
          expect(h.turns.length).toBeGreaterThanOrEqual(1)
          expect(h.turns.every((t) => !("beforeMessages" in t))).toBe(true)

          const meta = await client2.interactive("workspace.meta", {})
          expect(meta.ok).toBe(true)
          const m = meta.result as {
            providers: Array<{ id: string; apiKey?: string; hasApiKey: boolean }>
          }
          expect(m.providers.length).toBe(1)
          expect(m.providers[0]!.hasApiKey).toBe(true)
          // Secret / apiKey tidak boleh pernah dikirim via RPC.
          expect(m.providers[0]!.apiKey).toBeUndefined()

          // Tunggu judul otomatis berbasis model selesai tersimpan secara async, lalu cek via session.listAll.
          let titledStored:
            | { sid: string; title?: string; preview?: string; turnCount?: number }
            | undefined
          for (let i = 0; i < 40; i++) {
            const listProbe = await client2.interactive("session.listAll", {})
            if (listProbe.ok) {
              const items = (
                listProbe.result as {
                  stored: Array<{
                    sid: string
                    title?: string
                    preview?: string
                    turnCount?: number
                  }>
                }
              ).stored
              titledStored = items.find((s) => s.sid === sid)
              if (titledStored?.title) break
            }
            await Bun.sleep(50)
          }
          expect(titledStored?.turnCount).toBeGreaterThanOrEqual(1)
          expect(titledStored?.preview).toContain("uji salam")
          expect(titledStored?.title).toBe("Turn kedua tetap jalan")

          // Uji pin, arsip, buka sesi baru, dan hapus sesi via session.manage.
          const pinRes = await client2.interactive("session.manage", { sid, action: "pin" })
          expect(pinRes.ok).toBe(true)
          const archRes = await client2.interactive("session.manage", { sid, action: "archive" })
          expect(archRes.ok).toBe(true)
          const listAfterArch = (
            archRes.result as {
              sessions: { stored: Array<{ sid: string; pinned?: boolean; archived?: boolean }> }
            }
          ).sessions.stored.find((s) => s.sid === sid)
          expect(listAfterArch?.pinned).toBe(true)
          expect(listAfterArch?.archived).toBe(true)

          const openedNew = await client2.interactive("session.open", {
            createNew: true,
            workMode: "DISCUSS",
          })
          expect(openedNew.ok).toBe(true)
          const delRes = await client2.interactive("session.manage", { sid, action: "delete" })
          expect(delRes.ok).toBe(true)
          const afterDel = (
            delRes.result as { sessions: { stored: Array<{ sid: string }> } }
          ).sessions.stored.find((s) => s.sid === sid)
          expect(afterDel).toBeUndefined()

          const upd = await client2.interactive("config.save", {
            action: "provider.save",
            keepExistingKey: true,
            provider: {
              id: "fake",
              baseUrl: provider.baseUrl,
              models: ["gpt-4o", "gpt-4.1"],
            },
          })
          expect(upd.ok).toBe(true)
          const meta2 = await client2.interactive("workspace.meta", {})
          expect(meta2.ok).toBe(true)
          const m2 = meta2.result as {
            providers: Array<{ id: string; hasApiKey: boolean; models: string[] }>
          }
          expect(m2.providers[0]!.hasApiKey).toBe(true)
          expect(m2.providers[0]!.models).toEqual(["gpt-4o", "gpt-4.1"])
        } finally {
          client2.close()
        }
      } finally {
        await started.host.shutdown("test")
      }
    } finally {
      provider.close()
    }
  })

  test("DaemonClient menolak interactive ID duplikat tanpa menimpa waiter pertama", async () => {
    const { dir } = workspace()
    let releaseOpen!: () => void
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve
    })
    const actions = {
      async openSession() {
        await openGate
        return { ok: true as const, result: { sid: "sid-duplicate-test" } }
      },
      async listAllSessions() {
        return { ok: true as const, result: [] }
      },
      async sessionHistory() {
        return { ok: true as const, result: [] }
      },
      async submitTurn() {
        return { ok: true as const, result: {} }
      },
      async steerTurn() {
        return { ok: true as const, result: {} }
      },
      async setMode() {
        return { ok: true as const, result: {} }
      },
      async setModel() {
        return { ok: true as const, result: {} }
      },
      async rewindSession() {
        return { ok: true as const, result: {} }
      },
      async allowAlwaysApproval() {
        return { ok: true as const, result: {} }
      },
      async workspaceMeta() {
        return { ok: true as const, result: {} }
      },
      async saveConfig() {
        return { ok: true as const, result: {} }
      },
    }
    const host = await (await import("../src/daemon/host.ts")).DaemonHost.start({
      cwd: dir,
      port: 0,
      feeds: { get: () => undefined, known: () => [] },
      interactive: actions,
    })
    const capability = host.issueCapability({
      scopes: ["subscribe", "read:session", "control:session"],
      who: "test",
    })
    const client = await DaemonClient.connect({
      target: { host: "127.0.0.1", port: host.port },
      capability,
      consumer: "duplicate-id-test",
    })
    try {
      const first = client.interactive("session.open", {}, "same-id", 5_000)
      await Bun.sleep(20)
      await expect(client.interactive("session.open", {}, "same-id", 5_000)).rejects.toThrow(
        "interactive ID sudah pending: same-id",
      )
      releaseOpen()
      const result = await first
      expect(result.ok).toBe(true)
      expect((result.result as { sid: string }).sid).toBe("sid-duplicate-test")
    } finally {
      releaseOpen()
      client.close()
      await host.shutdown("test-cleanup")
    }
  })

  test("AskBroker menjembatani ask_user di proses daemon non-TTY", async () => {
    const { dir, home } = workspace()
    isolateHome(home)
    const started = await startDaemonHostedRuntime({ sub: [], getArg: noArg, cwd: dir })
    const cap = started.host.issueCapability({
      scopes: ["approve", "read:session"],
      who: "desktop",
    })
    const client = await DaemonClient.connect({
      target: { host: "127.0.0.1", port: started.host.port },
      capability: cap,
      consumer: "desktop",
    })
    try {
      const asks: Array<{ askId: string; question: string }> = []
      const settledAsks: Array<{ askId: string; reason: string }> = []
      client.on((e) => {
        if (e.kind === "message" && e.msg.t === "ask") {
          asks.push({ askId: e.msg.ask.askId, question: e.msg.ask.question })
        } else if (e.kind === "message" && e.msg.t === "ask_settled") {
          settledAsks.push({ askId: e.msg.askId, reason: e.msg.reason })
        }
      })
      setAskTextFn(started.host.asks.asAskTextFn({ sid: () => "s-ask" }), {
        allowNonTty: true,
      })

      const execPromise = askUserTool.execute(
        { question: "Pilih mode?", options: ["cepat", "aman"] },
        { signal: new AbortController().signal } as never,
      )
      await waitUntil(() => asks.length === 1)
      expect(asks[0]!.question).toBe("Pilih mode?")

      const ans = await client.interactive("ask.answer", {
        askId: asks[0]!.askId,
        answer: "aman",
      })
      expect(ans.ok).toBe(true)
      expect(await execPromise).toBe("aman")
      await waitUntil(() =>
        settledAsks.some((s) => s.askId === asks[0]!.askId && s.reason === "answered"),
      )
    } finally {
      client.close()
      await started.host.shutdown("test")
    }
  })

  test("approval.allowAlways mengembalikan 'always' di broker, tetapi ditolak untuk delegate_task", async () => {
    const { dir, home } = workspace()
    isolateHome(home)
    const started = await startDaemonHostedRuntime({ sub: [], getArg: noArg, cwd: dir })
    const cap = started.host.issueCapability({
      scopes: ["approve"],
      who: "desktop",
    })
    const client = await DaemonClient.connect({
      target: { host: "127.0.0.1", port: started.host.port },
      capability: cap,
      consumer: "desktop",
    })
    try {
      const seen: Array<{ approvalId: string; tool: string }> = []
      client.on((e) => {
        if (e.kind === "message" && e.msg.t === "approval") {
          seen.push({ approvalId: e.msg.approval.approvalId, tool: e.msg.approval.tool })
        }
      })

      const ask = started.host.approvals.asPermissionAsk({ sid: () => "s-apr" })
      const p1 = ask({ id: "tc1", name: "git_commit", args: { message: "x" } })
      await waitUntil(() => seen.length === 1)
      const r1 = await client.interactive("approval.allowAlways", {
        sid: "s-apr",
        approvalId: seen[0]!.approvalId,
      })
      expect(r1.ok).toBe(true)
      expect(await p1).toBe("always")

      const p2 = ask({ id: "tc2", name: "delegate_task", args: { prompt: "x" } })
      await waitUntil(() => seen.length === 2)
      const r2 = await client.interactive("approval.allowAlways", {
        sid: "s-apr",
        approvalId: seen[1]!.approvalId,
      })
      expect(r2.ok).toBe(false)
      if (!r2.ok) expect(r2.refusal?.code).toBe("SCOPE_DENIED")
      started.host.approvals.decide(seen[1]!.approvalId, "deny")
      expect(await p2).toBe("deny")
    } finally {
      client.close()
      await started.host.shutdown("test")
    }
  })

  test("AskBroker shutdownAll membatalkan penunggu dengan null & membedakan cancelled vs declined", async () => {
    const settled: string[] = []
    const broker = new AskBroker({
      propose: () => {},
      onSettled: (ev) => settled.push(`${ev.askId}:${ev.reason}`),
    })
    const p = broker.request({ sid: "s1", question: "lanjut?" })
    expect(broker.listOpen("s1")).toHaveLength(1)
    expect(broker.shutdownAll()).toBe(1)
    expect(await p).toBeNull()
    expect(settled[0]).toMatch(/:cancelled$/)

    const ctl = new AbortController()
    const pCancel = broker.requestDetailed({
      sid: "s2",
      question: "batal sinyal?",
      signal: ctl.signal,
    })
    ctl.abort()
    expect((await pCancel).reason).toBe("cancelled")

    const fn = broker.asAskTextFn({ sid: () => "s2" })
    const pDecline = fn("batal user?", ["ya", "tidak"])
    const idDecline = broker.listOpen("s2")[0]!.askId
    expect(broker.answer(idDecline, null).ok).toBe(true)
    const declinedOutcome = await pDecline
    expect(declinedOutcome).toEqual({ answer: null, reason: "declined" })
  })

  test("CLI `daemon start` memasang sub-agent session factory untuk delegate_task", async () => {
    const { dir, home } = workspace()
    const provider = startFakeProvider([
      {
        kind: "tool",
        id: "call_sub",
        name: "delegate_task",
        args: { prompt: "Sub-agent probe", mode: "explore" },
      },
      { kind: "text", text: "Selesai via subagen." },
    ])
    writeProvider(home, provider.baseUrl)

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      MINICODE_HOME: home,
    }
    delete env.OPENAI_API_KEY
    delete env.AGENT_API_KEY
    delete env.ANTHROPIC_API_KEY

    const cliEntry = resolve(import.meta.dir, "..", "cli", "index.ts")
    const child = spawn(process.execPath, [cliEntry, "daemon", "start", "--cwd", dir], {
      cwd: dir,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let exited = false
    let exitInfo = ""
    const chunks: string[] = []
    child.stdout?.on("data", (d) => chunks.push(String(d)))
    child.stderr?.on("data", (d) => chunks.push(String(d)))
    const exitPromise = new Promise<void>((res) => {
      child.once("exit", (code, signal) => {
        exited = true
        exitInfo = `code=${code} signal=${signal}`
        res()
      })
    })

    let client: DaemonClient | null = null
    try {
      const deadline = Date.now() + 12_000
      while (Date.now() < deadline) {
        if (exited) {
          throw new Error(`daemon keluar lebih awal (${exitInfo}): ${chunks.join("")}`)
        }
        const probe = await probeDaemon(dir, 300)
        if (probe.alive && readEndpoint(dir)) break
        await Bun.sleep(80)
      }
      const ep = readEndpoint(dir)
      expect(ep).not.toBeNull()

      const cap = issueCapabilityFromEndpoint(ep!, {
        scopes: ["subscribe", "read:session", "control:session", "approve", "admin"],
        who: "desktop",
      })
      client = await DaemonClient.connect({
        target: { host: ep!.host, port: ep!.port },
        capability: cap,
        consumer: "desktop",
      })

      const opened = await client.interactive("session.open", {
        workMode: "DISCUSS",
        permissionMode: "auto",
      })
      expect(opened.ok).toBe(true)
      const sid = (opened.result as { sid: string }).sid

      const seen: ServerMessage[] = []
      client.on((e) => {
        if (e.kind === "message") seen.push(e.msg)
      })
      client.subscribe(sid, 0)
      await client.next((m) => m.t === "tail_marker", 5_000)

      const submitted = await client.interactive("turn.submit", {
        sid,
        prompt: "delegasikan",
      })
      expect(submitted.ok).toBe(true)

      await waitUntil(
        () =>
          seen.some(
            (m) => m.t === "event" && (m.event as { type?: string }).type === "turn.completed",
          ),
        12_000,
      )

      const events = seen
        .filter((m): m is Extract<ServerMessage, { t: "event" }> => m.t === "event")
        .map((m) => m.event as Record<string, unknown>)

      const failedTools = events.filter((ev) => ev.type === "tool.failed")
      expect(failedTools).toHaveLength(0)

      const completedSub = events.find(
        (ev) => ev.type === "tool.completed" && ev.toolCallId === "call_sub",
      )
      expect(completedSub).toBeDefined()
      expect(String(completedSub?.summary ?? "")).not.toContain("session factory not configured")

      // Sub-agen benar-benar menembak provider dengan prompt delegasi (bukan fail-closed).
      expect(
        provider
          .requests()
          .some((b) => JSON.stringify(b.messages ?? "").includes("Sub-agent probe")),
      ).toBe(true)
    } finally {
      if (client && !client.closed) {
        try {
          await client.control("daemon.shutdown", { reason: "test-cleanup" }, `stop-${Date.now()}`)
        } catch {}
        client.close()
      }
      if (!exited) {
        await Promise.race([exitPromise, Bun.sleep(2_000)])
      }
      if (!exited) {
        try {
          child.kill()
        } catch {}
        await Promise.race([exitPromise, Bun.sleep(2_000)])
      }
      provider.close()
    }
  })

  test("alignment Phase 1-3: metrics cumulative, unsubscribe, cancelSession brokers, untracked files, provider sync", async () => {
    const { dir, home } = workspace()
    isolateHome(home)
    writeFileSync(join(dir, "untracked-new.ts"), "export const x = 1\n", "utf8")
    Bun.spawnSync(["git", "init"], { cwd: dir, stdout: "ignore", stderr: "ignore" })

    const provider = startFakeProvider([{ kind: "text", text: "Metrik terukur!" }])
    writeProvider(home, provider.baseUrl)
    const providerConfigPath = join(home, ".minicode", "config.json")
    const providerConfig = JSON.parse(readFileSync(providerConfigPath, "utf8")) as {
      providers: Array<Record<string, unknown>>
    }
    providerConfig.providers[0]!.models = ["gpt-4o-mini", "gpt-4o", "gpt-5.4", "unknown-custom"]
    providerConfig.providers[0]!.contextWindows = { "gpt-4o": 128_000 }
    providerConfig.providers[0]!.reasoningEfforts = { "gpt-5.4": "high" }
    writeFileSync(providerConfigPath, JSON.stringify(providerConfig), "utf8")

    const started = await startDaemonHostedRuntime({ sub: [], getArg: noArg, cwd: dir })
    const cap = started.host.issueCapability({
      scopes: ["subscribe", "read:session", "control:session", "approve", "admin"],
      who: "desktop",
    })
    const client = await DaemonClient.connect({
      target: { host: "127.0.0.1", port: started.host.port },
      capability: cap,
      consumer: "desktop",
    })

    try {
      const opened = await client.interactive("session.open", {
        workMode: "DISCUSS",
        permissionMode: "auto",
      })
      expect(opened.ok).toBe(true)
      const sid1 = (opened.result as { sid: string }).sid

      const metaRes = await client.interactive("workspace.meta", { refresh: true })
      expect(metaRes.ok).toBe(true)
      const meta = metaRes.result as {
        files: string[]
        providers: Array<{
          id: string
          auth: string
          modelDetails?: Record<
            string,
            {
              contextWindowTokens?: number
              contextWindowSource?: string
              reasoningOptions: string[]
              reasoningEffort: string
            }
          >
        }>
      }
      expect(meta.files).toContain("untracked-new.ts")
      expect(meta.providers[0]?.auth).toBe("apikey")
      expect(meta.providers[0]?.modelDetails?.["gpt-4o"]?.contextWindowTokens).toBe(128_000)
      expect(meta.providers[0]?.modelDetails?.["gpt-5.4"]?.reasoningEffort).toBe("high")
      expect(meta.providers[0]?.modelDetails?.["gpt-5.4"]?.reasoningOptions).toEqual([
        "default",
        "low",
        "medium",
        "high",
      ])
      expect(meta.providers[0]?.modelDetails?.["unknown-custom"]?.contextWindowTokens).toBe(131_072)
      expect(meta.providers[0]?.modelDetails?.["unknown-custom"]?.contextWindowSource).toBe(
        "safe-default",
      )

      const effortSave = await client.interactive("config.save", {
        action: "model.reasoning",
        providerId: "fake",
        model: "gpt-5.4",
        effort: "low",
      })
      expect(effortSave.ok).toBe(true)
      const changedMeta = await client.interactive("workspace.meta", { refresh: true })
      expect(
        (changedMeta.result as typeof meta).providers[0]?.modelDetails?.["gpt-5.4"]
          ?.reasoningEffort,
      ).toBe("low")

      const deltas: ServerMessage[] = []
      client.on((e) => {
        if (e.kind === "message") deltas.push(e.msg)
      })
      client.subscribe(sid1, 0)
      await client.next((m) => m.t === "tail_marker", 5_000)

      await client.interactive("turn.submit", { sid: sid1, prompt: "cek metrik" })
      await waitUntil(
        () =>
          deltas.some(
            (m) => m.t === "event" && (m.event as { type?: string }).type === "turn.completed",
          ),
        8_000,
      )
      const metricsDeltas = deltas.filter(
        (m): m is Extract<ServerMessage, { t: "live_delta" }> =>
          m.t === "live_delta" && m.kind === "metrics",
      )
      expect(metricsDeltas.length).toBeGreaterThan(0)
      const lastMetric = metricsDeltas[metricsDeltas.length - 1]!.data as {
        totalTokens?: number
        contextTokens?: number
      }
      expect(typeof lastMetric.totalTokens).toBe("number")

      // Unsubscribe lalu cancelSession hanya membatalkan sesi sasaran.
      client.unsubscribe(sid1)
      const askBroker = new AskBroker({ propose: () => {} })
      let settledA = false
      const pA = askBroker.request({ sid: "sid-A", question: "Q1" }).then(() => {
        settledA = true
      })
      const pB = askBroker.request({ sid: "sid-B", question: "Q2" })
      expect(askBroker.cancelSession("sid-A")).toBe(1)
      await pA
      expect(settledA).toBe(true)
      expect(askBroker.listOpen("sid-B")).toHaveLength(1)
      askBroker.shutdownAll()
      await pB

      const syncRes = await client.interactive("config.save", { action: "provider.sync" })
      expect(syncRes.ok).toBe(true)

      // purgeExpired harus ikut menghapus folder attachments sesi yang kedaluwarsa.
      const attachDir = join(dir, ".minicode", "attachments", "sid_old")
      mkdirSync(attachDir, { recursive: true })
      writeFileSync(join(attachDir, "img.png"), "stub", "utf8")
      withSessionDb(dir, (db) => {
        db.prepare(
          "INSERT INTO sessions (id, created_at, updated_at, cwd) VALUES (?, ?, ?, ?)",
        ).run("sid_old", 1_000, 1_000, dir)
        purgeExpired(db, Date.now())
      })
      expect(existsSync(attachDir)).toBe(false)

      // ApprovalBroker.cancelSession membatalkan pending approval sesi target saja.
      const aprBroker = new ApprovalBroker({ incarnation: "i1", cwd: dir, propose: () => {} })
      const d1 = aprBroker.request({ sid: "sid-apr-1", tool: "edit", summary: "s1" })
      const d2 = aprBroker.request({ sid: "sid-apr-2", tool: "edit", summary: "s2" })
      await Bun.sleep(15)
      expect(aprBroker.cancelSession("sid-apr-1")).toBe(1)
      expect(await d1).toBe("deny")
      expect(aprBroker.listOpen("sid-apr-2")).toHaveLength(1)
      aprBroker.shutdownAll()
      await d2
    } finally {
      client.close()
      await started.host.shutdown("test-done")
      provider.close()
    }
  })
})
