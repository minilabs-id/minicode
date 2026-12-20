// Desktop: event durable `turn.continued` harus menghasilkan status non-error,
// menyimpan metadata rollover untuk penanda UI, dan tidak menutup run saat replay.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  applyDomainEventToStore,
  createInitialDesktopStore,
  reconcileSettledRunAfterReplay,
  resetForReplay,
  type DesktopStoreState,
} from "../src/mainview/store.ts"

function seedLive(provenance: "LIVE" | "REPLAY"): DesktopStoreState {
  const st = createInitialDesktopStore()
  resetForReplay(st, provenance === "REPLAY" ? "replay" : "live", "sid-cont")
  st.pendingSid = "sid-cont"
  st.live = {
    sid: "sid-cont",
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
  applyDomainEventToStore(st, 1, provenance, {
    type: "user.message",
    turnId: 0,
    ts: 1000,
    text: "root task",
  })
  applyDomainEventToStore(st, 2, provenance, { type: "turn.started", turnId: 0, ts: 1001 })
  applyDomainEventToStore(st, 3, provenance, {
    type: "turn.continued",
    turnId: 0,
    ts: 2000,
    stepLimit: 200,
    stepsUsed: 200,
    segmentIndex: 2,
    nextStepLimit: 400,
  })
  return st
}

describe("Desktop store: turn.continued", () => {
  test("live: status continued non-error + metadata rollover + run tetap RUNNING", () => {
    const st = seedLive("LIVE")
    expect(st.turns).toHaveLength(1)
    const turn = st.turns[0]!
    expect(turn.status).toBe("continued")
    expect(turn.errorText).toBeUndefined()
    expect(turn.continued).toEqual({
      stepLimit: 200,
      stepsUsed: 200,
      segmentIndex: 2,
      nextStepLimit: 400,
    })
    expect(st.live?.runState.status).toBe("RUNNING")
    // Run belum selesai: replay tidak boleh mengubahnya menjadi outcome terminal.
    expect(reconcileSettledRunAfterReplay(st)).toBeNull()
    expect(st.live?.runState.status).toBe("RUNNING")
  })

  test("replay: status dan penanda rollover identik", () => {
    const st = seedLive("REPLAY")
    const turn = st.turns[0]!
    expect(turn.status).toBe("continued")
    expect(turn.errorText).toBeUndefined()
    expect(turn.continued?.nextStepLimit).toBe(400)
  })

  test("UI merender penanda rollover non-error dari metadata", () => {
    const ts = readFileSync(new URL("../src/mainview/index.ts", import.meta.url), "utf8")
    expect(ts).toContain('turn.status === "continued" && turn.continued')
    expect(ts).toContain("continuing segment")
    expect(ts).toContain("lanjut segmen")
  })
})
