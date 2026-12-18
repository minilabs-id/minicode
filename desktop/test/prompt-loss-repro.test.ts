// Reproduksi dua keluhan lapangan (2026-12-14):
//   1. Prompt yang baru dikirim "hilang" saat replay/hydrate datang lebih dulu.
//   2. Setelah turn selesai, baris sesi tetap berkilau "running" dan penanda
//      selesai tidak pernah muncul karena event terminal tiba sebagai REPLAY
//      (store sengaja tidak mengubah `live.runState` untuk event replay).

import { describe, expect, test } from "bun:test"

import {
  applyReplayBatchToStore,
  createInitialDesktopStore,
  pushOptimisticUserTurn,
  preserveLocalOptimisticTurns,
  reconcileSettledRunAfterReplay,
  resetForReplay,
  setStreamPhase,
} from "../src/mainview/store.ts"
import type { DesktopLiveSummary, DesktopStoreState } from "../src/mainview/store.ts"

function liveRunning(sid: string): DesktopLiveSummary {
  return {
    sid,
    cwd: "/tmp/ws",
    workMode: "DISCUSS",
    permissionMode: "auto",
    model: "m",
    contextTokens: 0,
    contextWindow: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
    runState: { runId: "run_1", status: "RUNNING", startedAt: 1000 },
  } as DesktopLiveSummary
}

function storeWithLive(sid: string): DesktopStoreState {
  const st = createInitialDesktopStore()
  st.live = liveRunning(sid)
  st.pendingSid = sid
  return st
}

describe("prompt yang dikirim tidak hilang", () => {
  test("turn optimistik bertahan saat replay tidak memuat turn itu", () => {
    const st = storeWithLive("s1")
    pushOptimisticUserTurn(st, "halo dunia")

    resetForReplay(st, "replay", "s1")
    // Replay hanya memuat turn LAMA; turn baru belum masuk batch replay.
    applyReplayBatchToStore(st, [
      {
        seq: 1,
        provenance: "REPLAY",
        event: { type: "turn.started", turnId: 1, ts: 2000 },
      },
      {
        seq: 2,
        provenance: "REPLAY",
        event: { type: "turn.completed", turnId: 1, ts: 3000, summary: {} },
      },
    ])
    setStreamPhase(st, "live")

    expect(st.turns.some((t) => t.userPrompt === "halo dunia")).toBe(true)
  })

  test("preserveLocalOptimisticTurns tidak menggandakan turn yang sama", () => {
    const st = storeWithLive("s1")
    const opt = pushOptimisticUserTurn(st, "sekali saja")
    const next = st.turns.map((t) => ({ ...t, segments: [...t.segments] }))
    const merged = preserveLocalOptimisticTurns(st, next)
    expect(merged.filter((t) => t.optimistic)).toHaveLength(1)
    expect(merged[merged.length - 1]!.userPrompt).toBe("sekali saja")
    // Turn optimistik yang sama tidak boleh muncul dua kali.
    expect(merged.filter((t) => t.turnId === opt.turnId)).toHaveLength(1)
  })
})

describe("status run setelah replay tidak tertinggal RUNNING", () => {
  test("turn terakhir selesai di replay menutup runState", () => {
    const st = storeWithLive("s1")
    resetForReplay(st, "replay", "s1")
    applyReplayBatchToStore(st, [
      { seq: 1, provenance: "REPLAY", event: { type: "turn.started", turnId: 1, ts: 2000 } },
      {
        seq: 2,
        provenance: "REPLAY",
        event: { type: "turn.completed", turnId: 1, ts: 3000, summary: { durationMs: 1000 } },
      },
    ])

    const settled = reconcileSettledRunAfterReplay(st)
    expect(settled).toEqual({ status: "completed", turnId: 1 })
    expect(st.live?.runState.status).toBe("COMPLETED")
  })

  test("run yang benar-benar masih berjalan tidak ditutup", () => {
    const st = storeWithLive("s1")
    resetForReplay(st, "replay", "s1")
    applyReplayBatchToStore(st, [
      { seq: 1, provenance: "REPLAY", event: { type: "turn.started", turnId: 1, ts: 2000 } },
    ])
    expect(reconcileSettledRunAfterReplay(st)).toBeNull()
    expect(st.live?.runState.status).toBe("RUNNING")
  })

  test("turn gagal di replay -> FAILED dan hasilnya bisa dinotifikasi", () => {
    const st = storeWithLive("s1")
    resetForReplay(st, "replay", "s1")
    applyReplayBatchToStore(st, [
      { seq: 1, provenance: "REPLAY", event: { type: "turn.started", turnId: 1, ts: 2000 } },
      {
        seq: 2,
        provenance: "REPLAY",
        event: {
          type: "turn.failed",
          turnId: 1,
          ts: 3000,
          error: { cause: "provider", message: "boom" },
        },
      },
    ])
    expect(reconcileSettledRunAfterReplay(st)).toEqual({ status: "failed", turnId: 1 })
    expect(st.live?.runState.status).toBe("FAILED")
  })
})
