// Desktop store: event terminal tool tanpa `tool.started` tetap membentuk
// activity (paritas dengan reducer presentasi), dan terminal kedua diabaikan.

import { describe, expect, test } from "bun:test"
import {
  applyDomainEventToStore,
  createInitialDesktopStore,
  type DesktopStoreState,
  findTurnActivity,
  resetForReplay,
  summarizeToolGroup,
} from "../src/mainview/store.ts"

function seedTurn(): DesktopStoreState {
  const st = createInitialDesktopStore()
  resetForReplay(st, "live", "sid-orphan")
  st.pendingSid = "sid-orphan"
  st.live = {
    sid: "sid-orphan",
    cwd: "/repo",
    workMode: "BUILD",
    permissionMode: "auto",
    model: "m",
    contextTokens: 0,
    contextWindow: 128_000,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    runState: { runId: "run-1", status: "RUNNING" },
    toolsCount: 0,
    openApprovals: [],
    openAsks: [],
    startupNotices: [],
  }
  applyDomainEventToStore(st, 1, "LIVE", {
    type: "user.message",
    turnId: 0,
    ts: 1000,
    text: "task",
  })
  applyDomainEventToStore(st, 2, "LIVE", { type: "turn.started", turnId: 0, ts: 1001 })
  return st
}

describe("Desktop store: event terminal tool yatim", () => {
  test("tool.denied tanpa tool.started membuat activity denied + masuk recap", () => {
    const st = seedTurn()
    applyDomainEventToStore(st, 3, "LIVE", {
      type: "tool.denied",
      turnId: 0,
      ts: 1100,
      toolCallId: "ghost-denied",
      reason: "bash-guard",
      message: "permission denied: bash-guard: missing required argument 'cmd'",
    })
    const turn = st.turns[0]!
    const item = findTurnActivity(turn, "ghost-denied")
    expect(item).toBeDefined()
    expect(item?.status).toBe("denied")
    expect(item?.denyReason).toBe("bash-guard")
    expect(item?.name).toBe("ghost-denied")
    expect(item?.errorMessage).toBeTruthy()
    expect(turn.segments.some((s) => s.kind === "tools" && s.items.includes(item!))).toBe(true)
    const summary = summarizeToolGroup(turn.activities)
    expect(summary.deniedCount).toBe(1)
    expect(summary.failedCount).toBe(0)
    expect(summary.status).toBe("failed")
  })

  test("tool.failed yatim membentuk activity failed + error terformat", () => {
    const st = seedTurn()
    applyDomainEventToStore(st, 3, "LIVE", {
      type: "tool.failed",
      turnId: 0,
      ts: 1150,
      toolCallId: "ghost-failed",
      durationMs: 5,
      cause: "exec",
      message: "boom failure",
      expandRef: { toolCallId: "ghost-failed", idx: 0 },
    })
    const turn = st.turns[0]!
    const item = findTurnActivity(turn, "ghost-failed")
    expect(item?.status).toBe("failed")
    expect(item?.outcome).toBe("failure")
    expect(item?.durationMs).toBe(5)
    expect(item?.errorMessage).toBeTruthy()
    expect(summarizeToolGroup(turn.activities).failedCount).toBe(1)
  })

  test("tool.cancelled yatim membentuk activity cancelled", () => {
    const st = seedTurn()
    applyDomainEventToStore(st, 3, "LIVE", {
      type: "tool.cancelled",
      turnId: 0,
      ts: 1200,
      toolCallId: "ghost-cancelled",
      reason: "user",
      outcome: "cancelled",
    })
    const item = findTurnActivity(st.turns[0]!, "ghost-cancelled")
    expect(item?.status).toBe("cancelled")
    expect(item?.outcome).toBe("cancelled")
    expect(summarizeToolGroup(st.turns[0]!.activities).warnCount).toBe(1)
  })

  test("tool.completed yatim menyimpan summary/receipt", () => {
    const st = seedTurn()
    applyDomainEventToStore(st, 3, "LIVE", {
      type: "tool.completed",
      turnId: 0,
      ts: 1250,
      toolCallId: "ghost-completed",
      durationMs: 12,
      outcome: "success",
      summary: "ok",
      receipt: { paths: ["src/a.ts"] },
    })
    const item = findTurnActivity(st.turns[0]!, "ghost-completed")
    expect(item?.status).toBe("completed")
    expect(item?.durationMs).toBe(12)
    expect(item?.summary).toBe("ok")
    expect(item?.receiptPaths).toEqual(["src/a.ts"])
    expect(summarizeToolGroup(st.turns[0]!.activities).completedCount).toBe(1)
  })

  test("terminal kedua untuk toolCallId sama diabaikan (bukan duplikat)", () => {
    const st = seedTurn()
    applyDomainEventToStore(st, 3, "LIVE", {
      type: "tool.denied",
      turnId: 0,
      ts: 1300,
      toolCallId: "ghost-dup",
      reason: "jail",
      message: "denied",
    })
    applyDomainEventToStore(st, 4, "LIVE", {
      type: "tool.failed",
      turnId: 0,
      ts: 1310,
      toolCallId: "ghost-dup",
      durationMs: 5,
      cause: "exec",
      message: "late failure",
      expandRef: { toolCallId: "ghost-dup", idx: 0 },
    })
    const turn = st.turns[0]!
    const matches = turn.activities.filter((a) => a.toolCallId === "ghost-dup")
    expect(matches).toHaveLength(1)
    expect(matches[0]!.status).toBe("denied")
    expect(matches[0]!.denyReason).toBe("jail")
  })

  test("regresi: tool.started normal lalu tool.completed tetap satu activity", () => {
    const st = seedTurn()
    applyDomainEventToStore(st, 3, "LIVE", {
      type: "tool.started",
      turnId: 0,
      ts: 1200,
      toolCallId: "tc-1",
      identity: { name: "read_file", qualified: "read_file" },
      argsSummary: { target: "src/a.ts" },
    })
    applyDomainEventToStore(st, 4, "LIVE", {
      type: "tool.completed",
      turnId: 0,
      ts: 1300,
      toolCallId: "tc-1",
      durationMs: 100,
      outcome: "success",
      summary: "done",
    })
    const turn = st.turns[0]!
    const matches = turn.activities.filter((a) => a.toolCallId === "tc-1")
    expect(matches).toHaveLength(1)
    expect(matches[0]).toMatchObject({
      name: "read_file",
      qualified: "read_file",
      target: "src/a.ts",
      status: "completed",
      tsStart: 1200,
      tsEnd: 1300,
      durationMs: 100,
      summary: "done",
    })
  })
})
