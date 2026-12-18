import type { ToolOutcome } from "#minicore/core/types.ts"

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return ""
      const text = (part as { text?: unknown }).text
      return typeof text === "string" ? text : ""
    })
    .filter(Boolean)
    .join("\n")
}

function timeoutOutcome(text: string): ToolOutcome | undefined {
  if (
    /^\[TOOL_OUTCOME[^\]]*state=UNKNOWN\b/i.test(text.trimStart()) ||
    /^exit (?:null|unknown)\b/i.test(text.trimStart()) ||
    /^MCP tool .+ outcome is unknown:/i.test(text.trimStart())
  ) {
    const code = /^MCP tool /i.test(text.trimStart()) ? "mcp_outcome_unknown" : "timeout"
    return { status: "timeout_unknown", code, sideEffectState: "unknown" }
  }
  return undefined
}

function normalizeDeclaredOutcome(value: unknown): ToolOutcome | undefined {
  if (!value || typeof value !== "object") return undefined
  const candidate = value as { status?: unknown; code?: unknown; sideEffectState?: unknown }
  const status = candidate.status
  if (
    status !== "success" &&
    status !== "empty" &&
    status !== "failure" &&
    status !== "cancelled" &&
    status !== "timeout_unknown"
  ) {
    return undefined
  }
  const code =
    typeof candidate.code === "string" && /^[a-z0-9_-]{1,64}$/i.test(candidate.code)
      ? candidate.code
      : undefined
  if (status === "timeout_unknown") {
    return { status, sideEffectState: "unknown", ...(code ? { code } : {}) }
  }
  return { status, ...(code ? { code } : {}) }
}

/** Read the optional MCP `_meta` carrier or a serialized outcome marker. */
export function readToolOutcome(value: unknown): ToolOutcome | undefined {
  if (typeof value === "string") {
    const marker =
      /\[TOOL_OUTCOME status=(success|empty|failure|cancelled|timeout_unknown)(?: code=([a-z0-9_-]{1,64}))?\]/i.exec(
        value,
      )
    if (marker) {
      return normalizeDeclaredOutcome({
        status: marker[1]!.toLowerCase(),
        ...(marker[2] ? { code: marker[2] } : {}),
        ...(marker[1]!.toLowerCase() === "timeout_unknown" ? { sideEffectState: "unknown" } : {}),
      })
    }
    if (value.trimStart().startsWith("{")) {
      try {
        return readToolOutcome(JSON.parse(value))
      } catch {
        return undefined
      }
    }
    return undefined
  }
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  const meta =
    record._meta && typeof record._meta === "object"
      ? (record._meta as Record<string, unknown>)
      : null
  const minicode =
    meta?.minicode && typeof meta.minicode === "object"
      ? (meta.minicode as Record<string, unknown>)
      : null
  return (
    normalizeDeclaredOutcome(minicode?.outcome) ??
    normalizeDeclaredOutcome(record.outcome) ??
    normalizeDeclaredOutcome(record)
  )
}

/** Normalize tool-specific wire text once, at the execution boundary. */
export function classifyToolOutcome(name: string, content: unknown, isError: boolean): ToolOutcome {
  const text = textOf(content).trimStart()
  const declared = readToolOutcome(content)
  if (declared) {
    if (isError && (declared.status === "success" || declared.status === "empty")) {
      return { status: "failure" }
    }
    return declared
  }
  const timedOut = timeoutOutcome(text)
  if (timedOut) return timedOut

  if (isError) {
    const taskCode = /\b(TASK_[A-Z0-9_]+)\b/.exec(text)?.[1]
    const systemCode = /\b(E(?:NOENT|NOTDIR|ACCES|PERM|CONNREFUSED|TIMEDOUT))\b/i.exec(text)?.[1]
    const phraseCode = /permission denied/i.test(text)
      ? "permission_denied"
      : /invalid arguments/i.test(text)
        ? "invalid_arguments"
        : undefined
    const code = taskCode ?? systemCode?.toUpperCase() ?? phraseCode
    return { status: "failure", ...(code ? { code } : {}) }
  }

  if (/^(?:bash|code_run|git_[a-z0-9_]+)$/.test(name)) {
    const exit = /^exit ([1-9]\d*)\b/.exec(text)
    if (exit) return { status: "failure", code: `exit_${exit[1]}` }
  }

  if (name === "grep" && /^no matches for\b/i.test(text)) {
    return { status: "empty", code: "no_match" }
  }
  // JANGAN memindai seluruh teks hasil grep: baris hasil yang kebetulan memuat
  // kata "timeout"/"timed out" (sangat umum di repo ini) dulu membuat hasil
  // SUKSES ditandai isError=true — dan itu memicu streak NO_PROGRESS palsu.
  // Hanya penanda timeout milik tool yang dihitung:
  //   - match parsial: "… [truncated: ripgrep timeout <ms>ms]" di awal baris
  //   - nol match:     "ripgrep timed out after <ms>ms ..."
  if (
    name === "grep" &&
    (/(?:^|\n)… \[truncated: ripgrep timeout \d+ms\]/.test(text) ||
      /^ripgrep timed out after \d+ms/i.test(text))
  ) {
    return { status: "failure", code: "search_timeout" }
  }
  if (name === "glob" && /^no files match\b/i.test(text)) {
    return { status: "empty", code: "no_match" }
  }
  return { status: "success" }
}

export function outcomeIsError(outcome: ToolOutcome): boolean {
  return (
    outcome.status === "failure" ||
    outcome.status === "cancelled" ||
    outcome.status === "timeout_unknown"
  )
}
