// Regresi prompt idle yang salah masuk jalur steer (audit 2026-12-19):
// 1. `steerTurn` ditolak saat sesi sebenarnya idle → composer wajib mencoba
//    `submitPrompt` sebagai turn baru agar prompt muncul di histori.
// 2. Placeholder optimistik lama tidak boleh menimpa prompt baru.
// 3. Snapshot RUNNING basi (runId sama) tidak boleh menghidupkan lagi status
//    terminal lokal yang lebih baru.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  createInitialDesktopStore,
  hydrateFromSessionState,
  pushOptimisticUserTurn,
  type DesktopLiveSummary,
  type DesktopStoreState,
} from "../src/mainview/store.ts"

const mainTs = readFileSync(join(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
const SID = "sid-prompt-fallback"

function liveBase(runState: DesktopLiveSummary["runState"]): DesktopLiveSummary {
  return {
    sid: SID,
    cwd: "/repo",
    workMode: "BUILD",
    permissionMode: "auto",
    model: "m",
    contextTokens: 0,
    contextWindow: 128_000,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    runState,
    toolsCount: 0,
    openApprovals: [],
    openAsks: [],
    startupNotices: [],
  }
}

function sessionDto(runState: DesktopLiveSummary["runState"]) {
  return {
    daemon: { alive: true, cwd: "/repo", port: 1, incarnation: "i", pid: 1, connected: true },
    live: liveBase(runState),
    messages: [],
    turns: [],
    usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turnCount: 0, cost: null },
    lang: "id" as const,
  }
}

describe("fallback steer → submit turn baru", () => {
  test("steer ditolak (steered:false) menjalankan prompt sebagai turn baru", () => {
    const helperStart = mainTs.indexOf("async function submitPromptAsNewTurn(")
    const submitStart = mainTs.indexOf("async function submitComposer()")
    expect(helperStart).toBeGreaterThan(-1)
    expect(submitStart).toBeGreaterThan(helperStart)

    const helper = mainTs.slice(helperStart, submitStart)
    expect(helper).toContain("pushOptimisticUserTurn(state, raw)")
    expect(helper).toContain("attachmentSelectionIds: files.map((file) => file.selectionId)")
    expect(helper).toContain("dropOptimisticUserTurn(state)")
    expect(helper).toContain("restorePromptToComposer(raw, files)")

    const submit = mainTs.slice(submitStart, mainTs.indexOf("async function startNewSession()", submitStart))
    expect(submit).toContain('if (state.live.runState.status === "RUNNING")')
    expect(submit).toContain("rpc.request.steerTurn({ sid: steerSid, text: raw })")

    const steerStart = submit.indexOf("const res = await rpc.request.steerTurn(")
    const steerEnd = submit.indexOf("} catch (e) {", steerStart)
    expect(steerStart).toBeGreaterThan(-1)
    expect(steerEnd).toBeGreaterThan(steerStart)
    const steeredOrIdle = submit.slice(steerStart, steerEnd)
    expect(steeredOrIdle).toContain("if (res.steered)")
    // Jalur `steered:false` tidak boleh berhenti sebagai error steer: harus
    // mencoba submit turn baru (fallback), lalu helper yang menangani gagal RPC.
    expect(steeredOrIdle).toContain("await submitPromptAsNewTurn(raw, [...attachedFiles])")
    expect(steeredOrIdle).not.toContain("Gagal menyisipkan steer")

    const catchBranch = submit.slice(steerEnd, submit.indexOf("    return\n  }", steerEnd))
    expect(catchBranch).toContain("restorePromptToComposer(raw)")
    expect(catchBranch).toContain("Gagal menyisipkan steer")
  })

  test("placeholder optimistik tidak menimpa prompt sebelumnya", () => {
    const st = createInitialDesktopStore()
    st.live = liveBase({ runId: null, status: "RUNNING", startedAt: 1000 })
    const first = pushOptimisticUserTurn(st, "prompt pertama")
    first.optimistic = false // simulasikan placeholder lama yang tertinggal
    const second = pushOptimisticUserTurn(st, "prompt kedua")

    expect(st.turns).toHaveLength(2)
    expect(st.turns[0]!.userPrompt).toBe("prompt pertama")
    expect(st.turns[1]!.userPrompt).toBe("prompt kedua")
    expect(second).not.toBe(first)
    expect(st.live.runState.status).toBe("RUNNING")
  })

  test("snapshot RUNNING basi dengan runId sama tidak menimpa status terminal", () => {
    const st: DesktopStoreState = createInitialDesktopStore()
    st.live = liveBase({ runId: "run_1", status: "COMPLETED", startedAt: 1000 })
    st.pendingSid = SID

    hydrateFromSessionState(
      st,
      sessionDto({ runId: "run_1", status: "RUNNING", startedAt: 1000 }) as never,
    )

    expect(st.live?.runState.status).toBe("COMPLETED")
    expect(st.live?.runState.runId).toBe("run_1")
  })

  test("snapshot runId baru yang RUNNING tetap diterima", () => {
    const st: DesktopStoreState = createInitialDesktopStore()
    st.live = liveBase({ runId: "run_1", status: "COMPLETED", startedAt: 1000 })
    st.pendingSid = SID

    hydrateFromSessionState(
      st,
      sessionDto({ runId: "run_2", status: "RUNNING", startedAt: 3000 }) as never,
    )

    expect(st.live?.runState.status).toBe("RUNNING")
    expect(st.live?.runState.runId).toBe("run_2")
  })
})
