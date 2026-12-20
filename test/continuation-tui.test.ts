// TUI auto-continue: onStepLimit → outcome continued → antrean internal
// (tanpa gema user) → runPromptWithVerify segmen 2 membawa kind/continuedFrom.

import { afterEach, beforeEach, expect, test } from "bun:test"
import { tmpdir } from "node:os"
import type { CliSession } from "../cli/setup.ts"
import { runTui } from "../cli/tui.ts"
import { STEP_LIMIT_CONTINUE_PROMPT } from "../src/policy/step-escalation.ts"
import { resetLocaleState, setSessionLocale } from "../src/ui/i18n/locale.ts"
import { createFakeBus, installFakeTty, KEY } from "./helpers/tui-harness.ts"

let tty: ReturnType<typeof installFakeTty> | null = null

beforeEach(() => {
  resetLocaleState()
  setSessionLocale("en")
})

afterEach(() => {
  tty?.restore()
  tty = null
  resetLocaleState()
})

async function waitFor(read: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (read()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`${what} tidak terjadi dalam batas waktu`)
}

test("TUI melanjutkan otomatis setelah onStepLimit tanpa menggema prompt internal", async () => {
  const bus = createFakeBus()
  const noop = async () => {}
  let persistCount = 0
  let resets = 0
  const calls: Array<{
    prompt: string
    kind?: string
    continuedFrom?: number | null
    hasOnStepLimit: boolean
  }> = []
  let decision: unknown = null

  const session = {
    bus,
    session: { events: bus, contextTokens: 0, steer: () => false },
    cfg: { providers: [] },
    cwd: tmpdir(),
    sessionId: "cont-tui-test",
    modelRef: {},
    permissionMode: "auto",
    permissions: undefined,
    sessionTools: [],
    allLoadedSkills: [],
    allowLocalConfig: false,
    budgetStrict: false,
    usage: {
      get: () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 }),
      getSession: () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 }),
      modelUsed: () => ({}),
      reset: () => {
        resets++
      },
    },
    persistCurrent: async () => {
      persistCount++
    },
    effectiveMaxSteps: () => 200,
    runPromptWithVerify: async (
      prompt: string,
      _signal?: AbortSignal,
      opts?: {
        kind?: string
        continuedFrom?: number | null
        onStepLimit?: (info: { error: unknown }) => Promise<unknown> | unknown
      },
    ) => {
      calls.push({
        prompt,
        kind: opts?.kind,
        continuedFrom: opts?.continuedFrom,
        hasOnStepLimit: typeof opts?.onStepLimit === "function",
      })
      if (calls.length === 1) {
        const error = Object.assign(new Error("exceeded 1 steps"), {
          kind: "max_steps_exceeded",
          details: { steps: 1, maxSteps: 1 },
        })
        decision = await opts?.onStepLimit?.({ error })
        return { outcome: "continued" as const, ordinal: 1, turnId: 0, nextStepLimit: 200 }
      }
      return { outcome: "completed" as const }
    },
    isWriterStale: () => false,
    writerStaleNote: () => "",
    close: noop,
  } as unknown as CliSession

  const runP = runTui(session)
  tty = installFakeTty({ columns: 100, rows: 24 })
  try {
    await tty.ready()
    await tty.waitForOutput((o) => o.includes("00.00.00"))
    await tty.send("root task")
    await tty.send(KEY.enter)
    await waitFor(() => calls.length === 2, "segmen 2 otomatis mulai")
    await waitFor(() => persistCount === 1, "persist final selesai")

    expect(calls[0]).toMatchObject({ prompt: "root task", kind: "user", hasOnStepLimit: true })
    expect(decision).toEqual({
      action: "continue",
      info: { stepLimit: 1, stepsUsed: 1, nextStepLimit: 200, segmentIndex: 2 },
    })
    expect(calls[1]).toMatchObject({
      prompt: STEP_LIMIT_CONTINUE_PROMPT,
      kind: "continuation",
      continuedFrom: 1,
      hasOnStepLimit: true,
    })
    expect(resets).toBe(2)
    // Prompt internal tidak digema sebagai pesan user dan tidak ada error "send follow-up".
    const screen = tty.all()
    expect(screen).not.toContain("reached the tool-step limit")
    expect(screen).not.toContain("Send a follow-up")
  } finally {
    try {
      await tty.send(KEY.ctrlD)
    } catch {}
    await runP
  }
}, 15_000)
