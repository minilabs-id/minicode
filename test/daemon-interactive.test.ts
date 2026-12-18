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
import {
  appendPresentationEventsSync,
  createRun,
  ensureDefaultThread,
  getActiveRun,
  getSessionTitleMeta,
  loadPresentationEvents,
  purgeExpired,
  readWriterEpoch,
  saveSession,
  transitionRun,
} from "../src/session/persistence.ts"
import { TaskStore } from "../src/task/store.ts"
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
            mcpStatus?: unknown[]
          }
          expect(Array.isArray(m.mcpStatus)).toBe(true)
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
          // Rename operator: judul tersimpan berubah dan sumbernya `user` sehingga
          // auto-title model tidak boleh menimpanya lagi.
          const renameRes = await client2.interactive("session.manage", {
            sid,
            action: "rename",
            title: "  audit ui desktop  ",
          })
          expect(renameRes.ok).toBe(true)
          const renamedStored = (
            renameRes.result as { sessions: { stored: Array<{ sid: string; title?: string }> } }
          ).sessions.stored.find((s) => s.sid === sid)
          expect(renamedStored?.title).toBe("Audit ui desktop")
          expect(getSessionTitleMeta(sid, dir)).toEqual({
            title: "Audit ui desktop",
            source: "user",
          })
          // Judul kosong/placeholder ditolak, bukan menulis label generik.
          const badRename = await client2.interactive("session.manage", {
            sid,
            action: "rename",
            title: "   ",
          })
          expect(badRename.ok).toBe(false)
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

          // Edit dengan API key baru + models kosong saat endpoint /models offline harus mempertahankan daftar model lama.
          provider.close()
          const updEmpty = await client2.interactive("config.save", {
            action: "provider.save",
            keepExistingKey: false,
            provider: {
              id: "fake",
              baseUrl: provider.baseUrl,
              apiKey: "sk-updated-key",
              models: [],
              auth: "apikey",
            },
          })
          expect(updEmpty.ok).toBe(true)
          const meta3 = await client2.interactive("workspace.meta", {})
          expect(meta3.ok).toBe(true)
          const m3 = meta3.result as {
            providers: Array<{ id: string; hasApiKey: boolean; models: string[] }>
          }
          expect(m3.providers[0]!.hasApiKey).toBe(true)
          expect(m3.providers[0]!.models).toEqual(["gpt-4o", "gpt-4.1"])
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

  test("turn.submit idempotencyKey deduplikasi retry ambigu tanpa turn kedua", async () => {
    const { dir, home } = workspace()
    isolateHome(home)
    const provider = startFakeProvider([
      { kind: "text", text: "respons pertama" },
      { kind: "text", text: "respons kedua" },
    ])
    writeProvider(home, provider.baseUrl)
    try {
      const started = await startDaemonHostedRuntime({
        sub: [],
        getArg: noArg,
        cwd: dir,
      })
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
        const sid = (opened.result as { sid: string }).sid
        const seen: ServerMessage[] = []
        client.on((e) => {
          if (e.kind === "message") seen.push(e.msg)
        })
        client.subscribe(sid, 0)
        await client.next((m) => m.t === "tail_marker", 5_000)
        const completedCount = () =>
          seen.filter(
            (m): m is Extract<ServerMessage, { t: "event" }> =>
              m.t === "event" && (m.event as { type?: string }).type === "turn.completed",
          ).length

        const key = `idem-${Date.now()}`
        const first = await client.interactive("turn.submit", {
          sid,
          prompt: "pesan idem",
          idempotencyKey: key,
        })
        expect(first.ok).toBe(true)
        await waitUntil(() => completedCount() >= 1)
        const before = completedCount()

        // Retry submit ambigu (respons hilang) dengan key sama → dedup, tanpa turn baru.
        const retry = await client.interactive("turn.submit", {
          sid,
          prompt: "pesan idem",
          idempotencyKey: key,
        })
        expect(retry.ok).toBe(true)
        const retryResult = retry.result as { accepted?: boolean; deduplicated?: boolean }
        expect(retryResult.accepted).toBe(true)
        expect(retryResult.deduplicated).toBe(true)
        await Bun.sleep(400)
        expect(completedCount()).toBe(before)

        // Key baru setelah turn selesai → diterima sebagai turn baru.
        const fresh = await client.interactive("turn.submit", {
          sid,
          prompt: "pesan kedua",
          idempotencyKey: "kunci-lain",
        })
        expect(fresh.ok).toBe(true)
        expect((fresh.result as { deduplicated?: boolean }).deduplicated).toBeUndefined()
        await waitUntil(() => completedCount() >= before + 1)

        // Tanpa key → submit biasa tetap diterima (kompatibilitas klien lama).
        const plain = await client.interactive("turn.submit", { sid, prompt: "pesan tanpa key" })
        expect(plain.ok).toBe(true)
        expect((plain.result as { deduplicated?: boolean }).deduplicated).toBeUndefined()
      } finally {
        client.close()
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

  test("auto-retry 5xx dalam satu prompt hanya membuat 1 user.message, 1 turn.started, 0 turn.failed, dan 1 logicalTurn", async () => {
    const { dir, home } = workspace()
    isolateHome(home)
    let calls = 0
    const flakyServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path.endsWith("/models")) {
          return Response.json({ data: [{ id: "gpt-4o-mini" }] })
        }
        calls++
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { message: "temporary upstream outage" } }), {
            status: 500,
            headers: { "content-type": "application/json" },
          })
        }
        const sse = [
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Berhasil setelah retry" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("")
        return new Response(sse, { headers: { "content-type": "text/event-stream" } })
      },
    })
    const baseUrl = `http://127.0.0.1:${flakyServer.port}/v1`
    writeProvider(home, baseUrl)

    const started = await startDaemonHostedRuntime({
      sub: [],
      getArg: noArg,
      cwd: dir,
    })
    const cap = started.host.issueCapability({
      scopes: ["subscribe", "read:session", "control:session", "approve", "admin"],
      who: "desktop",
    })
    const client = await DaemonClient.connect({
      target: { host: "127.0.0.1", port: started.host.port },
      capability: cap,
      consumer: "desktop",
    })
    const events: Array<{ type?: string; turnId?: number; text?: string }> = []
    client.on((e) => {
      if (
        e.kind === "message" &&
        e.msg.t === "event" &&
        e.msg.event &&
        typeof e.msg.event === "object"
      ) {
        events.push(e.msg.event as { type?: string; turnId?: number; text?: string })
      }
    })
    try {
      const opened = await client.interactive("session.open", {
        workMode: "DISCUSS",
        permissionMode: "auto",
      })
      expect(opened.ok).toBe(true)
      const sid = (opened.result as { sid: string }).sid
      client.subscribe(sid, 0)
      await client.next((m) => m.t === "tail_marker", 5_000)

      const submitted = await client.interactive("turn.submit", {
        sid,
        prompt: "uji auto retry tunggal",
      })
      expect(submitted.ok).toBe(true)
      await waitUntil(() => events.some((e) => e.type === "turn.completed"), 15_000)

      expect(calls).toBeGreaterThanOrEqual(2)
      expect(events.filter((e) => e.type === "user.message")).toHaveLength(1)
      expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1)
      expect(events.filter((e) => e.type === "turn.failed")).toHaveLength(0)
      expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(1)

      const hist = await client.interactive("session.history", { sid })
      expect(hist.ok).toBe(true)
      const turns = (hist.result as { turns: Array<{ ordinal: number; prompt: string }> }).turns
      expect(turns).toHaveLength(1)
      expect(turns[0]!.prompt).toBe("uji auto retry tunggal")
    } finally {
      client.close()
      await started.host.shutdown("test-flaky-done")
      flakyServer.stop(true)
    }
  })

  test("session.history memangkas output tool besar & tidak menyertakan base64 dataUrl gambar", async () => {
    const { dir, home } = workspace()
    isolateHome(home)
    const provider = startFakeProvider([{ kind: "text", text: "ok" }])
    writeProvider(home, provider.baseUrl)

    const bigOutput = "A".repeat(20_000)
    const bigFileBody = "B".repeat(15_000)
    const started = await startDaemonHostedRuntime({ sub: [], getArg: noArg, cwd: dir })
    await saveSession(
      "sid-compact-history",
      dir,
      undefined,
      [
        {
          role: "user",
          content: [
            { type: "text", text: "cek gambar ini" },
            { type: "image", mime: "image/png", data: new Uint8Array([137, 80, 78, 71, 13, 10]) },
          ],
        },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "tc-1",
              name: "write_file",
              arguments: JSON.stringify({ path: "src/app.ts", content: bigFileBody }),
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "tc-1",
          content: bigOutput,
        },
      ],
      undefined,
    )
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
      const hist = await client.interactive("session.history", { sid: "sid-compact-history" })
      expect(hist.ok).toBe(true)
      const messages = (hist.result as { messages: Array<Record<string, unknown>> }).messages
      expect(messages).toHaveLength(3)

      const userParts = messages[0]!.content as Array<Record<string, unknown>>
      const imgPart = userParts.find((p) => p.type === "image")
      expect(imgPart).toBeDefined()
      expect(imgPart!.dataUrl).toBeUndefined()

      const tcArgs = JSON.parse(
        String((messages[1]!.toolCalls as Array<Record<string, unknown>>)[0]!.arguments),
      ) as Record<string, unknown>
      expect(tcArgs.path).toBe("src/app.ts")
      expect(String(tcArgs.content).length).toBeLessThan(300)

      const toolContent = String(messages[2]!.content)
      expect(toolContent.length).toBeLessThanOrEqual(1_025)
    } finally {
      client.close()
      await started.host.shutdown("test-compact-done")
      provider.close()
    }
  })

  test("sinkronisasi CLI-Daemon: dead-PID auto-takeover, live-PID LEASE_LOST, session.release, session.forceStop, dan appendPresentationEventsSync", async () => {
    const { dir, home } = workspace()
    isolateHome(home)
    const provider = startFakeProvider([{ kind: "text", text: "ok" }])
    writeProvider(home, provider.baseUrl)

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
    // Spawn anak tidur sementara sebagai proses eksternal hidup untuk menguji konflik CLI hidup.
    const aliveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], {
      stdio: "ignore",
      windowsHide: true,
    })
    try {
      await saveSession(
        "sid-dead-cli",
        dir,
        undefined,
        [{ role: "user", content: "prompt sebelum crash" }],
        undefined,
      )
      const epochDead = readWriterEpoch("sid-dead-cli", dir)
      const threadDead = ensureDefaultThread("sid-dead-cli", dir, { expectedEpoch: epochDead })
      const deadRun = createRun("sid-dead-cli", threadDead.thread_id, dir, {
        expectedEpoch: epochDead,
      })
      transitionRun(deadRun.run_id, "RUNNING", dir, { expectedEpoch: epochDead })

      // Simulasikan lease aktif milik PID mati (seperti CLI ditutup lewat X di Windows).
      const store = new TaskStore(dir)
      store.acquireSessionAuthority("sid-dead-cli", "cli:dead:999999", 600_000, Date.now())
      withSessionDb(dir, () => {})
      // Paksa owner_pid ke PID yang pasti tidak hidup.
      const { Database } = await import("bun:sqlite")
      const tdb = new Database(join(dir, ".minicode", "tasks.db"))
      try {
        tdb
          .prepare("UPDATE session_authority SET owner_pid = 999999 WHERE session_id = ?")
          .run("sid-dead-cli")
      } finally {
        tdb.close()
      }

      // 1. session.listAll menandai PID mati sebagai staleDeadLease & TIDAK pernah running=true.
      const listBefore = await client.interactive("session.listAll", {})
      expect(listBefore.ok).toBe(true)
      const storedBefore = (
        listBefore.result as {
          stored: Array<{
            sid: string
            activeOwner?: { alive: boolean; running: boolean; staleDeadLease?: boolean }
          }>
        }
      ).stored
      const deadItem = storedBefore.find((s) => s.sid === "sid-dead-cli")
      expect(deadItem?.activeOwner?.alive).toBe(false)
      expect(deadItem?.activeOwner?.running).toBe(false)
      expect(deadItem?.activeOwner?.staleDeadLease).toBe(true)

      // 2. session.open pada sesi bekas PID mati harus auto-takeover & men-tombstone runs!
      const openedDead = await client.interactive("session.open", { resumeId: "sid-dead-cli" })
      expect(openedDead.ok).toBe(true)
      expect(getActiveRun("sid-dead-cli", dir)).toBeNull()

      // 3. session.forceStop pada sesi idle mengembalikan status otoritatif non-RUNNING.
      const forcedIdle = await client.interactive("session.forceStop", { sid: "sid-dead-cli" })
      expect(forcedIdle.ok).toBe(true)
      expect(
        (forcedIdle.result as { runState: { status: string | null } }).runState.status,
      ).not.toBe("RUNNING")

      // 4. session.release melepas sesi idle daemon secara bersih agar CLI bisa masuk.
      const released = await client.interactive("session.release", {
        sid: "sid-dead-cli",
        reason: "cli-handoff",
      })
      expect(released.ok).toBe(true)
      expect((released.result as { released: boolean }).released).toBe(true)

      // 5. Sesi dengan lease PID hidup eksternal → session.open mengembalikan LEASE_LOST ber-detail!
      await saveSession(
        "sid-live-cli",
        dir,
        undefined,
        [{ role: "user", content: "sedang dibuka di CLI" }],
        undefined,
      )
      store.acquireSessionAuthority("sid-live-cli", "cli:live:child", 600_000, Date.now())
      const tdb2 = new Database(join(dir, ".minicode", "tasks.db"))
      try {
        tdb2
          .prepare("UPDATE session_authority SET owner_pid = ? WHERE session_id = ?")
          .run(aliveChild.pid ?? 1, "sid-live-cli")
      } finally {
        tdb2.close()
      }

      const openLive = await client.interactive("session.open", { resumeId: "sid-live-cli" })
      expect(openLive.ok).toBe(false)
      expect(openLive.refusal?.code).toBe("LEASE_LOST")
      expect(openLive.refusal?.detail?.ownerAlive).toBe(true)
      expect(openLive.refusal?.detail?.ownerPid).toBe(aliveChild.pid ?? 1)

      // 6. appendPresentationEventsSync menulis event terminal turn.cancelled secara sinkron.
      const epochLive = readWriterEpoch("sid-live-cli", dir)
      const syncStats = appendPresentationEventsSync(
        "sid-live-cli",
        dir,
        [
          {
            v: 1,
            sessionId: "sid-live-cli",
            eventSeq: 1,
            turnId: 1,
            ts: Date.now(),
            type: "turn.cancelled",
            reason: "user",
          },
        ],
        { expectedEpoch: epochLive },
      )
      expect(syncStats.written).toBe(1)
      const loadedEvs = loadPresentationEvents("sid-live-cli", dir)
      expect(loadedEvs.some((e) => e.type === "turn.cancelled")).toBe(true)
    } finally {
      try {
        aliveChild.kill()
      } catch {}
      client.close()
      await started.host.shutdown("test-sync-done")
      provider.close()
    }
  })

  test("pengaturan model, workMode, dan permissionMode melekat per sesi dan tidak bocor saat pindah atau restart daemon", async () => {
    const { dir, home } = workspace()
    isolateHome(home)
    const provider = startFakeProvider([
      { kind: "text", text: "Balasan sesi A" },
      { kind: "text", text: "Balasan sesi B" },
    ])
    writeProvider(home, provider.baseUrl)

    const connectTo = async (ep: {
      host: string
      port: number
      bootstrap: string
      incarnation: string
    }) => {
      const cap = issueCapabilityFromEndpoint(ep, {
        scopes: ["subscribe", "read:session", "control:session", "approve", "admin"],
        who: "desktop",
      })
      return DaemonClient.connect({
        target: { host: ep.host, port: ep.port },
        capability: cap,
        consumer: "desktop",
      })
    }

    const started = await startDaemonHostedRuntime({ sub: [], getArg: noArg, cwd: dir })
    const ep = readEndpoint(dir)!
    let client = await connectTo(ep)
    let sidA = ""
    let sidB = ""

    try {
      // 1. Sesi A: set model gpt-4o, mode BUILD, permission ask, lalu jalankan 1 turn agar tersimpan ke SQLite.
      const openA = await client.interactive("session.open", { createNew: true })
      expect(openA.ok).toBe(true)
      sidA = (openA.result as { sid: string }).sid
      await client.interactive("model.set", { sid: sidA, model: "fake::gpt-4o" })
      await client.interactive("mode.set", { sid: sidA, workMode: "BUILD", permissionMode: "ask" })
      const turnA = await client.interactive("turn.submit", { sid: sidA, prompt: "pesan A" })
      expect(turnA.ok).toBe(true)
      await waitUntil(() => {
        const s = started.host.telemetry
        void s
        return true
      })
      // Tunggu sampai turn A selesai.
      for (let i = 0; i < 80; i++) {
        const st = await client.control("session.status", { sid: sidA }, `st-a-${i}`)
        if (st.ok && (st.result as { runStatus?: string | null })?.runStatus !== "RUNNING") {
          break
        }
        await Bun.sleep(40)
      }

      // 2. Sesi B: ganti ke gpt-4o-mini, DISCUSS, unrestricted.
      const openB = await client.interactive("session.open", { createNew: true })
      expect(openB.ok).toBe(true)
      sidB = (openB.result as { sid: string }).sid
      expect(sidB).not.toBe(sidA)
      await client.interactive("model.set", { sid: sidB, model: "fake::gpt-4o-mini" })
      await client.interactive("mode.set", {
        sid: sidB,
        workMode: "DISCUSS",
        permissionMode: "unrestricted",
      })

      // 3. Pindah balik ke Sesi A: tidak boleh ketimpa pilihan Sesi B!
      const backA = await client.interactive("session.open", { sid: sidA })
      expect(backA.ok).toBe(true)
      expect(backA.result).toMatchObject({
        sid: sidA,
        model: "fake::gpt-4o",
        workMode: "BUILD",
        permissionMode: "ask",
      })

      // 4. Pindah ke Sesi B: tetap mempertahankan setelan Sesi B!
      const backB = await client.interactive("session.open", { sid: sidB })
      expect(backB.ok).toBe(true)
      expect(backB.result).toMatchObject({
        sid: sidB,
        model: "fake::gpt-4o-mini",
        workMode: "DISCUSS",
        permissionMode: "unrestricted",
      })
    } finally {
      client.close()
      await started.host.shutdown("test-per-session-1")
    }

    // 5. Restart daemon penuh & resume Sesi A dari SQLite: model + workMode + permissionMode pulih utuh.
    const restarted = await startDaemonHostedRuntime({ sub: [], getArg: noArg, cwd: dir })
    client = await connectTo(readEndpoint(dir)!)
    try {
      const resumedA = await client.interactive("session.open", { resumeId: sidA })
      expect(resumedA.ok).toBe(true)
      expect(resumedA.result).toMatchObject({
        sid: sidA,
        model: "fake::gpt-4o",
        workMode: "BUILD",
        permissionMode: "ask",
      })
    } finally {
      client.close()
      await restarted.host.shutdown("test-per-session-2")
      provider.close()
    }
  })
})
