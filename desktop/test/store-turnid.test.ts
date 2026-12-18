// Event presentasi tanpa `turnId` tidak boleh jatuh ke turn 1: turn yang sedang
// berjalan (terakhir) adalah target yang masuk akal, sedangkan turn 1 hampir
// selalu sudah selesai sehingga aktivitas menempel ke turn yang salah.

import { describe, expect, test } from "bun:test"

import { applyDomainEventToStore, createInitialDesktopStore } from "../src/mainview/store.ts"
import type { DesktopTurnView } from "../src/mainview/store.ts"

function turn(turnId: number, status: DesktopTurnView["status"]): DesktopTurnView {
  return {
    turnId,
    userPrompt: `prompt ${turnId}`,
    startedAt: turnId * 1000,
    status,
    segments: [],
    childActivities: [],
    subagentExpanded: false,
    thinkingText: "",
    thinkingExpanded: false,
    assistantText: "",
    activities: [],
    revision: 0,
  }
}

describe("default turnId pada event presentasi", () => {
  test("event tanpa turnId menempel ke turn terakhir, bukan turn 1", () => {
    const st = createInitialDesktopStore()
    st.turns = [turn(1, "completed"), turn(2, "running")]

    applyDomainEventToStore(st, 1, "LIVE", {
      type: "tool.started",
      toolCallId: "call-1",
      tool: "read_file",
      title: "read",
      ts: 5000,
    })

    const last = st.turns[st.turns.length - 1]!
    const first = st.turns[0]!
    expect(last.activities.map((a) => a.toolCallId)).toContain("call-1")
    expect(first.activities.map((a) => a.toolCallId)).not.toContain("call-1")
  })
})
