// Audit fix: SATU baris progres live selama turn (step.started / plan.updated).
// Fokus di sini adalah RANTAI event, bukan rendering TUI (diuji tui-app.test.ts):
// kernel step:started → DomainEvent durable → bridge → UiPresentationEvent.
// Hermetic: fake bus lokal, tanpa TTY/jaringan.

import { describe, expect, test } from "bun:test"
import { toPresentationEvent } from "../cli/bootstrap/presentation-bridge.ts"
import { compactDiagnosticMessage, createPresentationAdapter } from "../src/presentation/adapter.ts"
import { type DomainEvent, DURABILITY, type EventBusLike } from "../src/presentation/events.ts"
import { createInitialState, reduce } from "../src/presentation/reducer.ts"

function fakeBus(): EventBusLike & { emit: (type: string, payload: unknown) => void } {
  const handlers = new Map<string, Set<(e: any) => void>>()
  return {
    on(type, handler) {
      const set = handlers.get(type) ?? new Set<(e: any) => void>()
      set.add(handler)
      handlers.set(type, set)
      return () => set.delete(handler)
    },
    emit(type, payload) {
      const set = handlers.get(type)
      if (set) for (const h of [...set]) h(payload)
    },
  }
}

function collect(adapter: ReturnType<typeof createPresentationAdapter>): DomainEvent[] {
  const out: DomainEvent[] = []
  adapter.onEvent((e) => out.push(e))
  return out
}

describe("live progress — rantai step.started", () => {
  test("adapter menerbitkan step.started durable dari step:started kernel", () => {
    const bus = fakeBus()
    const adapter = createPresentationAdapter(bus, { sessionId: "s1" })
    const events = collect(adapter)

    bus.emit("turn:started", { turn: 1 })
    // Kernel mengirim indeks 0-based dan TIDAK punya `total` — jalur ini wajib
    // jujur (tanpa pecahan) alih-alih mengarang angka.
    bus.emit("step:started", { step: { index: 1, toolCalls: [], results: [] } })

    // Emit bus = sinkron; handler adapter langsung publish DomainEvent.
    const steps = events.filter((e) => e.type === "step.started")
    expect(steps).toHaveLength(1)
    const step = steps[0]
    expect(step?.type).toBe("step.started")
    expect(step).toMatchObject({ step: 1, sessionId: "s1", turnId: 1 })
    if (step?.type !== "step.started") throw new Error("unreachable")
    expect(step.total).toBeUndefined()
    expect(step.label).toBe("step 2") // 0-based → tampil 1-based
    expect(DURABILITY["step.started"]).toEqual({ durable: true, replayable: true })

    // Jalur dengan total (additive) tetap diteruskan apa adanya.
    bus.emit("step:started", { step: { index: 2, total: 5, toolCalls: [], results: [] } })
    const withTotal = events.filter((e) => e.type === "step.started").at(-1)
    expect(withTotal).toMatchObject({ step: 2, total: 5, label: "step 3/5" })
    adapter.dispose()
  })

  test("step informatif saja: tak mengubah konsentrasi tool/activities", () => {
    const bus = fakeBus()
    const adapter = createPresentationAdapter(bus, { sessionId: "s1" })
    const events = collect(adapter)
    bus.emit("turn:started", { turn: 1 })
    bus.emit("step:started", { step: { index: 0, toolCalls: [], results: [] } })

    const state = createInitialState("s1")
    for (const e of events) reduce(state, e)

    // Durable → seq naik (cache snapshot UI ter-invalidasi), TANPA entry tool.
    const step = events.find((e) => e.type === "step.started")
    if (!step) throw new Error("step.started tidak terbit")
    expect(state.seq).toBe(step.eventSeq)
    expect(state.activities.size).toBe(0)
    adapter.dispose()
  })

  test("bridge memetakan step.started tanpa drop", () => {
    const bus = fakeBus()
    const adapter = createPresentationAdapter(bus, { sessionId: "s1" })
    const events = collect(adapter)
    bus.emit("turn:started", { turn: 1 })
    bus.emit("step:started", { step: { index: 3, total: 7, toolCalls: [], results: [] } })
    const step = events.find((e) => e.type === "step.started")
    if (!step) throw new Error("step.started tidak terbit")

    const projected = toPresentationEvent(step)
    expect(projected).not.toBeNull()
    expect(projected?.type).toBe("step.started")
    expect(projected).toMatchObject({ step: 3, total: 7, sessionId: "s1" })
    adapter.dispose()
  })

  test("step.started bertahan di decode replay persistence (v7.27)", async () => {
    // Event durable yang tak bisa di-decode saat replay = baris hilang di resume.
    // decodePresentationEvent memakai isValidEventShape dengan default false.
    const raw = {
      eventSeq: 7,
      ts: 1000,
      sessionId: "s1",
      turnId: 1,
      v: 1,
      type: "step.started",
      step: 2,
      total: 5,
      label: "step 3/5",
    }
    // isValidEventShape adalah validator yang dipakai decodePresentationEvent;
    // test ini mengunci kontrak shape-nya lewat healthy vs corrupt variants.
    const { isValidEventShapeForTest } = await import("../src/session/persistence.ts")
    expect(isValidEventShapeForTest(raw)).toBe(true)
    expect(isValidEventShapeForTest({ ...raw, step: -1 })).toBe(false)
    expect(isValidEventShapeForTest({ ...raw, total: 0 })).toBe(false)

    // reasoning.completed menyimpan { truncated, expandRef } tanpa `text` — tidak boleh ditolak saat replay.
    const reasoningDone = {
      eventSeq: 40058,
      ts: 1796713573471,
      sessionId: "sess-1",
      turnId: 23,
      v: 1,
      type: "reasoning.completed",
      truncated: false,
      expandRef: { toolCallId: "reasoning:sess-1:23", idx: 0, kind: "reasoning" },
    }
    expect(isValidEventShapeForTest(reasoningDone)).toBe(true)
    expect(isValidEventShapeForTest({ ...reasoningDone, truncated: "no" })).toBe(false)
    expect(isValidEventShapeForTest({ ...reasoningDone, expandRef: undefined })).toBe(false)
  })

  test("compactDiagnosticMessage meringkas HTML 502 Cloudflare menjadi 1 baris pendek di diagnostic.raised", () => {
    const html502 =
      'server error (502): <!DOCTYPE html>\n<html lang="en">\n<head><title>api.example.com | 502: Bad gateway</title></head>\n<body>' +
      '<div class="cf-error">'.repeat(200) +
      "</body></html>"
    const compact = compactDiagnosticMessage(html502)
    expect(compact.length).toBeLessThanOrEqual(240)
    expect(compact).toContain("502")
    expect(compact).toContain("Bad gateway")
    expect(compact.toLowerCase()).not.toContain("<!doctype")
    expect(compact).not.toContain("<div")

    const bus = fakeBus()
    const adapter = createPresentationAdapter(bus, { sessionId: "s-html" })
    const events = collect(adapter)
    bus.emit("turn:started", { turn: 1 })
    bus.emit("provider:extension", { kind: "error", data: { message: html502 } })
    const diag = events.find((e) => e.type === "diagnostic.raised")
    expect(diag).toBeDefined()
    if (diag?.type !== "diagnostic.raised") throw new Error("unreachable")
    expect(diag.message.length).toBeLessThanOrEqual(240)
    expect(diag.message.toLowerCase()).not.toContain("<!doctype")

    adapter.noteRunSettled(new Error(html502), { aborted: false, parentAborted: false })
    const failed = events.find((e) => e.type === "turn.failed")
    expect(failed).toBeDefined()
    if (failed?.type !== "turn.failed") throw new Error("unreachable")
    expect(failed.error.message.toLowerCase()).not.toContain("<!doctype")
    expect(failed.error.message).toContain("502")
    adapter.dispose()
  })

  test("saveSession tanpa pesan baru tidak melempar RUN_CURSOR_FOREIGN & settleSessionTurn memangkas before_messages", async () => {
    const { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { acquireSessionWriter } = await import("../src/session/authority.ts")
    const {
      beginSessionTurn,
      createRun,
      ensureDefaultThread,
      listSessionTurns,
      saveSession,
      settleSessionTurn,
      transitionRun,
    } = await import("../src/session/persistence.ts")
    const { rotateDaemonLogIfOversized } = await import("../src/daemon/launcher.ts")

    const dir = mkdtempSync(join(tmpdir(), "minicode-backend-audit-"))
    try {
      const sid = "sess-cursor-prune"
      const adm = acquireSessionWriter({ sessionId: sid, cwd: dir, bootId: "b1" })
      expect(adm.ok).toBe(true)
      const epoch = adm.ok ? adm.admission.epoch : 1
      await saveSession(sid, dir, "sys", [], {}, { expectedEpoch: epoch })
      const thread = ensureDefaultThread(sid, dir)

      // Run 1 selesai menulis 2 pesan (last_msg_seq = 1).
      const run1 = createRun(sid, thread.thread_id, dir, { expectedEpoch: epoch })
      const msgs1 = [
        { role: "user", content: "halo" },
        { role: "assistant", content: "hai" },
      ]
      const t1 = beginSessionTurn(
        sid,
        { runId: run1.run_id, prompt: "halo", beforeMessages: [], beforeEventSeq: 0 },
        dir,
        { expectedEpoch: epoch },
      )
      await saveSession(sid, dir, "sys", msgs1, {}, { expectedEpoch: epoch, runId: run1.run_id })
      settleSessionTurn(sid, t1.ordinal, "COMPLETED", null, dir, { expectedEpoch: epoch })
      transitionRun(run1.run_id, "COMPLETED", dir, { expectedEpoch: epoch })

      // Run 2 gagal dini sebelum menulis pesan baru → saveSession ulang msgs1 tidak boleh throw RUN_CURSOR_FOREIGN.
      const run2 = createRun(sid, thread.thread_id, dir, { expectedEpoch: epoch })
      const t2 = beginSessionTurn(
        sid,
        { runId: run2.run_id, prompt: "gagal", beforeMessages: msgs1, beforeEventSeq: 1 },
        dir,
        { expectedEpoch: epoch },
      )
      await saveSession(sid, dir, "sys", msgs1, {}, { expectedEpoch: epoch, runId: run2.run_id })
      settleSessionTurn(sid, t2.ordinal, "FAILED", null, dir, { expectedEpoch: epoch })
      transitionRun(run2.run_id, "FAILED", dir, { expectedEpoch: epoch })

      // Turn 2 FAILED tanpa pesan baru harus langsung mengosongkan before_messages agar tidak menggandakan MB.
      const turnsAfterFail = listSessionTurns(sid, dir)
      expect(turnsAfterFail[1]!.beforeMessages).toEqual([])
      expect(turnsAfterFail[1]!.beforeMessagesPruned).toBe(true)

      // Batas kumulatif 2 MiB untuk turn COMPLETED besar: turn lama dipangkas walau jumlahnya <= 5.
      // Pakai 45 pesan × ~30 KB (~1,35 MiB per turn) agar 2 salinan > 2 MiB.
      const bigPayload = Array.from({ length: 45 }, (_, k) => ({
        role: "user",
        content: `msg-${k}-${"z".repeat(30_000)}`,
      }))
      for (let i = 3; i <= 5; i++) {
        const r = createRun(sid, thread.thread_id, dir, { expectedEpoch: epoch })
        const lt = beginSessionTurn(
          sid,
          { runId: r.run_id, prompt: `big-${i}`, beforeMessages: bigPayload, beforeEventSeq: i },
          dir,
          { expectedEpoch: epoch },
        )
        settleSessionTurn(sid, lt.ordinal, "COMPLETED", null, dir, { expectedEpoch: epoch })
        transitionRun(r.run_id, "COMPLETED", dir, { expectedEpoch: epoch })
      }
      const turnsAfterBig = listSessionTurns(sid, dir)
      const nonEmptyBig = turnsAfterBig.filter((t) => t.beforeMessages.length > 0)
      expect(nonEmptyBig.length).toBe(1)
      expect(nonEmptyBig[0]!.ordinal).toBe(5)

      // Rotasi daemon.log ketika melampaui batas ukuran.
      const logPath = join(dir, "daemon.log")
      writeFileSync(logPath, "small", "utf8")
      expect(rotateDaemonLogIfOversized(logPath, 1024)).toBe(false)
      writeFileSync(logPath, "x".repeat(2048), "utf8")
      expect(rotateDaemonLogIfOversized(logPath, 1024)).toBe(true)
      expect(existsSync(logPath)).toBe(false)
      expect(readFileSync(`${logPath}.prev`, "utf8").length).toBe(2048)
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })
})
