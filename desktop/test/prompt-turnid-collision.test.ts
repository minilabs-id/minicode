// Regresi prompt hilang dari histori saat turnId user.message bentrok dengan
// turn lama (drift setelah resume sesi dengan sisa `turns` legacy).
// Prompt baru wajib tetap tampil sebagai turn sendiri; turn lama dipertahankan
// dengan id sintetis dan respons turn baru menempel ke turn prompt baru.

import { describe, expect, test } from "bun:test"

import {
  applyDomainEventToStore,
  createInitialDesktopStore,
  pushOptimisticUserTurn,
  type DesktopLiveSummary,
  type DesktopStoreState,
} from "../src/mainview/store.ts"

const SID = "sid-turnid-collision"

function liveBase(): DesktopLiveSummary {
  return {
    sid: SID,
    cwd: "/repo",
    workMode: "BUILD",
    permissionMode: "auto",
    model: "m",
    contextTokens: 0,
    contextWindow: 128_000,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    runState: { runId: null, status: null },
    toolsCount: 0,
    openApprovals: [],
    openAsks: [],
    startupNotices: [],
  }
}

function storeWithOldTurn(): DesktopStoreState {
  const st = createInitialDesktopStore()
  st.live = liveBase()
  st.pendingSid = SID
  applyDomainEventToStore(st, 1, "REPLAY", {
    type: "user.message",
    turnId: 0,
    ts: 1000,
    text: "prompt lama",
  })
  applyDomainEventToStore(st, 2, "REPLAY", { type: "turn.started", turnId: 0, ts: 1001 })
  applyDomainEventToStore(st, 3, "REPLAY", {
    type: "model.completed",
    turnId: 0,
    ts: 1002,
    text: "jawaban lama",
  })
  applyDomainEventToStore(st, 4, "REPLAY", {
    type: "turn.completed",
    turnId: 0,
    ts: 1003,
    summary: { durationMs: 2 },
  })
  return st
}

describe("prompt baru tidak hilang saat turnId bentrok dengan turn lama", () => {
  test("prompt beda dengan turn lama tetap tampil dan respons menempel ke prompt baru", () => {
    const st = storeWithOldTurn()
    const optimistic = pushOptimisticUserTurn(st, "prompt baru")
    expect(optimistic.optimistic).toBe(true)

    applyDomainEventToStore(st, 5, "LIVE", {
      type: "user.message",
      turnId: 0,
      ts: 2000,
      text: "prompt baru",
    })

    expect(st.turns.some((t) => t.optimistic)).toBe(false)
    const active = st.turns.find((t) => t.turnId === 0)
    expect(active?.userPrompt).toBe("prompt baru")
    const old = st.turns.find((t) => t.userPrompt === "prompt lama")
    expect(old).toBeDefined()
    expect(old?.turnId).not.toBe(0)
    expect(st.turns.filter((t) => t.turnId === 0)).toHaveLength(1)

    applyDomainEventToStore(st, 6, "LIVE", { type: "turn.started", turnId: 0, ts: 2001 })
    applyDomainEventToStore(st, 7, "LIVE", {
      type: "model.completed",
      turnId: 0,
      ts: 2002,
      text: "jawaban baru",
    })
    applyDomainEventToStore(st, 8, "LIVE", {
      type: "turn.completed",
      turnId: 0,
      ts: 2003,
      summary: { durationMs: 2 },
    })

    const newTurn = st.turns.find((t) => t.userPrompt === "prompt baru")
    expect(newTurn?.assistantText).toBe("jawaban baru")
    expect(newTurn?.status).toBe("completed")
    const oldAfter = st.turns.find((t) => t.userPrompt === "prompt lama")
    expect(oldAfter?.assistantText).toBe("jawaban lama")
    expect(oldAfter?.status).toBe("completed")
    expect(new Set(st.turns.map((t) => t.turnId)).size).toBe(st.turns.length)
  })
})
