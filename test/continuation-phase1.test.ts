// Phase 1 otonomi: segmen yang dilanjutkan bukan kegagalan.
// Mengunci kontrak durable `turn.continued`, kolom ledger kind/continued_from,
// filter rewind, copy branch, dan decode replay.

import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { toPresentationEvent } from "../cli/bootstrap/presentation-bridge.ts"
import { createPresentationAdapter } from "../src/presentation/adapter.ts"
import { type DomainEvent, DURABILITY, type EventBusLike } from "../src/presentation/events.ts"
import { createInitialState, reduce } from "../src/presentation/reducer.ts"
import { acquireSessionWriter, releaseSessionWriter } from "../src/session/authority.ts"
import {
  appendPresentationEvents,
  beginSessionTurn,
  branchSession,
  deleteSession,
  ensureDefaultThread,
  isValidEventShapeForTest,
  listSessionTurnMetadata,
  listSessionTurns,
  loadPresentationEvents,
  saveSession,
  settleSessionTurn,
} from "../src/session/persistence.ts"
import { listUserTurns } from "../src/session/rewind.ts"
import { setSessionLocale } from "../src/ui/i18n/locale.ts"
import { stripAnsi } from "../src/ui/render/theme.ts"
import { Transcript } from "../src/ui/tui/transcript.ts"
import { createFakeBus } from "./helpers/tui-harness.ts"

const dirs: string[] = []
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "mc-cont-p1-"))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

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

test("adapter noteTurnContinued menerbitkan turn.continued durable dan reducer menandai continued", () => {
  const bus = fakeBus()
  const adapter = createPresentationAdapter(bus, { sessionId: "s1" })
  const events: DomainEvent[] = []
  adapter.onEvent((e) => events.push(e))
  bus.emit("turn:started", { turn: 0 })
  adapter.noteTurnContinued({
    stepLimit: 200,
    stepsUsed: 200,
    segmentIndex: 1,
    nextStepLimit: 400,
    turnId: 0,
  })
  const continued = events.find((e) => e.type === "turn.continued")
  expect(continued).toBeDefined()
  if (continued?.type !== "turn.continued") throw new Error("not continued")
  expect(continued.stepLimit).toBe(200)
  expect(continued.stepsUsed).toBe(200)
  expect(continued.nextStepLimit).toBe(400)
  expect(DURABILITY["turn.continued"]).toEqual({ durable: true, replayable: true })

  const ui = toPresentationEvent(continued)
  expect(ui?.type).toBe("turn.continued")
  expect(ui?.segmentIndex).toBe(1)

  let state = createInitialState("s1")
  for (const e of events) state = reduce(state, e)
  const turn = [...state.turns.values()].find((t) => t.turnId === 0)
  expect(turn?.status).toBe("continued")
  expect(turn?.error).toBeUndefined()
  adapter.dispose()
})

test("validator durable menolak payload turn.continued rusak", () => {
  const valid = {
    type: "turn.continued",
    stepLimit: 200,
    stepsUsed: 200,
    segmentIndex: 2,
    nextStepLimit: 400,
  }
  expect(isValidEventShapeForTest(valid)).toBe(true)
  expect(isValidEventShapeForTest({ ...valid, segmentIndex: 0 })).toBe(false)
  expect(isValidEventShapeForTest({ ...valid, stepLimit: "200" })).toBe(false)
  expect(isValidEventShapeForTest({ type: "turn.continued", stepLimit: 200 })).toBe(false)
})

test("transcript menampilkan turn.continued sebagai penanda non-error", () => {
  setSessionLocale("en")
  const bus = createFakeBus()
  let handler: ((event: unknown) => void) | undefined
  const t = new Transcript(bus as never, {
    onPresentationEvent: (next) => {
      handler = next as (event: unknown) => void
      return () => {
        handler = undefined
      }
    },
  })
  handler?.({ type: "turn.started", seq: 1, turnId: 0 })
  handler?.({
    type: "turn.continued",
    seq: 2,
    turnId: 0,
    stepLimit: 200,
    stepsUsed: 200,
    segmentIndex: 2,
    nextStepLimit: 400,
  })
  const lines = t.view(120, 20, 0).map(stripAnsi)
  const notice = lines.find((line) => line.includes("continuing segment 2 automatically"))
  expect(notice).toBeDefined()
  expect(notice).toContain("200")
  expect(lines.join("\n")).not.toContain("Send a follow-up")
})

test("pruning tidak menggeser snapshot user oleh segmen continuation (>5) dan rewind hanya user", async () => {
  const cwd = tempDir()
  const sid = "sess-p1-many"
  const dst = "sess-p1-many-branch"
  await saveSession(sid, cwd, "sys", [], undefined)
  const res = acquireSessionWriter({ sessionId: sid, cwd, bootId: "b1" })
  if (!res.ok) throw new Error("gagal lease")
  const { epoch, token } = res.admission
  try {
    ensureDefaultThread(sid, cwd, { expectedEpoch: epoch })
    const root = beginSessionTurn(
      sid,
      {
        runId: "run-root",
        prompt: "root task",
        beforeMessages: [{ role: "system", content: "snapshot root" }],
        beforeEventSeq: 0,
        kind: "user",
      },
      cwd,
      { expectedEpoch: epoch },
    )
    settleSessionTurn(sid, root.ordinal, "COMPLETED", null, cwd, { expectedEpoch: epoch })
    let prev = root.ordinal
    for (let i = 2; i <= 7; i++) {
      const seg = beginSessionTurn(
        sid,
        {
          runId: `run-seg-${i}`,
          prompt: `internal ${i}`,
          beforeMessages: [{ role: "user", content: "internal" }],
          beforeEventSeq: i - 1,
          kind: "continuation",
          continuedFrom: prev,
        },
        cwd,
        { expectedEpoch: epoch },
      )
      settleSessionTurn(sid, seg.ordinal, "COMPLETED", null, cwd, { expectedEpoch: epoch })
      prev = seg.ordinal
    }
    const all = listSessionTurns(sid, cwd)
    expect(all).toHaveLength(7)
    // Snapshot user tidak boleh tergusur oleh baris internal yang sudah dikosongkan.
    expect(all[0]!.beforeMessages.length).toBe(1)
    expect(all[0]!.beforeMessagesPruned).toBeUndefined()
    for (const row of all.slice(1)) expect(row.kind).toBe("continuation")
    expect(all.slice(1).every((row) => row.beforeMessages.length === 0)).toBe(true)
    expect(listUserTurns(sid, cwd).map((t) => t.prompt)).toEqual(["root task"])
    await branchSession(sid, dst, cwd, { beforeSeq: 0, beforeOrdinal: 1 })
    expect(listSessionTurns(dst, cwd)).toHaveLength(0)
    await deleteSession(dst, cwd)
    await branchSession(sid, dst, cwd, { beforeSeq: 0, beforeOrdinal: 2 })
    const kept = listSessionTurns(dst, cwd)
    expect(kept.map((row) => row.kind)).toEqual(["user"])
    expect(kept[0]!.prompt).toBe("root task")
    await deleteSession(dst, cwd)
  } finally {
    releaseSessionWriter(sid, token, cwd)
  }
})

test("persistence: kind/continued_from, rewind hanya user turns, copy branch, decode replay", async () => {
  const cwd = tempDir()
  const sid = "sess-p1"
  const dst = "sess-p1-branch"
  await saveSession(sid, cwd, "sys", [], undefined)
  const res = acquireSessionWriter({ sessionId: sid, cwd, bootId: "b1" })
  if (!res.ok) throw new Error("gagal lease")
  const { epoch, token } = res.admission
  try {
    ensureDefaultThread(sid, cwd, { expectedEpoch: epoch })
    const base = Date.now()
    await appendPresentationEvents(sid, cwd, [
      {
        eventSeq: 0,
        ts: base,
        sessionId: sid,
        turnId: 0,
        type: "turn.started",
        promptRef: "turn:0",
      },
      {
        eventSeq: 1,
        ts: base + 1,
        sessionId: sid,
        turnId: 0,
        type: "turn.continued",
        stepLimit: 200,
        stepsUsed: 200,
        segmentIndex: 1,
        nextStepLimit: 400,
      },
    ])
    const t1 = beginSessionTurn(
      sid,
      {
        runId: "run-1",
        prompt: "root task",
        beforeMessages: [],
        beforeEventSeq: 0,
        kind: "user",
      },
      cwd,
      { expectedEpoch: epoch },
    )
    settleSessionTurn(sid, t1.ordinal, "CONTINUED", null, cwd, { expectedEpoch: epoch })
    const t2 = beginSessionTurn(
      sid,
      {
        runId: "run-2",
        prompt: "internal continuation prompt",
        beforeMessages: [],
        beforeEventSeq: 2,
        kind: "continuation",
        continuedFrom: t1.ordinal,
      },
      cwd,
      { expectedEpoch: epoch },
    )
    settleSessionTurn(sid, t2.ordinal, "COMPLETED", null, cwd, { expectedEpoch: epoch })

    const all = listSessionTurns(sid, cwd)
    expect(all.map((t) => t.status)).toEqual(["CONTINUED", "COMPLETED"])
    expect(all.map((t) => t.kind)).toEqual(["user", "continuation"])
    expect(all[1]!.continuedFrom).toBe(1)
    const meta = listSessionTurnMetadata(sid, cwd)
    expect(meta.map((t) => t.kind)).toEqual(["user", "continuation"])

    expect(listUserTurns(sid, cwd).map((t) => t.prompt)).toEqual(["root task"])
    expect(listUserTurns(sid, cwd, { includeInternal: true }).map((t) => t.prompt)).toEqual([
      "root task",
      "internal continuation prompt",
    ])

    const loaded = loadPresentationEvents(sid, cwd)
    expect(loaded.some((e) => e.type === "turn.continued")).toBe(true)

    await branchSession(sid, dst, cwd, { beforeSeq: 0, beforeOrdinal: 3 })
    const copied = listSessionTurns(dst, cwd)
    expect(copied.length).toBe(2)
    expect(copied[1]!.kind).toBe("continuation")
    expect(copied[1]!.continuedFrom).toBe(1)
    await deleteSession(dst, cwd)
  } finally {
    releaseSessionWriter(sid, token, cwd)
  }
})
