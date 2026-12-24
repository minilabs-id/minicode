// Guard delta live (audit 2026-12-14 H5): delta lintas sesi tidak boleh bocor
// saat boot, dan delta telat tidak boleh mengubah turn yang sudah final.

import { describe, expect, test } from "bun:test"
import {
  applyDomainEventToStore,
  applyLiveDeltaToStore,
  createInitialDesktopStore,
} from "../src/mainview/store.ts"

describe("applyLiveDeltaToStore — guard sesi", () => {
  test("boot tanpa sesi dikenal: delta sesi apa pun tidak menulis retryToast", () => {
    const st = createInitialDesktopStore()
    expect(st.live).toBeNull()
    expect(st.pendingSid).toBeNull()

    applyLiveDeltaToStore(st, {
      sid: "sesi-lain",
      retry: { attempt: 2, quota: 3, message: "retry" },
    })

    expect(st.retryToast).toBeNull()
    expect(st.turns).toHaveLength(0)
  })

  test("delta sesi asing ditolak walau live sudah ada", () => {
    const st = createInitialDesktopStore()
    st.pendingSid = "sid-a"
    applyDomainEventToStore(st, 1, "LIVE", { type: "user.message", turnId: 1, ts: 1, text: "hi" })

    const snapshot = JSON.stringify(st.turns)
    applyLiveDeltaToStore(st, { sid: "sid-b", textDelta: "asing", turnId: 1 })
    expect(JSON.stringify(st.turns)).toBe(snapshot)
  })

  test("attempt invalidated me-rollback teks & thinking live yang dibuang", () => {
    const st = createInitialDesktopStore()
    st.pendingSid = "sid-a"
    st.live = {
      sid: "sid-a",
      cwd: "/repo",
      workMode: "BUILD",
      permissionMode: "auto",
      model: "m",
      contextTokens: 0,
      contextWindow: 128_000,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      runState: { runId: "r", status: "RUNNING", startedAt: 1 },
      toolsCount: 0,
      openApprovals: [],
      openAsks: [],
      startupNotices: [],
    }
    applyDomainEventToStore(st, 1, "LIVE", { type: "turn.started", turnId: 1, ts: 1 })
    applyLiveDeltaToStore(st, { sid: "sid-a", turnId: 1, textDelta: "AWAL " })
    applyLiveDeltaToStore(st, {
      sid: "sid-a",
      attempt: { phase: "started", attemptId: 1 },
    })
    applyLiveDeltaToStore(st, { sid: "sid-a", turnId: 1, thinkingDelta: "pikir salah" })
    applyLiveDeltaToStore(st, { sid: "sid-a", turnId: 1, textDelta: "SALAH" })
    applyLiveDeltaToStore(st, {
      sid: "sid-a",
      attempt: { phase: "invalidated", attemptId: 1, hadVisibleOutput: true },
    })
    const turn = st.turns[0]!
    expect(turn.assistantText).toBe("AWAL ")
    expect(turn.thinkingText).toBe("")
    applyLiveDeltaToStore(st, {
      sid: "sid-a",
      attempt: { phase: "started", attemptId: 2 },
    })
    applyLiveDeltaToStore(st, { sid: "sid-a", turnId: 1, textDelta: "BENAR" })
    applyLiveDeltaToStore(st, {
      sid: "sid-a",
      attempt: { phase: "completed", attemptId: 2 },
    })
    expect(turn.assistantText).toBe("AWAL BENAR")
    applyDomainEventToStore(st, 2, "LIVE", {
      type: "turn.failed",
      turnId: 1,
      ts: 5,
      error: { message: "provider gagal" },
    })
    expect(st.turns[0]!.assistantText).toBe("AWAL BENAR")
    expect(st.turns[0]!.assistantText).not.toContain("SALAH")
  })

  test("delta telat tidak mengubah isi turn yang sudah completed", () => {
    const st = createInitialDesktopStore()
    st.pendingSid = "sid-a"
    applyDomainEventToStore(st, 1, "LIVE", { type: "user.message", turnId: 1, ts: 1, text: "hi" })
    applyLiveDeltaToStore(st, { sid: "sid-a", textDelta: "awal", turnId: 1 })
    applyDomainEventToStore(st, 2, "LIVE", { type: "turn.completed", turnId: 1, ts: 2 })

    const snapshot = JSON.stringify(st.turns)
    applyLiveDeltaToStore(st, { sid: "sid-a", textDelta: "TELAT", turnId: 1 })
    expect(JSON.stringify(st.turns)).toBe(snapshot)
    expect(JSON.stringify(st.turns)).not.toContain("TELAT")
  })
})
