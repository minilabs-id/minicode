// Ergonomi composer TUI & pemisahan scroll transkrip (Batch A-D + T9).
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { resetLocaleState, setSessionLocale } from "../src/ui/i18n/locale.ts"
import { applyKey, createState, decodeKeys } from "../src/ui/input/prompt-engine.ts"
import { tSystem } from "../src/ui/render/tool-label.ts"
import { resetAltScreenDepth } from "../src/ui/runtime/screen.ts"
import { TuiApp, type TuiHost, type TuiStatusSnapshot } from "../src/ui/tui/app.ts"
import { Transcript } from "../src/ui/tui/transcript.ts"
import { createFakeBus, installFakeTty, KEY } from "./helpers/tui-harness.ts"

const origColor = process.env.MINICODE_COLOR
let tty: ReturnType<typeof installFakeTty> | null = null
let lastApp: TuiApp | null = null

beforeEach(() => {
  setSessionLocale("en")
  delete process.env.MINICODE_COLOR
})

afterEach(() => {
  lastApp?.requestQuit()
  lastApp = null
  tty?.restore()
  tty = null
  resetAltScreenDepth()
  resetLocaleState()
  if (origColor == null) delete process.env.MINICODE_COLOR
  else process.env.MINICODE_COLOR = origColor
})

function setup(opts: { columns?: number; rows?: number; cycleWorkMode?: () => void } = {}) {
  tty = installFakeTty({ columns: opts.columns ?? 70, rows: opts.rows ?? 14 })
  const bus = createFakeBus()
  const transcript = new Transcript(bus as never, {})
  const calls: string[] = []
  const copied: string[] = []
  const host: TuiHost = {
    bus: bus as never,
    getStatus: (): TuiStatusSnapshot => ({
      footer: { mode: "auto", model: "test-model", cwd: "/kerja", context: "1k" },
      busy: false,
    }),
    listCommands: () => [],
    listFiles: () => ["src/alpha.ts", "src/beta.ts"],
    submit: async (text) => {
      calls.push(text)
      return undefined
    },
    abort: () => {},
    copySelection: (text) => {
      copied.push(text)
      return true
    },
    cycleWorkMode: opts.cycleWorkMode ?? (() => {}),
    togglePermissionMode: () => {},
    toggleCompact: () => {},
    toggleReasoning: () => {},
  }
  const app = new TuiApp(transcript, host)
  lastApp = app
  return {
    app,
    transcript,
    calls,
    copied,
    screenText: () => tty!.screen().join("\n"),
  }
}

describe("prompt-engine: semantik baris & decoder baru", () => {
  const hints = () => []

  test("Home/End per baris logis; doc-home/doc-end ke awal/akhir draft", () => {
    let s = createState()
    s = applyKey(s, { type: "char", ch: "baris0\nbaris1\nbaris2" }, hints).state
    // Awalnya di akhir baris2 (length = 6+1+6+1+6 = 20)
    s = applyKey(s, { type: "home" }, hints).state
    expect(s.cursor).toBe(14) // tepat setelah "baris0\nbaris1\n"
    s = applyKey(s, { type: "end" }, hints).state
    expect(s.cursor).toBe(20)
    // Di baris tengah: Home ke index 7, End ke index 13
    s = { ...s, cursor: 10 }
    expect(applyKey(s, { type: "home" }, hints).state.cursor).toBe(7)
    expect(applyKey(s, { type: "end" }, hints).state.cursor).toBe(13)
    // Ctrl+Home / Ctrl+End ke batas seluruh draft
    expect(applyKey(s, { type: "doc-home" }, hints).state.cursor).toBe(0)
    expect(applyKey(s, { type: "doc-end" }, hints).state.cursor).toBe(20)
  })

  test("Ctrl+U memotong ke awal baris logis; tekan ulang menembus newline", () => {
    let s = applyKey(createState(), { type: "char", ch: "satu\ndua" }, hints).state
    s = applyKey(s, { type: "left" }, hints).state // sebelum 'a' → cursor=7
    s = applyKey(s, { type: "ctrl-u" }, hints).state
    expect(s.line).toBe("satu\na")
    expect(s.cursor).toBe(5)
    // Kursor sudah tepat setelah '\n' → Ctrl+U lagi membuang '\n'
    s = applyKey(s, { type: "ctrl-u" }, hints).state
    expect(s.line).toBe("satua")
    expect(s.cursor).toBe(4)
  })

  test("decodeKey memetakan Ctrl+Z/Ctrl+_, Ctrl+Y, Ctrl+Home/End, dan Shift navigasi", () => {
    const dec = (s: string) => decodeKeys(new TextEncoder().encode(s)).map((d) => d.key.type)
    expect(dec("\x1a\x1f\x19")).toEqual(["ctrl-z", "ctrl-z", "ctrl-y"])
    expect(dec("\x1b[1;5H\x1b[1;5F")).toEqual(["doc-home", "doc-end"])
    expect(dec("\x1b[1;2D\x1b[1;2C\x1b[1;2H\x1b[1;2F")).toEqual([
      "shift-left",
      "shift-right",
      "shift-home",
      "shift-end",
    ])
    expect(dec("\x1b[1;6D\x1b[1;6C")).toEqual(["shift-word-left", "shift-word-right"])
  })
})

describe("TUI T1: edit composer tidak menggulir transkrip", () => {
  test("ketik/hapus/paste/@mention menjaga posisi baca; submit kembali ke ekor", async () => {
    const { app, transcript, screenText } = setup({ rows: 12 })
    const runP = app.run()
    await tty!.ready()
    await tty!.waitForOutput((o) => o.includes("00.00.00"))
    transcript.pushInfo(Array.from({ length: 30 }, (_, i) => `msg-${i}`))
    await tty!.send("p")
    await tty!.waitForScreen((f) => f.some((l) => l.includes("msg-29")))
    await tty!.send(KEY.backspace)
    await tty!.send(KEY.pgUp)
    await tty!.send(KEY.pgUp)
    const topBefore = screenText().split("\n")[0]
    expect(screenText()).not.toContain("msg-29")

    await tty!.send("halo")
    expect(screenText().split("\n")[0]).toBe(topBefore)
    await tty!.send(KEY.backspace)
    expect(screenText().split("\n")[0]).toBe(topBefore)
    await tty!.send(KEY.paste("barisA\nbarisB"))
    expect(screenText()).not.toContain("msg-29")
    await tty!.send(" @alp")
    await tty!.send(KEY.tab)
    expect(screenText()).not.toContain("msg-29")

    await tty!.send(KEY.enter)
    expect(screenText()).toContain("msg-29")
    await tty!.send(KEY.ctrlD)
    await runP
  })
})

describe("TUI T3+T4: Esc Esc, Ctrl+Z undo, & Ctrl+Y yank", () => {
  test("Esc Esc hapus & simpan ke history; Ctrl+Z pulihkan draft + paste; Ctrl+Z reset pasca-submit", async () => {
    const { app, calls, screenText } = setup()
    const runP = app.run()
    await tty!.ready()
    await tty!.waitForOutput((o) => o.includes("00.00.00"))

    await tty!.send("halo ")
    await tty!.send(KEY.paste("baris1\nbaris2\nbaris3"))
    expect(screenText()).toContain("{paste text 3 lines}")

    // Esc tunggal: tetap aman (tunggu flush lone-ESC 50ms selesai)
    await tty!.send(KEY.esc, 80)
    expect(screenText()).toContain("halo {paste text 3 lines}")
    expect(screenText()).toContain(tSystem("msg.escClearDraftHint"))

    // Esc ke-2 dalam 1 dtk: draft hilang, tapi bisa di-undo via Ctrl+Z maupun recall via Up
    await tty!.send(KEY.esc, 80)
    expect(screenText()).not.toContain("halo {paste text 3 lines}")

    // Ctrl+Z memulihkan teks + pastedBlocks utuh
    await tty!.send(KEY.ctrlZ)
    expect(screenText()).toContain("halo {paste text 3 lines}")

    // Submit mengeksplorasi bahwa pastedBlocks benar-benar ikut pulih
    await tty!.send(KEY.enter)
    expect(calls[0]).toBe("halo baris1\nbaris2\nbaris3")

    // Undo reset pasca-submit (Ctrl+Z tak membangkitkan draft terkirim)
    await tty!.send(KEY.ctrlZ)
    expect(tty!.screen()[11]).toMatch(/^ {3}│ +│$/)

    // Up me-recall draft yang tadi sempat dihapus Esc Esc
    await tty!.send(KEY.up)
    await tty!.send(KEY.up)
    expect(screenText()).toContain("halo {paste text 3 lines}")
    await tty!.send(KEY.ctrlC)
    await tty!.send(KEY.ctrlD)
    await runP
  })

  test("Ctrl+C hapus draft bisa di-undo Ctrl+_; Ctrl+K/W mengisi kill-ring untuk Ctrl+Y", async () => {
    const { app, screenText } = setup()
    const runP = app.run()
    await tty!.ready()
    await tty!.waitForOutput((o) => o.includes("00.00.00"))

    await tty!.send("draf penting")
    await tty!.send(KEY.ctrlC)
    expect(screenText()).not.toContain("draf penting")
    await tty!.send(KEY.ctrlUnderscore)
    expect(screenText()).toContain("draf penting")

    // Kill "penting" ke kill-ring, lalu yank kembali
    await tty!.send(KEY.ctrlW)
    expect(screenText()).toContain("   │ draf ")
    expect(screenText()).not.toContain("penting")
    await tty!.send(KEY.ctrlY)
    expect(screenText()).toContain("draf penting")

    await tty!.send(KEY.ctrlC)
    await tty!.send(KEY.ctrlD)
    await runP
  })
})

describe("TUI T5+T7+T8+T9: seleksi keyboard, kill seleksi, Tab guard, & jendela scroll manual", () => {
  test("Shift+←/Home/Ctrl+← memilih teks + token paste; Ctrl+K/W memotong seleksi & mengisi Ctrl+Y", async () => {
    const { app, copied, screenText } = setup({ columns: 80, rows: 14 })
    const runP = app.run()
    await tty!.ready()
    await tty!.waitForOutput((o) => o.includes("00.00.00"))

    await tty!.send("abcabc")
    // Pindahkan ke index 4 ("abca|bc"), pilih mundur 3 grapheme ("bca") via Shift+←
    await tty!.send(KEY.left)
    await tty!.send(KEY.left)
    for (let i = 0; i < 3; i++) await tty!.send(KEY.shiftLeft)
    await tty!.send(KEY.ctrlC) // salin seleksi → tepat "bca"
    expect(copied[0]).toBe("bca")

    // Hapus seleksi via Ctrl+W → sisa "abc", dan kill-ring harus berisi "bca" persis (bukan "abc")
    await tty!.send(KEY.ctrlW)
    expect(screenText()).toContain("   │ abc ")
    await tty!.send(KEY.end)
    await tty!.send(KEY.ctrlY)
    expect(screenText()).toContain("abcbca")

    // Seleksi menyentuh token paste bersifat atomik
    await tty!.send(KEY.ctrlC)
    await tty!.send("x ")
    await tty!.send(KEY.paste("p1\np2\np3"))
    await tty!.send(KEY.shiftLeft)
    await tty!.send("Z")
    expect(screenText()).toContain("   │ x Z ")

    await tty!.send(KEY.ctrlC)
    await tty!.send(KEY.ctrlD)
    await runP
  })

  test("Tab di draft berisi tetap memutar WorkMode; wheel composer manual dipertahankan saat mengetik di jendela", async () => {
    let cycles = 0
    const { app, screenText } = setup({
      columns: 60,
      rows: 14,
      cycleWorkMode: () => {
        cycles++
      },
    })
    const runP = app.run()
    await tty!.ready()
    await tty!.waitForOutput((o) => o.includes("00.00.00"))

    await tty!.send("b0\nb1\nb2\nb3")
    await tty!.send(KEY.tab)
    expect(cycles).toBe(1) // draft berisi tetap memutar WorkMode (revisi T8 2026-12-14)

    // Wheel-up di kotak composer (y=11): geser ke b1..b2, kursor otomatis masuk ke jendela (b2)
    await tty!.send("\x1b[<64;10;11M")
    expect(tty!.screen()[10]).toContain("b1")
    expect(tty!.screen()[11]).toContain("b2")
    expect(screenText()).not.toContain("b3")

    // Mengetik di b2 tidak mereset jendela manual kembali ke b2..b3
    await tty!.send("!")
    expect(tty!.screen()[10]).toContain("b1")
    expect(tty!.screen()[11]).toContain("b2!")

    await tty!.send(KEY.ctrlC)
    await tty!.send(KEY.ctrlD)
    await runP
  })
})
