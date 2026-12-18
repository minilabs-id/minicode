import { existsSync } from "node:fs"
import { basename, resolve as resolvePath } from "node:path"
import { loadConfig, saveLastModel } from "../src/config.ts"
import { issueCapabilityFromEndpoint } from "../src/daemon/capability.ts"
import { DaemonClient, probeDaemon } from "../src/daemon/client.ts"
import { discover } from "../src/daemon/discovery.ts"
import type { Usage } from "../src/policy/usage.ts"
import { refreshProviderModels } from "../src/providers/provision.ts"
import type { RuntimeProductionMode } from "../src/runtime/production-execution.ts"
import { describeSessionHolder, isProcessAlive } from "../src/session/authority.ts"
import { resolveSessionDisplayTarget } from "../src/session/identity.ts"
import {
  listRunningSessionsReadOnly,
  listSessionSummariesReadOnly,
  listSessions,
  loadSession,
  messageHead,
  resolveUserTurnBoundary,
  resolveUserTurnBoundaryByOrdinal,
} from "../src/session/persistence.ts"
import {
  listUserTurns,
  readRewindRecord,
  restoreRewindTarget,
  rewindToTurn,
} from "../src/session/rewind.ts"
import type { Skill } from "../src/skills/loader.ts"
import type { ProductionSchedulerHandle } from "../src/task/production-scheduler.ts"
import {
  describeOperatorState,
  type SchedulerObservability,
} from "../src/task/scheduler-observability.ts"
import { readActiveSessionAuthoritiesReadOnly } from "../src/task/store.ts"
import { type MsgKey, t } from "../src/ui/i18n/locale.ts"
import { formatError } from "../src/ui/render/errors.ts"
import { formatUsd } from "../src/ui/render/money.ts"
import { sanitizeAnsiLine } from "../src/ui/render/sanitize.ts"
import { c } from "../src/ui/render/theme.ts"
import { padToWidth, truncateToWidth } from "../src/ui/render/width.ts"
import { buildSessionStamp } from "../src/ui/tui/session-summary.ts"

// SEMUA output = PLAIN TEXT tanpa ANSI.
// Readline + ANSI di Windows = karakter escape bocor jadi teks literal.

export interface CommandContext {
  cwd?: string
  sessionId: string
  /** Flag --allow-local-config sesi ini — diteruskan ke manager/refresh agar
   * konsisten dengan provider/tool yang aktif (default deny). */
  allowLocalConfig?: boolean
  currentModel?: string
  usage: {
    /** Pemakaian turn terakhir. */
    get: (model?: string) => Usage
    /** Pemakaian kumulatif seluruh sesi — yang dilaporkan `/status` (/cost = alias). */
    getSession: (model?: string) => Usage
    reset: () => void
    modelUsed: () => { effective?: string; provider?: string }
  }
  skills: Skill[]
  toolsCount: number
  providerHint?: string
  /** P1.2: WorkMode adalah lapis intent, TERPISAH dari permission mode. */
  workMode?: string
  permissionMode?: string
  setModelOverride: (model: string) => void
  /** Dipanggil sebelum spawn anak stdio-inherit — composition root (cli/tui.ts)
   * mengisinya untuk melepas terminal alt-screen + raw mode dan menutup sesi induk.
   * Tanpa injeksi tetap jalan (no-op). */
  onBeforeSpawn?: () => void | Promise<void>
  /**
   * v7.32: jalankan shell INTERAKTIF (PTY/stdio-inherit) lewat handoff aman:
   * composition root melepas alt-screen + raw mode, spawn shell yang benar-benar
   * interaktif di layar utama, lalu mengembalikan TUI saat shell selesai.
   * Absen (non-TTY / one-shot) = fail-closed, command ditolak.
   */
  withShell?: (cmd: string) => Promise<void>
  /**
   * /update — handoff aman composition root (sama kontraknya dengan withShell):
   * melepas alt-screen/raw mode, cek → install, lalu restart ke kode baru dengan
   * env guard. Absen (non-TTY / one-shot) = fail-closed, command ditolak.
   * API TIDAK merestart proses; pemanggil yang spawn + process.exit.
   * Bentuk struktural supaya modul ini tak bergantung pada implementasi A.
   */
  withUpdate?: (signal?: AbortSignal) => Promise<ManualUpdateOutcome>
  /** Sinyal batal opsional (mis. tombol Esc pada modal progres `/provider sync` atau `/update`). */
  signal?: AbortSignal
  /** Kontrak control-plane (Phase 6): angka konteks SAAT INI dari sumber
   * kebenaran kernel (estimateSessionContext) — bukan usage kumulatif.
   * Dibedakan dari Input/Output/Total (provider usage) di /status. */
  getContextTokens: () => number
  /** Status budget sesi (ok | over | unknown-strict) — keputusan terpusat
   * budgetStatus; /status menampilkannya eksplisit, bukan menyimpulkan dari
   * angka. */
  budgetState: () => "ok" | "over" | "unknown-strict"
  /**
   * [PHASE 6AB] Permukaan kontrol Scheduler untuk operator.
   *
   * [DESIGN DECISION] Opsional dan sengaja sempit: hanya dua referensi, keduanya
   * milik composition root yang membangun sesi INI. Handler perintah tak bisa
   * menjangkau Scheduler sesi lain atau yang global proses; bila absen, ia tak
   * punya kosakata scheduler sama sekali. Subcommand one-shot `cli/router.ts`
   * tak pernah mengisinya, jadi `/scheduler` pada invokasi pipe jujur OFF.
   */
  scheduler?: SchedulerControl
  /**
   * [P1 M15] Runtime mode sesi ini — diteruskan ke proses resume agar mode
   * tidak turun diam-diam (F1b). Opsional dan narrow seperti `scheduler`:
   * absen = child default `off` (fail-closed, perilaku sebelum F1b).
   */
  runtimeMode?: RuntimeProductionMode
  /** Mode sandbox aktif (untuk diteruskan saat /sessions resume). */
  sandbox?: string
  /** Batas biaya sesi USD (untuk diteruskan saat /sessions resume). */
  budget?: number
  /** Hook opsional untuk ganti sesi in-place via daemon tanpa respawn proses CLI. */
  onInPlaceSwitch?: (
    targetSid: string,
    opts?: { allowEmpty?: boolean; isRewindFlow?: boolean; draft?: string; notice?: string },
  ) => Promise<boolean>
  /** Hook opsional `/context` via daemon agar reload provider & broadcast sinkron. */
  onDaemonContext?: (arg: string) => Promise<string[]>
  /** Hook opsional `/scheduler` via daemon. */
  onDaemonScheduler?: (arg: string) => Promise<string[]>
  /** Hook opsional `/mcp` via daemon (status koneksi server di proses daemon). */
  onDaemonMcpStatus?: () => Promise<string[]>
  /** Hook opsional `/undo` via daemon (rewind + switch in-place). */
  onDaemonUndo?: (arg: string) => Promise<void>
  /** Hook opsional `/redo` via daemon (restore + switch in-place). */
  onDaemonRedo?: () => Promise<void>
  /** Hook opsional `/provider sync` via daemon agar router daemon ikut tersinkron. */
  onDaemonProviderSync?: () => Promise<{
    updated: { id: string; from: number; to: number }[]
    failed: { id: string; reason: string }[]
  }>
}

/** Dua objek yang dibutuhkan `/scheduler`, disuntik composition root. */
export interface SchedulerControl {
  readonly handle: ProductionSchedulerHandle
  readonly observability: SchedulerObservability
}

/**
 * Hasil `/update` yang dikembalikan handoff ke pemanggil. Struktural — sama
 * seperti `ManualUpdateResult` di `cli/auto-update.ts`, tanpa import agar
 * commands.ts tetap bisa dipakai fixture test sebelum API itu terpasang.
 */
export interface ManualUpdateOutcome {
  ok: boolean
  latest?: string
  step?: string
  reason?: string
  optedOut?: boolean
  alreadyLatest?: boolean
  aborted?: boolean
}

/**
 * Slash command yang diekspos CLI interaktif.
 * Daftar sengaja kecil: tiap entri command yang bisa ditemukan dan dipakai user,
 * bukan alias perintah lain — supaya /help tetap bisa dipindai.
 */
export interface BuiltinCommand {
  name: string
  args?: string
  /** Kunci kamus i18n untuk deskripsi (bukan literal — /help dwibahasa). */
  descKey: MsgKey
  hidden?: boolean
}

// Jarak edit untuk did-you-mean — cukup untuk typo 1-2 huruf (/modle,
// /sessons), cukup ketat untuk tidak menebak perintah yang memang asing.
// Pindahan dari driver REPL linier (dihapus: TUI satu-satunya tampilan).
function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => i)
  for (let j = 1; j <= b.length; j++) {
    let prev = dp[0]!
    dp[0] = j
    for (let i = 1; i <= a.length; i++) {
      const cur = dp[i]!
      dp[i] = Math.min(dp[i]! + 1, dp[i - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = cur
    }
  }
  return dp[a.length]!
}

/** Saran perintah terdekat untuk typo slash; undefined bila tak ada yang dekat. */
export function suggestSimilar(name: string, candidates: string[]): string | undefined {
  let best: string | undefined
  let bestD = 3 // ambang: >2 dianggap perintah asing, bukan typo
  for (const cand of candidates) {
    if (cand === name) return cand
    const d = editDistance(name.toLowerCase(), cand.toLowerCase())
    if (d < bestD) {
      bestD = d
      best = cand
    }
  }
  return best
}

/** Terapkan pilihan model + ingat untuk sesi berikutnya (global,
 * fire-and-forget). */
export function persistModelChoice(m: string, modelRef: { current?: string }): void {
  modelRef.current = m
  void saveLastModel(m).catch(() => {})
}

export const BUILTIN_COMMANDS: BuiltinCommand[] = [
  { name: "help", descKey: "help.desc.help" },
  { name: "provider", args: "[sync]", descKey: "help.desc.provider" },
  { name: "model", descKey: "help.desc.model" },
  { name: "context", descKey: "help.desc.context" },
  { name: "mcp", descKey: "help.desc.mcp" },
  { name: "status", descKey: "help.desc.status" },
  { name: "sessions", args: "[id|history|branches|archived|all]", descKey: "help.desc.sessions" },
  { name: "init", descKey: "help.desc.init" },
  { name: "shell", descKey: "help.desc.shell" },
  { name: "update", descKey: "help.desc.update" },
  { name: "exit", descKey: "help.desc.exit" },
]

// Registry bersama menjaga help dan discovery driver tetap konsisten.
export const DRIVER_HELP_COMMANDS: BuiltinCommand[] = [
  { name: "mode", args: "[discuss|build|auto|ask]", descKey: "help.desc.mode" },
  { name: "lang", args: "[en|id]", descKey: "help.desc.lang" },
  { name: "undo", args: "[n|last|list]", descKey: "help.desc.undo" },
  { name: "redo", descKey: "help.desc.redo" },
  { name: "clear", descKey: "help.desc.clear" },
  { name: "copy", args: "[n]", descKey: "help.desc.copy" },
  { name: "view", args: "[action]", descKey: "help.desc.view" },
  { name: "logs", descKey: "help.desc.logs" },
  // [PHASE 6AB] Hanya di /help, bukan dropdown: scheduler mati di sesi default,
  // jadi memajangkannya di completion membuat command yang selalu menjawab "not
  // enabled" tinggal satu tombol. Tetap penuh ditemukan di /help, tempat operator
  // yang menyalakan flag akan mencari.
  { name: "scheduler", args: "[status|run|stop]", descKey: "help.desc.scheduler" },
]

/** Grup kurasi untuk /help: kategori semantik (bukan urutan registrasi). Dipakai
 * render full help supaya mudah dipindai; nama di sini harus 1:1 dengan isi
 * BUILTIN_COMMANDS + DRIVER_HELP_COMMANDS. */
export const HELP_GROUPS: readonly { key: MsgKey; names: readonly string[] }[] = [
  {
    key: "help.gGeneral",
    names: [
      "help",
      "status",
      "logs",
      "sessions",
      "clear",
      "copy",
      "init",
      "shell",
      "update",
      "exit",
    ],
  },
  { key: "help.gModel", names: ["model", "context", "mcp", "provider"] },
  { key: "help.gMode", names: ["mode", "undo", "redo", "lang"] },
  { key: "help.gView", names: ["view"] },
  { key: "help.gTask", names: ["scheduler"] },
]

/** Pintasan papan tombol TUI — didokumentasikan di /help keys, bukan hanya kode. */
export const KEYBOARD_HELP: [string, MsgKey][] = [
  ["enter", "help.k.submit"],
  ["tab", "help.k.workMode"],
  ["shift+tab", "help.k.permission"],
  ["up / down", "help.k.history"],
  ["mouse wheel", "help.k.mouse"],
  ["pgup / pgdn", "help.k.scroll"],
  ["home / end (empty prompt)", "help.k.jumpTop"],
  ["left / right", "help.k.move"],
  ["alt+b/f / ctrl+arrow", "help.k.wordMove"],
  ["home / end", "help.k.jump"],
  ["shift+left / shift+right", "help.k.select"],
  ["shift+home / shift+end", "help.k.selectLine"],
  ["delete", "help.k.delChar"],
  ["ctrl+a / ctrl+e", "help.k.lineEnds"],
  ["ctrl+r", "help.k.histSearch"],
  ["ctrl+j / ctrl+enter", "help.k.newline"],
  ["ctrl+w", "help.k.delWord"],
  ["ctrl+k", "help.k.killLine"],
  ["ctrl+u", "help.k.clearLine"],
  ["ctrl+z", "help.k.undo"],
  ["ctrl+y", "help.k.yank"],
  ["esc", "help.k.esc"],
  ["esc esc (draft)", "help.k.escEsc"],
  ["ctrl+c", "help.k.ctrlC"],
  ["ctrl+d", "help.k.ctrlD"],
]

function pad(text: string, width: number): string {
  return padToWidth(text, width)
}

/**
 * Isi readout /status sebagai data (tanpa dekorasi cetak) — dipakai jalur cetak
 * (non-TTY) via `printStatus` yang formatnya harus identik dengan TUI.
 */
function statusLines(ctx: CommandContext): string[] {
  // Kumulatif sesi, bukan turn terakhir — judulnya menjanjikan "biaya sesi".
  const u = ctx.usage.getSession(ctx.currentModel)
  // F1.1: turn terakhir tampil terpisah — tanpa ini user tak bisa membedakan
  // "turn ini boros" dari "sesi ini boros". get() = akumulator turn yang
  // di-reset tiap persistCurrent, bukan recompute.
  const last = ctx.usage.get(ctx.currentModel)
  // Kontrak control-plane (Phase 6): DUA angka berbeda, dua konsep —
  // Context = ukuran jendela saat ini (kernel, estimateSessionContext);
  // Total = pemakaian kumulatif provider (usage event). Dulu hanya Total
  // yang tampil (label "konteks" di footer menyesatkan); kini /status
  // membedakan Context vs Usage vs Cost vs Budget eksplisit.
  const pinned = ctx.currentModel?.includes("::")
    ? ctx.currentModel.slice(0, ctx.currentModel.indexOf("::"))
    : undefined
  const provider = ctx.usage.modelUsed().provider ?? pinned ?? ctx.providerHint ?? "-"
  // Nilai mode memakai bentuk produk yang sama dengan footer (title case):
  // BUILD/AUTO di runtime, `Build`/`Auto` di layar.
  const titleCase = (v: string): string => v.charAt(0).toUpperCase() + v.slice(1).toLowerCase()
  return [
    t("st.session", { id: ctx.sessionId }),
    t("st.model", { v: ctx.currentModel ?? "default" }),
    t("st.provider", { v: provider }),
    t("st.tools", { v: ctx.toolsCount }),
    t("st.workMode", { v: titleCase(ctx.workMode ?? "DISCUSS") }),
    t("st.permissionMode", { v: titleCase(ctx.permissionMode ?? "ask") }),
    t("st.context", { v: ctx.getContextTokens().toLocaleString() }),
    t("st.turn", { v: last.totalTokens.toLocaleString() }),
    t("st.input", { v: u.inputTokens.toLocaleString() }),
    t("st.output", { v: u.outputTokens.toLocaleString() }),
    t("st.total", { v: u.totalTokens.toLocaleString() }),
    t("st.cost", { v: u.cost != null ? formatUsd(u.cost) : "N/A" }),
    // Fase 7 (pengukuran cache): tampilkan hit/read hanya bila ada aktivitas cache —
    // baris nol-byte untuk sesi tanpa caching (clean & minimal).
    ...((u.cacheReadTokens ?? 0) > 0 || (u.cacheWriteTokens ?? 0) > 0
      ? [
          t("st.cache", {
            read: (u.cacheReadTokens ?? 0).toLocaleString(),
            write: (u.cacheWriteTokens ?? 0).toLocaleString(),
          }),
        ]
      : []),
    t("st.budget", {
      v: ctx.budgetState(),
      extra: u.cost == null ? t("st.costUnknown") : "",
    }),
  ]
}

/** Cetak /status (jalur non-TTY + TUI). Struktur panggilan
 * dipertahankan (satu console.log per baris): helper test captureOutput
 * mencatat per panggilan, bukan per baris newline. */
function printStatus(ctx: CommandContext): void {
  console.log("")
  for (const line of statusLines(ctx)) console.log(line)
  console.log("")
}

/**
 * Penanda hasil aksi yang seragam.
 *
 * Sebelumnya bercampur: `[OK]`/`[FAIL]` ASCII di /undo dan /model, kalimat biasa
 * di /compact, tanpa penanda di /sync. `glyphs` sudah punya
 * fallback ASCII untuk konsol legacy Windows, jadi memakainya aman di semua
 * terminal.
 */
// FUNGSI, bukan konstanta: `glyphs` adalah getter yang memeriksa dukungan UTF-8
// saat dipakai. Menyimpannya ke `const` di module scope membekukan nilai pada
// saat import — kesalahan yang sama seperti objek warna `c` dan glyph di TUI.
/**
 * Siapkan akses penulis CLI untuk sesi target:
 * - Jika lease dipegang PID mati dan `allowDeadPidTakeover` aktif → izinkan `--takeover`.
 * - Jika lease dipegang proses daemon workspace hidup yang sedang IDLE → minta `session.release`
 *   secara bersih agar CLI bisa melanjutkan tanpa error `SessionBusyError`.
 * - Jika sedang `RUNNING` di daemon atau dipakai CLI hidup lain → tolak jujur.
 */
export async function prepareCliSessionAccess(
  canonicalSessionId: string,
  cwd: string | undefined,
  opts?: { allowDeadPidTakeover?: boolean },
): Promise<
  | { ok: true; takeover: boolean; releasedFromDaemon?: boolean }
  | { ok: false; busyReason: "daemon-running" | "cli-alive"; holderPid: number | null }
> {
  let holder: ReturnType<typeof describeSessionHolder>
  try {
    holder = describeSessionHolder(canonicalSessionId, cwd)
  } catch {
    return { ok: true, takeover: false }
  }
  if (!holder.active || holder.pid === process.pid) {
    return { ok: true, takeover: false }
  }
  if (holder.pid !== null && !isProcessAlive(holder.pid)) {
    return { ok: true, takeover: opts?.allowDeadPidTakeover !== false }
  }
  // Pemegang lease masih hidup: cek apakah ia daemon workspace lokal yang sedang IDLE.
  try {
    const probe = await probeDaemon(cwd, 350)
    const ep = probe.alive ? probe.discovery.endpoint : null
    const daemonPid = probe.discovery.lease?.pid ?? null
    if (ep && daemonPid !== null && daemonPid === holder.pid) {
      const cap = issueCapabilityFromEndpoint(ep, {
        scopes: ["control:session"],
        who: "cli-handoff",
      })
      const client = await DaemonClient.connect({
        target: { host: ep.host, port: ep.port },
        capability: cap,
        consumer: "cli-handoff",
      })
      try {
        const rel = await client.interactive(
          "session.release",
          { sid: canonicalSessionId, reason: "cli-handoff" },
          undefined,
          2_500,
        )
        if (rel.ok) {
          return { ok: true, takeover: false, releasedFromDaemon: true }
        }
        if (rel.refusal?.code === "RUN_TERMINAL") {
          return { ok: false, busyReason: "daemon-running", holderPid: holder.pid }
        }
      } finally {
        client.close("cli-handoff")
      }
    }
  } catch {
    // Gagal menghubungi daemon: jatuh ke penolakan fail-closed di bawah.
  }
  return { ok: false, busyReason: "cli-alive", holderPid: holder.pid }
}

/** Resume ke sesi by id: validasi + spawn anak stdio-inherit. Dipakai jalur
 * argumen langsung (`/sessions <id>`) dan pilihan picker popup.
 * Return true bila anak di-spawn (false = sesi tak ditemukan, tanpa jejak). */
async function resumeById(
  target: string,
  ctx: CommandContext,
  opts?: {
    allowEmpty?: boolean
    env?: Record<string, string>
    isRewindFlow?: boolean
  },
): Promise<boolean> {
  const canonical = resolveSessionDisplayTarget(target, ctx.cwd)
  const sess = loadSession(canonical, ctx.cwd)
  if (!sess || (!opts?.allowEmpty && !sess.messages.length)) {
    printCommandLines([t("sess.notFound", { id: sanitizeAnsiLine(target) })])
    return false
  }
  // Jangan respawn ke sesi yang sama ketika user memilihnya dari /sessions atau /resume.
  if (!opts?.isRewindFlow && canonical === ctx.sessionId) {
    printCommandLines([t("sess.alreadyCurrent", { id: sanitizeAnsiLine(canonical) })])
    return false
  }
  if (ctx.onInPlaceSwitch) {
    return ctx.onInPlaceSwitch(canonical, {
      ...(opts?.allowEmpty !== undefined ? { allowEmpty: opts.allowEmpty } : {}),
      ...(opts?.isRewindFlow !== undefined ? { isRewindFlow: opts.isRewindFlow } : {}),
    })
  }
  const rawSessCwd = typeof sess.cwd === "string" ? sess.cwd : ""
  const safeSessCwd =
    rawSessCwd.length > 0 && !/[\p{Cc}\p{Cf}]/u.test(rawSessCwd) && existsSync(rawSessCwd)
      ? rawSessCwd
      : undefined
  const targetCwd = safeSessCwd ?? ctx.cwd

  // Cek status lease sebelum melepas TUI induk: PID hidup daemon IDLE -> handoff bersih;
  // PID mati -> teruskan `--takeover` otomatis; sedang RUNNING / CLI hidup -> tolak rapi.
  const access = await prepareCliSessionAccess(canonical, targetCwd, {
    allowDeadPidTakeover: true,
  })
  if (!access.ok) {
    if (access.busyReason === "daemon-running") {
      printCommandLines([
        `[session] ${sanitizeAnsiLine(canonical)} sedang menjalankan turn di Desktop/daemon (PID ${access.holderPid ?? "?"}) — hentikan dulu atau cek \`minicode daemon sessions\``,
      ])
    } else {
      printCommandLines([t("sess.busy", { id: sanitizeAnsiLine(canonical) })])
    }
    return false
  }
  const needsDeadPidTakeover = access.takeover

  // Anak stdio-inherit memakai terminal yang sama; App TUI sudah melepas
  // terminal + menutup lease sesi induk lewat onBeforeSpawn, dan fungsi ini
  // menunggu anak selesai sebelum proses induk keluar (mencegah race app.resume).
  const { spawn } = await import("node:child_process")
  const { waitChildExit } = await import("./auto-update.ts")
  try {
    await ctx.onBeforeSpawn?.()
  } catch {}
  const entryPath = resolvePath(import.meta.dir, "index.ts")
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    MINICODE_RESUME_NEW: "1",
  }
  delete childEnv.MINICODE_REWIND_DRAFT
  delete childEnv.MINICODE_REWIND_NOTICE
  if (!opts?.isRewindFlow) childEnv.MINICODE_SKIP_ACTIVE_REWIND = "1"
  else delete childEnv.MINICODE_SKIP_ACTIVE_REWIND

  const permLower = ctx.permissionMode?.toLowerCase()
  const autoPerm = permLower === "auto" || permLower === "unrestricted"
  const child = spawn(
    process.execPath,
    buildResumeSpawnArgs(entryPath, canonical, targetCwd, ctx.runtimeMode, {
      allowLocalConfig: ctx.allowLocalConfig,
      ask: permLower === "ask",
      ...(autoPerm ? { auto: true } : {}),
      ...(permLower === "allow_all" ? { allowAll: true } : {}),
      schedulerEnabled: ctx.scheduler?.handle.enabled === true,
      // Pada /undo & /redo pertahankan workMode sekarang agar keamanan berkas konsisten;
      // pada /sessions & /resume biarkan sesi tujuan memulihkan work_mode tersimpannya.
      ...(opts?.isRewindFlow ? { workMode: ctx.workMode } : {}),
      model: ctx.currentModel,
      sandbox: ctx.sandbox,
      budget: ctx.budget,
      ...(needsDeadPidTakeover ? { takeover: true } : {}),
    }),
    {
      stdio: "inherit",
      env: { ...childEnv, ...opts?.env },
      ...(process.platform === "win32" && !process.stdout.isTTY ? { windowsHide: true } : {}),
    },
  )
  process.stdin.pause()
  const code = await waitChildExit(child)
  process.exit(code ?? 0)
  return true
}

/**
 * [P1 Hygiene F1b] Argv untuk proses resume. Murni + diekspor untuk test.
 *
 * Mode runtime diteruskan apa adanya (`off`/`constructed`/`owned`): anak
 * mem-parse argv-nya sendiri dan default `off` bila flag absen, jadi TIDAK
 * meneruskan = diam-diam downgrade. Tidak ada derivasi dari env, tidak ada
 * upgrade diam-diam, dan identitas resume (`--resume=<target>`) tak berubah.
 */
export function buildResumeSpawnArgs(
  entryPath: string,
  target: string,
  cwd: string | undefined,
  runtimeMode: RuntimeProductionMode | undefined,
  opts?: {
    allowLocalConfig?: boolean
    ask?: boolean
    auto?: boolean
    allowAll?: boolean
    schedulerEnabled?: boolean
    workMode?: string
    model?: string
    sandbox?: string
    budget?: number
    takeover?: boolean
  },
): string[] {
  const workModeArg = opts?.workMode ? opts.workMode.toUpperCase() : undefined
  return [
    entryPath,
    `--resume=${target}`,
    ...(cwd ? [`--cwd=${cwd}`] : []),
    ...(runtimeMode ? ["--runtime", runtimeMode] : []),
    ...(opts?.allowLocalConfig ? ["--allow-local-config"] : []),
    ...(opts?.ask ? ["--ask"] : []),
    ...(opts?.auto ? ["--auto"] : []),
    ...(opts?.allowAll ? ["--allow-all"] : []),
    ...(opts?.schedulerEnabled ? ["--enable-scheduler"] : []),
    ...(workModeArg ? ["--work-mode", workModeArg] : []),
    ...(opts?.model ? ["--model", opts.model] : []),
    ...(opts?.sandbox ? ["--sandbox", opts.sandbox] : []),
    ...(opts?.budget !== undefined && Number.isFinite(opts.budget)
      ? ["--budget", String(opts.budget)]
      : []),
    ...(opts?.takeover ? ["--takeover"] : []),
  ]
}

/** Petunjuk ke daftar pintasan lengkap, dipakai di /help. */

/**
 * [PHASE 6AB] `/scheduler [status|run|stop]`.
 *
 * Tiga subcommand karena §2 meminta permukaan MINIMUM yang beralasan:
 *
 *  - `run`    - satu siklus penjadwalan eksplisit. Ini pemicunya.
 *  - `stop`   - penghentian oleh operator (§9), menggantikan "kill the process".
 *  - `status` (default) - observabilitas (§7) sebagai permukaan yang terbaca.
 *
 * [DESIGN DECISION] Tidak ada `start`. Setelah dihentikan, operator menyalakan
 * ulang proses: hot-toggle butuh switch runtime yang 6U sudah tolak karena tak
 * bisa menghentikan turn yang berjalan, dan §11 eksplisit melarangnya.
 *
 * [DESIGN DECISION] `run` menunggu siklus, agar operator melihat hasilnya di layar
 * yang sama. Ini konsekuensi sadar memilih perintah eksplisit daripada timer latar:
 * tak ada momen lain hasil itu tersedia.
 */
async function handleSchedulerCommand(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().toLowerCase()
  const ctl = ctx.scheduler
  // [DESIGN DECISION] SATU writer, bukan dua puluh tiga.
  //
  // OAP-008 (test/writer-inventory.test.ts) membatasi writer console per berkas dan
  // menolak kenaikan diam-diam. Draf pertama mencetak satu baris per output, yang
  // menambah 23 writer ke `cli/commands.ts` — persis pola yang dicegah audit, dan
  // audit benar untuk gagal.
  //
  // Mengumpulkan ke array lalu menulis sekali menjaga command tetap satu writer.
  // Batasnya tetap naik 29 -> 30, dan langkah itu dideklarasikan di inventaris
  // beserta alasannya, bukan diserap diam-diam.
  const out: string[] = []
  const emit = (): void => {
    if (out.length) console.log(out.join("\n"))
  }

  // [DESIGN DECISION] Permukaan kontrol yang absen dan handle yang mati adalah
  // kegagalan BEDA, memakai kata berbeda. "OFF" = keputusan operator;
  // "unavailable" = command ini tak punya rute sama sekali. Menyamakannya
  // menyembunyikan regresi wiring di balik pesan yang menenangkan.
  if (!ctl) {
    out.push(t("sched.unavailable"))
    emit()
    return
  }

  const { handle, observability } = ctl

  if (sub === "" || sub === "status") {
    schedulerStatusLines(ctx, ctl, out)
    emit()
    return
  }

  if (sub === "run") {
    if (!handle.enabled) {
      out.push(t("sched.notEnabled"))
      emit()
      return
    }
    if (!handle.isActive()) {
      // Tercapai setelah `/scheduler stop`, `close()`, atau heartbeat melihat lease
      // hilang. Laporkan; JANGAN berhasil diam-diam.
      out.push(t("sched.notActive"))
      schedulerStatusLines(ctx, ctl, out)
      emit()
      return
    }
    out.push(t("sched.running"))
    const result = await handle.fire("explicit-command")
    if (result === null) {
      // Handle hanya mengembalikan null saat tidak aktif (baru dicek); sampai ke
      // sini berarti state berubah di bawah kita. Laporkan, jangan mengarang hasil.
      out.push(t("sched.refusedUnknown"))
      schedulerStatusLines(ctx, ctl, out)
      emit()
      return
    }
    switch (result.outcome) {
      case "EVALUATED":
        out.push(
          observability.lastCycleStopReason === "no-candidates"
            ? t("sched.ranNothing")
            : t("sched.ranDone"),
        )
        break
      case "COALESCED":
        out.push(t("sched.coalesced"))
        break
      case "REFUSED_NOT_RUNNING":
        out.push(t("sched.refusedNotRunning"))
        break
      case "REFUSED_ALREADY_PENDING":
        out.push(t("sched.refusedPending"))
        break
    }
    schedulerStatusLines(ctx, ctl, out)
    emit()
    return
  }

  if (sub === "stop") {
    if (!handle.enabled) {
      out.push(t("sched.notEnabled"))
      emit()
      return
    }
    if (!handle.isActive()) {
      // [PHASE 6AB] Idempotensi §10 di tangan operator: menghentikan scheduler yang
      // sudah berhenti = no-op yang mengatakannya, bukan error.
      out.push(t("sched.alreadyStopped"))
      emit()
      return
    }
    // [DESIGN DECISION] `scheduler-stopped`, bukan `emergency-stop`. Yang terakhir
    // dikhususkan untuk kehilangan otoritas; operator menekan stop sengaja adalah
    // jalur yang didukung, dan alasannya masuk log aktivitas.
    await handle.stop("scheduler-stopped")
    observability.noteStopped("scheduler-stopped")
    out.push(t("sched.stopped"))
    emit()
    return
  }

  out.push(t("sched.usage"))
  emit()
}

/** Nama sesi manusia untuk tampilan operator; id 8-hex tetap sebagai fallback. */
function displaySessionName(id: string, cwd?: string): string {
  try {
    const row = listSessions(cwd).find((s) => s.id === id)
    if (row) return buildSessionStamp(new Date(row.created_at))
  } catch {}
  return sanitizeAnsiLine(id)
}

function schedulerStatusLines(ctx: CommandContext, ctl: SchedulerControl, out: string[]): void {
  const { handle, observability } = ctl
  const snap = observability.status(handle)
  out.push(`\n${t("sched.title")}`)
  out.push(`  ${t("sched.state")}: ${describeOperatorState(snap.state)}`)
  out.push(`  ${t("sched.session")}: ${displaySessionName(ctx.sessionId, ctx.cwd)}`)
  out.push(`  ${t("sched.authority")}: ${handle.isActive() ? t("sched.held") : t("sched.none")}`)
  out.push(
    `  ${t("sched.counts")}: ${t("sched.cEvaluated")}=${snap.counts.evaluations} ` +
      `${t("sched.cCoalesced")}=${snap.counts.coalesced} ${t("sched.cRefused")}=${snap.counts.refused} ` +
      `${t("sched.cExec")}=${snap.counts.executions} ${t("sched.cFail")}=${snap.counts.failures}`,
  )
  if (snap.lastTaskId) out.push(`  ${t("sched.lastTask")}: ${snap.lastTaskId}`)
  if (snap.lastCycleStop) out.push(`  ${t("sched.lastStop")}: ${snap.lastCycleStop}`)
  if (snap.lastError) out.push(`  ${t("sched.lastError")}: ${snap.lastError}`)
  if (snap.recent.length > 0) {
    out.push(`\n  ${t("sched.recent")}`)
    for (const n of snap.recent.slice(-5)) out.push(`    ${n.line}`)
  }
}

function encodeEnvText(text: string): string {
  return Buffer.from(text, "utf8").toString("base64")
}

function oneLine(text: string, max = 88): string {
  const flat = sanitizeAnsiLine(text).replace(/\s+/g, " ").trim()
  return truncateToWidth(flat, max, "…")
}

/**
 * Satu writer untuk receipt `/undo`/`/redo`. Inventory OAP-008 menghitung
 * literal `console.log`, jadi mengumpulkan baris di sini mencegah ledakan
 * writer per-command tanpa mengubah output.
 */
function printCommandLines(lines: readonly string[]): void {
  if (lines.length > 0) console.log(lines.join("\n"))
}

/**
 * `/undo [n|list]`: percakapan dan berkas di-undo bersama.
 *
 * Ini menggantikan undo file-only lama. Cabang baru dibuat dari prefix sebelum
 * prompt target, lalu proses resume anak dibuka dengan prompt itu sebagai draft
 * composer. Sesi lama tetap utuh sebagai tujuan `/redo`.
 */
async function handleUndoCommand(args: string, ctx: CommandContext): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd()
  const turns = listUserTurns(ctx.sessionId, cwd)
  const out: string[] = []
  if (turns.length === 0) {
    printCommandLines([t("undo.none")])
    return
  }
  const raw = args.trim().toLowerCase()
  if (raw === "list") {
    out.push(t("undo.listHead"))
    for (const turn of turns) {
      out.push(`  ${turn.ordinal}. ${oneLine(turn.prompt)}`)
    }
    printCommandLines(out)
    return
  }
  let target: (typeof turns)[number] | undefined
  if (!raw && process.stdin.isTTY && process.stdout.isTTY) {
    const { runPicker } = await import("../src/ui/screens/picker.ts")
    let picked: string | undefined
    await runPicker({
      title: t("undo.listHead"),
      showTitle: true,
      filterable: true,
      items: [...turns].reverse().map((turn) => ({
        name: `${turn.ordinal}. ${oneLine(turn.prompt)}`,
        provider: turn.checkpointId && turn.checkpointId !== "none" ? t("undo.filesTag") : "",
        value: String(turn.ordinal),
      })),
      onPick: (value) => {
        picked = value
      },
      onCancel: () => {},
    })
    if (!picked) return
    const ord = Number(picked)
    target = turns.find((item) => item.ordinal === ord) ?? turns[ord - 1]
  } else if (!raw || raw === "last") {
    target = turns[turns.length - 1]
  } else {
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 1) {
      printCommandLines([t("undo.usage", { max: turns.length })])
      return
    }
    target = turns.find((item) => item.ordinal === n) ?? turns[n - 1]
  }
  if (!target) {
    printCommandLines([t("undo.range", { n: raw || String(turns.length), max: turns.length })])
    return
  }

  try {
    const beforeSeq =
      target.eventSeq < 0
        ? resolveUserTurnBoundaryByOrdinal(ctx.sessionId, target.ordinal, cwd)
        : resolveUserTurnBoundary(ctx.sessionId, target.prompt, target.ts, cwd)
    const result = await rewindToTurn({
      sourceSessionId: ctx.sessionId,
      target,
      cwd,
      beforeSeq,
      allowFiles:
        (ctx.workMode === "BUILD" || ctx.workMode === "EXECUTE") &&
        ctx.permissionMode !== undefined &&
        !["readonly", "plan"].includes(ctx.permissionMode.toLowerCase()),
    })
    const noticeKey = result.reconstructed ? "undo.branchNoticeReconstructed" : "undo.branchNotice"
    const notice = encodeEnvText(t(noticeKey, { n: target.ordinal, id: ctx.sessionId }))
    await resumeById(result.branchId, ctx, {
      allowEmpty: true,
      isRewindFlow: true,
      env: { MINICODE_REWIND_DRAFT: "1", MINICODE_REWIND_NOTICE: notice },
    })
  } catch (error) {
    printCommandLines([t("undo.failed", { msg: formatError(error) })])
  }
}

/**
 * `/redo`: hanya berlaku tepat setelah `/undo` di cabang tersebut. Turn baru
 * setelah undo membuat record basi — menolak lebih aman daripada menimpa kerja
 * baru dengan snapshot lama.
 */
async function handleRedoCommand(ctx: CommandContext): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd()
  const record = await readRewindRecord(ctx.sessionId, cwd)
  if (!record || record.branchSessionId !== ctx.sessionId) {
    printCommandLines([t("redo.none")])
    return
  }
  if (
    record.safety &&
    ((ctx.workMode !== "BUILD" && ctx.workMode !== "EXECUTE") ||
      ctx.permissionMode === undefined ||
      ["readonly", "plan"].includes(ctx.permissionMode.toLowerCase()))
  ) {
    printCommandLines([t("undo.filesDenied")])
    return
  }
  if (!loadSession(record.sourceSessionId, cwd)) {
    printCommandLines([t("sess.notFound", { id: sanitizeAnsiLine(record.sourceSessionId) })])
    return
  }
  const branch = loadSession(ctx.sessionId, cwd)
  const hasNewWork =
    (record.branchMessageHead !== undefined &&
      messageHead(ctx.sessionId, cwd) > record.branchMessageHead) ||
    (record.branchUserTurns !== undefined &&
      listUserTurns(ctx.sessionId, cwd).length > record.branchUserTurns) ||
    (record.branchMessageHead === undefined &&
      record.branchUserTurns === undefined &&
      (branch?.turnCount ?? 0) > record.targetOrdinal - 1)
  if (hasNewWork) {
    printCommandLines([t("redo.stale")])
    return
  }
  try {
    const restored = await restoreRewindTarget(record, cwd)
    const notice = encodeEnvText(
      t("redo.branchNotice", { id: record.sourceSessionId, files: restored.length }),
    )
    await resumeById(record.sourceSessionId, ctx, {
      allowEmpty: true,
      isRewindFlow: true,
      env: { MINICODE_REWIND_NOTICE: notice },
    })
  } catch (error) {
    printCommandLines([t("redo.failed", { msg: formatError(error) })])
  }
}

export async function handleBuiltinCommand(
  rawInput: string,
  ctx: CommandContext,
): Promise<{ handled: boolean; shouldExit?: boolean }> {
  const line = rawInput.trim()
  if (!line.startsWith("/")) return { handled: false }

  const spaceIdx = line.indexOf(" ")
  const cmd = spaceIdx === -1 ? line.slice(1).toLowerCase() : line.slice(1, spaceIdx).toLowerCase()
  const args = spaceIdx === -1 ? "" : line.slice(spaceIdx + 1).trim()

  switch (cmd) {
    case "help": {
      // /help keys|tombol = pintasan keyboard; selain itu (termasuk /help full,
      // /help all, atau /help kosong dari non-TTY) = full help terkelompok.
      // Satu pemanggilan cetak PER BARIS: TUI (runBuiltin) menangkap panggilan
      // per baris, dan test juga menangkap per panggilan — inventory writer
      // menghitung literal cetak ini (+1 untuk header grup).
      if (/^(tombol|keys?|keyboard)$/i.test(args.trim())) {
        console.log(`\n${t("help.kHead")}`)
        for (const [key, keyDesc] of KEYBOARD_HELP) {
          console.log(`  ${pad(key, 24)}${t(keyDesc)}`)
        }
        console.log("")
        return { handled: true }
      }
      const all = new Map([...BUILTIN_COMMANDS, ...DRIVER_HELP_COMMANDS].map((b) => [b.name, b]))
      console.log(`\n${t("help.head")}`)
      for (const group of HELP_GROUPS) {
        console.log(`  ${t(group.key)}`)
        for (const name of group.names) {
          const b = all.get(name)
          if (!b || b.hidden) continue
          const withArgs = b.args ? `${b.name} ${b.args}` : b.name
          const desc = t(b.descKey)
          const oneLine = `    ${pad(`/${withArgs}`, 26)}  ${desc}`
          // Args panjang (mis. /sessions [...]) bisa melewati 80 kolom: turunkan
          // deskripsi ke baris berikutnya alih-alih melebarkan baris.
          if (oneLine.length > 80) {
            console.log(`    /${withArgs}`)
            console.log(`      ${desc}`)
          } else {
            console.log(oneLine)
          }
        }
      }
      console.log(`\n${t("help.keysLine")}\n`)
      return { handled: true }
    }

    case "shell": {
      // v7.32: handoff ke shell asli yang interaktif (PTY/stdio-inherit).
      // Komposisi root yang menyuntik `withShell`; tanpa itu (non-TTY/one-shot)
      // kita tolak fail-closed, bukan mencoba spawn buta.
      if (!ctx.withShell) {
        printCommandLines([t("shell.unavailable")])
        return { handled: true }
      }
      try {
        await ctx.withShell(args)
      } catch (error) {
        printCommandLines([t("shell.failed", { msg: formatError(error) })])
      }
      return { handled: true }
    }

    case "update": {
      // Handoff aman seperti /shell: tanpa composition root (non-TTY/one-shot)
      // kita jawab jujur "unavailable", BUKAN spawn buta / crash. Satu writer
      // lewat printCommandLines — inventory OAP-008 membeku di 32 di sini.
      if (!ctx.withUpdate) {
        printCommandLines([t("cmd.updateUnavailable")])
        return { handled: true }
      }
      try {
        const result = await ctx.withUpdate(ctx.signal)
        if (result.aborted) return { handled: true }
        const lines: string[] = []
        if (result.optedOut) {
          lines.push(t("cmd.updateOptedOut"))
        } else if (result.alreadyLatest) {
          lines.push(t("cmd.updateLatest"))
        } else if (result.ok && result.latest) {
          lines.push(t("cmd.updateAvailable", { v: sanitizeAnsiLine(result.latest) }))
          lines.push(t("cmd.updateDone"))
        } else if (!result.ok) {
          // reason/step berasal dari proses eksternal → lewat sanitizer sebelum
          // tampil (satu-satunya gerbang ANSI). Tampilkan keduanya bila ada:
          // "langkah: alasan" lebih membantu daripada pesan generik. Tanpa
          // detail pun jujur: gagal.
          const detail = [result.step, result.reason]
            .filter((s): s is string => typeof s === "string" && s.length > 0)
            .map((s) => sanitizeAnsiLine(s))
            .join(": ")
          lines.push(t("cmd.updateFailed", { msg: detail ? `: ${detail}` : "" }))
        } else {
          lines.push(t("cmd.updateFailed", { msg: "" }))
        }
        printCommandLines(lines)
      } catch (error) {
        printCommandLines([
          t("cmd.updateFailed", { msg: `: ${sanitizeAnsiLine(formatError(error))}` }),
        ])
      }
      return { handled: true }
    }

    case "init": {
      if (ctx.workMode === "DISCUSS") {
        console.log(`\n${t("cmd.initInDiscuss")}\n`)
        return { handled: true }
      }
      const target = resolvePath(ctx.cwd ?? process.cwd(), "AGENTS.md")
      if (existsSync(target)) {
        console.log(`\n${t("cmd.initExists")}\n`)
        return { handled: true }
      }
      const { loadRepoMap } = await import("../src/repo/repomap.ts")
      const map = await loadRepoMap(ctx.cwd ?? process.cwd())
      const body = [
        "# AGENTS.md",
        "",
        t("cmd.initBodyDesc"),
        "",
        t("cmd.initBodyMap"),
        "```",
        map ?? t("cmd.initBodyEmpty"),
        "```",
        "",
        t("cmd.initBodyConv"),
        "",
      ].join("\n")
      const { atomicWriteText } = await import("../src/lib/atomic-write.ts")
      await atomicWriteText(target, body)
      console.log(`\n${t("cmd.initCreated", { t: target })}\n`)
      return { handled: true }
    }

    case "exit":
      console.log(t("cmd.bye"))
      return { handled: true, shouldExit: true }

    case "undo": {
      if (ctx.onDaemonUndo) {
        await ctx.onDaemonUndo(args)
        return { handled: true }
      }
      await handleUndoCommand(args, ctx)
      return { handled: true }
    }

    case "redo": {
      if (ctx.onDaemonRedo) {
        await ctx.onDaemonRedo()
        return { handled: true }
      }
      await handleRedoCommand(ctx)
      return { handled: true }
    }

    case "model": {
      const { runModelManager } = await import("./model-manager.ts")
      // `/model mimo` = buka manager dengan filter awal (tanpa ini query
      // diabaikan diam-diam).
      await runModelManager({
        cwd: ctx.cwd,
        currentModel: ctx.currentModel,
        setModelOverride: ctx.setModelOverride,
        allowLocalConfig: ctx.allowLocalConfig,
        ...(args ? { initialFilter: args } : {}),
      })
      return { handled: true }
    }

    case "status": {
      // Selalu cetak: di TUI ditangkap ke transkrip (permukaan baca), di
      // one-shot/pipe ke scrollback. Jendela info dihapus bersama REPL linier
      // (satu-satunya tampilan interaktif = TUI fullscreen).
      printStatus(ctx)
      return { handled: true }
    }

    case "scheduler": {
      if (ctx.onDaemonScheduler) {
        printCommandLines(await ctx.onDaemonScheduler(args))
        return { handled: true }
      }
      // [PHASE 6AB] Pemicu yang benar-benar bisa dijangkau produksi. Blocker 6AA:
      // `fire()` tak punya caller — handle ada, memegang lease, tapi tak bisa
      // dijangkau dari mana pun. Case inilah caller-nya.
      await handleSchedulerCommand(args, ctx)
      return { handled: true }
    }

    case "mcp": {
      if (ctx.onDaemonMcpStatus) {
        printCommandLines(await ctx.onDaemonMcpStatus())
        return { handled: true }
      }
      const cfg = await loadConfig(ctx.cwd ?? process.cwd(), {
        allowLocal: ctx.allowLocalConfig,
      })
      const { getMcpServerStatuses } = await import("../src/mcp/client.ts")
      const { formatMcpCommandLines } = await import("./mcp-command.ts")
      printCommandLines(
        formatMcpCommandLines(
          (cfg.mcpServers ?? []).map((m) => m.id),
          getMcpServerStatuses(),
        ),
      )
      return { handled: true }
    }

    case "context": {
      if (ctx.onDaemonContext) {
        printCommandLines(await ctx.onDaemonContext(args))
        return { handled: true }
      }
      // `/context` = bagian "temukan" dari fitur jendela konteks manual. Tanpa
      // entri di /help dan dropdown, fitur ini praktis tidak ada (temuan audit:
      // pengguna tidak menemukannya sama sekali). Tanpa argumen = tabel angka
      // EFEKTIF (rantai resolusi yang sama dengan router, bukan hitungan ulang);
      // dengan argumen = setel untuk model aktif.
      const { applyContextWindowArg, formatContextOutput } = await import(
        "./context-command-run.ts"
      )
      // Satu penulis untuk seluruh blok: inventaris writer (OAP-008) menghitung
      // pemanggilan tulis per berkas, jadi perakitan string dilakukan di modul
      // perintah, bukan di sini.
      console.log(formatContextOutput(await applyContextWindowArg(args, ctx)))
      return { handled: true }
    }

    case "provider": {
      if (args.toLowerCase() !== "sync") {
        const { runProviderManager } = await import("./provider-manager.ts")
        await runProviderManager({
          cwd: ctx.cwd,
          currentModel: ctx.currentModel,
          setModelOverride: ctx.setModelOverride,
          allowLocalConfig: ctx.allowLocalConfig,
        })
        return { handled: true }
      }
      // Opt-in lokal tetap mengawal endpoint repo saat sinkronisasi.
      console.log(`\n${t("cmd.syncing")}`)
      let updated: { id: string; from: number; to: number }[] = []
      let failed: { id: string; reason: string }[] = []
      try {
        ;({ updated, failed } = ctx.onDaemonProviderSync
          ? await ctx.onDaemonProviderSync()
          : await refreshProviderModels({
              cwd: ctx.cwd,
              allowLocal: ctx.allowLocalConfig,
              signal: ctx.signal,
            }))
      } catch (error) {
        if (ctx.signal?.aborted || (error as { name?: string })?.name === "AbortError") {
          return { handled: true }
        }
        throw error
      }
      if (!updated.length && !failed.length) {
        // Bedakan "belum ada provider" dari "ada tapi deteksi kosong" —
        // yang kedua jangan diklaim sebagai yang pertama.
        const cfg = await loadConfig(ctx.cwd, { allowLocal: ctx.allowLocalConfig })
        if (cfg.providers.length === 0) console.log(t("cmd.noProviders"))
        else console.log(t("cmd.noChanges"))
      } else {
        // id provider datang dari probe jaringan (tak-terpercaya): paritas
        // dengan `minicode providers sync` yang sudah menyaring ANSI.
        for (const r of updated) {
          // Status = kata + warna (bukan warna/glyph saja) agar terbaca juga
          // saat NO_COLOR atau terminal tanpa UTF-8.
          console.log(
            `  ${c.success(t("ts.statusCompleted"))} ${sanitizeAnsiLine(r.id)}: ${r.from} → ${r.to}`,
          )
        }
        for (const f of failed) {
          console.log(
            `  ${c.error(t("ts.statusFailed"))} ${sanitizeAnsiLine(f.id)}: ${sanitizeAnsiLine(f.reason)}`,
          )
        }
        // "Restart" hanya jujur bila ADA model baru — tanpa updated, restart
        // tak mengubah apa pun (sebelumnya selalu dicetak, menyesatkan saat
        // semua provider gagal).
        if (updated.length > 0) {
          const { reloadProviders } = await import("../src/app/provider-layer.ts")
          await reloadProviders(ctx.cwd, { allowLocal: ctx.allowLocalConfig }).catch(() => {})
          console.log(t("cmd.restart"))
        } else console.log(t("cmd.nothingUpdated"))
      }
      return { handled: true }
    }

    case "resume":
    case "sessions": {
      if (cmd === "resume" && !args) return { handled: false }
      if (cmd === "sessions" && args.toLowerCase() === "branches") {
        const cwd = ctx.cwd ?? process.cwd()
        const out: string[] = []
        for (const row of listSessions(ctx.cwd)) {
          const record = await readRewindRecord(row.id, cwd)
          if (!record || record.branchSessionId !== row.id) continue
          out.push(
            t("sess.branchLine", {
              branch: sanitizeAnsiLine(record.branchSessionId),
              source: sanitizeAnsiLine(record.sourceSessionId),
              n: record.targetOrdinal,
              prompt: oneLine(record.prompt),
            }),
          )
        }
        printCommandLines(
          out.length ? [t("sess.branchesTitle"), ...out] : [t("sess.branchesEmpty")],
        )
        return { handled: true }
      }
      // v0.33: yang dibaca user di daftar sesi adalah NAMA MANUSIA
      // `minicode<DDMMYYYYHHMMSS>`, bukan id 8-hex internal. ID tetap
      // ditampilkan kecil di belakang supaya `/sessions <id>` masih jalan
      // (fail-closed: kalau tanggal tak terbaca, jatuh ke id).
      const humanName = (id: string, createdAt: number): string => {
        try {
          return buildSessionStamp(new Date(createdAt))
        } catch {
          return sanitizeAnsiLine(id)
        }
      }
      const argLower = args.toLowerCase()
      const filterArchivedOnly = cmd === "sessions" && argLower === "archived"
      const includeAll = cmd === "sessions" && argLower === "all"
      const isFilterKeyword = filterArchivedOnly || includeAll
      const summaryRows = listSessionSummariesReadOnly(ctx.cwd, {
        excludeEmpty: !args || isFilterKeyword,
      })
      const authorities = readActiveSessionAuthoritiesReadOnly(ctx.cwd)
      const authBySid = new Map(authorities.map((a) => [a.sessionId, a]))
      const runningBySid = listRunningSessionsReadOnly(ctx.cwd)
      const disc = discover(ctx.cwd)
      const daemonPid = disc.lease?.pid ?? null
      const statusTagFor = (sid: string): string => {
        if (sid === ctx.sessionId) return t("sess.currentTag")
        const auth = authBySid.get(sid)
        if (!auth || !isProcessAlive(auth.ownerPid)) return ""
        const src = daemonPid !== null && auth.ownerPid === daemonPid ? "daemon" : "cli"
        return runningBySid.has(sid) ? `${src} · running` : src
      }
      const rows = summaryRows
        .filter((r) => {
          if (filterArchivedOnly) return Boolean(r.archived)
          if (includeAll || (args && !isFilterKeyword)) return true
          return !r.archived
        })
        .slice(0, 25)
      if (rows.length === 0) {
        console.log(`\n${t("cmd.noSessions")}`)
      } else if (!args || isFilterKeyword) {
        // Picker popup bila interaktif; tabel cetak bila bukan (kontrak I6 +
        // one-shot). Pilihan picker mengalir ke resumeById yang sama dengan
        // jalur argumen langsung.
        if (process.stdin.isTTY && process.stdout.isTTY) {
          const { runPicker } = await import("../src/ui/screens/picker.ts")
          const shortDir = (d: string): string => basename(d) || "(cwd)"
          let pickedId: string | null = null
          await runPicker({
            title: t("sess.title"),
            showTitle: true,
            items: rows.map((r) => {
              const displayTitle = r.title
                ? sanitizeAnsiLine(r.title)
                : r.preview
                  ? sanitizeAnsiLine(r.preview.slice(0, 56))
                  : humanName(r.id, r.created_at)
              const pinMark = r.pinned ? "★ " : ""
              const archMark = r.archived ? "[arsip] " : ""
              const turnsPart = r.turnCount > 0 ? ` · ${r.turnCount}t` : ""
              return {
                name: `${pinMark}${archMark}${displayTitle} · ${r.cwd ? sanitizeAnsiLine(shortDir(r.cwd)) : "(cwd)"}${turnsPart} · ${sanitizeAnsiLine(r.id)}`,
                provider: statusTagFor(r.id),
                value: r.id,
                category: "session",
              }
            }),
            filterable: true,
            onPick: (id) => {
              pickedId = id
            },
            onCancel: () => {},
          })
          if (pickedId) await resumeById(pickedId, ctx)
          return { handled: true }
        }
        console.log(`\n${t("sess.listHead")}`)
        rows.forEach((r) => {
          const displayTitle = r.title
            ? sanitizeAnsiLine(r.title)
            : r.preview
              ? sanitizeAnsiLine(r.preview.slice(0, 40))
              : humanName(r.id, r.created_at)
          const tag = statusTagFor(r.id)
          const pin = r.pinned ? "* " : "  "
          console.log(
            `${pin}- ${displayTitle.padEnd(28)} ${sanitizeAnsiLine(r.id).padEnd(10)} ${tag ? `[${tag}] `.padEnd(18) : ""}${new Date(r.updated_at).toLocaleString().padEnd(22)} ${sanitizeAnsiLine(r.cwd || "(cwd)")}`,
          )
        })
        console.log(t("sess.listHint"))
      }
      if (rows.length > 0 && args && !isFilterKeyword) {
        if (await resumeById(args, ctx)) console.log("")
        return { handled: true }
      }
      console.log("")
      return { handled: true }
    }

    default:
      return { handled: false }
  }
}
