import { expect, test } from "bun:test"
import { buildGateToolTraceRows } from "../src/telemetry/trace.ts"

// [Audit 2026-12-02 / R8] Baris trace gate tidak boleh bergantung pada
// createCliSession; helper murni ini mengunci bentuk + dedup id.
test("buildGateToolTraceRows: denied/invalid, dedup, args ringkas", () => {
  const step = {
    index: 2,
    toolCalls: [
      { id: "a", name: "bash", args: { cmd: "x" } },
      { id: "b", name: "bash", args: { cmd: "y" } },
      { id: "c", name: "edit", args: { path: "p" } },
      { id: "d", name: "bash", args: { cmd: "z" } },
    ],
    results: [
      {
        toolCallId: "a",
        name: "bash",
        isError: true,
        content: "permission denied: bash-guard: empty command",
      },
      {
        toolCallId: "b",
        name: "bash",
        isError: true,
        content: "invalid arguments: unknown property: label",
      },
      { toolCallId: "c", name: "edit", isError: false, content: "ok" },
      {
        toolCallId: "d",
        name: "bash",
        isError: true,
        content: "permission denied: bash-guard: empty command",
      },
    ],
  }
  const traced = new Set(["d"])
  const rows = buildGateToolTraceRows({
    sessionId: "s",
    runId: "run_1",
    step,
    tracedIds: traced,
    timestamp: "2026-12-02T00:00:00.000Z",
    sandbox: "none",
    totalTokens: 123,
    requestInputTokens: 456,
  })
  expect(rows.length).toBe(2)
  expect(rows[0]).toMatchObject({
    runId: "run_1",
    tool: "bash",
    toolCallId: "a",
    denied: true,
    denyReason: "bash-guard",
    args: "cmd=x",
    totalTokens: 123,
    requestInputTokens: 456,
  })
  expect(rows[1]).toMatchObject({
    tool: "bash",
    denyReason: "invalid-arguments",
    args: "cmd=y",
  })
  expect(rows[1]?.denied).toBeUndefined()
  expect(traced.has("a")).toBe(true)
  expect(traced.has("b")).toBe(true)
})
