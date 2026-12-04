// Ketahanan jaringan/provider: profil pemulihan, ledger, cooldown outage
// interaktif, circuit breaker router, config, dan countdown footer TUI.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProviderError } from "#minicore/core/errors.ts"
import type { ModelProvider, ProviderEvent } from "#minicore/core/provider.ts"
import {
  createRecoveryLedger,
  createSessionRecoveryPolicy,
  recoveryQuotaFor,
} from "../src/app/session.ts"
import { loadConfig } from "../src/config.ts"
import {
  getRecoveryProfile,
  INTERACTIVE_COOLDOWN_STEPS_MS,
  INTERACTIVE_OUTAGE_MAX_WAIT_MS,
  planAutonomousOutageCooldown,
  RECOVERY_PROFILES,
  resolveNetworkProfile,
} from "../src/policy/recovery-budget.ts"
import { createRouterProvider } from "../src/providers/router.ts"
import { resetLocaleState, setSessionLocale } from "../src/ui/i18n/locale.ts"
import { tSystem } from "../src/ui/render/tool-label.ts"
import { resetAltScreenDepth } from "../src/ui/runtime/screen.ts"
import { TuiApp, type TuiHost, type TuiStatusSnapshot } from "../src/ui/tui/app.ts"
import { Transcript } from "../src/ui/tui/transcript.ts"
import { createFakeBus, installFakeTty, KEY } from "./helpers/tui-harness.ts"

describe("profil pemulihan", () => {
  test("nilai profil", () => {
    expect(RECOVERY_PROFILES.standard.attemptQuota).toBe(6)
    expect(RECOVERY_PROFILES.standard.outageMaxWaitMs).toBe(0)
    expect(RECOVERY_PROFILES.resilient.attemptQuota).toBe(8)
    expect(RECOVERY_PROFILES.resilient.stallRetryCap).toBe(4)
    expect(RECOVERY_PROFILES.resilient.outageMaxWaitMs).toBe(INTERACTIVE_OUTAGE_MAX_WAIT_MS)
    expect(RECOVERY_PROFILES.patient.outageMaxWaitMs).toBe(14_400_000)
    expect(getRecoveryProfile().name).toBe("standard")
  })

  test("resolveNetworkProfile: env > config > default resilient", () => {
    expect(resolveNetworkProfile(undefined, undefined)).toBe("resilient")
    expect(resolveNetworkProfile("patient", undefined)).toBe("patient")
    expect(resolveNetworkProfile("patient", "standard")).toBe("standard")
    expect(resolveNetworkProfile("bogus", "nonsense")).toBe("resilient")
    expect(resolveNetworkProfile("standard", " PATIENT ")).toBe("patient")
  })
})

describe("ledger profil resilient", () => {
  const fail = { category: "server" }

  test("standard tetap 6 percobaan; resilient 8", () => {
    const std = createRecoveryLedger(() => 1_000, "standard")
    let n = 0
    while (std.nextDelay(fail)) n++
    expect(n).toBe(6)
    const res = createRecoveryLedger(() => 1_000, "resilient")
    n = 0
    while (res.nextDelay(fail)) n++
    expect(n).toBe(8)
  })

  test("stall: standard 2Ã—, resilient 4Ã—", () => {
    const stall = { category: "server", stalled: true }
    const std = createRecoveryLedger(() => 1_000, "standard")
    let n = 0
    while (std.nextDelay(stall)) n++
    expect(n).toBe(2)
    const res = createRecoveryLedger(() => 1_000, "resilient")
    n = 0
    while (res.nextDelay(stall)) n++
    expect(n).toBe(4)
  })

  test("429 sementara diulang di resilient, tidak di standard", () => {
    expect(
      createRecoveryLedger(() => 1_000, "standard").nextDelay({ category: "rate_limit" }),
    ).toBe(null)
    expect(
      createRecoveryLedger(() => 1_000, "resilient").nextDelay({ category: "rate_limit" }),
    ).not.toBeNull()
  })

  test("kuota permanen tetap fail-fast di resilient", () => {
    const ledger = createRecoveryLedger(() => 1_000, "resilient")
    const policy = createSessionRecoveryPolicy(() => ledger)
    expect(
      policy.onError(new ProviderError("rate_limit", "Daily usage limit exceeded"), 1).type,
    ).toBe("throw")
    expect(policy.onError(new ProviderError("rate_limit", "HTTP 402 payment"), 1).type).toBe(
      "throw",
    )
    expect(policy.onError(new ProviderError("rate_limit", "slow down"), 1).type).toBe("retry")
  })

  test("recoveryQuotaFor mengikuti profil; tanpa profil = perilaku lama", () => {
    expect(recoveryQuotaFor("server")).toBe(6)
    expect(recoveryQuotaFor("rate_limit")).toBe(3)
    expect(recoveryQuotaFor("server", RECOVERY_PROFILES.resilient)).toBe(8)
    expect(recoveryQuotaFor("rate_limit", RECOVERY_PROFILES.resilient)).toBe(6)
  })
})

describe("cooldown outage interaktif", () => {
  const base = {
    cooldownAttempt: 0,
    hasPrompt: true,
    maxWaitMs: INTERACTIVE_OUTAGE_MAX_WAIT_MS,
    stepsMs: INTERACTIVE_COOLDOWN_STEPS_MS,
    random: () => 1,
  }

  test("retry dengan tangga interaktif dan berhenti di 30 menit", () => {
    const d = planAutonomousOutageCooldown({
      ...base,
      failure: { category: "network", message: "fetch failed" },
      elapsedOutageMs: 0,
    })
    expect(d.action).toBe("retry")
    if (d.action === "retry") expect(d.delayMs).toBe(15_000)
    const late = planAutonomousOutageCooldown({
      ...base,
      failure: { category: "network", message: "fetch failed" },
      elapsedOutageMs: INTERACTIVE_OUTAGE_MAX_WAIT_MS,
    })
    expect(late.action).toBe("stop")
    const capped = planAutonomousOutageCooldown({
      ...base,
      cooldownAttempt: 99,
      failure: { category: "server", message: "503" },
      elapsedOutageMs: 0,
    })
    if (capped.action === "retry") expect(capped.delayMs).toBe(300_000)
  })

  test("fail-fast untuk auth/invalid/kuota/abort", () => {
    for (const failure of [
      { category: "auth", message: "401" },
      { category: "invalid_request", message: "400" },
      { category: "rate_limit", message: "insufficient_quota" },
      { category: "network", message: "x", abortedByUser: true },
    ]) {
      expect(planAutonomousOutageCooldown({ ...base, failure, elapsedOutageMs: 0 }).action).toBe(
        "stop",
      )
    }
  })
})

describe("circuit breaker router", () => {
  function fake(
    id: string,
    behavior: () => AsyncGenerator<ProviderEvent>,
  ): ModelProvider & {
    calls: number
  } {
    const p = {
      id,
      models: ["m"],
      calls: 0,
      async *stream() {
        p.calls++
        yield* behavior()
      },
    }
    return p as never
  }
  const bad = () =>
    // biome-ignore lint/correctness/useYield: sengaja langsung melempar
    (async function* (): AsyncGenerator<ProviderEvent> {
      throw new ProviderError("server", "boom")
    })()
  const good = () =>
    (async function* (): AsyncGenerator<ProviderEvent> {
      yield { type: "text", text: "ok" }
      yield { type: "finish", reason: "stop" }
    })()
  const run = async (r: ReturnType<typeof createRouterProvider>, model = "m") => {
    const out: string[] = []
    for await (const ev of r.stream(
      { messages: [{ role: "user", content: "hi" }], model },
      new AbortController().signal,
    )) {
      if (ev.type === "text") out.push(ev.text)
    }
    return out.join("")
  }

  test("sirkuit terbuka setelah 3 gagal; provider sehat didahulukan; pin tak dilewati", async () => {
    let now = 1_000
    const a = fake("a", bad)
    const b = fake("b", good)
    const router = createRouterProvider({
      providers: [a, b],
      circuitBreaker: { failureThreshold: 3, cooldownMs: 60_000, now: () => now },
    })
    for (let i = 0; i < 3; i++) expect(await run(router)).toBe("ok")
    expect(a.calls).toBe(3)
    // a terbuka â†’ panggilan berikut langsung ke b.
    expect(await run(router)).toBe("ok")
    expect(a.calls).toBe(3)
    // Pin menembus breaker (kontrak: tanpa pindah provider).
    await expect(run(router, "a::m")).rejects.toThrow()
    expect(a.calls).toBe(4)
    // Cooldown lewat â†’ a dicoba lagi (half-open).
    now += 61_000
    expect(await run(router)).toBe("ok")
    expect(a.calls).toBe(5)
  })

  test("semua terbuka: tetap ada probe, tidak buntu; sukses mereset", async () => {
    const now = 1_000
    let healthy = false
    const a = fake("a", () => (healthy ? good() : bad()))
    const router = createRouterProvider({
      providers: [a],
      circuitBreaker: { failureThreshold: 1, cooldownMs: 60_000, now: () => now },
    })
    await expect(run(router)).rejects.toThrow()
    await expect(run(router)).rejects.toThrow()
    expect(a.calls).toBe(2)
    healthy = true
    expect(await run(router)).toBe("ok")
  })
})

describe("config networkProfile", () => {
  let dir: string
  let prevHome: string | undefined
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "netprof-"))
    prevHome = process.env.MINICODE_HOME
    process.env.MINICODE_HOME = dir
  })
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.MINICODE_HOME
    else process.env.MINICODE_HOME = prevHome
    await rm(dir, { recursive: true, force: true })
  })

  test("nilai valid dipertahankan, tak valid dibuang", async () => {
    const { mkdir } = await import("node:fs/promises")
    await mkdir(join(dir, ".minicode"), { recursive: true })
    await writeFile(
      join(dir, ".minicode", "config.json"),
      JSON.stringify({ providers: [], networkProfile: "patient" }),
    )
    expect((await loadConfig(dir)).networkProfile).toBe("patient")
    await writeFile(
      join(dir, ".minicode", "config.json"),
      JSON.stringify({ providers: [], networkProfile: "turbo" }),
    )
    expect((await loadConfig(dir)).networkProfile).toBeUndefined()
  })
})

describe("TUI countdown outage", () => {
  let tty: ReturnType<typeof installFakeTty> | null = null
  let app: TuiApp | null = null
  beforeEach(() => setSessionLocale("en"))
  afterEach(() => {
    app?.requestQuit()
    app = null
    tty?.restore()
    tty = null
    resetAltScreenDepth()
    resetLocaleState()
  })

  test("satu baris countdown, bertahan >4 dtk, hilang saat turn selesai", async () => {
    tty = installFakeTty({ columns: 110, rows: 16 })
    const bus = createFakeBus()
    const transcript = new Transcript(bus as never, { onPresentationEvent: () => () => {} })
    const gate: { release: (() => void) | null } = { release: null }
    const calls: string[] = []
    const host: TuiHost = {
      bus: bus as never,
      getStatus: (): TuiStatusSnapshot => ({
        footer: { mode: "auto", model: "test-model", cwd: "/kerja", context: "1k" },
        busy: false,
      }),
      listCommands: () => [],
      submit: async (text) => {
        calls.push(text)
        await new Promise<void>((resolve) => (gate.release = resolve))
      },
      abort: () => {},
      copySelection: () => true,
      cycleWorkMode: () => {},
      togglePermissionMode: () => {},
      toggleCompact: () => {},
      toggleReasoning: () => {},
    }
    app = new TuiApp(transcript, host)
    const runP = app.run()
    await tty.ready()
    await tty.waitForOutput((o) => o.includes("00.00.00"))
    await tty.send("hold")
    await tty.send(KEY.enter)
    const dl = Date.now() + 2000
    while (!calls.includes("hold")) {
      if (Date.now() > dl) throw new Error("submit tidak diterima")
      await new Promise((r) => setTimeout(r, 5))
    }
    bus.emit("provider:extension", {
      type: "provider:extension",
      kind: "minicode:retry",
      data: {
        attempt: 2,
        quota: 2,
        category: "network",
        stalledMs: 0,
        delayMs: 30_000,
        phase: "outage",
        nextRetryAtMs: Date.now() + 30_000,
      },
    })
    await new Promise((r) => setTimeout(r, 80))
    const prefix = tSystem("msg.retryOutage", { n: "2", s: "@@" }).split("@@")[0] ?? ""
    const text = tty.screen().join("\n")
    expect(text).toContain(prefix)
    expect(text.split(prefix).length - 1).toBe(1)
    gate.release?.()
    await new Promise((r) => setTimeout(r, 40))
    expect(tty.screen().join("\n")).not.toContain(prefix)
    await tty.send(KEY.ctrlD)
    await runP
  })
})
