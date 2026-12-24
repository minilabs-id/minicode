import { describe, expect, test } from "bun:test"
import {
  applyEarlierHistoryPage,
  createInitialDesktopStore,
  hydrateFromSessionState,
} from "../src/mainview/store.ts"

function baseDto(sid: string, messages: unknown[], turns: any[], window?: any): any {
  return {
    daemon: { alive: true, cwd: "/repo", port: 1, incarnation: "i", pid: 1, connected: true },
    live: {
      sid,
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
    },
    messages,
    turns,
    usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turnCount: 2, cost: null },
    lang: "id",
    ...(window ? { historyWindow: window } : {}),
  }
}

describe("Desktop history pagination", () => {
  test("hydrate menyimpan historyWindow dan page lebih lama disisipkan di depan dengan ID global", () => {
    const sid = "sid-page"
    const st = createInitialDesktopStore()
    const window = {
      fromSeq: 4,
      fromEventSeq: 21,
      fromOrdinal: 12,
      hasMore: true,
      nextBeforeOrdinal: 12,
      turnLimit: 2,
      totalTurns: 12,
    }
    hydrateFromSessionState(
      st,
      baseDto(
        sid,
        [
          { role: "user", content: "prompt 12" },
          { role: "assistant", content: "jawaban 12" },
          { role: "user", content: "prompt 13" },
          { role: "assistant", content: "jawaban 13" },
        ],
        [
          { ordinal: 12, turnId: 11, prompt: "prompt 12", ts: 120, eventSeq: 21 },
          { ordinal: 13, turnId: 12, prompt: "prompt 13", ts: 130, eventSeq: 31 },
        ],
        window,
      ),
    )
    expect(st.historyWindow?.hasMore).toBe(true)
    const added = applyEarlierHistoryPage(st, {
      ok: true,
      messages: [
        { role: "user", content: "prompt 10" },
        { role: "assistant", content: "jawaban 10" },
        { role: "user", content: "prompt 11" },
        { role: "assistant", content: "jawaban 11" },
      ],
      turns: [
        { ordinal: 10, turnId: 9, prompt: "prompt 10", ts: 100, eventSeq: 1 },
        { ordinal: 11, turnId: 10, prompt: "prompt 11", ts: 110, eventSeq: 11 },
      ],
      historyWindow: {
        fromSeq: 0,
        fromEventSeq: 1,
        fromOrdinal: 10,
        hasMore: false,
        nextBeforeOrdinal: null,
        turnLimit: 2,
        totalTurns: 12,
      },
    })
    expect(added).toBe(2)
    expect(st.turns.map((t) => t.turnId)).toEqual([9, 10, 11, 12])
    expect(st.turns.map((t) => t.userPrompt)).toEqual([
      "prompt 10",
      "prompt 11",
      "prompt 12",
      "prompt 13",
    ])
    expect(st.durableTurns.map((d) => d.ordinal)).toEqual([10, 11, 12, 13])
    expect(st.historyWindow?.hasMore).toBe(false)
  })
})
