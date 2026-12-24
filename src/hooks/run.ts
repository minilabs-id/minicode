import { spawn } from "node:child_process"
import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { killProcessTree, signalProcessGroupGraceful } from "../lib/process-tree.ts"
import { isRealPathOutsideRoot } from "../policy/jail.ts"
import { sanitizeSpawnEnv, scrubSecrets } from "../policy/scrub.ts"

export interface RunHookCtx {
  phase: "pre" | "post"
  prompt?: string
  cwd?: string
  result?: unknown
}

export interface RunHooksOptions {
  /** Izinkan hook lokal `<cwd>/.minicode/hooks` (hanya bila `--allow-local-config`). */
  allowLocal?: boolean
  /** Sink opsional untuk notice `[hooks] <phase>: <file>` agar TUI tak tertimpa stderr mentah. */
  onNotice?: (message: string) => void
  /** Override timeout per hook (default: turn 5 dtk / tool 10 dtk). Untuk test. */
  timeoutMs?: number
}

/** Hook per-tool: `tool-pre-<tool>.js` / `tool-post-<tool>.js` (atau `-all`). */
export type ToolHookPhase = "tool-pre" | "tool-post"

export interface ToolHookPayload {
  toolName: string
  toolInput: unknown
  toolCallId?: string
  result?: unknown
  cwd?: string
  sessionId?: string
  permissionMode?: string
  workMode?: "DISCUSS" | "EXECUTE"
}

export interface ToolHookOutcome {
  /** `tool-pre` exit 2 = blokir; `tool-post` tidak pernah memblokir. */
  blocked: boolean
  /** stderr hook (ter-scrub, ≤2000 char) saat exit 2. */
  reason?: string
  notices: string[]
}

/**
 * Guard mode untuk hooks (audit #10 P1): hooks berjalan di luar permission
 * system — di mode tanpa-eksekusi (plan/readonly) hook TETAP mengeksekusi
 * tanpa gate bila tidak dijaga, melanggar kontrak read-only. Diekspor agar
 * composition root + test memakai predikat yang sama.
 *
 * P12 S2.2 + P0.2 — WorkMode-aware. Hooks (eksekusi Node di luar permission
 * system) HANYA boleh jalan di WorkMode EXECUTE; DISCUSS dan PLAN dilarang
 * karena keduanya posture non-eksekusi (ceiling handler menolak tool
 * tulis/eksekusi). Pemanggil legacy tanpa workMode memakai keputusan murni
 * permission mode (default undefined = perilaku lama).
 */
export function shouldRunHooks(permissionMode: string, workMode?: "DISCUSS" | "EXECUTE"): boolean {
  // Hooks berjalan di luar permission system dengan akses penuh Node.js/FS/jaringan,
  // sehingga DILARANG di DISCUSS untuk seluruh PermissionMode. Hanya WorkMode EXECUTE
  // (atau pemanggil legacy tanpa argumen workMode) yang boleh menjalankan hooks.
  if (workMode !== undefined && workMode !== "EXECUTE") return false
  return permissionMode !== "plan" && permissionMode !== "readonly"
}

/**
 * D7: opt-in `MINICODE_HOOKS_FAIL_CLOSED=1|true|yes`. Bila aktif, timeout/spawn
 * error pada hook `tool-pre` memblokir TOOL CALL itu saja (seperti exit 2) —
 * model menerima alasannya dan tetap bisa melanjutkan dengan cara lain; turn
 * tidak dihentikan. Default: fail-open + notice eksplisit.
 */
export function hooksFailClosedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.MINICODE_HOOKS_FAIL_CLOSED ?? "").trim().toLowerCase()
  return v === "1" || v === "true" || v === "yes"
}

function hookDirs(cwd?: string, opts: RunHooksOptions = {}): { dir: string; jail: boolean }[] {
  const dirs: { dir: string; jail: boolean }[] = [
    {
      dir: join(process.env.MINICODE_HOME || homedir(), ".minicode", "hooks"),
      jail: false,
    },
  ]
  if (cwd && opts.allowLocal === true) {
    dirs.push({ dir: resolve(cwd, ".minicode", "hooks"), jail: true })
  }
  return dirs
}

// Daftar nama berkas per direktori di-cache dengan stamp mtime: hookFiles
// dipanggil 4x per tool call (pre/post x global/local) dan isi direktori
// hooks jarang berubah.
const hookEntryCache = new Map<string, { stamp: string; entries: string[] }>()

/** Daftar berkas hook yang layak dijalankan di satu direktori hook. */
function hookFiles(dir: string, jail: boolean, accept: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return []
  let stamp = "none"
  try {
    const st = statSync(dir)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {}
  const cached = hookEntryCache.get(dir)
  let entries: string[]
  if (cached && cached.stamp === stamp) {
    entries = cached.entries
  } else {
    try {
      entries = readdirSync(dir).sort()
      if (hookEntryCache.size >= 64) {
        const oldest = hookEntryCache.keys().next().value
        if (oldest !== undefined) hookEntryCache.delete(oldest)
      }
      hookEntryCache.set(dir, { stamp, entries })
    } catch {
      return []
    }
  }
  const out: string[] = []
  // Urutan deterministik: dulu bergantung urutan readdir (FS-dependent).
  for (const f of entries) {
    if (!f.endsWith(".js")) continue
    if (!accept(f)) continue
    const full = join(dir, f)
    // Symlink di dalam .minicode/hooks tak boleh lolos keluar direktori hook.
    if (jail && isRealPathOutsideRoot(full, dir)) continue
    out.push(full)
  }
  return out
}

// 6.4 — hooks global opt-in: ~/.minicode/hooks/{pre,post}*.js, dan lokal
// .minicode/hooks/{pre,post}*.js (fail-closed: lokal butuh allowLocal=true
// agar menyalakan MINICODE_HOOKS=1 global tak mengeksekusi JS repo asing).
// Berjalan sebagai node script terpisah dengan konteks di env MINICODE_HOOK_CTX.
export function findRunHooks(
  cwd?: string,
  opts: RunHooksOptions = {},
): { pre: string[]; post: string[] } {
  const out = { pre: [] as string[], post: [] as string[] }
  for (const { dir, jail } of hookDirs(cwd, opts)) {
    out.pre.push(...hookFiles(dir, jail, (f) => f.startsWith("pre")))
    out.post.push(...hookFiles(dir, jail, (f) => f.startsWith("post")))
  }
  return out
}

/**
 * Hook per-tool: `tool-pre-all.js` / `tool-pre-<tool>.js` (sama untuk post).
 * Matcher berbasis NAMA BERKAS — murah, karena hanya proses yang cocok yang
 * di-spawn; tak ada hook "global semua tool" selain sufiks `-all`.
 */
export function findToolHooks(
  toolName: string,
  cwd?: string,
  opts: RunHooksOptions = {},
): { pre: string[]; post: string[] } {
  const safe = /^[A-Za-z0-9_.-]+$/.test(toolName) ? toolName : "\u0000"
  const out = { pre: [] as string[], post: [] as string[] }
  for (const { dir, jail } of hookDirs(cwd, opts)) {
    out.pre.push(
      ...hookFiles(dir, jail, (f) => {
        const m = /^tool-pre-(.+)\.js$/.exec(f)
        return m !== null && (m[1] === "all" || m[1] === safe)
      }),
    )
    out.post.push(
      ...hookFiles(dir, jail, (f) => {
        const m = /^tool-post-(.+)\.js$/.exec(f)
        return m !== null && (m[1] === "all" || m[1] === safe)
      }),
    )
  }
  return out
}

// Prompt/result penuh di env bisa membludak dan membawa rahasia; hook cukup
// menerima preview yang sudah di-scrub dan dibatasi.
function hookContextEnv(ctx: RunHookCtx): string {
  const safe = { ...ctx }
  if (typeof safe.prompt === "string") {
    safe.prompt = scrubSecrets(safe.prompt).slice(0, 4096)
  }
  if (safe.result !== undefined) {
    safe.result = scrubSecrets(JSON.stringify(safe.result)).slice(0, 4096)
  }
  return scrubSecrets(JSON.stringify(safe)).slice(0, 12_000)
}

const STDERR_CAP = 4096

// Batas payload hook per-tool. Nilai dipotong PER FIELD, bukan JSON mentah:
// memotong hasil `JSON.stringify` di tengah objek membuat stdin bukan JSON
// valid, padahal kontrak hook adalah "JSON di stdin".
const HOOK_STRING_CAP = 2_000
const HOOK_ARRAY_CAP = 20
const HOOK_KEY_CAP = 50
const HOOK_DEPTH_CAP = 4
const HOOK_JSON_CAP = 16_000

/** Salinan nilai yang aman di-JSON-kan: string/array/objek di-cap per level. */
export function capHookValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string")
    return value.length > HOOK_STRING_CAP
      ? `${value.slice(0, HOOK_STRING_CAP)}… [truncated ${value.length - HOOK_STRING_CAP} chars]`
      : value
  if (value === null || typeof value !== "object") return value
  if (depth >= HOOK_DEPTH_CAP) return "[truncated: depth]"
  if (Array.isArray(value)) {
    const kept = value.slice(0, HOOK_ARRAY_CAP).map((v) => capHookValue(v, depth + 1))
    if (value.length > HOOK_ARRAY_CAP) kept.push(`… +${value.length - HOOK_ARRAY_CAP} more`)
    return kept
  }
  const source = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(source)) {
    if (count++ >= HOOK_KEY_CAP) {
      out["…"] = `[truncated: ${Object.keys(source).length - HOOK_KEY_CAP} more keys]`
      break
    }
    out[k] = capHookValue(v, depth + 1)
  }
  return out
}

/** Serialisasi payload hook yang DIJAMIN JSON valid dan ≤ HOOK_JSON_CAP. */
export function serializeHookPayload(event: Record<string, unknown>): string {
  const full = scrubSecrets(JSON.stringify(event))
  if (full.length <= HOOK_JSON_CAP) return full
  // Turunkan ke bentuk minimal (masih JSON valid) sebelum memotong apa pun.
  const minimal = scrubSecrets(
    JSON.stringify({
      ...event,
      tool_input: "[omitted: payload too large]",
      result: "[omitted: payload too large]",
    }),
  )
  if (minimal.length <= HOOK_JSON_CAP) return minimal
  return scrubSecrets(
    JSON.stringify({
      hook_event_name: event.hook_event_name,
      tool_name: event.tool_name,
      tool_input: "[omitted: payload too large]",
    }),
  )
}

/**
 * Spawn satu hook Node dengan timeout + tree-kill. Satu implementasi untuk
 * hook turn maupun hook per-tool: perilaku kill/timeout/abort tidak boleh
 * punya dua versi yang bisa menyimpang.
 */
interface HookProcessResult {
  code: number | null
  stderr: string
  timedOut: boolean
  spawnError: boolean
}

function emitHookNotice(opts: RunHooksOptions, message: string): void {
  try {
    if (opts.onNotice) opts.onNotice(message)
    else process.stderr.write(`${message}\n`)
  } catch {}
}

function runHookProcess(
  file: string,
  args: {
    inputJson?: string
    captureStderr?: boolean
    timeoutMs: number
    env: Record<string, string | undefined>
    signal?: AbortSignal
  },
): Promise<HookProcessResult> {
  return new Promise((res) => {
    const p = spawn(process.execPath, [file], {
      env: args.env,
      stdio: [
        args.inputJson !== undefined ? "pipe" : "ignore",
        "ignore",
        args.captureStderr ? "pipe" : "ignore",
      ],
      detached: process.platform !== "win32",
      windowsHide: true,
    })
    let stderr = ""
    if (args.captureStderr) {
      p.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderr.length >= STDERR_CAP) return
        stderr += String(chunk).slice(0, STDERR_CAP - stderr.length)
      })
    }
    if (args.inputJson !== undefined) {
      // Server/hook boleh keluar lebih dulu; EPIPE bukan kegagalan tool.
      p.stdin?.on("error", () => {})
      p.stdin?.end(args.inputJson)
    }
    let settled = false
    let timedOut = false
    let spawnError = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      args.signal?.removeEventListener("abort", onAbort)
      res({ code, stderr: scrubSecrets(stderr), timedOut, spawnError })
    }
    const terminateHook = (): void => {
      if (settled) return
      timedOut = true
      if (process.platform === "win32") {
        killProcessTree(p, { env: args.env })
        return
      }
      signalProcessGroupGraceful(p.pid, p)
      killTimer = setTimeout(() => {
        killProcessTree(p, { env: args.env })
      }, 1000)
      killTimer.unref?.()
    }
    const onAbort = (): void => {
      killProcessTree(p, { env: args.env })
    }
    const timer = setTimeout(terminateHook, args.timeoutMs)
    args.signal?.addEventListener("abort", onAbort, { once: true })
    if (args.signal?.aborted) onAbort()
    p.on("error", () => {
      spawnError = true
      cleanup(null)
    })
    p.on("close", (code) => cleanup(code))
  })
}

export async function runRunHooks(
  phase: "pre" | "post",
  ctx: RunHookCtx,
  signal?: AbortSignal,
  opts: RunHooksOptions = {},
): Promise<void> {
  if (process.env.MINICODE_HOOKS !== "1") return
  // Hook = arbitrary Node.js di luar permission system (berjalan di EXECUTE
  // bila opt-in) — karenanya: tanpa secret di env (baca dari berkas bila
  // perlu), hormati pembatalan sesi secara instan, dan tree-kill saat timeout.
  if (signal?.aborted) return
  const hooks = findRunHooks(ctx.cwd, opts)
  // Sanitasi env dilakukan SATU kali sebelum loop; tiap hook hanya
  // menambahkan konteksnya sendiri — jangan sanitasi ulang process.env per
  // hook (biaya O(env) × N) dan jangan paralelisasi (efek samping hook
  // harus berurutan).
  const baseEnv = sanitizeSpawnEnv(process.env)
  const ctxEnv = hookContextEnv(ctx)
  const timeoutMs = opts.timeoutMs ?? 5000
  for (const file of hooks[phase]) {
    if (signal?.aborted) return
    const name = file.split(/[\\/]/).pop() ?? file
    // Audit #10 P2 observability: hook adalah eksekusi di luar permission
    // system — operator wajib bisa melihat APA yang jalan (nama berkas saja;
    // output hook tetap dibuang, isi tak pernah di-log).
    emitHookNotice(opts, `[hooks] ${phase}: ${name}`)
    const res = await runHookProcess(file, {
      timeoutMs,
      env: { ...baseEnv, MINICODE_HOOK_CTX: ctxEnv },
      ...(signal ? { signal } : {}),
    })
    if (signal?.aborted) return
    // Hook gagal/timeout TIDAK boleh senyap: operator harus bisa membedakan
    // "hook lulus" dari "hook tidak jalan". Tetap non-blocking untuk hook turn.
    if (res.timedOut) {
      emitHookNotice(opts, `[hooks] ${phase}: ${name} timeout after ${timeoutMs}ms (non-blocking)`)
    } else if (res.spawnError) {
      emitHookNotice(opts, `[hooks] ${phase}: ${name} failed to start (non-blocking)`)
    } else if (res.code !== 0 && res.code !== null) {
      emitHookNotice(opts, `[hooks] ${phase}: ${name} exit ${res.code} (non-blocking)`)
    }
  }
}

/**
 * Jalankan hook per-tool. Kontrak keputusan:
 *  - `exit 0`  → lanjut.
 *  - `exit 2`  → `tool-pre`: BLOKIR (stderr = alasan untuk model);
 *                `tool-post`: tambah alasan, efek tool TIDAK dibatalkan.
 *  - exit lain → non-blocking + notice.
 * Input JSON dikirim lewat stdin (aditif terhadap `MINICODE_HOOK_CTX`), sudah
 * di-scrub dan di-cap agar rahasia/konten besar tak bocor ke proses hook.
 */
export async function runToolHooks(
  phase: ToolHookPhase,
  payload: ToolHookPayload,
  signal?: AbortSignal,
  opts: RunHooksOptions = {},
): Promise<ToolHookOutcome> {
  const notices: string[] = []
  if (process.env.MINICODE_HOOKS !== "1") return { blocked: false, notices }
  if (signal?.aborted) return { blocked: false, notices }
  // Gate yang sama dengan hook turn: hooks adalah eksekusi di luar permission
  // system, jadi DISCUSS/PLAN dan plan/readonly tidak boleh memicunya.
  if (!shouldRunHooks(payload.permissionMode ?? "ask", payload.workMode))
    return { blocked: false, notices }

  const hooks = findToolHooks(payload.toolName, payload.cwd, opts)
  const files = phase === "tool-pre" ? hooks.pre : hooks.post
  if (files.length === 0) return { blocked: false, notices }

  const baseEnv = sanitizeSpawnEnv(process.env)
  const legacyCtx = hookContextEnv({ phase: "pre", cwd: payload.cwd })
  const inputJson = serializeHookPayload({
    hook_event_name: phase === "tool-pre" ? "preToolUse" : "postToolUse",
    session_id: payload.sessionId,
    cwd: payload.cwd,
    permission_mode: payload.permissionMode,
    work_mode: payload.workMode,
    tool_name: payload.toolName,
    tool_input: capHookValue(payload.toolInput),
    tool_call_id: payload.toolCallId,
    ...(payload.result !== undefined ? { result: capHookValue(payload.result) } : {}),
  })
  const reasons: string[] = []
  const timeoutMs = opts.timeoutMs ?? 10_000

  for (const file of files) {
    if (signal?.aborted) break
    const name = file.split(/[\\/]/).pop() ?? file
    emitHookNotice(opts, `[hooks] ${phase}: ${name}`)
    const res = await runHookProcess(file, {
      inputJson,
      captureStderr: true,
      timeoutMs,
      env: { ...baseEnv, MINICODE_HOOK_CTX: legacyCtx },
      ...(signal ? { signal } : {}),
    })
    if (signal?.aborted) break
    const { code, stderr } = res
    const strictPre = phase === "tool-pre" && hooksFailClosedEnabled()
    if (res.timedOut) {
      // Dulu `code === null` diabaikan total → hook guard yang macet tampak
      // "lulus". Sekarang selalu ada jejak eksplisit; strict (D7) hanya
      // memblokir tool call ini, bukan menghentikan turn/model.
      notices.push(
        `[hooks] ${phase} ${name} timeout after ${timeoutMs}ms${strictPre ? " (fail-closed)" : " (fail-open, non-blocking)"}`,
      )
      if (strictPre) {
        reasons.push(
          `hook ${name} timed out after ${timeoutMs}ms (fail-closed for this tool call). Lanjutkan pekerjaan dengan cara lain atau minta operator memperbaiki hook.`,
        )
      }
    } else if (res.spawnError) {
      notices.push(
        `[hooks] ${phase} ${name} failed to start${strictPre ? " (fail-closed)" : " (fail-open, non-blocking)"}`,
      )
      if (strictPre) {
        reasons.push(
          `hook ${name} failed to start (fail-closed for this tool call). Lanjutkan pekerjaan dengan cara lain atau minta operator memperbaiki hook.`,
        )
      }
    } else if (code === 2) {
      const reason = stderr.trim().slice(0, 2000)
      if (phase === "tool-pre") reasons.push(reason || `(hook ${name} exit 2 tanpa stderr)`)
      else notices.push(`[hooks] tool-post ${name}: ${reason || "(exit 2 tanpa stderr)"}`)
    } else if (code !== 0 && code !== null) {
      notices.push(`[hooks] ${phase} ${name} exit ${code} (non-blocking)`)
    }
  }

  if (phase === "tool-pre" && reasons.length > 0) {
    return { blocked: true, reason: reasons.join("\n---\n"), notices }
  }
  return {
    blocked: false,
    ...(notices.length > 0 ? { reason: notices.join("\n") } : {}),
    notices,
  }
}
