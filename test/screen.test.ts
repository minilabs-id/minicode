// Siklus alternate-screen modal (src/ui/runtime/screen.ts, kontrak I16):
// enter/exit SELALU berpasangan (termasuk nested + exception), null-screen
// nol byte + fail-closed di non-TTY/dumb.
import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  altScreenDepth,
  openAltScreen,
  registerScreenBackdrop,
  resetAltScreenDepth,
} from "../src/ui/runtime/screen.ts"
import { type FakeTty, installFakeTty } from "./helpers/tui-harness.ts"

let tty: FakeTty | undefined
beforeEach(() => {
  // Isolasi antar-file: view lain yang gagal di tengah test bisa meninggalkan
  // depth > 0 (enter tanpa close) sehingga open() berikutnya terlihat nested
  // dan tak menulis ENTER fisik. Reset eksplisit, bukan mengandalkan urutan.
  resetAltScreenDepth()
})
afterEach(() => {
  tty?.restore()
  tty = undefined
})

test("open/close berpasangan: 1049h lalu 1049l tepat sekali", () => {
  tty = installFakeTty({ columns: 80, rows: 24 })
  const s = openAltScreen()
  expect(s.ok).toBe(true)
  expect(s.cols).toBe(80)
  expect(s.rows).toBe(24)
  s.paint(["hello"])
  s.close()
  const out = tty.all()
  expect(out).toContain("\x1b[?1049h")
  expect(out).toContain("\x1b[?1049l")
  expect(out.indexOf("\x1b[?1049h")).toBeLessThan(out.indexOf("\x1b[?1049l"))
  // Idempoten: close ganda tak menulis exit ganda.
  s.close()
  expect(tty.all().split("\x1b[?1049l").length - 1).toBe(1)
})

test("nested: enter fisik sekali, exit di lapis terluar", () => {
  tty = installFakeTty({ columns: 80, rows: 24 })
  const outer = openAltScreen()
  const inner = openAltScreen()
  expect(outer.ok && inner.ok).toBe(true)
  expect(altScreenDepth()).toBe(2)
  inner.close()
  expect(altScreenDepth()).toBe(1)
  expect(tty.all()).not.toContain("\x1b[?1049l")
  outer.close()
  expect(altScreenDepth()).toBe(0)
  expect(tty.all()).toContain("\x1b[?1049l")
})

test("non-TTY = null-screen: ok false, paint/close nol byte", () => {
  tty = installFakeTty({ isTTY: false })
  const s = openAltScreen()
  expect(s.ok).toBe(false)
  s.paint(["hello"])
  s.moveCursor(1, 1)
  // show/hide memang mengirim caret bar di TTY, tapi nol byte di non-TTY.
  s.setCursorVisible(true)
  s.setCursorVisible(false)
  s.close()
  expect(tty.all()).toBe("")
  expect(tty.all()).not.toContain("\x1b[5 q")
  expect(tty.all()).not.toContain("\x1b[0 q")
  expect(tty.allErr()).toBe("")
})

test("TERM=dumb = null-screen", () => {
  // Mutasi TERM manual DILARANG di sini: install di bawah menangkap env saat
  // itu sebagai "ambient", sehingga restore() afterEach menghidupkan lagi
  // nilai transient ke file test berikutnya (bug nyata: tui-app gagal massal
  // setelah file ini). Simulasi dumb milik harness (vt:false) yang menulis
  // SETELAH menangkap ambient sehingga restore selalu benar.
  tty = installFakeTty({ vt: false })
  const s = openAltScreen()
  expect(s.ok).toBe(false)
  s.paint(["x"])
  s.close()
  expect(tty.all()).toBe("")
})

test("open yang gagal setelah ENTER mencoba memulihkan alternate-screen", () => {
  tty = installFakeTty()
  const output = process.stdout as unknown as { write(chunk: string | Uint8Array): boolean }
  const originalWrite = output.write
  let failEnter = true
  output.write = (chunk) => {
    if (failEnter && String(chunk) === "\x1b[?1049h") {
      failEnter = false
      throw new Error("ENTER write gagal")
    }
    return originalWrite.call(process.stdout, chunk)
  }
  try {
    const screen = openAltScreen()
    expect(screen.ok).toBe(false)
  } finally {
    output.write = originalWrite
  }
  expect(tty.all()).toContain("\x1b[?1049l")
  expect(tty.all()).toContain("\x1b[r")
  expect(altScreenDepth()).toBe(0)
})

test("paint propagates writer failure so owner can clean up", () => {
  tty = installFakeTty()
  const s = openAltScreen()
  const output = process.stdout as unknown as { write(chunk: string | Uint8Array): boolean }
  const originalWrite = output.write
  let failPaint = true
  output.write = (chunk) => {
    // Frame kini dirakit sebagai SATU string; kegagalan dideteksi dari
    // pembuka sync-update, bukan kecocokan chunk utuh.
    if (failPaint && String(chunk).includes("\x1b[?2026h")) {
      failPaint = false
      throw new Error("paint write gagal")
    }
    return originalWrite.call(process.stdout, chunk)
  }
  try {
    expect(() => s.paint(["x"])).toThrow("paint write gagal")
    expect(() => s.close()).not.toThrow()
  } finally {
    output.write = originalWrite
  }
  expect(tty.all()).toContain("\x1b[?2026l")
  expect(tty.all()).toContain("\x1b[?1049l")
  expect(altScreenDepth()).toBe(0)
})

test("paintRegion propagates writer failure and close restores the screen", () => {
  tty = installFakeTty()
  const s = openAltScreen()
  const output = process.stdout as unknown as { write(chunk: string | Uint8Array): boolean }
  const originalWrite = output.write
  let failRegion = true
  output.write = (chunk) => {
    if (failRegion && String(chunk).includes("\x1b[1;1H\x1b[2K")) {
      failRegion = false
      throw new Error("region write gagal")
    }
    return originalWrite.call(process.stdout, chunk)
  }
  try {
    expect(() => s.paintRegion(["popup"], 1)).toThrow("region write gagal")
    expect(() => s.close()).not.toThrow()
  } finally {
    output.write = originalWrite
  }
  expect(tty.all()).toContain("\x1b[?2026l")
  expect(tty.all()).toContain("\x1b[?1049l")
  expect(altScreenDepth()).toBe(0)
})

test("paint: frame penuh pertama clear penuh, berikutnya diff per sel (tanpa 2J)", () => {
  tty = installFakeTty({ columns: 40, rows: 5 })
  const s = openAltScreen()

  // Paint pertama (belum ada frame) → HOME + 2J + tulis semua baris.
  s.paint(["baris-a", "baris-b", "footer"])
  let out = tty.all()
  expect(out).toContain("\x1b[2J")
  expect(out).toContain("baris-a")

  tty.clear()
  // Paint kedua: ukuran sama, hanya huruf terakhir baris-2 berubah. Diff per
  // sel harus menulis SATU kolom (kolom 7), bukan seluruh baris.
  s.paint(["baris-a", "baris-B", "footer"])
  out = tty.all()
  expect(out).not.toContain("\x1b[2J")
  expect(out).toContain("\x1b[2;7H")
  expect(out).not.toContain("baris-B") // bukan tulis-ulang seluruh baris
  expect(out).not.toContain("baris-a") // baris-1 tak berubah → nol byte
  s.close()
})

test("paint: satu chunk stdout per frame (ConPTY menagih tiap write)", () => {
  tty = installFakeTty({ columns: 40, rows: 5 })
  const s = openAltScreen()
  s.paint(["baris-a", "baris-b"])
  tty.clear()
  s.paint(["baris-a", "baris-B"])
  // Seluruh frame (sync-start + diff + kursor + sync-end) = satu write.
  expect(tty.chunks()).toHaveLength(1)
  s.close()
})

test("caret bar DECSCUSR `5 q` — satu mekanisme, re-assert saat show", () => {
  tty = installFakeTty({ columns: 80, rows: 24 })
  const s = openAltScreen()
  tty.clear()
  // show mengirim ulang `5 q` di DALAM write yang sudah ada (tanpa writer baru).
  s.setCursorVisible(true)
  expect(tty.all()).toContain("\x1b[5 q")
  expect(tty.chunks()).toHaveLength(1)
  tty.clear()
  // hide tak mengubah gaya caret — simetris: hanya show yang re-assert.
  s.setCursorVisible(false)
  expect(tty.all()).not.toContain("\x1b[5 q")
  s.close()
})

test("MINICODE_MOTION=0: caret diam `6 q`, bukan bar berkedip", () => {
  const prev = process.env.MINICODE_MOTION
  tty = installFakeTty({ columns: 80, rows: 24 })
  try {
    process.env.MINICODE_MOTION = "0"
    const s = openAltScreen()
    tty.clear()
    s.paint(["baris"], { row: 1, col: 3 })
    const out = tty.all()
    expect(out).toContain("\x1b[6 q")
    expect(out).not.toContain("\x1b[5 q")
    s.close()
  } finally {
    if (prev === undefined) delete process.env.MINICODE_MOTION
    else process.env.MINICODE_MOTION = prev
  }
})

test("paint(cursor): caret bar `5 q` dikirim dalam satu frame (urutan = moveCursor)", () => {
  tty = installFakeTty({ columns: 40, rows: 5 })
  const s = openAltScreen()
  tty.clear()
  s.paint(["baris"], { row: 1, col: 3 })
  const out = tty.all()
  expect(out).toContain("\x1b[5 q")
  // Urutan: sembunyi → posisi → caret bar → tampil (sama dengan moveCursor).
  expect(out.indexOf("\x1b[?25l")).toBeLessThan(out.indexOf("\x1b[5 q"))
  expect(out.indexOf("\x1b[5 q")).toBeLessThan(out.indexOf("\x1b[?25h"))
  expect(tty.chunks()).toHaveLength(1)
  s.close()
})

test("exit: reset gaya caret `0 q` dikirim bersama sekuens restore dalam satu write", () => {
  tty = installFakeTty({ columns: 80, rows: 24 })
  const s = openAltScreen()
  tty.clear()
  s.close()
  const out = tty.all()
  // `0 q` (kembali ke caret default) ikut di dalam write atomik yang sama.
  expect(out).toContain("\x1b[0 q")
  expect(out).toContain("\x1b[0m")
  expect(out).toContain("\x1b[?25h")
  expect(out).toContain("\x1b[?2026l")
  expect(out).toContain("\x1b[?1049l")
  expect(out).toContain("\x1b[r")
  // Sebelum kursor tampil & sync ditutup, dan seluruh sekuens = SATU write.
  expect(out.indexOf("\x1b[0 q")).toBeLessThan(out.indexOf("\x1b[?25h"))
  expect(tty.chunks()).toHaveLength(1)
})

test("paintRegion: tulis region tanpa clear — konten luar tak tersentuh", () => {
  tty = installFakeTty({ columns: 40, rows: 10 })
  const s = openAltScreen()
  s.paintRegion(["kotak-1", "kotak-2"], 4)
  s.close()
  const out = tty.all()
  // Cursor-addressed per baris + hapus-baris, TANPA clear layar / HOME+2J.
  expect(out).toContain("\x1b[4;1H\x1b[2Kkotak-1")
  expect(out).toContain("\x1b[5;1H\x1b[2Kkotak-2")
  expect(out).not.toContain("\x1b[2J")
  // Enter/exit alt-screen tetap berpasangan.
  expect(out).toContain("\x1b[?1049h")
  expect(out).toContain("\x1b[?1049l")
})

test("paintRegion: render menyusut/bergeser membersihkan sisa (tanpa hantu)", () => {
  tty = installFakeTty({ columns: 40, rows: 12 })
  const s = openAltScreen()
  s.paintRegion(["baris-a", "baris-b", "baris-c", "baris-d"], 3)
  // Kotak baru lebih pendek + posisi beda (simulasi filter menyusut).
  s.paintRegion(["kecil-1"], 5)
  s.close()
  const frame = tty.screen().join("\n")
  expect(frame).toContain("kecil-1")
  expect(frame).not.toContain("baris-a")
  expect(frame).not.toContain("baris-d")
})

test("clearRegion: tutup menghapus area popup sendiri", () => {
  tty = installFakeTty({ columns: 40, rows: 12 })
  const s = openAltScreen()
  s.paintRegion(["sementara-1", "sementara-2"], 4)
  s.clearRegion()
  s.close()
  const frame = tty.screen().join("\n")
  expect(frame).not.toContain("sementara-1")
  expect(frame).not.toContain("sementara-2")
})

test("paintRegion([]) = no-op murni (bukan clear, bukan lacak)", () => {
  tty = installFakeTty({ columns: 40, rows: 12 })
  const s = openAltScreen()
  s.paintRegion(["tetap"], 4)
  s.paintRegion([], 4)
  s.close()
  // Baris lama utuh (tak terhapus), tak ada byte EL/CUP tambahan.
  expect(tty.screen().join("\n")).toContain("tetap")
  const cups = tty.all().split("\x1b[4;1H").length - 1
  expect(cups).toBe(1)
})

test("backdrop redup dipulihkan saat region menyusut, tutup, dan resize tanpa 2J", () => {
  tty = installFakeTty({ columns: 40, rows: 8 })
  const outer = openAltScreen()
  const makeBackdrop = (cols: number, rows: number) =>
    Array.from({ length: rows }, (_, i) => `bg-${cols}-${i + 1}`)
  outer.paint(makeBackdrop(40, 8))
  const release = registerScreenBackdrop(makeBackdrop, 40, 8)
  tty.clear()

  const modal = openAltScreen()
  modal.paintRegion(["kotak-1", "kotak-2", "kotak-3"], 3)
  // Menyusut ke 1 baris: baris 3 & 5 harus memulihkan bg-40-3 dan bg-40-5 tanpa 2J.
  modal.paintRegion(["kotak-mini"], 4)
  let screenText = tty.screen().join("\n")
  expect(screenText).toContain("bg-40-3")
  expect(screenText).toContain("kotak-mini")
  expect(screenText).toContain("bg-40-5")
  expect(tty.all()).not.toContain("\x1b[2J")

  // Resize saat modal hidup: baris backdrop di luar kotak ikut berubah ke cols=50.
  tty.resize(50, 10)
  modal.paintRegion(["kotak-baru"], 5)
  screenText = tty.screen().join("\n")
  expect(screenText).toContain("bg-50-1")
  expect(screenText).toContain("bg-50-10")
  expect(screenText).toContain("kotak-baru")
  expect(tty.all()).not.toContain("\x1b[2J")

  modal.clearRegion()
  expect(tty.screen().join("\n")).toContain("bg-50-5")
  modal.close()
  release()
  outer.close()
})

test("paint induk setelah paintRegion anak tak melewatkan baris identik (NO_COLOR parity)", () => {
  tty = installFakeTty({ columns: 30, rows: 6 })
  const outer = openAltScreen()
  const sameLines = ["baris-1", "baris-2", "baris-3", "baris-4", "baris-5", "baris-6"]
  outer.paint(sameLines)
  const modal = openAltScreen()
  modal.paintRegion(["TIMPA"], 3)
  modal.clearRegion()
  modal.close()
  // Induk me-paint frame yang SAMA (situasi NO_COLOR=1 saat dim == terang):
  // tanpa regionEpoch, diff melihat string identik dan meninggalkan baris-3 kosong.
  outer.paint(sameLines)
  expect(tty.screen().join("\n")).toContain("baris-3")
  outer.close()
})
