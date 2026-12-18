// Antrean dialog per-sesi: sesi non-aktif tetap dihitung untuk badge sidebar,
// tetapi hanya sesi aktif yang dicerminkan ke antrean dialog yang dirender.

import { describe, expect, test } from "bun:test"
import {
  addRuntimeApproval,
  addRuntimeAsk,
  applyDomainEventToStore,
  clearAllRuntimePending,
  createInitialDesktopStore,
  markDaemonDisconnectedInStore,
  pendingRuntimeCount,
  resetForReplay,
  resetRuntimePendingOnDaemonRestart,
  setRuntimePendingForSid,
  settleRuntimeApproval,
  settleRuntimeAsk,
} from "../src/mainview/store.ts"

function baseStore() {
  const st = createInitialDesktopStore()
  st.pendingSid = "sid-a"
  st.live = {
    sid: "sid-a",
    cwd: "/tmp/a",
    workMode: "DISCUSS",
    permissionMode: "auto",
    model: "m",
    contextTokens: 0,
    contextWindow: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
    runState: { runId: null, status: null },
    toolsCount: 0,
    openApprovals: [],
    openAsks: [],
    startupNotices: [],
  }
  return st
}

const approval = (id: string, sid: string) => ({
  approvalId: id,
  sid,
  state: "pending" as const,
  tool: "edit",
  summary: "diff",
  createdAt: 1,
  expiresAt: 60_000,
  decidedAt: null,
})

const ask = (id: string, sid: string) => ({
  askId: id,
  sid,
  question: "lanjut?",
  createdAt: 1,
  expiresAt: 60_000,
})

describe("antrean dialog per sesi", () => {
  test("event durable approval.settled menyelesaikan antrean runtime (ask tetap)", () => {
    const st = baseStore()
    addRuntimeApproval(st, approval("ap-1", "sid-a"))
    addRuntimeAsk(st, ask("ask-1", "sid-a"))
    expect(pendingRuntimeCount(st, "sid-a")).toBe(2)

    // Event durable (bukan RPC) harus ikut melepas approval dari peta per-sesi.
    applyDomainEventToStore(st, 1, "LIVE", {
      type: "approval.settled",
      approvalId: "ap-1",
      sid: "sid-a",
      state: "approved",
    })

    expect(st.runtimeApprovalsBySid["sid-a"]).toBeUndefined()
    expect(st.pendingApprovals).toHaveLength(0)
    // Namespace berbeda: ask TIDAK boleh ikut terhapus oleh approvalId.
    expect(st.runtimeAsksBySid["sid-a"]).toHaveLength(1)
    expect(pendingRuntimeCount(st, "sid-a")).toBe(1)
  })

  test("replay tidak menyentuh peta dialog (badge hasil hidrasi tidak boleh dibuang)", () => {
    const st = baseStore()
    addRuntimeApproval(st, approval("ap-a", "sid-a"))
    resetForReplay(st, "replay", "sid-a")
    expect(pendingRuntimeCount(st, "sid-a")).toBe(1)
    expect(st.pendingApprovals).toHaveLength(1)
  })

  test("daemon restart (incarnation berubah) membersihkan semua antrean dialog", () => {
    const st = baseStore()
    addRuntimeApproval(st, approval("ap-a", "sid-a"))
    addRuntimeAsk(st, ask("ask-a", "sid-a"))
    addRuntimeApproval(st, approval("ap-b", "sid-b"))

    // Generasi sama / observasi pertama / tanpa incarnation: tidak menghapus apa pun.
    expect(resetRuntimePendingOnDaemonRestart(st, "inc_1", "inc_1")).toBe(false)
    expect(resetRuntimePendingOnDaemonRestart(st, null, "inc_1")).toBe(false)
    expect(resetRuntimePendingOnDaemonRestart(st, "inc_1", null)).toBe(false)
    expect(pendingRuntimeCount(st, "sid-a")).toBe(2)
    expect(pendingRuntimeCount(st, "sid-b")).toBe(1)

    // Restart: semua peta + antrean aktif dibersihkan.
    expect(resetRuntimePendingOnDaemonRestart(st, "inc_1", "inc_2")).toBe(true)
    expect(st.runtimeApprovalsBySid).toEqual({})
    expect(st.runtimeAsksBySid).toEqual({})
    expect(st.pendingApprovals).toEqual([])
    expect(st.pendingAsks).toEqual([])
  })

  test("pindah sesi tidak menghapus badge sesi latar yang masih menunggu", () => {
    const st = baseStore()
    addRuntimeApproval(st, approval("ap-a", "sid-a"))
    resetForReplay(st, "replay", "sid-b")
    // sid-a bukan lagi sesi aktif tetapi masih berjalan di latar → badge tetap.
    expect(pendingRuntimeCount(st, "sid-a")).toBe(1)
  })

  test("event sesi lain hanya menambah badge, bukan dialog aktif", () => {
    const st = baseStore()
    addRuntimeApproval(st, approval("ap-b", "sid-b"))
    addRuntimeAsk(st, ask("ask-b", "sid-b"))

    expect(st.pendingApprovals).toHaveLength(0)
    expect(st.pendingAsks).toHaveLength(0)
    expect(pendingRuntimeCount(st, "sid-b")).toBe(2)
    expect(pendingRuntimeCount(st, "sid-a")).toBe(0)
  })

  test("event duplikat tidak menggandakan badge", () => {
    const st = baseStore()
    addRuntimeApproval(st, approval("ap-1", "sid-a"))
    addRuntimeApproval(st, approval("ap-1", "sid-a"))
    expect(st.pendingApprovals).toHaveLength(1)
    expect(pendingRuntimeCount(st, "sid-a")).toBe(1)
  })

  test("settle membersihkan antrean sesi aktif dan badge sesi lain", () => {
    const st = baseStore()
    addRuntimeApproval(st, approval("ap-1", "sid-a"))
    addRuntimeAsk(st, ask("ask-1", "sid-a"))
    addRuntimeApproval(st, approval("ap-2", "sid-b"))

    settleRuntimeApproval(st, "ap-1")
    settleRuntimeAsk(st, "ask-1")
    settleRuntimeApproval(st, "ap-2")

    expect(st.pendingApprovals).toHaveLength(0)
    expect(st.pendingAsks).toHaveLength(0)
    expect(pendingRuntimeCount(st, "sid-a")).toBe(0)
    expect(pendingRuntimeCount(st, "sid-b")).toBe(0)
  })

  test("snapshot broker mengganti antrean satu sesi saja", () => {
    const st = baseStore()
    addRuntimeApproval(st, approval("ap-lama", "sid-a"))
    setRuntimePendingForSid(st, "sid-a", [approval("ap-baru", "sid-a")], [ask("ask-baru", "sid-a")])

    expect(pendingRuntimeCount(st, "sid-a")).toBe(2)
    expect(st.runtimeApprovalsBySid["sid-a"]?.map((a) => a.approvalId)).toEqual(["ap-baru"])
  })

  test("turn terminal membersihkan badge per sesi tanpa event settled (audit M1)", () => {
    const st = baseStore()
    applyDomainEventToStore(st, 1, "LIVE", { type: "user.message", turnId: 1, ts: 1, text: "hi" })
    addRuntimeApproval(st, approval("ap-1", "sid-a"))
    addRuntimeAsk(st, ask("ask-1", "sid-a"))
    expect(pendingRuntimeCount(st, "sid-a")).toBe(2)

    applyDomainEventToStore(st, 2, "LIVE", { type: "turn.completed", turnId: 1, ts: 2 })
    expect(st.pendingApprovals).toHaveLength(0)
    expect(st.pendingAsks).toHaveLength(0)
    expect(pendingRuntimeCount(st, "sid-a")).toBe(0)
  })

  test("daemon mati mengosongkan badge dan dialog", () => {
    const st = baseStore()
    addRuntimeApproval(st, approval("ap-1", "sid-a"))
    addRuntimeAsk(st, ask("ask-b", "sid-b"))
    clearAllRuntimePending(st)
    expect(pendingRuntimeCount(st, "sid-a")).toBe(0)
    expect(pendingRuntimeCount(st, "sid-b")).toBe(0)

    addRuntimeApproval(st, approval("ap-1", "sid-a"))
    markDaemonDisconnectedInStore(st, {
      alive: false,
      cwd: "/tmp/a",
      port: null,
      incarnation: null,
      pid: null,
      connected: false,
      reason: "SHUTTING_DOWN",
    })
    expect(st.pendingApprovals).toHaveLength(0)
    expect(pendingRuntimeCount(st, "sid-a")).toBe(0)
  })
})
