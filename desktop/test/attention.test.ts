// Kontrak helper attention: derivasi per sesi, judul jendela, format toast
// privat, dan kebijakan anti-spam (cooldown/gap/disabled/focused).

import { describe, expect, test } from "bun:test"
import {
  attentionTotal,
  deriveAttentionItems,
  formatAttentionTitle,
  formatAttentionToast,
  planAttentionToasts,
  type AttentionNotifyState,
} from "../src/shared/attention.ts"

const NOW = 1_000_000
const approval = (sid: string, tool: string, expiresAt = NOW + 60_000) => ({
  approvalId: `ap-${sid}-${tool}`,
  sid,
  tool,
  expiresAt,
})
const ask = (sid: string, expiresAt = NOW + 120_000) => ({
  askId: `ask-${sid}`,
  sid,
  expiresAt,
})

const emptyState = (): AttentionNotifyState => ({ seen: {}, lastAnyAt: 0 })

describe("deriveAttentionItems", () => {
  test("menggabungkan approval+ask per sesi dan menghitung total", () => {
    const items = deriveAttentionItems({
      approvalsBySid: { s1: [approval("s1", "bash")] },
      asksBySid: { s1: [ask("s1")] },
      titleBySid: { s1: "Audit repo" },
      now: NOW,
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ sid: "s1", kind: "approval", count: 2, label: "bash", title: "Audit repo" })
    expect(attentionTotal(items)).toBe(2)
  })

  test("ask saja memakai kind ask tanpa label tool", () => {
    const items = deriveAttentionItems({
      approvalsBySid: {},
      asksBySid: { s2: [ask("s2")] },
      now: NOW,
    })
    expect(items[0]).toMatchObject({ kind: "ask", count: 1, label: "" })
  })

  test("melewati dialog yang sisa TTL-nya < 8 detik", () => {
    const items = deriveAttentionItems({
      approvalsBySid: { s1: [approval("s1", "bash", NOW + 5_000)] },
      asksBySid: { s2: [ask("s2", NOW + 9_000)] },
      now: NOW,
    })
    expect(items.map((i) => i.sid)).toEqual(["s2"])
  })

  test("sesi kosong/undefined tidak menghasilkan item hantu", () => {
    const items = deriveAttentionItems({ approvalsBySid: { "": [] }, asksBySid: {}, now: NOW })
    expect(items).toEqual([])
  })
})

describe("formatAttentionTitle", () => {
  test("prefix hanya saat unfokus dan ada antrean", () => {
    expect(formatAttentionTitle("Minicode — lembur", 0, false)).toBe("Minicode — lembur")
    expect(formatAttentionTitle("Minicode — lembur", 2, true)).toBe("Minicode — lembur")
    expect(formatAttentionTitle("Minicode — lembur", 2, false)).toBe("(2) Minicode — lembur")
  })
})

describe("formatAttentionToast", () => {
  test("tanpa args/path mentah dan dipotong 120 karakter", () => {
    const toast = formatAttentionToast(
      { sid: "s1", title: "Sesi panjang", kind: "approval", count: 2, label: "web_fetch", expiresAt: null },
      "id",
    )
    expect(toast.id).toBe("mc-attention-s1")
    expect(toast.title).toBe("MiniCode butuh kamu")
    expect(toast.body).toBe("Persetujuan · web_fetch +1 · Sesi panjang")
    expect(toast.body.length).toBeLessThanOrEqual(120)
  })

  test("ask tidak menyebut pertanyaan mentah", () => {
    const toast = formatAttentionToast(
      { sid: "s2", title: "X", kind: "ask", count: 1, label: "", expiresAt: null },
      "en",
    )
    expect(toast.body).toBe("Question · X")
  })
})

describe("planAttentionToasts", () => {
  const item = (sid: string, count = 1) => ({
    sid,
    title: sid,
    kind: "approval" as const,
    count,
    label: "bash",
    expiresAt: NOW + 60_000,
  })

  test("fokus/off/paused → tidak ada toast", () => {
    for (const over of [{ focused: true }, { enabled: false }, { pausedUntil: NOW + 1_000 }]) {
      const plan = planAttentionToasts({
        items: [item("s1")],
        focused: false,
        enabled: true,
        now: NOW,
        state: emptyState(),
        ...over,
      })
      expect(plan.toasts).toEqual([])
    }
  })

  test("sesi baru → satu toast; gap global menahan burst berikutnya", () => {
    const first = planAttentionToasts({
      items: [item("s1"), item("s2")],
      focused: false,
      enabled: true,
      now: NOW,
      state: emptyState(),
    })
    expect(first.toasts.map((t) => t.sid)).toEqual(["s1"])
    const second = planAttentionToasts({
      items: [item("s2")],
      focused: false,
      enabled: true,
      now: NOW + 1_000,
      state: first.state,
    })
    expect(second.toasts).toEqual([])
  })

  test("jumlah bertambah setelah cooldown → toast lagi", () => {
    const first = planAttentionToasts({
      items: [item("s1")],
      focused: false,
      enabled: true,
      now: NOW,
      state: emptyState(),
    })
    const later = planAttentionToasts({
      items: [item("s1", 2)],
      focused: false,
      enabled: true,
      now: NOW + 21_000,
      state: first.state,
    })
    expect(later.toasts).toHaveLength(1)
  })

  test("sesi yang selesai dibersihkan dari state", () => {
    const first = planAttentionToasts({
      items: [item("s1")],
      focused: false,
      enabled: true,
      now: NOW,
      state: emptyState(),
    })
    const cleared = planAttentionToasts({
      items: [],
      focused: false,
      enabled: true,
      now: NOW + 1_000,
      state: first.state,
    })
    expect(cleared.state.seen).toEqual({})
  })
})
