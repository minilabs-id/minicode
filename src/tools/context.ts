import { readdir, realpath, stat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { LIMITS } from "../constants.ts"
import { atomicWriteText } from "../lib/atomic-write.ts"
import { isIgnored } from "../lib/ignore.ts"
import {
  assertSafeWriteTarget,
  resolveSafePath,
  safeOpenRead,
  safeReadFile,
} from "../lib/safe-open.ts"
import { isCwdOutsideRoot, isPathOutsideRoot, isSensitive } from "../policy/jail.ts"
import { isFullAccessPermissionMode } from "../policy/permission.ts"
import { appendLspDiagnostics } from "../policy/verifier.ts"

export interface ToolWorkspaceRoot {
  readonly id: string
  readonly path: string
}

export interface ResolvedToolPath {
  readonly path: string
  readonly root: string
  readonly relaxed: boolean
  readonly workspaceId: string
}

/** Workspace root wajib datang dari context eksekusi yang dirakit runtime. */
export function requireToolCwd(context: unknown): string {
  const cwd = (context as { cwd?: unknown } | null)?.cwd
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new Error("ToolContext.cwd is required; refusing to use process.cwd()")
  }
  return cwd
}

/**
 * True di mode akses penuh (ASK/AUTO modern dan profil warisan `unrestricted`).
 * Executor menurunkan mode ini menjadi `readonly` saat WorkMode DISCUSS, jadi
 * ceiling read-only + jail tetap berlaku dan `contextUnrestricted` menjadi
 * false. Fail-closed: mode tak dikenal/undefined = false.
 *
 * Nama historis dipertahankan karena dipakai lintas tool (bash, file, search,
 * git, LSP); maknanya kini "akses dasar penuh", bukan hanya `/unrestric`.
 */
export function contextUnrestricted(context: unknown): boolean {
  return isFullAccessPermissionMode(
    (context as { permissionMode?: unknown } | null)?.permissionMode as string | undefined,
  )
}

/**
 * Resolusi path tool file. Dalam mode akses penuh (ASK/AUTO/unrestricted),
 * absolute path dan traversal relatif boleh menunjuk repo/folder mana pun;
 * alias root tambahan tetap tersedia untuk path `@id/path`.
 */
export function resolveToolPath(rawPath: string, context: unknown): ResolvedToolPath {
  const primaryRoot = requireToolCwd(context)
  const unrestricted = contextUnrestricted(context)
  const extraRoots = unrestricted
    ? ((context as { workspaceRoots?: unknown } | null)?.workspaceRoots as
        | readonly ToolWorkspaceRoot[]
        | undefined)
    : undefined
  const alias = /^@([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?:[\\/](.*))?$/.exec(rawPath)
  if (alias) {
    const id = alias[1]!
    const root = extraRoots?.find((candidate) => candidate.id === id)
    if (!root) throw new Error(`unknown or unavailable workspace alias: @${id}`)
    const tail = alias[2] ?? ""
    if (!tail || isAbsolute(tail) || tail.split(/[\\/]/).some((part) => part === "..")) {
      throw new Error(`invalid path for workspace alias @${id}`)
    }
    return {
      path: resolve(root.path, tail),
      root: resolve(root.path),
      relaxed: false,
      workspaceId: id,
    }
  }

  const absolute = isAbsolute(rawPath) ? resolve(rawPath) : null
  const path = absolute ?? resolve(primaryRoot, rawPath)
  if (!unrestricted && isPathOutsideRoot(path, primaryRoot)) {
    throw new Error(`path outside workspace: ${rawPath}`)
  }
  return {
    path,
    root: primaryRoot,
    // relaxed hanya membuka batas workspace; safe-open tetap menolak rahasia.
    relaxed: unrestricted,
    workspaceId: "primary",
  }
}

/**
 * Potong string tanpa membelah pasangan surrogate UTF-16: `slice` mentah pada
 * batas tinggi menghasilkan kode pengganti `U+FFFD`. Dipakai bersama oleh tool
 * yang memotong baris/teks panjang (`read_file`, `ask_user`).
 */
export function sliceSafeChars(s: string, max: number): string {
  if (s.length <= max) return s
  let end = max
  const code = s.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return s.slice(0, Math.max(0, end))
}

function formatReadPathError(rawPath: string, error: unknown): Error {
  const cause = error as NodeJS.ErrnoException
  const code = typeof cause?.code === "string" ? cause.code : ""
  if (code === "ENOENT" || code === "ENOTDIR") return new Error(`file not found: ${rawPath}`)
  if (code === "EACCES" || code === "EPERM")
    return new Error(`permission denied reading: ${rawPath} (${code})`)
  if (code) return new Error(`failed to read ${rawPath} (${code}): ${cause.message ?? "I/O error"}`)
  return error instanceof Error ? error : new Error(`failed to read ${rawPath}: ${String(error)}`)
}

export async function openSafeToolReadHandle(rawPath: string, ctx: unknown) {
  const { path: abs, root, relaxed } = resolveToolPath(rawPath, ctx)
  let handle: Awaited<ReturnType<typeof safeOpenRead>>["handle"]
  try {
    ;({ handle } = await safeOpenRead(abs, root, relaxed))
  } catch (e) {
    throw formatReadPathError(rawPath, e)
  }
  let st: Awaited<ReturnType<typeof handle.stat>>
  try {
    st = await handle.stat()
  } catch (e) {
    await handle.close().catch(() => {})
    throw formatReadPathError(rawPath, e)
  }
  return { handle, st, root, relaxed, abs }
}

/** Baca teks siap-edit dengan cek jail, anti-symlink overwrite, cap ukuran, & O_NOFOLLOW. */
export async function readSafeTextForEdit(rawPath: string, ctx: unknown) {
  const { path: abs, root, relaxed } = resolveToolPath(rawPath, ctx)
  const { real: realAbs } = await resolveSafePath(abs, root, relaxed)
  await assertSafeWriteTarget(abs, root, relaxed)
  let st: Awaited<ReturnType<typeof stat>>
  try {
    st = await stat(realAbs)
  } catch (e) {
    throw formatReadPathError(rawPath, e)
  }
  if (st.size > LIMITS.READ_FILE_MAX_BYTES)
    throw new Error(
      `file too large: ${rawPath} (${st.size} bytes; max ${LIMITS.READ_FILE_MAX_BYTES}). ` +
        `Rewrite with write_file (up to ${LIMITS.WRITE_FILE_MAX_CHARS} chars) or split the file.`,
    )
  let content: string
  try {
    content = await safeReadFile(abs, root, relaxed)
  } catch (e) {
    throw formatReadPathError(rawPath, e)
  }
  return { root, realAbs, content }
}

/** Tulis hasil edit dengan cek batas char + atomic write + LSP diagnostics. */
export async function commitSafeTextEdit(
  realAbs: string,
  root: string,
  content: string,
  message: string,
): Promise<string> {
  if (content.length > LIMITS.WRITE_FILE_MAX_CHARS)
    throw new Error(`result too large: ${content.length} chars (max 5M)`)
  await atomicWriteText(realAbs, content)
  return await appendLspDiagnostics(realAbs, content, message, undefined, root)
}

/** Resolve `cwd`; mode akses penuh dapat memakai root pencarian di luar workspace utama. */
export function resolveSearchRoot(
  cwdArg: unknown,
  ctx: unknown,
): { root: string; rawRoot: string; relaxed: boolean } {
  const sessionRoot = requireToolCwd(ctx)
  const unrestricted = contextUnrestricted(ctx)
  const rawRoot = (cwdArg as string) ?? "."
  const alias = /^@([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?:[\\/](.*))?$/.exec(rawRoot)
  if (alias) {
    const candidate = (
      ctx as { workspaceRoots?: readonly ToolWorkspaceRoot[] } | null
    )?.workspaceRoots?.find((entry) => unrestricted && entry.id === alias[1])
    if (!candidate) throw new Error(`cwd outside workspace: ${rawRoot}`)
    const tail = alias[2] ?? ""
    if (tail.split(/[\\/]/).some((part) => part === "..")) {
      throw new Error(`cwd outside workspace: ${rawRoot}`)
    }
    return { root: resolve(candidate.path, tail || "."), rawRoot, relaxed: false }
  }
  const root = isAbsolute(rawRoot) ? resolve(rawRoot) : resolve(sessionRoot, rawRoot)
  if (
    !unrestricted &&
    (isPathOutsideRoot(root, sessionRoot) || isCwdOutsideRoot(rawRoot, sessionRoot))
  ) {
    throw new Error(`cwd outside workspace: ${rawRoot}`)
  }
  return { root, rawRoot, relaxed: unrestricted }
}

/** Walk root pencarian aman (hormat .gitignore, skip dotfile default & file sensitif). */
export async function walkWorkspaceFiles(
  opts: {
    dir: string
    root: string
    signal: AbortSignal
    ignoreMatchers: ((rel: string) => boolean)[]
    relaxed?: boolean
    includeDotfiles?: boolean
    shouldStop?: () => boolean
    preFilter?: (info: { rel: string; name: string }) => boolean
  },
  onFile: (info: { full: string; rel: string; name: string; real: string }) => Promise<void> | void,
): Promise<void> {
  if (opts.signal.aborted) throw new Error("aborted")
  if (opts.shouldStop?.()) return
  const entries = await readdir(opts.dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    if (opts.shouldStop?.()) break
    if (e.name === "node_modules" || e.name === ".git") continue
    if (!opts.includeDotfiles && e.name.startsWith(".")) continue
    const full = join(opts.dir, e.name)
    const rel = relative(opts.root, full).replace(/\\/g, "/")
    if (isIgnored(rel, opts.ignoreMatchers)) continue
    if (e.isDirectory()) {
      await walkWorkspaceFiles({ ...opts, dir: full }, onFile)
    } else {
      if (opts.preFilter && !opts.preFilter({ rel, name: e.name })) continue
      const real = await realpath(full).catch(() => full)
      if (
        (!opts.relaxed && isPathOutsideRoot(real, resolve(opts.root))) ||
        isSensitive(real) ||
        isSensitive(full) ||
        isSensitive(rel)
      )
        continue
      await onFile({ full, rel, name: e.name, real })
    }
  }
}
