import { describe, expect, test } from "bun:test"
import {
  formatOutcomeDuration,
  formatTurnToast,
  planTurnToasts,
  sessionStatusMarker,
  type TurnNotifyState,
  type TurnOutcomeItem,
} from "../src/shared/attention.ts"

const item = (over: Partial<TurnOutcomeItem> = {}): TurnOutcomeItem => ({
  sid: "s1",
  title: "Refactor auth",
  status: "completed",
  key: "turn:3",
  durationMs: 65_000,
  ...over,
})

const fresh = (): TurnNotifyState => ({ seen: {}, lastAnyAt: 0 })

describe("formatOutcomeDuration", () => {
  test("di bawah 1 detik tidak menampilkan durasi", () => {
    expect(formatOutcomeDuration(null, "id")).toBe("")
    expect(formatOutcomeDuration(999, "id")).toBe("")
  })

  test("detik dan menit", () => {
    expect(formatOutcomeDuration(8_000, "id")).toBe("8 dtk")
    expect(formatOutcomeDuration(65_000, "id")).toBe("1 mnt 05 dtk")
    expect(formatOutcomeDuration(65_000, "en")).toBe("1m 05s")
  })
})

describe("formatTurnToast", () => {
  test("judul = nama sesi, badan = status + durasi", () => {
    expect(formatTurnToast(item(), "id")).toEqual({
      // Kunci `turn:3` disanitasi jadi `turn-3` untuk ID notification center.
      id: "mc-turn-s1-turn-3",
      title: "Refactor auth",
      body: "Selesai · 1 mnt 05 dtk",
    })
    expect(formatTurnToast(item({ status: "failed" }), "en").body).toBe("Failed · 1m 05s")
  })

  test("tanpa judul memakai nama netral; tanpa durasi hanya status", () => {
    expect(formatTurnToast(item({ title: "  " }), "id").title).toBe("Sesi MiniCode")
    expect(formatTurnToast(item({ durationMs: null }), "id").body).toBe("Selesai")
  })
})

describe("planTurnToasts", () => {
  const base = { enabled: true, focused: false, now: 100_000, activeSid: "s2" }

  test("mengirim satu toast untuk sesi lain saat jendela tidak fokus", () => {
    const plan = planTurnToasts({ ...base, turns: [item()], state: fresh() })
    expect(plan.toasts.map((t) => t.sid)).toEqual(["s1"])
    expect(plan.state.seen.s1?.key).toBe("turn:3")
  })

  test("sesi yang sedang dilihat tidak pernah dinotifikasi", () => {
    const plan = planTurnToasts({
      ...base,
      focused: true,
      activeSid: "s1",
      turns: [item()],
      state: fresh(),
    })
    expect(plan.toasts).toEqual([])
  })

  test("fokus ke sesi lain tetap dinotifikasi", () => {
    const plan = planTurnToasts({ ...base, focused: true, activeSid: "s2", turns: [item()], state: fresh() })
    expect(plan.toasts).toHaveLength(1)
  })

  test("mute/jeda menahan toast", () => {
    expect(planTurnToasts({ ...base, enabled: false, turns: [item()], state: fresh() }).toasts).toEqual([])
    expect(
      planTurnToasts({ ...base, pausedUntil: base.now + 60_000, turns: [item()], state: fresh() }).toasts,
    ).toEqual([])
  })

  test("dedupe per kunci: push berulang tidak mengirim dua kali", () => {
    const first = planTurnToasts({ ...base, turns: [item()], state: fresh() })
    expect(first.toasts).toHaveLength(1)
    const second = planTurnToasts({ ...base, now: base.now + 60_000, turns: [item()], state: first.state })
    expect(second.toasts).toEqual([])
  })

  test("kunci baru tetap boleh setelah cooldown per sesi", () => {
    const first = planTurnToasts({ ...base, turns: [item()], state: fresh() })
    const within = planTurnToasts({
      ...base,
      now: base.now + 5_000,
      turns: [item({ key: "turn:4" })],
      state: first.state,
    })
    expect(within.toasts).toEqual([])
    const after = planTurnToasts({
      ...base,
      now: base.now + 20_000,
      turns: [item({ key: "turn:4" })],
      state: first.state,
    })
    expect(after.toasts).toHaveLength(1)
  })

  test("cooldown global 5 detik antar sesi", () => {
    const first = planTurnToasts({ ...base, turns: [item()], state: fresh() })
    const other = planTurnToasts({
      ...base,
      now: base.now + 1_000,
      turns: [item({ sid: "s9", key: "turn:1" })],
      state: first.state,
    })
    expect(other.toasts).toEqual([])
    const later = planTurnToasts({
      ...base,
      now: base.now + 6_000,
      turns: [item({ sid: "s9", key: "turn:1" })],
      state: first.state,
    })
    expect(later.toasts).toHaveLength(1)
  })

  test("maksimal satu toast per pembaruan (terbaru dulu)", () => {
    const plan = planTurnToasts({
      ...base,
      turns: [item({ sid: "s1", key: "turn:1" }), item({ sid: "s9", key: "turn:2" })],
      state: fresh(),
    })
    expect(plan.toasts).toHaveLength(1)
    expect(plan.toasts[0]!.sid).toBe("s1")
  })
})

describe("sessionStatusMarker", () => {
  test("prioritas: pertanyaan > gagal > selesai", () => {
    expect(sessionStatusMarker({ askPending: true, outcome: "failed" })).toBe("question")
    expect(sessionStatusMarker({ askPending: false, outcome: "failed" })).toBe("failed")
    expect(sessionStatusMarker({ askPending: false, outcome: "completed" })).toBe("completed")
    expect(sessionStatusMarker({ askPending: false, outcome: null })).toBe(null)
  })
})
