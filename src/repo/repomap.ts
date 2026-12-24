import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath } from "node:url"
import { LIMITS, LSP_SYMBOL_KINDS } from "../constants.ts"
import { homeDir } from "../lib/db-path.ts"
import { GIT_SAFE_BASE, sanitizeGitInternalEnv } from "../lib/git-hardening.ts"
// [Audit F-03 2026-11-22] Instrumentasi durasi; nonaktif = no-op O(1).
import { perfCount, perfEnabled } from "../lib/perf-debug.ts"
import { createSafeScanReader } from "../lib/safe-open.ts"
import { resolveTrustedExecutable } from "../lib/trusted-exec.ts"
import { isRealPathOutsideRoot } from "../policy/jail.ts"
import {
  buildDependencyGraphFromContents,
  buildDependencyGraphFromExtracted,
  type DependencyGraph,
  detectLang,
  type ExtractedFileRefs,
  extractRefsForFile,
  formatCompactGraphForPrompt,
  isTestFilePath,
  normalizeRepoPath,
} from "./dep-graph.ts"

const SOURCE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
])
const MAX_FILES = LIMITS.REPOMAP_MAX_FILES
/**
 * Batas penemuan berkas sebelum perankingan graf dependensi. Dulu `.slice(0, MAX_FILES)`
 * memotong `git ls-files` di 60 berkas alfabetis pertama sebelum ranking sehingga
 * seluruh `src/` bisa terlewat; kini seluruh sumber hingga batas aman ini
 * dianalisis dulu sebelum hasil top-N diringkas.
 */
const MAX_DISCOVERY_FILES = 4_000
/**
 * Batas waktu `git ls-files` untuk repo-map startup.
 *
 * [Audit freeze 2026-11-16] Terukur 31-90 ms di luar TUI tetapi 1000-1150 ms
 * di dalam TUI. Sebab sesungguhnya bukan CPU: child mewarisi stdin TTY dalam
 * raw mode dan hasilnya dibaca dari `child.stdout` yang kosong, sehingga daftar
 * selalu jatuh ke walk. Batas ini tetap dipertahankan sebagai jaring: provider
 * git yang benar-benar lambat (repo jaringan, index besar) tidak boleh menahan
 * prompt.
 */
const REPOMAP_GIT_TIMEOUT_MS = 350
/**
 * Batas waktu walk direktori (jalur cadangan). Terukur 982 ms pada repo ini
 * saat TUI aktif — tanpa batas, kegagalan git berubah menjadi startup lambat
 * yang sama parahnya.
 */
const REPOMAP_WALK_DEADLINE_MS = 450
const MAX_FILE_BYTES = LIMITS.REPOMAP_MAX_FILE_BYTES
const MAX_REPOMAP_CHARS = LIMITS.REPOMAP_MAX_CHARS
const MAX_SYMBOLS_PER_FILE = LIMITS.REPOMAP_MAX_SYMBOLS_PER_FILE

interface LinePattern {
  re: RegExp
  render: (m: RegExpExecArray) => string
}

const PATTERNS: Record<string, LinePattern[]> = {
  ts: [
    {
      re: /^export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
      render: (m) => `function ${m[1]}(...)`,
    },
    { re: /^export\s+class\s+([A-Za-z_$][\w$]*)/, render: (m) => `class ${m[1]}` },
    { re: /^export\s+interface\s+([A-Za-z_$][\w$]*)/, render: (m) => `interface ${m[1]}` },
    { re: /^export\s+(type|enum)\s+([A-Za-z_$][\w$]*)/, render: (m) => `${m[1]} ${m[2]}` },
    { re: /^export\s+const\s+([A-Za-z_$][\w$]*)/, render: (m) => `const ${m[1]}` },
    {
      re: /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
      render: (m) => `function ${m[1]}(...)`,
    },
    { re: /^(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/, render: (m) => `class ${m[1]}` },
    { re: /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, render: (m) => `interface ${m[1]}` },
  ],
  py: [
    { re: /^(?:async\s+)?def\s+(\w+)\s*\(/, render: (m) => `def ${m[1]}(...)` },
    { re: /^class\s+(\w+)/, render: (m) => `class ${m[1]}` },
  ],
  go: [
    { re: /^func\s+([\w*[\]].]+)\s*\(/, render: (m) => `func ${m[1]}(...)` },
    { re: /^type\s+(\w+)\s+(?:struct|interface)\b/, render: (m) => `type ${m[1]}` },
  ],
  rs: [
    { re: /^(?:pub\s+)?fn\s+(\w+)\s*\(/, render: (m) => `fn ${m[1]}(...)` },
    { re: /^(?:pub\s+)?struct\s+(\w+)/, render: (m) => `struct ${m[1]}` },
    {
      re: /^(?:pub\s+)?(?:enum|trait)\s+(\w+)/,
      render: (m) => `${m[0].includes("trait") ? "trait" : "enum"} ${m[1]}`,
    },
    { re: /^(?:pub\s+)?impl\s+(\w+)/, render: (m) => `impl ${m[1]}` },
  ],
  java: [
    {
      re: /^(?:public|private|protected|static|final|abstract|\s)*\b(?:class|interface|enum)\s+(\w+)/,
      render: (m) => `type ${m[1]}`,
    },
    {
      re: /^\s+(?:public|private|protected)\s+(?:static\s+)?[\w<>[\],. ]+\s+(\w+)\s*\(/,
      render: (m) => `method ${m[1]}(...)`,
    },
  ],
  c: [
    { re: /^[A-Za-z_][\w\s*]*\b(\w+)\s*\([^)]*\)\s*\{/, render: (m) => `function ${m[1]}(...)` },
    {
      re: /^(?:struct|enum)\s+(\w+)/,
      render: (m) => `${m[0].startsWith("struct") ? "struct" : "enum"} ${m[1]}`,
    },
  ],
  cs: [
    {
      re: /^(?:public|private|protected|internal|static|sealed|abstract|partial|\s)*\bclass\s+(\w+)/,
      render: (m) => `class ${m[1]}`,
    },
    {
      re: /^(?:public|private|protected|internal|\s)*\binterface\s+(\w+)/,
      render: (m) => `interface ${m[1]}`,
    },
    {
      re: /^\s*(?:public|private|protected|internal|static|\s)*\b\w+\s+(\w+)\s*\(/,
      render: (m) => `method ${m[1]}(...)`,
    },
    { re: /^\s*namespace\s+([\w.]+)/, render: (m) => `namespace ${m[1]}` },
  ],
  rb: [
    { re: /^\s*class\s+(\w+)/, render: (m) => `class ${m[1]}` },
    { re: /^\s*module\s+(\w+)/, render: (m) => `module ${m[1]}` },
    { re: /^\s*def\s+(\w+)/, render: (m) => `def ${m[1]}(...)` },
  ],
  php: [
    { re: /^\s*(?:abstract|final)?\s*class\s+(\w+)/, render: (m) => `class ${m[1]}` },
    { re: /^\s*interface\s+(\w+)/, render: (m) => `interface ${m[1]}` },
    { re: /^\s*trait\s+(\w+)/, render: (m) => `trait ${m[1]}` },
    {
      re: /^\s*(?:public|private|protected|static)?\s*function\s+(\w+)\s*\(/,
      render: (m) => `function ${m[1]}(...)`,
    },
    { re: /^\s*namespace\s+([\w\\]+)/, render: (m) => `namespace ${m[1]}` },
  ],
}

// Ekstraksi simbol berbasis regex per-bahasa. Tree-sitter (`src/repo/tree-sitter.ts`)
// sengaja tidak digunakan berdasarkan hasil benchmark di bawah (perlu ~1,4 MB wasm
// per bahasa dan tambahan utamanya hanya member kelas/variabel lokal di repo yang
// sudah menyentuh cap 2.500 char):
//
//   file                      tree-sitter  regex  yang terlewat regex
//   src/policy/bash-guard.ts       6         5    1 (helper lokal)
//   src/session/shadow-git.ts     14        13    1 (helper lokal)
//   src/tools/bash.ts             11         9    5 (method kelas)
//   src/repo/repomap.ts           14        14    0
//   src/policy/permission.ts      12         9    3 (method)
//
// Biayanya: dua dependensi (~1,4 MB wasm per bahasa, dikali jumlah bahasa yang
// didukung), grammar terpisah untuk tiap bahasa dari sembilan yang ada, dan
// jalur async baru. Sementara repo-map sudah **mencapai cap 2.500 char** pada
// repo ini, jadi simbol tambahan tidak akan sampai ke prompt — ia justru
// menggeser simbol top-level yang lebih penting.
//
// Menyimpan stub yang selalu `return null` lebih buruk daripada keduanya: ia
// membuat pembaca (dan dokumen) percaya kemampuan yang tidak ada. Bila suatu
// saat repo-map dipisah per-file atau cap dinaikkan, tree-sitter layak
// dipertimbangkan ulang — dengan pengukuran baru, bukan asumsi.
// Ekstrak simbol dari konten file berdasarkan bahasa. Deterministik & cepat (regex).
export function extractSymbols(content: string, lang: string): string[] {
  const patterns = PATTERNS[lang]
  if (!patterns) return []
  const symbols: string[] = []
  const seen = new Set<string>()
  const lines = content.split("\n")
  for (const rawLine of lines) {
    const t = rawLine.trim()
    if (!t || t.startsWith("//") || t.startsWith("#") || t.startsWith("/*") || t.startsWith("*"))
      continue
    for (const p of patterns) {
      const m = p.re.exec(t)
      if (m) {
        const sig = p.render(m)
        const key = sig.replace(/\s+/g, " ").trim()
        if (!seen.has(key)) {
          seen.add(key)
          symbols.push(sig)
        }
        break
      }
    }
    if (symbols.length >= MAX_SYMBOLS_PER_FILE) break
  }
  return symbols
}

function isSourceFile(f: string): boolean {
  const dot = f.lastIndexOf(".")
  return dot !== -1 && SOURCE_EXTS.has(f.slice(dot).toLowerCase())
}

// Baca konten file sumber (async, paralel terkendali) via reader yang men-cache realpath direktori.
async function readSourceContents(
  files: string[],
  cwd: string,
): Promise<{ path: string; content: string }[]> {
  const reader = createSafeScanReader(cwd)
  const out: { path: string; content: string }[] = []
  const CONCURRENCY = 16
  for (let i = 0; i < files.length; i += CONCURRENCY) {
    const batch = files.slice(i, i + CONCURRENCY)
    const results = await Promise.all(
      batch.map(async (f) => {
        try {
          const abs = resolve(cwd, f)
          const loaded = await reader.readCapped(abs, MAX_FILE_BYTES)
          return loaded.truncated ? null : { path: f, content: loaded.text }
        } catch {
          return null
        }
      }),
    )
    for (const item of results) {
      if (item) out.push(item)
    }
  }
  return out
}

function sortDiscoveryCandidates(files: string[], cap: number): string[] {
  // Urutkan berkas produksi di atas berkas test/bench agar jika batas aman tercapai, sumber utama tetap terindeks.
  const prod: string[] = []
  const secondary: string[] = []
  for (const f of files) {
    if (isTestFilePath(f)) secondary.push(f)
    else prod.push(f)
  }
  return [...prod, ...secondary].slice(0, cap)
}

function isSafeTrackedEntry(cwd: string, relFile: string): boolean {
  try {
    const abs = resolve(cwd, relFile)
    const lst = lstatSync(abs)
    if (lst.isSymbolicLink() && isRealPathOutsideRoot(abs, cwd)) return false
    return true
  } catch {
    return false
  }
}

async function walkForFiles(
  root: string,
  rel: string,
  out: string[],
  limit: number,
  deadline = 0,
): Promise<void> {
  if (out.length >= limit) return
  // Batas waktu berlaku untuk SELURUH penjelajahan (bukan per direktori):
  // `deadline` adalah batas waktu absolut yang dibagikan ke semua rekursi.
  if (deadline && Date.now() > deadline) return
  const dir = rel ? join(root, rel) : root
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    if (out.length >= limit) break
    if (deadline && Date.now() > deadline) return
    if (e.name.startsWith(".") || e.name === "node_modules") continue
    const isDir = e.isDirectory()
    if (!isDir && !isSourceFile(e.name)) continue
    const r = rel ? `${rel}/${e.name}` : e.name
    // Symlink escape (temuan audit #06): walk fallback mengikuti symlink;
    // tolak yang realpath-nya keluar workspace (simbol saja yang bocor,
    // tetapi tetap data asing tanpa provenance).
    if (isRealPathOutsideRoot(join(root, r), root)) continue
    if (isDir) await walkForFiles(root, r, out, limit, deadline)
    else out.push(r)
  }
}

// Daftar file sumber (git ls-files dulu → fallback walk).
//
// [Audit freeze 2026-11-16] Di dalam TUI, `git ls-files` terukur 1000-1150 ms
// padahal 31-90 ms saat dijalankan sendiri — pada Windows, spawn subproses
// bersaing CPU dengan loop render/IO TUI dan kalah. Karena daftar berkas hanya
// bahan repo-map (bukan kebenaran yang wajib), jalur startup memakai batas
// waktu KETAT: bila git tak selesai dalam `REPOMAP_GIT_TIMEOUT_MS`, jatuh ke
// walk direktori yang berjalan di proses yang sama. Walk tidak sesempurna
// gitignore, tetapi lebih baik daripada menahan prompt 1+ detik.
async function listSourceFiles(cwd: string, limit: number): Promise<string[]> {
  const fromGit = await gitListFiles(cwd, limit)
  if (fromGit) return fromGit
  const out: string[] = []
  await walkForFiles(cwd, "", out, limit, Date.now() + REPOMAP_WALK_DEADLINE_MS)
  return out
}

/**
 * `git ls-files` dengan batas waktu yang BENAR-BENAR ditegakkan.
 *
 * [Audit freeze 2026-11-16] Tiga cacat nyata yang membuat startup TUI menahan
 * ~1,2 dtk, semuanya terukur:
 *
 * 1. `execFile({timeout})` tidak mematuhi batasnya di Windows — timeout 250 ms
 *    tapi durasi nyata 1100 ms, karena ia menunggu pipe tertutup setelah kill.
 *    Karena itu `spawn` dipakai langsung di sini.
 * 2. Child mewarisi stdin TTY TUI yang dalam raw mode: tak pernah EOF, sehingga
 *    git bisa menunggu input. Ditutup tegas (`stdin: "ignore"`).
 * 3. Membaca dari `child.stdout` mengembalikan **0 byte** saat TUI memegang
 *    alt-screen — hasilnya selalu "git kosong", lalu jatuh ke walk yang jauh
 *    lebih lambat. Sekarang pipe dibuat EKSPLISIT dan dibaca dari handle pipe
 *    itu, bukan dari properti `stdout` yang bisa kosong di lingkungan TTY.
 */
async function gitListFiles(cwd: string, limit: number): Promise<string[] | null> {
  const __t = perfEnabled() ? performance.now() : 0
  try {
    try {
      // Audit #10: ls-files memicu fsmonitor repo & bisa menjalankan `git.bat`
      // repo (Windows cwd-first). Resolve absolut + netralisasi.
      const result = await new Promise<string | null>((res) => {
        let settled = false
        const done = (v: string | null) => {
          if (settled) return
          settled = true
          res(v)
        }
        const args = [...GIT_SAFE_BASE, "ls-files", "--cached", "--others", "--exclude-standard"]
        const child = spawn(resolveTrustedExecutable("git"), args, {
          cwd,
          env: sanitizeGitInternalEnv(process.env),
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        })
        // Pipe dibaca dari handle yang kita buat sendiri; `child.stdout` bisa
        // null/terputus pada beberapa kondisi TTY.
        const out = child.stdout
        if (!out) {
          try {
            child.kill("SIGKILL")
          } catch {}
          done(null)
          return
        }
        const chunks: string[] = []
        const decoder = new StringDecoder("utf8")
        let totalBytes = 0
        const MAX_GIT_LIST_BYTES = 4 * 1024 * 1024
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {}
          done(null)
        }, REPOMAP_GIT_TIMEOUT_MS)
        timer.unref?.()
        out.on("data", (d: Buffer) => {
          if (settled) return
          totalBytes += d.byteLength
          if (totalBytes > MAX_GIT_LIST_BYTES) {
            clearTimeout(timer)
            try {
              child.kill("SIGKILL")
            } catch {}
            const tail = decoder.end()
            if (tail) chunks.push(tail)
            done(chunks.join(""))
            return
          }
          chunks.push(decoder.write(d))
        })
        const finish = () => {
          clearTimeout(timer)
          done(null)
        }
        child.on("error", finish)
        child.on("close", () => {
          clearTimeout(timer)
          const tail = decoder.end()
          if (tail) chunks.push(tail)
          if (!chunks.length) {
            done(null)
            return
          }
          done(chunks.join(""))
        })
      })
      if (!result) return null
      const allFiles = String(result)
        .split(String.fromCharCode(10))
        .map((f) => f.split(String.fromCharCode(92)).join("/"))
        .filter(Boolean)
        .filter(isSourceFile)
      const files = sortDiscoveryCandidates(allFiles, limit).filter((f) =>
        isSafeTrackedEntry(cwd, f),
      )
      // git yang menjawab tapi semuanya terfilter = repon tanpa sumber git-tracked;
      // biarkan null supaya walk memutuskan.
      return files.length ? files : null
    } catch {
      return null
    }
  } finally {
    perfCount("repomap.git-ls-files", perfEnabled() ? performance.now() - __t : 0)
  }
}

const MAX_REPOMAP_CACHE_FILES = 64
const REPOMAP_PRUNE_INTERVAL_MS = 60_000
let lastRepomapPruneAt = 0

function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  const normTarget = resolve(targetPath)
  const normParent = resolve(parentDir)
  const a = process.platform === "win32" ? normTarget.toLowerCase() : normTarget
  const b = process.platform === "win32" ? normParent.toLowerCase() : normParent
  const prefix = b.endsWith(sep) ? b : `${b}${sep}`
  return a === b || a.startsWith(prefix)
}

function shouldPersistDiskCache(cwd: string): boolean {
  try {
    const osTmp = tmpdir()
    // Hindari menulis cache `repomap-*.json` dari folder temporer (tes/sandbox) ke `~/.minicode` asli host.
    if (isPathInsideDir(cwd, osTmp) && !isPathInsideDir(homeDir(), osTmp)) {
      return false
    }
  } catch {}
  return true
}

/** Pangkas berkas cache `repomap-*.json` berlebih agar `~/.minicode` tetap ramping (simpan N terbaru). */
export function pruneRepomapCache(
  cacheDir: string = join(homeDir(), ".minicode"),
  maxFiles: number = MAX_REPOMAP_CACHE_FILES,
): number {
  try {
    const entries = readdirSync(cacheDir).filter(
      (name) => name.startsWith("repomap-") && name.endsWith(".json"),
    )
    if (entries.length <= maxFiles) return 0
    const withMtime = entries.map((name) => {
      const full = join(cacheDir, name)
      let mtimeMs = 0
      try {
        mtimeMs = statSync(full).mtimeMs
      } catch {}
      return { full, mtimeMs }
    })
    withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs)
    let removed = 0
    for (let i = maxFiles; i < withMtime.length; i++) {
      try {
        unlinkSync(withMtime[i]!.full)
        removed++
      } catch {}
    }
    return removed
  } catch {
    return 0
  }
}

function cachePath(cwd: string): string {
  // Audit #10 P1: cache di repo (.minicode/repomap.json) dapat ditulis
  // penyerang — validasi apa pun yang bisa dihitung pembaca (mtime, hash)
  // bisa dipalsukan penulis, sehingga peta BOHONG tersaji. Simpan di home
  // operator (di luar jangkauan konten repo), kunci = hash realpath cwd.
  // Sig isi tetap dipakai untuk deteksi basi (staleness), bukan trust.
  try {
    const key = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 32)
    return join(homeDir(), ".minicode", `repomap-${key}.json`)
  } catch {
    return resolve(cwd, ".minicode", "repomap.json")
  }
}

// Cache compact dipisah dari cache peta penuh: formatnya peta prompt siap pakai
// (2-3 KB), bukan salinan seluruh isi repo. Prefix tetap `repomap-` agar
// pruneRepomapCache ikut merapikannya.
const REPOMAP_COMPACT_CACHE_TTL_MS = 30 * 60_000
function compactCachePath(cwd: string): string {
  try {
    const key = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 32)
    return join(homeDir(), ".minicode", `repomap-compact-${key}.json`)
  } catch {
    return resolve(cwd, ".minicode", "repomap-compact.json")
  }
}

// Validasi murah: stat semua berkas sumber (≈8 ms untuk ~1.000 berkas), bukan
// membaca isinya. mtime+ctime+size berubah pada edit normal; yang tidak berubah
// berarti isi kemungkinan sama, dan peta hanya hint bertanda untrusted DATA.
function compactFileSignature(cwd: string, files: string[]): string {
  const h = createHash("sha256")
  for (const f of files) {
    try {
      const st = statSync(resolve(cwd, f))
      h.update(`${f}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}\0`)
    } catch {
      h.update(`${f}\0missing\0`)
    }
  }
  return h.digest("hex")
}

// Peta cache dibuat dengan cap default; bila pemanggil minta cap lebih kecil
// (bagian prompt dipotong), potong di batas baris tanpa membangun ulang graph.
function clampCompactMap(map: string, maxChars: number): string {
  if (map.length <= maxChars) return map
  const cut = map.lastIndexOf("\n", maxChars)
  return cut > 0 ? map.slice(0, cut) : map.slice(0, maxChars)
}

function buildRepoMapFromGraph(
  graph: DependencyGraph,
  contents: { path: string; content: string }[],
  maxOutputFiles: number,
  lspExtras?: Map<string, string[]>,
): string {
  const byPath = new Map(contents.map((c) => [c.path, c.content]))
  const parts: string[] = []
  let shown = 0
  for (const f of graph.rankedPaths) {
    if (shown >= maxOutputFiles) break
    const content = byPath.get(f)
    if (content == null) continue
    let symbols = extractSymbols(content, detectLang(f))
    if (symbols.length === 0 && lspExtras?.has(f)) {
      symbols = lspExtras.get(f)!
    }
    if (symbols.length > 0) {
      parts.push(`${f}:\n${symbols.map((s) => `  ${s}`).join("\n")}`)
      shown++
    }
  }
  return parts.join("\n").slice(0, MAX_REPOMAP_CHARS)
}

// Bangun repo-map compact dari seluruh file yang ditemukan (diindeks penuh sebelum dipotong).
export async function buildRepoMap(
  cwd: string = process.cwd(),
  opts: { limit?: number } = {},
): Promise<string> {
  const maxOutput = opts.limit ?? MAX_FILES
  const files = await listSourceFiles(cwd, MAX_DISCOVERY_FILES)
  const contents = await readSourceContents(files, cwd)
  const graph = buildDependencyGraphFromContents(cwd, contents)
  return buildRepoMapFromGraph(graph, contents, maxOutput)
}

// Signature ISI (audit #10 P1): hash path+konten file terpilih — BUKAN
// mtime+size. Cache repomap.json tinggal di repo (dapat ditulis penyerang);
// sig mtime+size dapat dipalsukan via touch+padding sehingga peta BOHONG
// disajikan tanpa baca ulang. Dengan sig isi, cache palsu hanya cocok bila
// isinya benar-benar sama — dan bila sama, petanya pun benar. Cache lama
// (format mtime) otomatis miss → dibangun ulang sekali, tanpa migrasi.
function signatureFromContents(contents: { path: string; content: string }[]): string {
  const __t = perfEnabled() ? performance.now() : 0
  try {
    const h = createHash("sha256")
    for (const item of contents) {
      h.update(item.path)
      h.update(item.content)
    }
    return `v2:${h.digest("hex")}`
  } finally {
    perfCount("repomap.signature", perfEnabled() ? performance.now() - __t : 0)
  }
}

// Pengayaan simbol LSP tambahan (best-effort & singkat <= 300ms): TIDAK menggantikan graf statis.
async function fetchLspSymbolExtras(cwd: string): Promise<Map<string, string[]> | undefined> {
  try {
    const { getConfiguredExts, workspaceSymbols } = await import("../lsp/client.ts")
    if (getConfiguredExts().length === 0) return undefined
    const symbols = await workspaceSymbols("", 300, cwd)
    if (!symbols.length) return undefined
    const KIND = LSP_SYMBOL_KINDS
    const byFile = new Map<string, string[]>()
    for (const s of symbols.slice(0, 200)) {
      let file: string
      try {
        file = relative(cwd, fileURLToPath(s.location.uri)).replace(/\\/g, "/")
      } catch {
        continue
      }
      const kind = KIND[(s.kind ?? 1) - 1] ?? "?"
      const label = `${kind} ${s.name}${s.containerName ? ` (${s.containerName})` : ""}`
      const list = byFile.get(file) ?? []
      if (list.length < 8 && !list.includes(label)) list.push(label)
      byFile.set(file, list)
    }
    return byFile.size > 0 ? byFile : undefined
  } catch {
    return undefined
  }
}

const REPOMAP_MEMO_MAX = 6

/** LRU terbatas untuk memo repomap; eviction hanya membuang cache turunan. */
function rememberMemo<K, V>(map: Map<K, V>, key: K, value: V, max = REPOMAP_MEMO_MAX): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

const repomapMemo = new Map<string, { map: string; at: number; stamp: string; files: string[] }>()
// Dua menit menutup cliff remount 30 dtk saat bolak-balik proyek. quickStamp
// tetap membatalkan memo saat berkas sampel atau .git/index berubah, jadi ini
// bukan cache buta; berkas non-sampel tetap menunggu TTL.
const REPOMAP_MEMO_TTL_MS = 120_000
const depGraphMemo = new Map<
  string,
  {
    graph: DependencyGraph
    contentsByPath: Map<string, string>
    /** Simbol per-path dari cache ekstraksi (audit Q1); bila ada, format tidak
     * perlu konten berkas (contentsByPath boleh kosong). */
    symbolsByPath?: Map<string, string[]>
    stamp: string
    files: string[]
    at: number
  }
>()

// ── Cache ekstraksi per-file di disk (audit Q1 2026-12-10) ───────────────────
//
// KENAPA: rebuild graph didominasi Bun.Transpiler.scan (~1,2 dtk/1000 file;
// terukur — IO baca hanya ~216 ms). Ekstraksi ref per-file adalah fungsi murni
// (path, konten) → cache per (path, mtimeMs, size) membuat rebuild delta hanya
// memproses berkas yang berubah. kind edge hanya dipakai ranking — baris rusak
// tidak pernah crash (validasi load + fallback full-path di pemanggil).
interface ExtractCacheEntry {
  p: string
  m: number
  s: number
  sp: [string, string][]
  ex: string[]
  sy: string[]
}
const EXTRACT_SYMBOLS_CAP = 8

function extractCachePath(cwd: string): string {
  const key = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 32)
  return join(homeDir(), ".minicode", `repomap-extract-${key}.json`)
}

function loadExtractCache(cwd: string): Map<string, ExtractCacheEntry> {
  const out = new Map<string, ExtractCacheEntry>()
  try {
    const raw = readFileSync(extractCachePath(cwd), "utf8")
    for (const line of raw.split("\n")) {
      if (!line) continue
      try {
        const e = JSON.parse(line) as Partial<ExtractCacheEntry>
        if (
          typeof e?.p === "string" &&
          typeof e.m === "number" &&
          typeof e.s === "number" &&
          Array.isArray(e.sp) &&
          Array.isArray(e.ex) &&
          Array.isArray(e.sy)
        ) {
          out.set(e.p, e as ExtractCacheEntry)
        }
      } catch {}
    }
  } catch {}
  return out
}

function saveExtractCache(
  cwd: string,
  cache: Map<string, ExtractCacheEntry>,
  currentFiles: ReadonlySet<string>,
): void {
  try {
    mkdirSync(join(homeDir(), ".minicode"), { recursive: true })
    const lines: string[] = []
    for (const [p, e] of cache) {
      if (!currentFiles.has(p)) continue // berkas yang hilang tidak menempel selamanya
      lines.push(JSON.stringify(e))
    }
    writeFileSync(extractCachePath(cwd), `${lines.join("\n")}\n`, "utf8")
    const now = Date.now()
    if (now - lastRepomapPruneAt >= REPOMAP_PRUNE_INTERVAL_MS) {
      lastRepomapPruneAt = now
      pruneRepomapCache()
    }
  } catch {}
}

/** Stat semua berkas + pakai cache ekstraksi untuk yang tak berubah; hanya
 * miss yang dibaca + diekstraksi (Transpiler.scan). Best-effort penuh. */
async function readSourceExtractions(
  cwd: string,
  files: string[],
): Promise<{ items: ExtractedFileRefs[]; symbols: Map<string, string[]> }> {
  const cache = loadExtractCache(cwd)
  const items: ExtractedFileRefs[] = []
  const symbols = new Map<string, string[]>()
  const stats = new Map<string, { m: number; s: number }>()
  const missFiles: string[] = []
  for (const f of files) {
    try {
      const st = statSync(join(cwd, f))
      stats.set(f, { m: st.mtimeMs, s: st.size })
      const hit = cache.get(f)
      if (hit && hit.m === st.mtimeMs && hit.s === st.size) {
        items.push({ path: f, specs: hit.sp as ExtractedFileRefs["specs"], exports: hit.ex })
        symbols.set(f, hit.sy)
        continue
      }
    } catch {
      // stat gagal: biarkan miss (readSourceContents membuang yang tak terbaca).
    }
    missFiles.push(f)
  }
  if (missFiles.length > 0) {
    const contents = await readSourceContents(missFiles, cwd)
    for (const c of contents) {
      const refs = extractRefsForFile(c.path, c.content)
      const syms = extractSymbols(c.content, detectLang(c.path)).slice(0, EXTRACT_SYMBOLS_CAP)
      items.push({ path: c.path, specs: refs.specs, exports: refs.exports })
      symbols.set(c.path, syms)
      const st = stats.get(c.path)
      if (st) {
        cache.set(c.path, {
          p: c.path,
          m: st.m,
          s: st.s,
          sp: refs.specs,
          ex: refs.exports,
          sy: syms,
        })
      }
    }
    saveExtractCache(cwd, cache, new Set(files))
  }
  return { items, symbols }
}
// Memo string map-kompak yang TETERBUSKI validasi cache disk (audit performa
// 2026-12-10 P4): sebelum memo ini, panggilan berulang dalam proses yang sama
// mengulang `git ls-files` (~86 ms/1000 file) + baca disk setiap kali — jalur
// hit cache disk tidak pernah mengisi depGraphMemo. Dengan memo ini panggilan
// berulang hanya membayar quickStamp (stat, ~10 ms) dengan jaminan invalidasi
// yang sama dengan memo graph di atas.
const compactMapMemo = new Map<
  string,
  { map: string; files: string[]; stamp: string; at: number }
>()

/** Hapus cache memo per cwd (dipakai setelah move_file / delete_file). */
export function invalidateRepoGraphCache(cwd?: string): void {
  if (!cwd) {
    repomapMemo.clear()
    depGraphMemo.clear()
    compactMapMemo.clear()
    return
  }
  const key = resolve(cwd)
  repomapMemo.delete(key)
  depGraphMemo.delete(key)
  compactMapMemo.delete(key)
}

/**
 * Sidik "murah" terstratifikasi: mengecek cwd, `.git/index`, dan hingga 24 berkas
 * yang diambil merata lintas daftar file (bukan hanya 16 file alfabetis pertama),
 * sehingga edit pada `src/` atau `cli/` tetap membatalkan cache instan (< 20 ms saat bersih).
 */
function quickStamp(cwd: string, files: string[]): string {
  const parts: string[] = []
  try {
    const rootSt = statSync(cwd)
    parts.push(`${rootSt.mtimeMs}:${files.length}`)
  } catch {
    return ""
  }
  try {
    const gitIdx = statSync(resolve(cwd, ".git", "index"))
    parts.push(`g:${gitIdx.mtimeMs}:${gitIdx.size}`)
  } catch {}
  const sampleCount = Math.min(24, files.length)
  for (let i = 0; i < sampleCount; i++) {
    const idx = sampleCount === files.length ? i : Math.floor((i * files.length) / sampleCount)
    const f = files[idx]!
    try {
      const st = statSync(resolve(cwd, f))
      parts.push(`${idx}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`)
    } catch {
      parts.push(`${idx}:-`)
    }
  }
  return parts.join("|")
}

export async function loadDependencyGraph(
  cwd: string = process.cwd(),
  // `files` = hasil discovery yang SUDAH dipegang pemanggil (mis. jalur dingin
  // loadCompactRepoMap yang mengambilnya untuk signature cache). Meneruskannya
  // menghindari `git ls-files` kedua dalam satu cold build — audit performa
  // 2026-12-10 menemukan duplikasi ~50-200 ms per proses di repo besar.
  opts: { files?: readonly string[] } = {},
): Promise<{
  graph: DependencyGraph
  contentsByPath: Map<string, string>
  symbolsByPath?: Map<string, string[]>
}> {
  const memoKey = resolve(cwd)
  const remembered = depGraphMemo.get(memoKey)
  const rememberedStamp = remembered ? quickStamp(cwd, remembered.files) : ""
  if (
    remembered &&
    Date.now() - remembered.at < REPOMAP_MEMO_TTL_MS &&
    rememberedStamp &&
    remembered.stamp === rememberedStamp
  ) {
    return { graph: remembered.graph, contentsByPath: remembered.contentsByPath }
  }
  const files =
    opts.files && opts.files.length > 0
      ? [...opts.files]
      : await listSourceFiles(cwd, MAX_DISCOVERY_FILES)
  // Q1: cache ekstraksi per-file di disk — rebuild hanya memproses berkas
  // berubah. Best-effort: kegagalan apa pun jatuh ke jalur penuh di bawah.
  if (files.length > 0 && shouldPersistDiskCache(cwd)) {
    try {
      const extracted = await readSourceExtractions(cwd, files)
      const graph = buildDependencyGraphFromExtracted(cwd, extracted.items)
      const stamp = quickStamp(cwd, files)
      rememberMemo(depGraphMemo, memoKey, {
        graph,
        contentsByPath: new Map(),
        symbolsByPath: extracted.symbols,
        stamp,
        files,
        at: Date.now(),
      })
      return { graph, contentsByPath: new Map(), symbolsByPath: extracted.symbols }
    } catch {
      // Fall through ke jalur penuh tanpa cache.
    }
  }
  const contents = files.length > 0 ? await readSourceContents(files, cwd) : []
  const graph = buildDependencyGraphFromContents(cwd, contents)
  const contentsByPath = new Map(contents.map((c) => [c.path, c.content]))
  const stamp = quickStamp(cwd, files)
  rememberMemo(depGraphMemo, memoKey, { graph, contentsByPath, stamp, files, at: Date.now() })
  return { graph, contentsByPath }
}

/** Format ringkasan arsitektur kompak berbasis kluster + hub untuk system prompt. */
export async function loadCompactRepoMap(
  cwd: string = process.cwd(),
  maxChars: number = MAX_REPOMAP_CHARS,
): Promise<string> {
  if (maxChars <= 80) return ""
  const memoKey = resolve(cwd)
  // Jalur hangat in-process: graph masih valid, format langsung.
  const remembered = depGraphMemo.get(memoKey)
  const rememberedStamp = remembered ? quickStamp(cwd, remembered.files) : ""
  if (
    remembered &&
    Date.now() - remembered.at < REPOMAP_MEMO_TTL_MS &&
    rememberedStamp &&
    remembered.stamp === rememberedStamp
  ) {
    return formatCompactGraphForPrompt(
      remembered.graph,
      extractSymbols,
      remembered.contentsByPath,
      maxChars,
      remembered.symbolsByPath
        ? (p: string) => remembered.symbolsByPath!.get(p) ?? null
        : undefined,
    )
  }

  // Memo map-kompak in-process (lihat deklarasi compactMapMemo): panggilan
  // berulang tanpa mengulang ls-files + baca disk.
  const rememberedCompact = compactMapMemo.get(memoKey)
  const rememberedCompactStamp = rememberedCompact ? quickStamp(cwd, rememberedCompact.files) : ""
  if (
    rememberedCompact &&
    Date.now() - rememberedCompact.at < REPOMAP_MEMO_TTL_MS &&
    rememberedCompactStamp &&
    rememberedCompactStamp === rememberedCompact.stamp
  ) {
    return clampCompactMap(rememberedCompact.map, maxChars)
  }

  // Jalur dingin: validasi cache disk dengan stat semua berkas. Ini melewati
  // build graph (≈660 ms) dan baca isi (≈127 ms); sisanya git ls-files + stat.
  const persistDisk = shouldPersistDiskCache(cwd)
  let files: string[] | null = null
  let sig = ""
  if (persistDisk) {
    const __valT = perfEnabled() ? performance.now() : 0
    files = await listSourceFiles(cwd, MAX_DISCOVERY_FILES)
    if (files.length > 0) {
      sig = compactFileSignature(cwd, files)
      try {
        const cached = JSON.parse(readFileSync(compactCachePath(cwd), "utf8")) as {
          sig?: string
          map?: string
          at?: number
        }
        if (
          cached.sig === sig &&
          typeof cached.map === "string" &&
          typeof cached.at === "number" &&
          Date.now() - cached.at < REPOMAP_COMPACT_CACHE_TTL_MS
        ) {
          // Hit = validasi murah membayar penuh (tanpa build graph/baca isi).
          perfCount(
            "repomap.cache-validate",
            perfEnabled() ? performance.now() - __valT : 0,
            files.length,
          )
          rememberMemo(compactMapMemo, memoKey, {
            map: cached.map,
            files: [...files],
            stamp: quickStamp(cwd, files),
            at: Date.now(),
          })
          return clampCompactMap(cached.map, maxChars)
        }
      } catch {}
    }
    // Miss/rusak: catat biaya validasi yang terbuang (nama beda agar hit/miss
    // tidak tercampur saat audit; lastN = jumlah file yang distat).
    perfCount(
      "repomap.cache-validate-miss",
      perfEnabled() ? performance.now() - __valT : 0,
      files?.length ?? 0,
    )
  }

  // Teruskan hasil discovery di atas: satu `git ls-files` per cold build.
  const { graph, contentsByPath, symbolsByPath } = await loadDependencyGraph(
    cwd,
    files ? { files } : {},
  )
  const map = formatCompactGraphForPrompt(
    graph,
    extractSymbols,
    contentsByPath,
    maxChars,
    symbolsByPath ? (p: string) => symbolsByPath.get(p) ?? null : undefined,
  )
  if (files && files.length > 0) {
    rememberMemo(compactMapMemo, memoKey, {
      map,
      files: [...files],
      stamp: quickStamp(cwd, files),
      at: Date.now(),
    })
  }
  if (persistDisk && files && files.length > 0) {
    try {
      const cacheDir = join(homeDir(), ".minicode")
      mkdirSync(cacheDir, { recursive: true })
      // Simpan versi cap penuh agar panggilan berikutnya dengan cap lebih kecil
      // cukup dipotong, bukan membangun ulang graph.
      const cacheMap =
        maxChars >= MAX_REPOMAP_CHARS
          ? map
          : formatCompactGraphForPrompt(
              graph,
              extractSymbols,
              contentsByPath,
              MAX_REPOMAP_CHARS,
              symbolsByPath ? (p: string) => symbolsByPath.get(p) ?? null : undefined,
            )
      writeFileSync(compactCachePath(cwd), JSON.stringify({ sig, map: cacheMap, at: Date.now() }))
      const now = Date.now()
      if (now - lastRepomapPruneAt >= REPOMAP_PRUNE_INTERVAL_MS) {
        lastRepomapPruneAt = now
        pruneRepomapCache(cacheDir)
      }
    } catch {}
  }
  return map
}

/**
 * Cek cepat importer yang menunjuk ke berkas target sebelum move/delete (best-effort &
 * non-blocking <= 150 ms bila belum ter-cache) agar tool mutasi berkas memberi
 * peringatan impor patah.
 */
export async function lookupDependentImporters(
  cwd: string,
  absTarget: string,
  budgetMs = 150,
): Promise<string[]> {
  try {
    const memoKey = resolve(cwd)
    const targetRel = normalizeRepoPath(relative(memoKey, absTarget))
    if (!targetRel || targetRel.startsWith("..")) return []
    const remembered = depGraphMemo.get(memoKey)
    if (remembered) {
      // Jangan pakai memo tanpa cek stamp: importer yang baru ditambah setelah
      // memo dibuat bisa terlewat dari peringatan move/delete.
      const rememberedStamp = quickStamp(cwd, remembered.files)
      if (
        Date.now() - remembered.at < REPOMAP_MEMO_TTL_MS &&
        rememberedStamp &&
        remembered.stamp === rememberedStamp
      ) {
        return (remembered.graph.nodes.get(targetRel)?.importedBy ?? []).map((e) => e.from)
      }
    }
    const loaded = await Promise.race([
      loadDependencyGraph(cwd),
      new Promise<null>((r) => setTimeout(() => r(null), budgetMs)),
    ])
    if (!loaded) return []
    return (loaded.graph.nodes.get(targetRel)?.importedBy ?? []).map((e) => e.from)
  } catch {
    return []
  }
}

export async function loadRepoMap(cwd: string = process.cwd()): Promise<string> {
  const __t = perfEnabled() ? performance.now() : 0
  try {
    const memoKey = resolve(cwd)
    // Env MINICODE_REPOMAP=regex → skip LSP (paksa regex, lebih cepat)
    const forceRegex = process.env.MINICODE_REPOMAP === "regex"
    const remembered = repomapMemo.get(memoKey)
    const stamp = quickStamp(cwd, remembered?.files ?? [])
    if (
      remembered &&
      Date.now() - remembered.at < REPOMAP_MEMO_TTL_MS &&
      stamp &&
      remembered.stamp === stamp
    )
      return remembered.map
    const files = await listSourceFiles(cwd, MAX_DISCOVERY_FILES)
    if (files.length === 0) return ""
    const freshStamp = quickStamp(cwd, files)
    const contents = await readSourceContents(files, cwd)
    const sig = signatureFromContents(contents)
    const persistDisk = shouldPersistDiskCache(cwd)
    const cp = persistDisk ? cachePath(cwd) : ""
    if (persistDisk) {
      try {
        const cached = JSON.parse(readFileSync(cp, "utf8")) as {
          sig?: string
          map?: string
          lsp?: boolean
        }
        if (cached.sig === sig && typeof cached.map === "string") {
          rememberMemo(repomapMemo, memoKey, {
            map: cached.map,
            at: Date.now(),
            stamp: freshStamp || stamp,
            files,
          })
          return cached.map
        }
      } catch {}
    }
    const graph = buildDependencyGraphFromContents(cwd, contents)
    rememberMemo(depGraphMemo, memoKey, {
      graph,
      contentsByPath: new Map(contents.map((c) => [c.path, c.content])),
      stamp: freshStamp || stamp,
      files,
      at: Date.now(),
    })
    const lspExtras = !forceRegex ? await fetchLspSymbolExtras(cwd) : undefined
    const map = buildRepoMapFromGraph(graph, contents, MAX_FILES, lspExtras)
    if (persistDisk) {
      try {
        const cacheDir = join(homeDir(), ".minicode")
        mkdirSync(cacheDir, { recursive: true })
        writeFileSync(cp, JSON.stringify({ sig, map, lsp: Boolean(lspExtras) }))
        const now = Date.now()
        if (now - lastRepomapPruneAt >= REPOMAP_PRUNE_INTERVAL_MS) {
          lastRepomapPruneAt = now
          pruneRepomapCache(cacheDir)
        }
      } catch {}
    }
    rememberMemo(repomapMemo, memoKey, { map, at: Date.now(), stamp: freshStamp || stamp, files })
    return map
  } finally {
    perfCount("repomap.load", perfEnabled() ? performance.now() - __t : 0)
  }
}
