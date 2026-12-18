// Parser keluaran test → daftar kegagalan ringkas.
//
// KENAPA: siklus self-heal dulu menerima potongan output mentah (4 000 char).
// Untuk suite besar itu tidak memberi tahu model TEST MANA yang gagal, sehingga
// perbaikan menjadi tebak-tebakan. Modul ini murni (tanpa I/O) agar bisa diuji
// per-runner, dan sengaja konservatif: bila pola tidak dikenali, hasilnya
// `failures: []` — bukan klaim palsu bahwa semuanya lulus.

export interface VerifyFailure {
  suite?: string
  name: string
  file?: string
  line?: number
  message?: string
}

export interface VerifyParseResult {
  failures: VerifyFailure[]
  counts?: { pass?: number; fail?: number; skip?: number }
  /** True bila daftar kegagalan dipotong (bukan karena output mentah dipotong). */
  truncated: boolean
}

export const MAX_PARSED_FAILURES = 20
const MAX_MESSAGE_CHARS = 200

function clip(text: string): string {
  const line = text.split(/\r?\n/)[0]?.trim() ?? ""
  return line.length > MAX_MESSAGE_CHARS ? `${line.slice(0, MAX_MESSAGE_CHARS)}…` : line
}

function fromPytest(text: string, out: VerifyParseResult): void {
  // FAILED tests/test_x.py::test_y - AssertionError: ...
  const re = /^FAILED\s+([^\s:]+)::(\S+)(?:\s+-\s+(.*))?$/gm
  for (const m of text.matchAll(re)) {
    out.failures.push({
      file: m[1],
      name: m[2] ?? "(unknown)",
      ...(m[3] ? { message: clip(m[3]) } : {}),
    })
  }
  const summary = /(\d+)\s+passed,\s+(\d+)\s+failed/.exec(text)
  if (summary) {
    out.counts = { ...out.counts, pass: Number(summary[1]), fail: Number(summary[2]) }
  }
}

function fromGo(text: string, out: VerifyParseResult): void {
  const re = /^--- FAIL:\s+(\S+)/gm
  for (const m of text.matchAll(re)) out.failures.push({ name: m[1] ?? "(unknown)" })
}

function fromCargo(text: string, out: VerifyParseResult): void {
  const lines = text.split(/\r?\n/)
  let inFailures = false
  for (const line of lines) {
    if (/^failures:$/.test(line.trim())) {
      inFailures = true
      continue
    }
    if (!inFailures) continue
    if (/^\s{4,}\S/.test(line)) out.failures.push({ name: line.trim() })
    else if (line.trim() === "" || /^test result:/.test(line.trim())) {
      if (/^test result:/.test(line.trim())) inFailures = false
    } else if (!/^\s/.test(line)) inFailures = false
  }
  const summary = /test result: \w+\.\s+(\d+) passed;\s+(\d+) failed/.exec(text)
  if (summary) {
    out.counts = { pass: Number(summary[1]), fail: Number(summary[2]) }
  }
}

function fromTap(text: string, out: VerifyParseResult): void {
  const re = /^not ok\s+\d+\s*-\s*(.+)$/gm
  for (const m of text.matchAll(re)) out.failures.push({ name: (m[1] ?? "").trim() })
  const plan = /^1\.\.(\d+)/m.exec(text)
  if (plan) out.counts = { ...out.counts, fail: out.failures.length }
}

function fromBunNode(text: string, out: VerifyParseResult): void {
  // bun:   (fail) suite > test name [1.23ms]
  // node:  ✗ test name
  const bun = /^\s*\(fail\)\s+(.+?)(?:\s+\[[\d.]+m?s\])?$/gm
  for (const m of text.matchAll(bun)) out.failures.push({ name: (m[1] ?? "").trim() })
  const node = /^\s*[✗×]\s+(.+?)(?:\s+\(\d+\))?$/gm
  for (const m of text.matchAll(node)) out.failures.push({ name: (m[1] ?? "").trim() })
  const summary = /(\d+)\s+failed[,;]?\s*(\d+)?\s*passed/i.exec(text)
  if (summary) {
    out.counts = {
      ...out.counts,
      fail: Number(summary[1]),
      ...(summary[2] ? { pass: Number(summary[2]) } : {}),
    }
  }
}

function fromJunit(text: string, out: VerifyParseResult): void {
  const re = /<testcase\b[^>]*?name="([^"]*)"[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/g
  let cases = 0
  let failed = 0
  for (const m of text.matchAll(re)) {
    cases++
    const inner = m[2] ?? ""
    const failure = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(inner)
    if (!failure) continue
    failed++
    // `message` adalah atribut, bukan isi elemen — ambil terpisah agar regex
    // lazy pada atribut tidak "menelan" message lalu melaporkan isi trace saja.
    const messageAttr = /message="([^"]*)"/.exec(failure[2] ?? "")
    const message = messageAttr?.[1] ?? failure[3] ?? ""
    out.failures.push({
      name: (m[1] ?? "(unknown)").trim(),
      ...(message ? { message: clip(message) } : {}),
    })
  }
  if (cases > 0) out.counts = { ...out.counts, fail: failed, pass: cases - failed }
}

/** Parser eksplisit dari config (`parser`), atau deteksi dari bentuk keluaran. */
export function parseTestOutput(text: string, parser?: string): VerifyParseResult {
  const out: VerifyParseResult = { failures: [], truncated: false }
  const raw = String(text ?? "")
  const kind = (parser ?? "").toLowerCase()
  const looksXml = /<testsuite\b|<testcase\b/.test(raw)
  if (kind === "junit" || (kind === "" && looksXml)) fromJunit(raw, out)
  else if (kind === "tap") fromTap(raw, out)
  else if (kind === "pytest") fromPytest(raw, out)
  else if (kind === "go") fromGo(raw, out)
  else if (kind === "cargo") fromCargo(raw, out)
  else if (kind === "bun" || kind === "node" || kind === "jest" || kind === "")
    fromBunNode(raw, out)
  else fromBunNode(raw, out)

  // Runner kadang hanya mencetak ringkasan; lengkapi bila pola utama kosong.
  if (out.failures.length === 0) {
    fromPytest(raw, out)
    fromGo(raw, out)
    fromCargo(raw, out)
    fromTap(raw, out)
  }
  const dedup = new Map<string, VerifyFailure>()
  for (const f of out.failures) {
    const key = `${f.file ?? ""}\u0000${f.name}`
    if (!dedup.has(key)) dedup.set(key, f)
  }
  const all = [...dedup.values()]
  if (all.length > MAX_PARSED_FAILURES) {
    out.failures = all.slice(0, MAX_PARSED_FAILURES)
    out.truncated = true
  } else {
    out.failures = all
  }
  return out
}

/** Ringkasan satu blok untuk prompt self-heal (tanpa ANSI, dibatasi). */
export function formatVerifyFailures(
  failures: readonly VerifyFailure[],
  counts?: VerifyParseResult["counts"],
): string {
  const head = counts ? `counts: ${counts.pass ?? "?"} passed, ${counts.fail ?? "?"} failed` : ""
  if (failures.length === 0) return head
  const lines = failures.map((f) => {
    const where = [f.file, f.line].filter((x) => x !== undefined && x !== "").join(":")
    const name = where ? `${where} › ${f.name}` : f.name
    return f.message ? `- ${name} — ${f.message}` : `- ${name}`
  })
  return [head, ...lines].filter(Boolean).join("\n")
}
