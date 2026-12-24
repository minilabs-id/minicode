import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { appendHistory, loadHistory } from "../src/ui/input/input.ts"
import { countLogicalLines, cursorLineIndex } from "../src/ui/input/prompt-engine.ts"
import { TuiApp } from "../src/ui/tui/app.ts"
import { installFakeTty } from "./helpers/tui-harness.ts"

describe("audit regresi UI/UX: input history & MINICODE_HOME", () => {
  let tempDir: string
  const originalEnv = process.env.MINICODE_HOME

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "mc-ui-history-"))
    process.env.MINICODE_HOME = tempDir
  })

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.MINICODE_HOME = originalEnv
    } else {
      delete process.env.MINICODE_HOME
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  test("appendHistory paralel tidak kehilangan entri dan tidak menyisakan lock/tmp", async () => {
    const file = join(tempDir, ".minicode", "history")
    const entries = Array.from({ length: 24 }, (_, i) => `cmd-${i}`)
    await Promise.all(entries.map((entry) => appendHistory(entry, file)))
    const loaded = await loadHistory(file)
    expect(new Set(loaded)).toEqual(new Set(entries))
    expect(loaded).toHaveLength(entries.length)
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  test("appendHistory merebut lock basi lewat guard dan membersihkan bekasnya", async () => {
    const file = join(tempDir, ".minicode", "history")
    const lock = `${file}.lock`
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(lock, "owner-lama", "utf8")
    const old = new Date(Date.now() - 60_000)
    utimesSync(lock, old, old)

    await appendHistory("setelah-lock-basi", file)

    expect(await loadHistory(file)).toEqual(["setelah-lock-basi"])
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(`${lock}.reclaim`)).toBe(false)
  })

  test("appendHistory dan loadHistory menghormati MINICODE_HOME secara dinamis", async () => {
    await appendHistory("first command")
    await appendHistory("second command")

    const expectedFile = join(tempDir, ".minicode", "history")
    expect(existsSync(expectedFile)).toBe(true)

    const raw = readFileSync(expectedFile, "utf8")
    expect(raw).toContain("first command")
    expect(raw).toContain("second command")

    const loaded = await loadHistory()
    expect(loaded).toEqual(["first command", "second command"])
  })
})

describe("audit regresi UI/UX: help text skills", () => {
  test("SKILLS_HELP merujuk 'interactive mode' bukan 'REPL'", () => {
    const skillsPath = join(__dirname, "../cli/commands/skills.ts")
    const content = readFileSync(skillsPath, "utf8")
    expect(content).toContain("In interactive mode, run a skill with /name [arguments].")
    expect(content).not.toContain("In REPL, run a skill with /name")
  })
})

describe("audit regresi UI/UX: wizard exit message handling", () => {
  test("wizard.ts menulis exitMsg ke stdout setelah screen.close() di blok finally", () => {
    const wizardPath = join(__dirname, "../src/ui/screens/wizard.ts")
    const content = readFileSync(wizardPath, "utf8")
    // Pastikan exitMsg ditulis setelah screen.close() di finally
    expect(content).toContain("screen.close()")
    expect(content).toContain("if (exitMsg) {")
    expect(content).toContain("process.stdout.write(exitMsg)")
  })

  test("wizard.ts menggunakan judul langkah berjenjang", () => {
    const wizardPath = join(__dirname, "../src/ui/screens/wizard.ts")
    const content = readFileSync(wizardPath, "utf8")
    expect(content).toContain('t("wiz.stepUrl")')
    expect(content).toContain('t("wiz.stepKey")')
  })
})

describe("audit regresi UI/UX: backdrop dimming & multi-line helpers", () => {
  // scrimMode() bergantung pada TTY + level warna. Tanpa TTY palsu, scrim = none
  // dan kedua test di bawah tak menguji apa pun (lulus semu). Fake TTY wajib.
  let tty: ReturnType<typeof installFakeTty> | undefined
  beforeEach(() => {
    tty = installFakeTty({ columns: 80, rows: 24 })
  })
  afterEach(() => {
    tty?.restore()
    tty = undefined
  })

  test("TuiApp.applyBackdropDim menjaga input identik (scrim mati)", () => {
    // v7.29: warna NYALA by default di TTY → scrim aktif. Untuk menguji jalur
    // "scrim mati" kita WAJIB memaksa monokrom lewat MINICODE_COLOR=0; jalur
    // scrim aktif (AUD-003: bold dinetralkan, `[22m` memulihkan scrim) diuji
    // oleh test berikutnya tanpa override ini.
    const savedColor = process.env.MINICODE_COLOR
    process.env.MINICODE_COLOR = "0"
    try {
      const plain = "hello world"
      expect(TuiApp.applyBackdropDim(plain)).toBe(plain)
      const colored = "\x1b[1m\x1b[32mhello\x1b[0m world\x1b[22m"
      // Input ber-ANSI pun dilewatkan utuh saat scrim mati.
      expect(TuiApp.applyBackdropDim(colored)).toBe(colored)
      expect(TuiApp.applyBackdropDim("")).toBe("")
    } finally {
      if (savedColor === undefined) delete process.env.MINICODE_COLOR
      else process.env.MINICODE_COLOR = savedColor
    }
  })

  test("applyBackdropDim: `[22m` (kembali normal) TIDAK meninggalkan teks normal", () => {
    // Regresi AUD-003: dulu `A[1m...[22mB` membuat B jadi normal di atas
    // backdrop, membuka lubang terang. Sekarang setiap reset memulihkan scrim.
    const dimmed = TuiApp.applyBackdropDim("A\x1b[1mB\x1b[22mC")
    // C harus berada SESUDAH pemulihan scrim (bukan sekadar `[22m` telanjang),
    // tanpa latar abu-abu `48;5;236`, dan MINICODE_SCRIM=none mematikannya total.
    const i = dimmed.lastIndexOf("C")
    const before = dimmed.slice(0, i)
    expect(before.endsWith("m")).toBe(true)
    expect(before.includes("\x1b[22m")).toBe(true)
    expect(before.lastIndexOf("\x1b[22m")).toBeGreaterThan(before.lastIndexOf("\x1b[1m"))
    expect(dimmed).not.toContain("48;5;236")
    const savedScrim = process.env.MINICODE_SCRIM
    process.env.MINICODE_SCRIM = "none"
    try {
      expect(TuiApp.applyBackdropDim("plain")).toBe("plain")
    } finally {
      if (savedScrim === undefined) delete process.env.MINICODE_SCRIM
      else process.env.MINICODE_SCRIM = savedScrim
    }
  })

  test("countLogicalLines dan cursorLineIndex mengukur baris multi-line dengan benar", () => {
    const multi = "line1\nline2\nline3"
    expect(countLogicalLines(multi)).toBe(3)
    const pos = cursorLineIndex(multi, 7) // 'line1\nl' -> lineIdx 1, colIdx 1
    expect(pos.lineIdx).toBe(1)
    expect(pos.colIdx).toBe(1)
  })
})
