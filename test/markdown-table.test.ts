import { afterEach, describe, expect, test } from "bun:test"
import { runAcpSession } from "../cli/commands/acp.ts"
import { attachSimpleLogger } from "../src/ui/assistant/simple.ts"
import { renderInline } from "../src/ui/render/markdown.ts"
import {
  MarkdownTableStream,
  parseMarkdownBlocks,
  parseMarkdownTable,
} from "../src/ui/render/markdown-table.ts"
import { renderTable } from "../src/ui/render/table.ts"
import { renderGridTable } from "../src/ui/render/table-grid.ts"
import { glyphs, stripAnsi } from "../src/ui/render/theme.ts"
import { displayWidth } from "../src/ui/render/width.ts"
import { Transcript } from "../src/ui/tui/transcript.ts"
import { createFakeBus, type FakeTty, installFakeTty } from "./helpers/tui-harness.ts"

let tty: FakeTty | undefined

afterEach(() => {
  tty?.restore()
  tty = undefined
})

const nl = "\n"
const tick = String.fromCharCode(96)

describe("markdown table parser", () => {
  test("optional outer pipes, escape, code span run, alignment", () => {
    const source = [
      `A | B | ${tick}literal|inside${tick}`,
      ":--- | ---: | :---:",
      `one \\| two | ${tick.repeat(2)}code|span${tick.repeat(2)} | three`,
    ].join(nl)
    const table = parseMarkdownTable(source)
    expect(table?.headers).toEqual(["A", "B", `${tick}literal|inside${tick}`])
    expect(table?.rows).toEqual([
      ["one | two", `${tick.repeat(2)}code|span${tick.repeat(2)}`, "three"],
    ])
    expect(table?.aligns).toEqual(["left", "right", "center"])
  })

  test("malformed delimiter and prose are not tables", () => {
    expect(parseMarkdownTable(["A | B", "-- | x", "one | two"].join(nl))).toBeNull()
    expect(parseMarkdownTable("ordinary prose | without delimiter")).toBeNull()
    expect(parseMarkdownTable(["    | A | B |", "    | --- | --- |"].join(nl))).toBeNull()
    const blocks = parseMarkdownBlocks(["A | B", "-- | x", "one | two"].join(nl))
    expect(blocks.every((block) => block.type === "text")).toBe(true)
  })

  test("fence content is excluded even when it looks like a table", () => {
    const source = [
      `${tick.repeat(3)}ts`,
      "| a | b |",
      "| --- | ---: |",
      "| code | row |",
      `${tick.repeat(3)}`,
      "| real | table |",
      "| --- | --- |",
      "| yes | ok |",
    ].join(nl)
    const tables = parseMarkdownBlocks(source)
      .filter((block) => block.type === "table")
      .map((block) => block.table)
    expect(tables).toHaveLength(1)
    expect(tables[0]?.headers).toEqual(["real", "table"])
  })

  test("stream fallback preserves malformed candidate lines", () => {
    const stream = new MarkdownTableStream()
    const events = [
      ...stream.push("prosa | kali\n"),
      ...stream.push("bukan delimiter\n"),
      ...stream.flush(),
    ]
    expect(events).toEqual([
      { type: "text", text: "prosa | kali\n" },
      { type: "text", text: "bukan delimiter\n" },
    ])
  })

  test("stream fence state excludes code rows", () => {
    const source = [
      `${tick.repeat(3)}`,
      "| code | row |",
      "| --- | --- |",
      `${tick.repeat(3)}`,
      "| real | table |",
      "| --- | --- |",
    ].join("\r\n")
    const stream = new MarkdownTableStream()
    const events = [...source].flatMap((part) => stream.push(part)).concat(stream.flush())
    const tables = events.filter((event) => event.type === "table")
    expect(tables).toHaveLength(1)
    expect(tables[0]?.type === "table" ? tables[0].table.headers : []).toEqual(["real", "table"])
  })

  test("stream chunks at every byte produce the same table", () => {
    const esc = String.fromCharCode(27)
    const source = [
      `| ${tick}head|ing${tick} | B |`,
      `| :--- | ---: |`,
      `| 中文 | ${esc}[36mvalue${esc}[0m |`,
      `| a \\| b | ${tick.repeat(2)}x|y${tick.repeat(2)} |`,
    ].join("\r\n")
    const stream = new MarkdownTableStream()
    const events = [...source].flatMap((part) => stream.push(part)).concat(stream.flush())
    const table = events.find((event) => event.type === "table")?.table
    const whole = parseMarkdownTable(source)
    expect(table?.headers).toEqual(whole?.headers)
    expect(table?.rows).toEqual(whole?.rows)
    expect(table?.aligns).toEqual(whole?.aligns)
    expect(table?.source).toBe(whole?.source)
  })
})

describe("grid renderer", () => {
  test("uses column width, alignment, ANSI, and terminal budget", () => {
    const esc = String.fromCharCode(27)
    const output = stripAnsi(
      renderGridTable(
        {
          headers: ["名称", "Right"],
          rows: [
            [`${esc}[36m中文${esc}[0m`, "7"],
            ["abcd", "1234"],
          ],
          aligns: ["left", "right"],
        },
        { width: 32, styleHeader: true },
      ),
    )
    for (const line of output.split(nl)) expect(displayWidth(line)).toBeLessThanOrEqual(32)
    expect(output).toContain("名称")
    expect(output).toContain("1234")
    expect(output).toContain("中文")
  })

  test("narrow fallback is vertical and has no broken pipe row", () => {
    const output = renderGridTable(
      {
        headers: ["A", "B", "C", "D"],
        rows: [["one", "two", "three", "four"]],
      },
      { width: 20, styleHeader: false },
    )
    for (const line of stripAnsi(output).split(nl)) {
      expect(displayWidth(line)).toBeLessThanOrEqual(20)
      expect(line.trimEnd().endsWith("|")).toBe(false)
    }
    expect(output).toContain("A:")
  })

  test("renderTable is a budgeted wrapper", () => {
    const previous = process.stdout.columns
    Object.defineProperty(process.stdout, "columns", { value: 20, configurable: true })
    try {
      const output = stripAnsi(
        renderTable(
          [
            { header: "A", key: "a" },
            { header: "B", key: "b" },
            { header: "C", key: "c" },
            { header: "D", key: "d" },
          ],
          [{ a: "one", b: "two", c: "three", d: "four" }],
        ),
      )
      for (const line of output.split(nl)) expect(displayWidth(line)).toBeLessThanOrEqual(20)
      expect(output).toContain("A: one")
    } finally {
      Object.defineProperty(process.stdout, "columns", { value: previous, configurable: true })
    }
  })

  test("box+wrap: identifier tak dipecah di tengah token", () => {
    // v0.33: `TERMINAL_CONTRACT.md:16` dulu terbelah jadi `TERMINAL_CONTRACT.`
    // + `md:16` karena `_`/`.`/`:` dianggap titik putus. Kini sel satu-token
    // diperlakukan atomik: satu baris ber-ellipsis lebih mudah dibaca.
    const output = stripAnsi(
      renderGridTable(
        { headers: ["Bukti"], rows: [["TERMINAL_CONTRACT.md:16"]] },
        { width: 22, box: true, wrap: true },
      ),
    )
    expect(output).toContain(glyphs.ellipsis)
    expect(output).not.toContain("md:16")
  })

  test("wrap: sel panjang dilanjutkan ke baris berikutnya, bukan truncate", () => {
    const output = stripAnsi(
      renderGridTable(
        { headers: ["H"], rows: [["value-long-long-long"]] },
        { width: 20, wrap: true },
      ),
    )
    // Tak ada ellipsis (bukan truncate); seluruh konten dipertahankan walau dibungkus.
    expect(output).not.toContain(glyphs.ellipsis)
    expect(output.replace(/[\s─]/g, "")).toContain("value-long-long-long")
  })
})

describe("linear table streaming", () => {
  test("TTY renders a semantic table and never justifies its cells", () => {
    tty = installFakeTty({ columns: 80, rows: 24 })
    const bus = createFakeBus()
    const detach = attachSimpleLogger(bus as never, {})
    const source = [
      "before",
      "| Name | Value |",
      "| :--- | ---: |",
      `| ${tick}code|x${tick} | 中文 |`,
      "after",
      "",
    ].join(nl)
    bus.emit("turn:started", { turn: 1 })
    for (const part of source) bus.emit("provider:text", { text: part })
    bus.emit("turn:completed", {})
    const output = stripAnsi(tty.all())
    detach()
    expect(output).toContain("before")
    expect(output).toContain("Name")
    expect(output).toContain("中文")
    expect(output).toContain("after")
    expect(output).not.toContain("`code")
    expect(output).not.toContain("**")
    expect(output).not.toContain("| :--- |")
    for (const line of output.split(nl).filter(Boolean)) {
      if (line.includes("Name") || line.includes("code") || line.includes("after")) continue
      expect(displayWidth(line)).toBeLessThanOrEqual(80)
    }
  })

  test("non-TTY keeps sanitized Markdown source", () => {
    tty = installFakeTty({ columns: 80, rows: 24, isTTY: false, color: false })
    const bus = createFakeBus()
    const detach = attachSimpleLogger(bus as never, {})
    bus.emit("turn:started", { turn: 1 })
    bus.emit("provider:text", { text: "| A | B |\n| --- | --- |\n| one | two |\n" })
    bus.emit("turn:completed", {})
    const output = tty.all()
    detach()
    expect(output).toContain("| A | B |")
    expect(output).toContain("| one | two |")
    expect(output).not.toContain("───")
    expect(output).not.toContain(String.fromCharCode(27))
  })

  test("abort/detach flushes a table that has no trailing blank line", () => {
    tty = installFakeTty({ columns: 80, rows: 24 })
    const bus = createFakeBus()
    const detach = attachSimpleLogger(bus as never, {})
    bus.emit("turn:started", { turn: 1 })
    bus.emit("provider:text", { text: "| A | B |\n| --- | --- |\n| one | two |" })
    detach()
    expect(stripAnsi(tty.all())).toContain("one")
  })
})

describe("machine output policy", () => {
  test("ACP provider delta tetap source Markdown mentah", async () => {
    const source = ["| A | B |", "| --- | --- |", "| one | two |"].join(nl)
    let raw: ((event: unknown) => void) | undefined
    const session = {
      session: {
        events: {
          on(type: string, handler: (event: unknown) => void) {
            if (type === "*") raw = handler
            return () => {}
          },
        },
        state: { stepCount: 1, turnCount: 1 },
      },
      usage: {
        getSession: () => ({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
      },
      modelRef: { current: "fake::model" },
      runPromptWithVerify: async () => {
        raw?.({ type: "provider:text", text: source })
      },
      close: async () => {},
    }
    const output: string[] = []
    await runAcpSession(
      1,
      { prompt: "x" },
      {
        write: (line) => output.push(line),
        onDone: () => {},
        startFlight: () => {},
        shouldExit: () => false,
        exit: () => {},
        createSession: (async () => session) as never,
      },
    )
    const delta = output
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((note) => note.type === "text")
    expect(delta?.delta).toBe(source)
  })
})

describe("TUI table transcript", () => {
  test("stores semantic table and re-renders at paint width", () => {
    tty = installFakeTty({ columns: 80, rows: 24 })
    const bus = createFakeBus()
    const transcript = new Transcript(bus as never)
    const source = [
      "| Long header | Another |",
      "| :--- | ---: |",
      "| value-long-long-long | 右值 |",
    ].join(nl)
    for (const part of source) bus.emit("provider:text", { text: part })
    bus.emit("turn:completed", {})
    const wide = transcript.view(80, 8, 0).map(stripAnsi)
    const narrow = transcript.view(30, 8, 0).map(stripAnsi)
    const wideTable = wide.filter(
      (line) => line.includes("Long header") || line.includes("value-long"),
    )
    const narrowTable = narrow.filter(
      (line) => line.includes("Long header") || line.includes("value-long"),
    )
    expect(wideTable.length).toBe(2)
    expect(narrowTable.length).toBe(2)
    // v0.33: tabel memakai kotak penuh (box:true) + wrap — bukan flat dan
    // bukan ellipsis. Garis `│` membatasi tiap kolom/baris; teks panjang
    // dibungkus sehingga TIDAK ada informasi yang hilang di layar sempit.
    expect(narrow.some((line) => line.includes("│"))).toBe(true)
    const compact = (lines: string[]): string => lines.join("").replace(/[^A-Za-z0-9-]/g, "")
    expect(compact(narrow)).toContain("value-long-long-long")
    expect(compact(wide)).toContain("value-long-long-long")
    for (const line of narrow.filter(Boolean)) expect(displayWidth(line)).toBeLessThanOrEqual(30)
    expect(transcript.view(80, 8, 0).map(stripAnsi)).toEqual(wide)
  })

  test("pushInfo table became semantic block", () => {
    const bus = createFakeBus()
    const transcript = new Transcript(bus as never)
    transcript.pushInfo(["| A | B |", "| --- | --- |", "| one | two |"])
    const output = transcript.view(80, 8, 0).map(stripAnsi)
    expect(output.some((line) => line.includes("one"))).toBe(true)
    expect(output.some((line) => line.includes("| A | B |"))).toBe(false)
  })

  test("fence table is not turned into a grid in TUI", () => {
    const bus = createFakeBus()
    const transcript = new Transcript(bus as never)
    const source = [`${tick.repeat(3)}`, "| a | b |", "| --- | --- |", `${tick.repeat(3)}`].join(nl)
    for (const part of source) bus.emit("provider:text", { text: part })
    bus.emit("turn:completed", {})
    // v0.43: margin 3 milik FRAME, bukan spasi pada teks tabel.
    expect(transcript.view(80, 10, 0).map(stripAnsi)).toContain("| a | b |")
  })

  test("renderMarkdownTable menggambar garis pemisah antar baris data dan hilang saat rows kosong", () => {
    tty = installFakeTty({ columns: 80, rows: 24 })
    const table = parseMarkdownTable(["| A | B |", "| --- | --- |", "| r1 | v1 |", "| r2 | v2 |"])!
    const out = stripAnsi(renderGridTable(table, { width: 40, box: true, wrap: true }))
    const dividers = out.split(nl).filter((l) => /^├[─┼]+┤$/.test(l.trim()))
    // 1 di bawah header + 1 di antara r1 dan r2
    expect(dividers.length).toBe(2)

    const empty = parseMarkdownTable(["| A | B |", "| --- | --- |"])!
    const emptyOut = stripAnsi(renderGridTable(empty, { width: 40, box: true, wrap: true }))
    expect(emptyOut.split(nl).some((l) => /^├/.test(l.trim()))).toBe(false)

    // Fallback ASCII juga menggambar garis baris antar record.
    process.env.MINICODE_ASCII = "1"
    try {
      const ascii = stripAnsi(renderGridTable(table, { width: 40, box: true, wrap: true }))
      const asciiRows = ascii.split(nl)
      // Top, header, sep, r1, sep, r2, bottom -> 4 garis horizontal `+---+---+`
      expect(asciiRows.filter((l) => /^\+(?:-+\+)+$/.test(l.trim())).length).toBe(4)
    } finally {
      delete process.env.MINICODE_ASCII
    }
  })

  test("tabel 4 kolom di lebar 54 tetap kotak penuh & formatCell markdown link diukur visual", () => {
    tty = installFakeTty({ columns: 80, rows: 24 })
    const table = parseMarkdownTable([
      "| Komponen | Status | Link | Catatan |",
      "| --- | --- | --- | --- |",
      "| `table-grid.ts` | OK | [Buka Dokumen Pendek](https://example.com/very/long/url/that/hides) | Ringkasan sel panjang tetap wrap |",
      "| `transcript.ts` | OK | [Docs](https://example.org/another/very/long/url) | Baris kedua jelas terpisah |",
    ])!
    const out = stripAnsi(
      renderGridTable(table, {
        width: 54,
        box: true,
        wrap: true,
        fairMinimums: true,
        outerMargin: 0,
        formatCell: renderInline,
      }),
    )
    const lines = out.split(nl)
    for (const l of lines) expect(displayWidth(l)).toBeLessThanOrEqual(54)
    expect(lines.some((l) => /^┌.*┐$/.test(l))).toBe(true)
    expect(lines.filter((l) => /^├.*┤$/.test(l)).length).toBe(2)
  })

  test("fallback kartu vertikal ekstrem me-wrap nilai tanpa kehilangan teks dan memberi garis pemisah", () => {
    tty = installFakeTty({ columns: 80, rows: 24 })
    const table = parseMarkdownTable([
      "| File | Issue | Fix | Owner | Status |",
      "| --- | --- | --- | --- | --- |",
      "| a.ts | deskripsi sangat panjang yang harus diwrap | rapikan | alice | open |",
      "| b.ts | masalah kedua | perbaiki | bob | done |",
    ])!
    const out = stripAnsi(
      renderGridTable(table, {
        width: 24,
        box: true,
        wrap: true,
        fairMinimums: true,
        outerMargin: 0,
      }),
    )
    const lines = out.split(nl)
    for (const l of lines) expect(displayWidth(l)).toBeLessThanOrEqual(24)
    expect(out).not.toContain(glyphs.ellipsis)
    expect(lines.some((l) => /^─+$/.test(l.trim()))).toBe(true)
    expect(out.replace(/\s+/g, " ")).toContain("harus")
    expect(out.replace(/\s+/g, " ")).toContain("diwrap")
  })

  test("tabel lebar >50 kolom per sel memakai budget penuh di layar lega", () => {
    const table = parseMarkdownTable([
      "| Key | Value |",
      "| --- | --- |",
      `| a | ${"w ".repeat(35).trim()} |`,
    ])!
    const out = stripAnsi(
      renderGridTable(table, {
        width: 90,
        box: true,
        wrap: true,
        fairMinimums: true,
        outerMargin: 0,
      }),
    )
    const maxW = Math.max(...out.split(nl).map((l) => displayWidth(l)))
    expect(maxW).toBeGreaterThan(60)
    expect(maxW).toBeLessThanOrEqual(90)
  })
})
