import { describe, expect, test } from "bun:test"
import { classifyToolOutcome, outcomeIsError } from "../src/tools/outcome.ts"

// Regresi audit 2026-12-14: 49 hasil grep yang SUKSES ditandai isError karena
// seluruh teks dipindai untuk kata "timeout". Anthropic mendefinisikan
// is_error hanya untuk kegagalan nyata, dan flag palsu ini juga memicu streak
// NO_PROGRESS di loop guard.

describe("classifyToolOutcome: grep tidak salah ditandai gagal", () => {
  test("baris hasil yang memuat kata timeout tetap sukses", () => {
    const out = classifyToolOutcome(
      "grep",
      "src/tools/web_fetch.ts:199- // batas timeout tetap\nsrc/daemon/launcher.ts:32- readEndpoint, timed out",
      false,
    )
    expect(out.status).toBe("success")
    expect(outcomeIsError(out)).toBe(false)
  })

  test("marker timeout ripgrep (hasil parsial) = failure search_timeout", () => {
    const out = classifyToolOutcome(
      "grep",
      "a.ts:1: x\n… [truncated: ripgrep timeout 5000ms]",
      false,
    )
    expect(out).toEqual({ status: "failure", code: "search_timeout" })
  })

  test("timeout tanpa hasil (nol match) = failure search_timeout", () => {
    const out = classifyToolOutcome(
      "grep",
      "ripgrep timed out after 5000ms with no results for /x/ in . — search incomplete",
      false,
    )
    expect(out.status).toBe("failure")
    expect(out.code).toBe("search_timeout")
  })

  test("'no matches' = empty/no_match (bukan failure)", () => {
    const out = classifyToolOutcome("grep", "no matches for /x/ in . — broaden pattern", false)
    expect(out).toEqual({ status: "empty", code: "no_match" })
    expect(outcomeIsError(out)).toBe(false)
  })
})

describe("classifyToolOutcome: tool lain", () => {
  test("exit code bash hanya dibaca di awal teks", () => {
    expect(classifyToolOutcome("bash", "exit 1\n", false)).toEqual({
      status: "failure",
      code: "exit_1",
    })
    expect(classifyToolOutcome("bash", "ok\nexit 1\n", false).status).toBe("success")
    expect(classifyToolOutcome("bash", "exit 0\n", false).status).toBe("success")
  })

  test("isError dengan alasan kanonik memetakan kode", () => {
    expect(classifyToolOutcome("write_file", "permission denied", true)).toEqual({
      status: "failure",
      code: "permission_denied",
    })
    expect(classifyToolOutcome("write_file", "invalid arguments: path", true)).toEqual({
      status: "failure",
      code: "invalid_arguments",
    })
  })

  test("outcome terdeklarasi dihormati; isError menang atas klaim sukses", () => {
    expect(classifyToolOutcome("bash", "[TOOL_OUTCOME status=empty]", false).status).toBe("empty")
    expect(classifyToolOutcome("bash", "[TOOL_OUTCOME state=SUCCESS]", true).status).toBe("failure")
  })

  test("timeout_unknown membawa sideEffectState unknown", () => {
    const out = classifyToolOutcome("bash", "exit unknown\n", false)
    expect(out).toMatchObject({ status: "timeout_unknown", sideEffectState: "unknown" })
    expect(outcomeIsError(out)).toBe(true)
  })
})
