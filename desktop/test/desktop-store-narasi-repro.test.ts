// Repro scratch: invariant store desktop — tanpa duplikat turnId & narasi utuh
// di semua urutan race reconnect (live -> optimistic -> reset -> replay -> hydrate).
import { describe, expect, test } from "bun:test"
import {
  applyDomainEventToStore,
  applyLiveDeltaToStore,
  applyReplayBatchToStore,
  createInitialDesktopStore,
  hydrateFromSessionState,
  pushOptimisticUserTurn,
  resetForReplay,
  setStreamPhase,
  type DesktopStoreState,
} from "../src/mainview/store.ts"

const SID = "sid-repro"

function liveStore(): DesktopStoreState {
  const st = createInitialDesktopStore()
  st.live = {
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
  return st
}

const ev = (seq: number, provenance: string, event: Record<string, unknown>) => ({
  seq,
  provenance,
  event,
})

// Dua turn selesai secara LIVE: narasi streaming via delta + model.completed durable.
function seedLiveHistory(st: DesktopStoreState): void {
  let seq = 1
  const push = (event: Record<string, unknown>) => {
    applyDomainEventToStore(st, seq, "LIVE", event)
    seq++
  }
  push({ type: "user.message", turnId: 0, ts: 1000, text: "prompt satu" })
  push({ type: "turn.started", turnId: 0, ts: 1001 })
  applyLiveDeltaToStore(st, { sid: SID, textDelta: "Narasi live turn 0. ", turnId: 0, ts: 1002 })
  push({ type: "model.completed", turnId: 0, ts: 1003, text: "Narasi live turn 0." })
  push({ type: "turn.completed", turnId: 0, ts: 1004 })
  push({ type: "user.message", turnId: 1, ts: 2000, text: "prompt dua" })
  push({ type: "turn.started", turnId: 1, ts: 2001 })
  applyLiveDeltaToStore(st, { sid: SID, textDelta: "Narasi live turn 1. ", turnId: 1, ts: 2002 })
  push({ type: "model.completed", turnId: 1, ts: 2003, text: "Narasi live turn 1." })
  push({ type: "turn.completed", turnId: 1, ts: 2004 })
  setStreamPhase(st, "live")
}

const replayEvents = [
  ev(1, "REPLAY", { type: "user.message", turnId: 0, ts: 1000, text: "prompt satu" }),
  ev(2, "REPLAY", { type: "turn.started", turnId: 0, ts: 1001 }),
  ev(3, "REPLAY", { type: "model.completed", turnId: 0, ts: 1003, text: "Narasi live turn 0." }),
  ev(4, "REPLAY", { type: "turn.completed", turnId: 0, ts: 1004 }),
  ev(5, "REPLAY", { type: "user.message", turnId: 1, ts: 2000, text: "prompt dua" }),
  ev(6, "REPLAY", { type: "turn.started", turnId: 1, ts: 2001 }),
  ev(7, "REPLAY", { type: "model.completed", turnId: 1, ts: 2003, text: "Narasi live turn 1." }),
  ev(8, "REPLAY", { type: "turn.completed", turnId: 1, ts: 2004 }),
]

function assertNoDuplicateTurnIds(st: DesktopStoreState, label: string): void {
  const seen = new Set<number>()
  for (const t of st.turns) {
    expect(seen.has(t.turnId), `${label}: turnId ${t.turnId} duplikat`).toBe(false)
    seen.add(t.turnId)
  }
}

function allNarrationPresent(st: DesktopStoreState, label: string): void {
  const text = st.turns.flatMap((t) =>
    t.segments.filter((s) => s.kind === "text").map((s) => (s as { text: string }).text),
  ).join("\n")
  expect(text, `${label}: narasi turn 0 hilang`).toContain("Narasi live turn 0")
  expect(text, `${label}: narasi turn 1 hilang`).toContain("Narasi live turn 1")
}

describe("repro narasi hilang (desktop store)", () => {
  test("urutan A: live -> optimistic -> reset(replay) -> replay penuh -> live", () => {
    const st = liveStore()
    seedLiveHistory(st)
    pushOptimisticUserTurn(st, "prompt tiga")
    resetForReplay(st, "replay", SID)
    applyReplayBatchToStore(st, replayEvents)
    setStreamPhase(st, "live")
    assertNoDuplicateTurnIds(st, "A")
    allNarrationPresent(st, "A")
    // Prompt yang dikirim tepat sebelum replay TIDAK boleh hilang walau batch
    // replay belum memuatnya: turn optimistik menunggu `user.message` live.
    expect(st.turns).toHaveLength(3)
    expect(st.turns[st.turns.length - 1]!.userPrompt).toBe("prompt tiga")
    expect(st.turns[st.turns.length - 1]!.optimistic).toBe(true)
  })

  test("urutan B: live -> optimistic -> reset(replay) -> hydrate -> replay -> live", () => {
    const st = liveStore()
    seedLiveHistory(st)
    pushOptimisticUserTurn(st, "prompt tiga")
    resetForReplay(st, "replay", SID)
    // hydrate datang DI TENGAH replay (race yang diuji test lama):
    const dtoMessages = [
      { role: "user" as const, content: "prompt satu" },
      { role: "assistant" as const, content: "Narasi live turn 0." },
      { role: "user" as const, content: "prompt dua" },
      { role: "assistant" as const, content: "Narasi live turn 1." },
    ]
    hydrateFromSessionState(st, {
      daemon: { alive: true, cwd: "/repo", port: 1, incarnation: "i", pid: 1, connected: true },
      live: {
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
      },
      messages: dtoMessages,
      turns: [],
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turnCount: 2, cost: null },
      lang: "id",
    })
    applyReplayBatchToStore(st, replayEvents)
    setStreamPhase(st, "live")
    assertNoDuplicateTurnIds(st, "B")
    allNarrationPresent(st, "B")
  })

  test("urutan C: reconnect TANPA optimistic — reset(replay) -> replay -> live", () => {
    const st = liveStore()
    seedLiveHistory(st)
    resetForReplay(st, "replay", SID)
    applyReplayBatchToStore(st, replayEvents)
    setStreamPhase(st, "live")
    assertNoDuplicateTurnIds(st, "C")
    allNarrationPresent(st, "C")
  })

  test("urutan D: optimistic diadopsi user.message SESUDAH turn asli sudah material (race adopsi)", () => {
    const st = liveStore()
    seedLiveHistory(st)
    // user.message turn 2 tiba lebih dulu (event live normal)...
    applyDomainEventToStore(st, 900, "LIVE", { type: "user.message", turnId: 2, ts: 3000, text: "prompt tiga" })
    // ...placeholder optimistic tua (mis. kirim ambigu yang tidak ter-drop) masih nyangkut:
    const orphan = pushOptimisticUserTurn(st, "prompt tiga")
    expect(orphan.optimistic).toBe(true)
    // user.message turn 2 TIBA KEDUA (replay overlap tanpa dedup seq):
    applyDomainEventToStore(st, 901, "LIVE", { type: "user.message", turnId: 2, ts: 3000, text: "prompt tiga" })
    assertNoDuplicateTurnIds(st, "D")
  })

  test("urutan E: reset phase LIVE (subscribed tanpa replay) tidak mengosongkan narasi", () => {
    const st = liveStore()
    seedLiveHistory(st)
    resetForReplay(st, "live", SID)
    // Tidak ada replay sama sekali (fase live): state harus pulih dari snapshot,
    // bukan kosong.
    setStreamPhase(st, "live")
    allNarrationPresent(st, "E")
    assertNoDuplicateTurnIds(st, "E")
  })
})