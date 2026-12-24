// Daftar berkas workspace untuk mention `@file` & metadata Desktop.
//
// Dipindah dari `cli/commands/daemon-interactive.ts` supaya jalur peek Desktop
// (yang tidak boleh impost `cli/`) bisa memakai implementasi yang SAMA — dua
// salinan akan menyimpang diam-diam saat aturan ignore berubah.
import { execFile } from "node:child_process"
import { type Dirent, readdirSync } from "node:fs"
import { join as joinPath } from "node:path"
import { promisify } from "node:util"
import { GIT_SAFE_BASE, sanitizeGitInternalEnv } from "../lib/git-hardening.ts"
import { resolveTrustedExecutable } from "../lib/trusted-exec.ts"

const execFileAsync = promisify(execFile)

const workspaceFilesCache = new Map<string, { at: number; files: string[] }>()
const WORKSPACE_FILES_CACHE_TTL_MS = 15_000
const WORKSPACE_FILES_CACHE_MAX = 64

function rememberWorkspaceFiles(key: string, files: string[]): void {
  workspaceFilesCache.delete(key)
  workspaceFilesCache.set(key, { at: Date.now(), files })
  while (workspaceFilesCache.size > WORKSPACE_FILES_CACHE_MAX) {
    const oldest = workspaceFilesCache.keys().next()
    if (oldest.done) break
    workspaceFilesCache.delete(oldest.value)
  }
}

function workspaceFilesCacheKey(root: string, limit: number): string {
  return `${root}\u0000${limit}`
}

export async function listWorkspaceFiles(
  root: string,
  limit = 400,
  timeoutMs = 3_000,
): Promise<string[]> {
  const cacheKey = workspaceFilesCacheKey(root, limit)
  const cached = workspaceFilesCache.get(cacheKey)
  if (cached && Date.now() - cached.at < WORKSPACE_FILES_CACHE_TTL_MS) {
    return cached.files
  }
  try {
    // Sertakan berkas baru yang belum di-track git agar mention `@file` langsung melihat file baru.
    // Hardening sama dengan tool git: executable absolut (Windows cwd-hijack),
    // GIT_SAFE_BASE (hooks/fsmonitor/pager), env tersanitasi, dan `-z` agar
    // path dengan spasi/non-ASCII tidak di-quote/terpotong trim.
    const { stdout } = await execFileAsync(
      resolveTrustedExecutable("git"),
      [...GIT_SAFE_BASE, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        encoding: "utf8",
        env: sanitizeGitInternalEnv(process.env),
        windowsHide: true,
      },
    )
    const files = String(stdout)
      .split("\u0000")
      .filter((s) => s.length > 0)
      .slice(0, limit)
    rememberWorkspaceFiles(cacheKey, files)
    return files
  } catch {
    if (cached) return cached.files
    const out: string[] = []
    const walk = (dir: string, prefix: string, depth: number) => {
      if (out.length >= limit || depth > 3) return
      let entries: Dirent[]
      try {
        entries = readdirSync(dir, { encoding: "utf8", withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (out.length >= limit) break
        if (e.name === ".git" || e.name === "node_modules" || e.name === ".minicode") continue
        const rel = prefix ? `${prefix}/${e.name}` : e.name
        if (e.isDirectory()) walk(joinPath(dir, e.name), rel, depth + 1)
        else if (e.isFile()) out.push(rel)
      }
    }
    walk(root, "", 0)
    rememberWorkspaceFiles(cacheKey, out)
    return out
  }
}

/** Buang cache agar perubahan daftar berkas eksternal terlihat saat refresh. */
export function clearWorkspaceFilesCache(root?: string): void {
  if (!root) {
    workspaceFilesCache.clear()
    return
  }
  const prefix = `${root}\u0000`
  for (const key of workspaceFilesCache.keys()) {
    if (key === root || key.startsWith(prefix)) workspaceFilesCache.delete(key)
  }
}
