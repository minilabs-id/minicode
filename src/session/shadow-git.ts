import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { rm } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { LIMITS } from "../constants.ts"
import {
  GIT_NO_DIFF_DRIVERS,
  GIT_SAFE_BASE,
  gitFilterNeutralizers,
  sanitizeGitInternalEnv,
} from "../lib/git-hardening.ts"
import { killProcessTree } from "../lib/process-tree.ts"
import { sanitizeSessionPart } from "../lib/session-id.ts"
import { resolveTrustedExecutable } from "../lib/trusted-exec.ts"
import { isOwnedState, isRealPathOutsideRoot, isSensitive } from "../policy/jail.ts"

// Checkpoint berbasis objek git ("shadow git").
//
// Pendekatan lama (`snapshotWorkspace`) menyalin ISI setiap file ke JSON
// manifest: O(ukuran workspace) per turn, di-cap 200 file, dan memuat
// `spawnSync git status` di jalur async. Untuk repo menengah saja manifestnya
// sudah puluhan MB dan cap-nya membuat undo tidak lengkap secara senyap.
//
// Di sini kita memakai object store git yang sudah ada:
//   1. index sementara (GIT_INDEX_FILE) → `git add -A` → `git write-tree`
//   2. tree di-pin dengan ref di namespace `refs/minicode/` supaya `gc` tidak
//      membuangnya
//   3. undo = diff dua tree, lalu pulihkan hanya path yang berubah
//
// Yang penting: index dan HEAD milik user TIDAK PERNAH disentuh. Tidak ada
// `git add`, `commit`, `checkout`, `reset`, atau `stash` pada state user. Ref
// menunjuk langsung ke *tree*, bukan commit, sehingga tidak muncul di
// `git log --all` maupun `git branch`.
//
// Batas yang harus jujur: `git add -A` menghormati `.gitignore`, jadi file yang
// di-ignore tidak ter-snapshot dan perubahan padanya tidak bisa di-undo. Itu
// disengaja — kita tidak ingin menyimpan `node_modules` atau `.minicode/*.db` —
// tapi berarti undo bukan "seluruh disk", melainkan "seluruh yang dilacak git".

export interface ShadowSnapshot {
  /** SHA tree git. */
  tree: string
  /** Nama ref yang mem-pin tree agar aman dari gc. */
  ref: string
}

export interface ShadowChange {
  /** A=added, M=modified, D=deleted, R=renamed (dari sudut pandang "sesudah"). */
  status: "A" | "M" | "D" | "R"
  path: string
  /** Untuk rename: path lama. */
  from?: string
}

const REF_NAMESPACE = "refs/minicode"

const SHADOW_GIT_TIMEOUT_MIN_MS = 5_000
const SHADOW_GIT_TIMEOUT_MAX_MS = 300_000

/** Deadline efektif shadow-git; override env dibatasi agar repo raksasa tak menggantung tanpa batas. */
export function shadowGitTimeoutMs(): number {
  const raw = process.env.MINICODE_SHADOW_GIT_TIMEOUT_MS
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) {
      return Math.min(SHADOW_GIT_TIMEOUT_MAX_MS, Math.max(SHADOW_GIT_TIMEOUT_MIN_MS, Math.floor(n)))
    }
  }
  return LIMITS.SHADOW_GIT_TIMEOUT_MS
}

// E-27: cache per-cwd HANYA untuk pembacaan konfigurasi (gitDir &
// gitFilterNeutralizers). DILARANG cache ephemeralTree/write-tree/update-ref/
// GIT_INDEX_FILE — itu state kerja yang berubah tiap operasi.
const gitDirCache = new Map<string, { dir: string | null; stamp: string }>()
const filterNeutralizerCache = new Map<string, { args: string[]; stamp: string }>()

/** Stamp perubahan marker `.git` di cwd (file worktree atau direktori). */
function gitMarkerStamp(cwd: string): string {
  try {
    const st = statSync(join(cwd, ".git"))
    return `${st.mtimeMs}:${st.size}:${st.ino}`
  } catch {
    return "none"
  }
}

/** Stamp konfigurasi filter: `config`, `config.worktree`, commondir `config`, dan `.git`. */
function gitConfigStamp(cwd: string, resolvedGitDir?: string): string {
  const parts: string[] = []
  const gdir = resolvedGitDir ?? join(cwd, ".git")
  const configPath = join(gdir, "config")
  const candidates = [configPath, join(gdir, "config.worktree"), join(cwd, ".git")]
  try {
    const common = readFileSync(join(gdir, "commondir"), "utf8").trim()
    if (common) candidates.push(resolve(gdir, common, "config"))
  } catch {}
  for (const p of candidates) {
    try {
      const st = statSync(p)
      parts.push(`${st.mtimeMs}:${st.size}`)
    } catch {
      parts.push("-")
    }
  }
  for (const cp of [configPath, candidates[3]].filter((v): v is string => !!v)) {
    try {
      const raw = readFileSync(cp, "utf8")
      if (/\[include(?:If)?[\s"\]]/i.test(raw)) {
        parts.push(`inc:${Date.now()}:${Math.random()}`)
      }
    } catch {}
  }
  return parts.join("|")
}

/** Seam uji: ganti eksekutor git (tanpa menyentuh hardening di produksi). */
type GitResult = { code: number; stdout: string; stderr: string; stdoutTruncated?: boolean }
type ShadowGitRunner = (
  args: string[],
  cwd: string,
  opts?: { env?: Record<string, string>; timeoutMs?: number },
) => Promise<GitResult>
let gitRunnerOverride: ShadowGitRunner | null = null

export function __setShadowGitRunnerForTest(fn: ShadowGitRunner | null): void {
  gitRunnerOverride = fn
}

/** Reset dua cache per-cwd (E-27) — dipakai test agar hermetik. */
export function __resetShadowGitCachesForTest(): void {
  gitDirCache.clear()
  filterNeutralizerCache.clear()
}

function git(
  args: string[],
  cwd: string,
  opts: { env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<GitResult> {
  if (gitRunnerOverride) return gitRunnerOverride(args, cwd, opts)
  return new Promise((resolveOut) => {
    // `core.autocrlf=false` WAJIB: di Windows default-nya `true`, sehingga
    // checkout-index menerapkan smudge filter dan memulihkan file LF sebagai
    // CRLF — restore mengubah byte yang tidak diminta siapa pun. Terukur:
    // `a\nb\n` menjadi `a\r\nb\r\n`. Dengan flag ini LF tetap LF, CRLF tetap
    // CRLF, dan file biner utuh.
    // `core.safecrlf=false` mematikan peringatan yang menyertainya.
    // Audit #10 P0: GIT_SAFE_BASE mematikan hooks/fsmonitor/pager repo di
    // semua pemanggilan (bahkan read-only seperti status/diff menjalankan
    // fsmonitor repo tanpa ini).
    const hardened = [
      ...GIT_SAFE_BASE,
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.safecrlf=false",
      ...args,
    ]
    const p = spawn(resolveTrustedExecutable("git"), hardened, {
      cwd,
      // Grup proses sendiri di POSIX agar timeout dapat mematikan subtree git
      // sekaligus; sembunyikan konsol di Windows.
      detached: process.platform !== "win32",
      windowsHide: true,
      // Env git dikendalikan penuh: GIT_INDEX_FILE mengarahkan operasi index ke
      // berkas sementara kita, dan GIT_OPTIONAL_LOCKS=0 mencegah git menulis
      // lock pada repo user hanya untuk membaca. Kredensial di-strip (audit
      // #10): filter/hook yang lolos hardening tak boleh memanen secret env.
      env: {
        ...sanitizeGitInternalEnv(process.env, opts.env),
        GIT_OPTIONAL_LOCKS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let stdoutTruncated = false
    const outDec = new StringDecoder("utf8")
    const errDec = new StringDecoder("utf8")
    let settled = false
    const finish = (out: GitResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveOut(out)
    }
    p.stdout.on("data", (d: Buffer) => {
      const piece = outDec.write(d)
      if (stdout.length + piece.length <= 4_000_000) {
        stdout += piece
      } else {
        stdoutTruncated = true
      }
    })
    p.stderr.on("data", (d: Buffer) => {
      const piece = errDec.write(d)
      if (stderr.length < 100_000) stderr += piece
    })
    const timer = setTimeout(() => {
      killProcessTree(p, { env: sanitizeGitInternalEnv(process.env) })
      try {
        p.stdout?.destroy()
        p.stderr?.destroy()
      } catch {}
      // Pastikan promise selalu selesai saat timeout meski cucu mewarisi pipe
      // sehingga event `close` tidak kunjung datang.
      finish({ code: -1, stdout, stderr: stderr || "git timed out", stdoutTruncated })
    }, opts.timeoutMs ?? shadowGitTimeoutMs())
    timer.unref?.()
    p.on("error", () => {
      finish({ code: -1, stdout: "", stderr: "git not available" })
    })
    p.on("close", (code) => {
      const remOut = outDec.end()
      if (!stdoutTruncated && remOut) {
        if (stdout.length + remOut.length <= 4_000_000) stdout += remOut
        else stdoutTruncated = true
      }
      if (stderr.length < 100_000) stderr += errDec.end()
      finish({ code: code ?? -1, stdout, stderr, stdoutTruncated })
    })
  })
}

/** Direktori `.git` (absolut) atau null bila bukan repo. */
export async function gitDir(cwd: string): Promise<string | null> {
  // E-27: cache per-cwd. Invalidasi saat marker `.git` berubah (dibuat/hapus/
  // diputar worktree) — kalau tidak, repo baru di cwd yang sama terbaca null.
  const stamp = gitMarkerStamp(cwd)
  const hit = gitDirCache.get(cwd)
  if (hit && hit.stamp === stamp) return hit.dir
  const r = await git(["rev-parse", "--absolute-git-dir"], cwd)
  const dir = r.code === 0 ? r.stdout.trim() || null : null
  gitDirCache.set(cwd, { dir, stamp })
  return dir
}

/** E-27: filter driver git di-discover sekali per cwd, bukan tiap snapshot. */
async function cachedGitFilterNeutralizers(cwd: string): Promise<string[]> {
  // Pakai gitDir() agar linked worktree (di mana `.git` adalah file) ikut
  // memeriksa `config` dan `config.worktree` di direktori git yang sebenarnya.
  const gdir = await gitDir(cwd)
  const stamp = gitConfigStamp(cwd, gdir ?? undefined)
  const hit = filterNeutralizerCache.get(cwd)
  if (hit && hit.stamp === stamp) return hit.args
  const args = await gitFilterNeutralizers(cwd)
  filterNeutralizerCache.set(cwd, { args, stamp })
  return args
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  return (await gitDir(cwd)) !== null
}

const SHADOW_BATCH_MAX_CHARS = 18_000

/** Pecah daftar path dengan batas item (`SHADOW_GIT_PATH_BATCH`) dan batas panjang cmdline Windows. */
function batchPathArgs(
  paths: readonly string[],
  maxCount = LIMITS.SHADOW_GIT_PATH_BATCH,
  maxChars = SHADOW_BATCH_MAX_CHARS,
): string[][] {
  const out: string[][] = []
  let cur: string[] = []
  let chars = 0
  for (const p of paths) {
    const cost = p.length + 3
    if (cur.length > 0 && (cur.length >= maxCount || chars + cost > maxChars)) {
      out.push(cur)
      cur = []
      chars = 0
    }
    cur.push(p)
    chars += cost
  }
  if (cur.length > 0) out.push(cur)
  return out
}

const SHADOW_ADD_ARGS = [
  "add",
  "-A",
  "--",
  ".",
  ":(exclude).minicode",
  ":(exclude).minicode/**",
] as const

/** Pin object tree dengan ref namespace `refs/minicode/<sessionId>/...` agar aman dari `git gc`. */
export async function pinShadowRef(
  cwd: string,
  sessionId: string,
  label: string,
  tree: string,
): Promise<string | null> {
  if (!/^[0-9a-f]{40,64}$/.test(tree)) return null
  const safeId = sanitizeRefPart(sessionId)
  const ref = `${REF_NAMESPACE}/${safeId}/${sanitizeRefPart(label)}-${tree.slice(0, 8)}`
  for (let attempt = 0; attempt < 2; attempt++) {
    const upd = await git(["update-ref", ref, tree], cwd)
    if (upd.code === 0) return ref
    if (attempt === 0) await new Promise((r) => setTimeout(r, 50))
  }
  return null
}

function firstStderrLine(stderr: string): string {
  const line = stderr
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0)
  return line ? line.slice(0, 140) : ""
}

/**
 * Ambil snapshot state kerja saat ini sebagai tree git beserta alasan gagal spesifik
 * (timeout vs stderr git) agar warning checkpoint dapat didiagnosis.
 */
export async function snapshotTreeDetailed(
  cwd: string,
  sessionId: string,
  label: string,
): Promise<{ snapshot: ShadowSnapshot | null; reason?: string }> {
  const dir = await gitDir(cwd)
  if (!dir) return { snapshot: null, reason: "not-a-git-repo" }
  // Index sementara per-snapshot: unik agar dua sesi paralel tidak saling
  // menimpa, dan dibuang setelah dipakai. Potong safeId di nama berkas index
  // agar tetap jauh di bawah Windows MAX_PATH (260).
  const safeId = sanitizeRefPart(sessionId).slice(0, 24)
  const idx = join(dir, `minicode-idx-${safeId}-${Date.now()}-${randomUUID().slice(0, 6)}`)
  const env = { GIT_INDEX_FILE: idx }
  try {
    // Audit #10 P0: `git add` menjalankan clean filter repo (RCE tiap turn
    // di repo jahat!). Netralkan driver terkonfigurasi → cat (identitas
    // byte): snapshot butuh byte worktree apa adanya, bukan hasil konversi.
    // Index user tak tersentuh (temp), jadi semantik clean milik user aman.
    const neutral = await cachedGitFilterNeutralizers(cwd)
    // `-- .` membatasi ke cwd dan mengecualikan `.minicode/` (SQLite WAL & .tmp).
    const add = await git([...neutral, ...SHADOW_ADD_ARGS], cwd, { env })
    if (add.code !== 0) {
      const detail = firstStderrLine(add.stderr)
      const reason =
        detail === "git timed out"
          ? "git-add-timeout"
          : detail
            ? `git-add-failed: ${detail}`
            : "git-add-failed"
      return { snapshot: null, reason }
    }
    // Audit #10 P0: `git write-tree` MENERAPKAN ULANG clean filter pada
    // entri index (trace: run_command node setelah write-tree). Override
    // `-c filter.*.clean=cat` WAJIB ikut ke write-tree juga — bukan hanya add.
    const write = await git([...neutral, "write-tree"], cwd, { env })
    if (write.code !== 0) {
      const detail = firstStderrLine(write.stderr)
      return {
        snapshot: null,
        reason: detail ? `git-write-tree-failed: ${detail}` : "git-write-tree-failed",
      }
    }
    const tree = write.stdout.trim()
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return { snapshot: null, reason: "git-invalid-tree" }

    const ref = await pinShadowRef(cwd, sessionId, label, tree)
    if (!ref) return { snapshot: null, reason: "git-pin-ref-failed" }
    return { snapshot: { tree, ref } }
  } finally {
    await rm(idx, { force: true }).catch(() => {})
  }
}

export async function snapshotTree(
  cwd: string,
  sessionId: string,
  label: string,
): Promise<ShadowSnapshot | null> {
  return (await snapshotTreeDetailed(cwd, sessionId, label)).snapshot
}

/**
 * Nama aman untuk dipakai di ref git **dan** sebagai nama berkas.
 *
 * Dipakai untuk keduanya karena `sessionId` datang dari luar (`--session`) dan
 * pernah membuat operasi gagal total: `sess/../..~weird:id` menghasilkan path
 * index `\.git\..~weird:id-...` yang ditolak Windows (`Invalid argument`), dan
 * `..`/`~`/`:` juga ilegal di nama ref.
 *
 * F-17: delegasi ke sanitizer bersama (lib/session-id.ts) — dulu varian lokal
 * dengan pemetaan `..` berbeda dari checkpoint/journal.
 */
function sanitizeRefPart(s: string): string {
  return sanitizeSessionPart(s)
}

/** Perubahan antara dua tree, dibatasi ke path di dalam `cwd` (`--relative`). */
export async function diffTrees(
  cwd: string,
  from: string,
  to: string,
  strict = false,
): Promise<ShadowChange[]> {
  // --no-ext-diff/--no-textconv: diff tak menjalankan driver konten repo.
  // --relative menjaga path konsisten di subdirektori monorepo terhadap cwd.
  const r = await git(
    [
      "diff",
      ...GIT_NO_DIFF_DRIVERS,
      "--relative",
      "--name-status",
      "-z",
      "--find-renames",
      from,
      to,
    ],
    cwd,
  )
  if (r.code !== 0 || r.stdoutTruncated) {
    const reason = r.stdoutTruncated ? "diff output exceeded 4 MB limit" : r.stderr.trim()
    if (strict) throw new Error(`git diff failed: ${reason}`)
    return []
  }
  const parts = r.stdout.split("\0").filter((s) => s.length > 0)
  const out: ShadowChange[] = []
  for (let i = 0; i < parts.length; ) {
    const raw = parts[i]!
    const code = raw[0] as string
    if (code === "R") {
      // rename: status, old, new
      const oldPath = parts[i + 1]
      const newPath = parts[i + 2]
      i += 3
      if (oldPath && newPath) out.push({ status: "R", path: newPath, from: oldPath })
      continue
    }
    const p = parts[i + 1]
    i += 2
    if (!p) continue
    if (code === "A" || code === "M" || code === "D") out.push({ status: code, path: p })
  }
  return out
}

/** Snapshot "sekarang" tanpa mem-pin ref — untuk membandingkan saja. */
export async function ephemeralTree(cwd: string): Promise<string | null> {
  const dir = await gitDir(cwd)
  if (!dir) return null
  const idx = join(dir, `minicode-cmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const env = { GIT_INDEX_FILE: idx }
  try {
    // Netralisasi sama seperti snapshotTree (lihat di atas): write-tree juga
    // menerapkan ulang clean filter — override wajib ikut ke kedua subcommand.
    const neutral = await cachedGitFilterNeutralizers(cwd)
    if ((await git([...neutral, ...SHADOW_ADD_ARGS], cwd, { env })).code !== 0) return null
    const w = await git([...neutral, "write-tree"], cwd, { env })
    if (w.code !== 0) return null
    const tree = w.stdout.trim()
    return /^[0-9a-f]{40,64}$/.test(tree) ? tree : null
  } finally {
    await rm(idx, { force: true }).catch(() => {})
  }
}

export interface RestoreResult {
  applied: string[]
  skipped: string[]
}

/**
 * [XP-1] Cek apakah `p` berada di dalam workspace `root` lewat `path.relative`.
 * Pengganti pola `abs.startsWith(root + sep)` yang gagal saat `root` adalah
 * root drive (`D:\` → `D:\\`, `/` → `//`). Diekspor untuk test.
 */
export function isPathWithinWorkspace(root: string, p: string): boolean {
  const abs = resolve(root, p)
  const rel = relative(root, abs)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

async function rmFileWithRetry(absPath: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await rm(absPath, { force: true, recursive: false })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      const transient = code === "EBUSY" || code === "EPERM" || code === "EACCES"
      if (!transient || attempt === 2) throw error
      await new Promise((r) => setTimeout(r, 20 * 2 ** attempt))
    }
  }
}

/**
 * Pulihkan workspace ke `tree`, menyentuh HANYA path yang berbeda dari kondisi
 * sekarang. File yang muncul setelah snapshot dihapus; yang berubah/terhapus
 * ditulis ulang dari object store.
 *
 * Semua path dijail: apa pun yang keluar dari `cwd` dilewati dan dilaporkan.
 * Ini penting karena diff tree bisa memuat path dari toplevel repo bila
 * snapshot diambil dengan scope berbeda.
 */
export async function restoreTree(
  cwd: string,
  tree: string,
  opts?: { paths?: readonly string[]; strict?: true },
): Promise<RestoreResult> {
  const root = resolve(cwd)
  const applied: string[] = []
  const skipped: string[] = []

  if (opts && !/^[0-9a-f]{40,64}$/.test(tree)) throw new Error("invalid snapshot tree")
  const now = await ephemeralTree(cwd)
  if (!now) {
    if (opts) throw new Error("failed to read current workspace")
    return { applied, skipped: ["(failed to read current state)"] }
  }
  if (now === tree) return { applied, skipped: [] } // sudah identik

  // Restore adalah operasi KRITIS: kegagalan baca diff harus melempar, bukan
  // jadi `[]` yang dibaca sebagai "sudah identik" (undo sukses tanpa restore).
  const allChanges = await diffTrees(cwd, tree, now, true)
  const filterPaths = opts?.paths
  const changes = filterPaths
    ? allChanges.filter(
        (change) =>
          filterPaths.includes(change.path) || (!!change.from && filterPaths.includes(change.from)),
      )
    : allChanges
  if (changes.length === 0) return { applied, skipped: [] }

  const inside = (p: string): boolean => isPathWithinWorkspace(root, p)
  if (opts) {
    // E-26: jail/sensitive check TETAP duluan (sebelum lookup), dan `change.from`
    // ikut divalidasi. Baru setelah semua path aman, lookup di-batch.
    const toVerify = new Set<string>()
    for (const change of changes) {
      for (const path of [change.path, ...(change.from ? [change.from] : [])]) {
        const absolute = resolve(root, path)
        if (
          !inside(path) ||
          isRealPathOutsideRoot(absolute, root) ||
          isOwnedState(absolute) ||
          isSensitive(absolute)
        )
          throw new Error(`unsafe restore path: ${path}`)
        toVerify.add(path)
      }
    }
    for (const chunk of batchPathArgs([...toVerify])) {
      const r = await git(["ls-tree", "-r", "-z", tree, "--", ...chunk], cwd)
      // Chunk gagal = jangan lanjut: restore partial lebih berbahaya daripada
      // undo yang gagal total.
      if (r.code !== 0 || r.stdoutTruncated) {
        const msg = r.stdoutTruncated
          ? "ls-tree output exceeded 4 MB limit"
          : r.stderr.trim().slice(0, 200)
        throw new Error(`ls-tree failed: ${msg}`)
      }
      // Format: `mode SP type SP object TAB path NUL`.
      for (const rec of r.stdout.split("\0")) {
        if (!rec) continue
        const tab = rec.indexOf("\t")
        if (tab < 0) continue
        const meta = rec.slice(0, tab)
        const path = rec.slice(tab + 1)
        if (!/^100(?:644|755) blob [0-9a-f]{40,64}$/.test(meta))
          throw new Error(`unsupported restore entry: ${path}`)
      }
    }
  }

  // Path yang harus DIAMBIL dari tree lama (berubah di tree lama → sekarang
  // sebagai M, atau hilang sekarang sebagai D dari sudut pandang diff).
  const toCheckout: string[] = []
  // Path yang tidak ada di tree lama (A) → harus dihapus.
  const toDelete: string[] = []

  for (const c of changes) {
    if (!inside(c.path)) {
      skipped.push(`${c.path} (di luar workspace)`)
      continue
    }
    if (c.status === "A") toDelete.push(c.path)
    else if (c.status === "M" || c.status === "D") toCheckout.push(c.path)
    else if (c.status === "R") {
      // rename: nama baru dihapus, nama lama dipulihkan
      toDelete.push(c.path)
      if (c.from && inside(c.from)) toCheckout.push(c.from)
    }
  }

  if (toCheckout.length > 0) {
    const dir = await gitDir(cwd)
    if (!dir) {
      if (opts) throw new Error("restore failed: not a git repository")
      return { applied, skipped: ["(not a git repository)"] }
    }
    const idx = join(dir, `minicode-restore-${Date.now()}-${randomUUID().slice(0, 6)}`)
    const env = { GIT_INDEX_FILE: idx }
    try {
      const rt = await git(["read-tree", tree], cwd, { env })
      if (rt.code !== 0) {
        skipped.push(`(read-tree failed: ${rt.stderr.trim().slice(0, 120)})`)
      } else {
        // checkout-index per batch: daftar path bisa panjang, dan Windows
        // punya batas panjang command line. Netralisasi smudge (audit #10).
        const neutral = await cachedGitFilterNeutralizers(cwd)
        for (const batch of batchPathArgs(toCheckout)) {
          const co = await git([...neutral, "checkout-index", "-f", "--", ...batch], cwd, { env })
          if (co.code === 0) {
            applied.push(...batch.map((p) => `${p} (restored)`))
          } else if (batch.length > 1) {
            // Fallback per berkas bila satu file terkunci EBUSY di Windows
            for (const p of batch) {
              const single = await git([...neutral, "checkout-index", "-f", "--", p], cwd, { env })
              if (single.code === 0) applied.push(`${p} (restored)`)
              else skipped.push(`${p} (checkout failed)`)
            }
          } else {
            skipped.push(...batch.map((p) => `${p} (checkout failed)`))
          }
        }
      }
    } finally {
      await rm(idx, { force: true }).catch(() => {})
    }
  }

  if (opts && skipped.length) throw new Error(`restore failed: ${skipped.join(", ")}`)
  // v0.33 (audit MEDIUM-HIGH): gagal hapus (EBUSY/EPERM di Windows) dulu tetap
  // dicatat "(removed)" → receipt bohong, file selamat dari undo. Sekarang
  // di-retry singkat lalu kegagalan tetap masuk `skipped` dan dilaporkan.
  for (const p of toDelete) {
    try {
      await rmFileWithRetry(resolve(root, p))
      applied.push(`${p} (removed)`)
    } catch (error) {
      const reason =
        error instanceof Error
          ? ((error as NodeJS.ErrnoException).code ?? error.message)
          : String(error)
      skipped.push(`${p} (remove failed: ${reason})`)
    }
  }
  if (opts && skipped.length) throw new Error(`restore failed: ${skipped.join(", ")}`)

  return { applied, skipped }
}

/** Hapus semua ref shadow untuk satu sesi (dipanggil saat purge). */
export async function pruneSessionRefs(cwd: string, sessionId: string): Promise<number> {
  const prefix = `${REF_NAMESPACE}/${sanitizeRefPart(sessionId)}/`
  const r = await git(["for-each-ref", "--format=%(refname)", prefix], cwd)
  if (r.code !== 0) return 0
  const refs = r.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
  let n = 0
  for (const ref of refs) {
    if ((await git(["update-ref", "-d", ref], cwd)).code === 0) n++
  }
  return n
}

/** Hapus ref shadow milik sesi yang tree-nya sudah ter-evict dari manifest checkpoint. */
export async function pruneUnlistedSessionRefs(
  cwd: string,
  sessionId: string,
  retainedTrees: ReadonlySet<string>,
): Promise<number> {
  const prefix = `${REF_NAMESPACE}/${sanitizeRefPart(sessionId)}/`
  const r = await git(["for-each-ref", "--format=%(refname) %(objectname)", prefix], cwd)
  if (r.code !== 0) return 0
  let n = 0
  for (const line of r.stdout.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const [ref, tree] = trimmed.split(" ")
    if (!ref || !tree || retainedTrees.has(tree)) continue
    if ((await git(["update-ref", "-d", ref], cwd)).code === 0) n++
  }
  return n
}

/** Semua ref shadow (untuk diagnostik / `minicode sessions`). */
export async function listShadowRefs(cwd: string): Promise<{ ref: string; tree: string }[]> {
  const r = await git(["for-each-ref", "--format=%(refname) %(objectname)", REF_NAMESPACE], cwd)
  if (r.code !== 0) return []
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [ref, tree] = l.split(" ")
      return { ref: ref ?? "", tree: tree ?? "" }
    })
    .filter((x) => x.ref && x.tree)
}
