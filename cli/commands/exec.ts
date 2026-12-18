import { resolve as resolvePath } from "node:path"
import { expandMentions } from "../../src/app/mentions.ts"
import { NoProviderError } from "../../src/app/provider-layer.ts"
import { createAutonomousLoopController } from "../../src/policy/autonomous-loop.ts"
// F3.2 parity: exec ikut menghormati MINICODE_COMPACT_KEEP_TURNS, sama seperti
// jalur one-shot (cli/index.ts) — sebelumnya env ini hanya berlaku di REPL.
import { parseCompactKeepTurns } from "../../src/policy/compaction.ts"
import { createRateLimiter } from "../../src/policy/ratelimit.ts"
import { resolveSandbox, sandboxRefusalReason } from "../../src/policy/sandbox-policy.ts"
import { scrubSecrets } from "../../src/policy/scrub.ts"
import { budgetStatus } from "../../src/policy/usage.ts"
import { VerifyWorkModeConflictError } from "../../src/policy/work-mode.ts"
import {
  MACHINE_SCHEMA,
  machineError,
  toMachineEnvelope,
} from "../../src/presentation/projection.ts"
import { resolveRuntimeMode } from "../../src/runtime/production-execution.ts"
import { clearSubmittedResult, getSubmittedResult } from "../../src/tools/submit_result.ts"
import { formatError } from "../../src/ui/assistant/simple.ts"
import { formatUsd } from "../../src/ui/render/money.ts"
import { cleanUntrusted } from "../../src/ui/render/sanitize.ts"
import {
  allowLocalConfig,
  displayWorkMode,
  flagsAfterPromptBoundary,
  hasFlag,
  missingValueFlags,
  parseRuntimeNumericFlags,
  promptFromArgs,
  getArg as rawGetArg,
  resolveToolScope,
  resolveWorkModeFlag,
  unknownFlagsBeforePrompt,
} from "../args.ts"
import { createCliSession } from "../setup.ts"

/** Satu baris stdout mesin: JSON yang sudah di-scrub + tanpa ANSI apa pun. */
function writeMachineLine(line: string): void {
  process.stdout.write(`${cleanUntrusted(scrubSecrets(line), false)}\n`)
}

const warnStderr = (msg: string): void => {
  process.stderr.write(msg)
}

const EXEC_HELP = `minicode exec — headless one-shot execution (JSONL/linear)

  minicode exec [options] "prompt"

Options:
  --json                  JSONL machine event stream
  --work-mode DISCUSS|BUILD  execution ceiling (default: DISCUSS)
  --cwd <dir>             workspace root
  --model <provider::m>   override model
  --sandbox docker|os     bash sandbox mode
  --verify                auto-verify + self-heal (requires BUILD)
  --ask                   ASK mode (default): elevated actions ask approval
  --auto                  AUTO mode: elevated actions run directly
  --auto-continue         continue if turn hits --max-steps
  --autonomous            enable multi-epoch autonomous loop (BUILD recommended)
  --max-turns <n>         auto-continue turn cap (default: 3, max: 20 without --autonomous)
  --max-epochs <n>        max autonomous epochs (0 = unlimited)
  --max-cost-hour <usd>   hourly spend circuit breaker in autonomous mode
  --max-steps <n>         max tool steps per turn
  --timeout <ms>          inactivity timeout in ms (default: 3600000, 0 = off)
  --wall-timeout <ms>     optional total wall-clock cap in ms (default: unlimited)
  --takeover              take over session lease left by a dead process
  --budget <usd>          session cost ceiling
  --runtime off|constructed|owned  execution architecture
  --allow-local-config    trust repo .minicode/config.json`

/** Prompt lanjutan (Phase D auto-continue): minta model menyelesaikan sisa
 * pekerjaan dari titik berhenti, memanfaatkan progres parsial yang sudah
 * durable (safeTurnBoundary + persist). */
const CONTINUE_PROMPT =
  "Continue from where you left off: an earlier turn hit the tool-step limit " +
  "but its completed steps are preserved. Finish the remaining work now " +
  "(re-read state if needed) and do not start over from scratch."

function machineSummary(ok: boolean, fields: Record<string, unknown>): Record<string, unknown> {
  return { schema: MACHINE_SCHEMA, type: "summary", ok, ...fields }
}

function machineFailure(prompt: string, e: unknown): Record<string, unknown> {
  return machineSummary(false, { error: machineError(e), prompt })
}

export async function handleExec(
  // P11.2 — argv scoped tanpa token subcommand ("exec").
  subArgs: string[],
  getArg: (name: string) => string | undefined,
): Promise<never> {
  if (hasFlag(subArgs, "--help") || hasFlag(subArgs, "-h")) {
    console.log(EXEC_HELP)
    process.exit(0)
  }
  const jsonMode = hasFlag(subArgs, "--json") || rawGetArg(subArgs, "--output-format") === "json"
  const missingVals = missingValueFlags(subArgs)
  const unknownFlags = unknownFlagsBeforePrompt(subArgs)
  if (missingVals.length > 0 || unknownFlags.length > 0) {
    const msgs: string[] = []
    if (missingVals.length > 0) msgs.push(`${missingVals.join(", ")} requires a value`)
    if (unknownFlags.length > 0) msgs.push(`unknown option(s): ${unknownFlags.join(", ")}`)
    warnStderr(`[error] ${msgs.join("; ")} — run 'minicode exec --help'\n`)
    if (jsonMode) {
      writeMachineLine(
        JSON.stringify(machineFailure(promptFromArgs(subArgs).trim(), new Error(msgs.join("; ")))),
      )
    }
    process.exit(2)
  }
  // Bersihkan state submit_result dari run sebelumnya — tanpa ini, exec
  // berturut-turut dalam proses sama bisa membaca hasil run lama.
  clearSubmittedResult()
  // Prompt diambil lewat promptFromArgs() — selaras dengan jalur non-exec.
  const prompt = promptFromArgs(subArgs) || (rawGetArg(subArgs, "--prompt") ?? "")
  const cwdRaw = getArg("--cwd")
  const cwd = cwdRaw ? resolvePath(cwdRaw) : undefined
  const modelOverride = getArg("--model")
  const providerOverride = getArg("--provider")
  // P2.1: flag mentah; identitas kanonik diputus di resolver (satu sanitizer).
  const sessionFlag = getArg("--session") ?? ""
  const allowAll = hasFlag(subArgs, "--allow-all") || hasFlag(subArgs, "-y")
  const ask = hasFlag(subArgs, "--ask")
  const auto = hasFlag(subArgs, "--auto")
  if (ask && auto) {
    const msg = "[error] --ask and --auto are mutually exclusive"
    console.error(msg)
    if (jsonMode) writeMachineLine(JSON.stringify(machineFailure(prompt.trim(), new Error(msg))))
    process.exit(1)
  }
  const allowlistFlag = hasFlag(subArgs, "--allowlist")
  // Sama seperti jalur interaktif: OS sandbox otomatis, dan tanpa isolasi nyata
  // permission default turun ke allowlist. Headless CI justru paling butuh ini —
  // di sana tak ada manusia yang bisa menyetujui prompt.
  const requestedSandbox = getArg("--sandbox") ?? process.env.MINICODE_SANDBOX
  // F-03: sama seperti jalur interaktif — permintaan eksplisit tanpa backend
  // = tolak sebelum jalan (fail-closed).
  const sandboxRefusal = sandboxRefusalReason(requestedSandbox)
  if (sandboxRefusal) {
    console.error(sandboxRefusal)
    if (jsonMode)
      writeMachineLine(JSON.stringify(machineFailure(prompt.trim(), new Error(sandboxRefusal))))
    process.exit(1)
  }
  const sandbox = resolveSandbox(requestedSandbox, allowAll || ask || auto || allowlistFlag)
  if (sandbox.mode === "none") delete process.env.MINICODE_SANDBOX
  else process.env.MINICODE_SANDBOX = sandbox.mode
  const allowlist = allowlistFlag || sandbox.fallbackPermission === "allowlist"
  // [mode-architecture] Deprecation notice utk profil warisan (paritas jalur utama).
  if (allowAll)
    console.error(
      `[deprecated] --allow-all is a legacy access profile; ASK/AUTO already use the full-access base (hard-denies still apply)`,
    )
  if (allowlistFlag)
    console.error(
      `[deprecated] --allowlist sets the legacy bash allowlist policy (restrictBash); in ASK an allowlist miss asks approval, in AUTO it runs directly`,
    )
  // Audit #07 P0: local config repo tak dipercaya kecuali operator opt-in.
  const allowLocal = allowLocalConfig(subArgs)
  // Harness-P1: sama seperti one-shot — strict fail-closed bila cost tak dikenal.
  const budgetStrict =
    hasFlag(subArgs, "--budget-strict") || process.env.MINICODE_BUDGET_STRICT === "1"
  // Harness-P2: scope tool sesi.
  const toolScope = resolveToolScope(getArg)
  // WorkMode (flag > env, default DISCUSS; invalid → DISCUSS + warning).
  const workModeResolved = resolveWorkModeFlag(getArg)
  const workMode = workModeResolved.workMode
  if (workModeResolved.warning) console.error(`[warn] ${workModeResolved.warning}`)
  // P12 S2.2 (F-DISCUSS-4): exec non-JSON = linear manusia tanpa footer TUI.
  // Mode non-EXECUTE ditulis SATU baris stderr human-facing agar ceiling
  // read-only/rencana terlihat, bukan diam-diam. JSON memakai field terstruktur
  // (summary.workMode) — bukan teks dekoratif. BUILD = mode yang mengizinkan tulis.
  if (!jsonMode && (workMode !== "EXECUTE" || workModeResolved.explicit)) {
    const modeLabel = displayWorkMode(workMode)
    const modeNote = workMode === "DISCUSS" ? " (read-only)" : ""
    warnStderr(`[work-mode] ${modeLabel}${modeNote}\n`)
  }
  const parsedNums = parseRuntimeNumericFlags(getArg, warnStderr)
  const { maxSteps, contextWindowTokens, budget, wallTimeoutMs, maxEpochs, maxCostPerHour } =
    parsedNums
  const autonomous = hasFlag(subArgs, "--autonomous")
  const takeover = hasFlag(subArgs, "--takeover")
  if (autonomous && workMode !== "EXECUTE") {
    warnStderr(
      "[warn] --autonomous in DISCUSS mode stays strictly read-only; pass --work-mode BUILD to allow autonomous workspace changes\n",
    )
  }
  const rateLimiter =
    parsedNums.ratelimitRpm !== undefined ? createRateLimiter(parsedNums.ratelimitRpm) : undefined
  const keepTurnsRaw = (process.env.MINICODE_COMPACT_KEEP_TURNS ?? "").trim()
  const keepRecentTurns = parseCompactKeepTurns(keepTurnsRaw || undefined)
  if (keepTurnsRaw && keepRecentTurns === undefined)
    warnStderr(
      `[warn] MINICODE_COMPACT_KEEP_TURNS requires an integer >= 1, ignoring "${keepTurnsRaw}"\n`,
    )
  // exec (one-shot/CI) default 15 menit — lebih konservatif dari interaktif (1 jam).
  const timeoutMs = parsedNums.timeoutMs ?? 900_000
  // Phase D — auto-continue (opt-in): pecah tugas panjang menjadi beberapa turn
  // bounded. Saat turn berakhir dengan max_steps_exceeded, kernel SUDAH
  // meng-commit progres parsial (safeTurnBoundary); run lanjutan melanjutkan dari
  // situ alih-alih mati fatal. `--max-turns` menetapkan jumlah turn lanjutan
  // (default 3) — hard cap mencegah loop belanja; --budget tetap mengikat per turn.
  const autoContinue =
    hasFlag(subArgs, "--auto-continue") || process.env.MINICODE_AUTO_CONTINUE === "1"
  const maxTurnsRaw = getArg("--max-turns")
  const maxTurnsNum = maxTurnsRaw !== undefined ? Number(maxTurnsRaw) : NaN
  if (maxTurnsRaw !== undefined && (!Number.isFinite(maxTurnsNum) || maxTurnsNum <= 0)) {
    warnStderr(`[warn] --max-turns requires a positive number, ignoring "${maxTurnsRaw}"\n`)
  }
  const autoContinueBudget =
    Number.isFinite(maxTurnsNum) && maxTurnsNum > 0 ? Math.min(20, Math.floor(maxTurnsNum)) : 3

  const ignoredFlags = flagsAfterPromptBoundary(subArgs)
  if (ignoredFlags.length > 0) {
    warnStderr(
      `[warn] ignored flag(s) after the prompt: ${ignoredFlags.join(", ")} — put flags before the prompt (e.g. minicode exec ${ignoredFlags.join(" ")} "your prompt")\n`,
    )
  }

  const effectivePrompt = prompt.trim()
  if (!effectivePrompt) {
    console.error(
      'usage: minicode exec [--json] [--work-mode DISCUSS|BUILD] [--cwd <dir>] [--model <m>] [--sandbox docker|os] "prompt"',
    )
    if (jsonMode)
      writeMachineLine(
        JSON.stringify(
          machineSummary(false, {
            error: { category: "USER_ERROR", message: "prompt is required" },
          }),
        ),
      )
    process.exit(2)
  }

  const ctx = await createCliSession({
    cwd,
    sessionId: sessionFlag,
    modelOverride,
    providerOverride,
    prompt: effectivePrompt,
    enterRepl: false,
    machineOutput: jsonMode,
    verbose: false,
    allowAll,
    ask,
    auto,
    allowlist,
    verify: hasFlag(subArgs, "--verify"),
    // [P1 M15] Mode runtime produksi, deterministik per invokasi (sama seperti
    // entry utama). Nilai tak dikenal = off + warning (fail-closed).
    runtimeMode: resolveRuntimeMode(subArgs).mode,
    allowLocalConfig: allowLocal,
    budget,
    budgetStrict,
    toolScope,
    // Live Hardening 0.13.x — parity runtime-limit one-shot (lihat blok parse
    // di atas); undefined = default kernel, perilaku lama tak berubah.
    ...(maxSteps ? { maxSteps } : {}),
    ...(contextWindowTokens && contextWindowTokens > 0 ? { contextWindowTokens } : {}),
    ...(keepRecentTurns ? { keepRecentTurns } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(wallTimeoutMs !== undefined ? { wallTimeoutMs } : {}),
    ...(autonomous ? { autonomous: true } : {}),
    ...(takeover ? { takeover: true } : {}),
    ...(maxEpochs !== undefined ? { maxEpochs } : {}),
    ...(maxCostPerHour !== undefined ? { maxCostHour: maxCostPerHour } : {}),
    // WorkMode efektif (sudah di-resolve, default DISCUSS).
    workMode,
    workModeExplicit: workModeResolved.explicit,
    rateLimiter,
    // Notice hanya bila user eksplisit meminta mode (daemon mati / tak dikenal).
    sandboxNotice: requestedSandbox ? sandbox.notice : undefined,
  }).catch((e) => {
    // Setup gagal SEBELUM envelope JSON dipasang (tanpa provider / salah pakai):
    // mode mesin tetap pulang membawa satu baris summary agar pipeline CI tak
    // menerima stream kosong — stderr manusia + exit code jujur (2 usage, 1 runtime).
    if (e instanceof NoProviderError || e instanceof VerifyWorkModeConflictError) {
      if (jsonMode) {
        const payload =
          e instanceof VerifyWorkModeConflictError
            ? machineSummary(false, {
                prompt: effectivePrompt,
                workMode: displayWorkMode(workMode),
                error: { category: "USER_ERROR", message: e.message },
              })
            : machineFailure(effectivePrompt, e)
        writeMachineLine(JSON.stringify(payload))
      }
      console.error(e.message)
      process.exit(e instanceof VerifyWorkModeConflictError ? 2 : 1)
    }
    // Setup lain yang gagal (config rusak, dsb.): mesin tetap pulang membawa
    // envelope terminal agar stream tidak kosong, lalu error asli dilempar
    // agar exit code + stderr manusia tidak berubah.
    if (jsonMode) writeMachineLine(JSON.stringify(machineFailure(effectivePrompt, e)))
    throw e
  })
  const t0 = Date.now()
  let streamed = 0
  // Lifecycle kanonik (bukan raw kernel shape): tiap UiPresentationEvent
  // dipetakan ke envelope minicode.output.v1. Teks model tetap record
  // {type:"text",delta} terpisah — delta bukan lifecycle.
  const unsubMachine = ctx.onPresentationEvent
    ? ctx.onPresentationEvent((event) => {
        const envelope = toMachineEnvelope(event, {
          sessionId: ctx.sessionId,
          timestamp: Date.now(),
        })
        if (!envelope) return
        streamed++
        if (jsonMode) writeMachineLine(JSON.stringify(envelope))
      })
    : () => {}
  const unsubText = ctx.session.events.on("provider:text", (ev) => {
    const text = (ev as { text?: unknown }).text
    if (typeof text !== "string" || !text) return
    if (!jsonMode) return
    const max = 100_000
    const delta = text.length > max ? text.slice(0, max) : text
    streamed++
    writeMachineLine(
      JSON.stringify({ type: "text", delta, ...(text.length > max ? { truncated: true } : {}) }),
    )
  })
  const sigCtl = new AbortController()
  let sigExitCode: number | null = null
  const onSigInt = () => {
    sigExitCode ??= 130
    sigCtl.abort(new Error("signal:SIGINT"))
  }
  const onSigTerm = () => {
    sigExitCode ??= 143
    sigCtl.abort(new Error("signal:SIGTERM"))
  }
  const onSigHup = () => {
    sigExitCode ??= 129
    sigCtl.abort(new Error("signal:SIGHUP"))
  }
  process.on("SIGINT", onSigInt)
  process.on("SIGTERM", onSigTerm)
  process.on("SIGHUP", onSigHup)
  const detachSignals = () => {
    process.off("SIGINT", onSigInt)
    process.off("SIGTERM", onSigTerm)
    process.off("SIGHUP", onSigHup)
  }
  try {
    let runPrompt = effectivePrompt
    if (effectivePrompt.includes("@")) {
      const expanded = await expandMentions(effectivePrompt, cwd ?? process.cwd(), sigCtl.signal)
      // Sama seperti jalur one-shot: @mention yang ditolak/tidak ketemu jangan
      // hilang diam-diam. stdout tetap JSONL bersih; catatan ke stderr manusia.
      for (const note of expanded.notes) {
        warnStderr(`[@mention] ${cleanUntrusted(note, Boolean(process.stdout.isTTY))}\n`)
      }
      runPrompt = expanded.prompt
    }
    if (autoContinue || autonomous) {
      // Lanjutkan sampai selesai / cap tercapai. `isStepLimit` memisahkan
      // "habis langkah" (layak dilanjut) dari error lain (auth/network/dll yang
      // wajib gagal keras).
      const isStepLimit = (e: unknown): boolean =>
        (e as { kind?: string } | undefined)?.kind === "max_steps_exceeded" ||
        /max.?steps/i.test(String((e as { message?: string } | undefined)?.message ?? ""))
      const loopCtl = autonomous
        ? createAutonomousLoopController({
            workMode,
            maxEpochs: maxEpochs && maxEpochs > 0 ? maxEpochs : undefined,
            maxCostUsd: budget,
            maxCostPerHourUsd: maxCostPerHour,
          })
        : null
      const maxLoops = autonomous
        ? maxEpochs && maxEpochs > 0
          ? maxEpochs - 1
          : Number.POSITIVE_INFINITY
        : autoContinueBudget
      let prevCost = ctx.usage.getSession(ctx.modelRef.current).cost ?? 0
      for (let i = 0; i <= maxLoops; i++) {
        if (sigCtl.signal.aborted) break
        let nextPrompt = runPrompt
        if (i > 0) {
          if (loopCtl) {
            const gate = loopCtl.canStartNextEpoch()
            if (!gate.allow) {
              warnStderr(`[autonomous] stopping: ${gate.message}\n`)
              break
            }
            nextPrompt = loopCtl.formatEpochPrompt(
              runPrompt,
              "Previous turn hit --max-steps; continue cleanly from preserved state.",
            )
          } else {
            nextPrompt = CONTINUE_PROMPT
          }
        }
        let err: unknown = null
        try {
          await ctx.runPromptWithVerify(nextPrompt, sigCtl.signal)
        } catch (e) {
          err = e
        }
        if (sigCtl.signal.aborted) {
          if (err !== null) throw err
          break
        }
        const curCost = ctx.usage.getSession(ctx.modelRef.current).cost ?? 0
        const stepCostDelta = Math.max(0, curCost - prevCost)
        prevCost = curCost
        if (loopCtl) {
          const rec = loopCtl.recordEpoch({
            // Step limit bukan progres (lihat autonomous-loop).
            progressed: err === null,
            costUsd: stepCostDelta,
            completed: err === null,
            ...(err !== null && !isStepLimit(err)
              ? { failedApproach: (err as Error)?.message ?? String(err) }
              : {}),
          })
          if (err === null) break
          if (!isStepLimit(err)) throw err
          if (rec.stopped) {
            warnStderr(`[autonomous] ${rec.message ?? "stopped"}\n`)
            break
          }
        } else {
          if (err === null) break
          if (!isStepLimit(err) || i >= maxLoops) throw err
        }
        process.stderr.write(
          `[auto-continue] batas langkah tercapai — melanjutkan (turn lanjutan ${i + 1}/${Number.isFinite(maxLoops) ? maxLoops : "inf"})\n`,
        )
      }
    } else {
      await ctx.runPromptWithVerify(runPrompt, sigCtl.signal)
    }
    if (sigCtl.signal.aborted) {
      throw sigCtl.signal.reason ?? new Error("exec aborted by signal")
    }
    // Harness-P1: exec sebelumnya mengabaikan --budget total (flag diteruskan
    // tapi tak pernah diperiksa). Samakan dengan one-shot: over → exit 1.
    const ue = ctx.usage.getSession(ctx.modelRef.current)
    const bStatus = budgetStatus(budget, ue.cost, budgetStrict, ue.totalTokens)
    if (bStatus !== "ok") {
      const msg =
        bStatus === "over" && ue.cost != null && budget != null
          ? `[budget] ${formatUsd(ue.cost)} > ${formatUsd(budget)} - over budget, stopping.`
          : `[budget] cost unknown (model without pricing) with ${ue.totalTokens} tokens spent - over budget, stopping.`
      unsubMachine()
      unsubText()
      detachSignals()
      await ctx.persistCurrent(ctx.usage.get(ctx.modelRef.current))
      await ctx.close()
      if (jsonMode)
        writeMachineLine(JSON.stringify(machineFailure(effectivePrompt, new Error(msg))))
      else process.stderr.write(`${msg}\n`)
      process.exit(1)
    }
    unsubMachine()
    unsubText()
    detachSignals()
    await ctx.persistCurrent(ctx.usage.get(ctx.modelRef.current))
    // P2.2: histori yang tak durable = kegagalan jujur (bukan exit 0). Diperiksa
    // SEBELUM menulis machineSummary(true) agar stdout JSONL tidak pernah
    // memancarkan dua summary terminal yang saling bertentangan (ok:true lalu ok:false).
    if (ctx.isWriterStale()) {
      const msg = `[writer] stale writer, history NOT durable: ${ctx.writerStaleNote()}`
      if (jsonMode)
        writeMachineLine(JSON.stringify(machineFailure(effectivePrompt, new Error(msg))))
      else process.stderr.write(`${msg}\n`)
      await ctx.close()
      process.exit(1)
    }
    // Ringkasan memakai total SESI (ue), bukan turn terakhir: dengan --verify
    // (multi-turn + reset antar-siklus) angka turn mengecilkan pemakaian nyata.
    if (jsonMode) {
      // submit_result dari model (bila dipanggil) ikut verbatim — pipeline CI
      // tak perlu menebak batas JSON dari prosa turn terakhir.
      const submitted = getSubmittedResult(ctx.sessionId)
      // Turn yang berakhir "needs_input" tetap sukses (ok:true, exit code tak
      // berubah); pipeline hanya mendapat sinyal terstruktur bahwa manusia
      // diminta memutuskan, bukan tebakan agent.
      const needsInput = submitted?.needsInput ?? null
      clearSubmittedResult(ctx.sessionId)
      // P11.1 — hasil verify TERAKHIR (final pasca-self-heal) untuk summary.
      // Aditif & absen bila verify tak jalan: cermin lastVerify sesi, bukan
      // otoritas baru. ok top-level dan exit code SENGAJA tak berubah.
      const lastVerify = ctx.getLastVerifyResult()
      const result = machineSummary(true, {
        sessionId: ctx.sessionId,
        model: ctx.modelRef.current,
        prompt: effectivePrompt,
        durationMs: Date.now() - t0,
        steps: ctx.session.state.stepCount,
        turns: ctx.session.state.turnCount,
        usage: ue,
        // P1.4: context occupancy/capacity adalah angka berbeda dari session
        // spend (`usage`). Machine consumer harus bisa membedakannya.
        contextTokens: ctx.session.contextTokens,
        ...(ctx.contextWindowTokens ? { contextWindowTokens: ctx.contextWindowTokens } : {}),
        // Cache hanya dilaporkan bila provider benar-benar mengirimnya; absen =
        // UNKNOWN, bukan 0 yang menyiratkan "tidak ada cache".
        ...(ue.cacheReadTokens ? { cacheReadTokens: ue.cacheReadTokens } : {}),
        ...(ue.cacheWriteTokens ? { cacheWriteTokens: ue.cacheWriteTokens } : {}),
        eventCount: streamed,
        // P12 S2.2 (F-DISCUSS-4) + P0.2: surface terstruktur WorkMode efektif di summary mesin
        workMode: displayWorkMode(ctx.workMode),
        ...(submitted ? { submitted: submitted.result } : {}),
        ...(needsInput ? { status: "needs_input", blockedOnUser: needsInput } : {}),
        ...(lastVerify
          ? {
              verify: {
                active: true,
                ok: lastVerify.ok,
                command: lastVerify.command,
              },
            }
          : {}),
      })
      // Event sudah di-stream sebagai JSONL di stdout; summary jadi baris
      // terakhir di stdout juga (bukan stderr) supaya pipeline CI bisa
      // membaca satu stream saja.
      writeMachineLine(JSON.stringify(result))
    } else {
      process.stdout.write(
        `\n[exec] done model=${ctx.modelRef.current} steps=${ctx.session.state.stepCount} tokens=${ue.totalTokens} ${Date.now() - t0}ms\n`,
      )
    }
    detachSignals()
    await ctx.close()
    process.exit(0)
  } catch (e) {
    detachSignals()
    if (jsonMode) writeMachineLine(JSON.stringify(machineFailure(effectivePrompt, e)))
    else process.stderr.write(`\n${formatError(e)}\n`)
    unsubMachine()
    unsubText()
    try {
      await ctx.persistCurrent(ctx.usage.get(ctx.modelRef.current))
    } catch (persistErr) {
      // Jangan menimpa error utama yang sedang dilaporkan; debug-only agar
      // kegagalan persist tidak hilang tanpa jejak saat mode JSON dipakai.
      if (process.env.MINICODE_DEBUG === "1")
        process.stderr.write(
          `[exec] persistCurrent failed: ${String((persistErr as Error)?.message ?? persistErr)}\n`,
        )
    }
    await ctx.close()
    process.exit(sigExitCode ?? 1)
  }
}
