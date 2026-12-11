// Daftar berkas workspace untuk mention `@file` & metadata Desktop.
//
// Dipindah dari `cli/commands/daemon-interactive.ts` supaya jalur peek Desktop
// (yang tidak boleh impost `cli/`) bisa memakai implementasi yang SAMA — dua
// salinan akan menyimpang diam-diam saat aturan ignore berubah.
import { execFile } from "node:child_process"
import { type Dirent, readdirSync } from "node:fs"
import { join as joinPath } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

const workspaceFilesCache = new Map<string, { at: number; files: string[] }>()
const WORKSPACE_FILES_CACHE_TTL_MS = 15_000

export async function listWorkspaceFiles(
  root: string,
  limit = 400,
  timeoutMs = 3_000,
): Promise<string[]> {
  const cached = workspaceFilesCache.get(root)
  if (cached && Date.now() - cached.at < WORKSPACE_FILES_CACHE_TTL_MS) {
    return cached.files
  }
  try {
    // Sertakan berkas baru yang belum di-track git agar mention `@file` langsung melihat file baru.
    const { stdout } = await execFileAsync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
    )
    const files = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .slice(0, limit)
    workspaceFilesCache.set(root, { at: Date.now(), files })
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
    workspaceFilesCache.set(root, { at: Date.now(), files: out })
    return out
  }
}

/** Buang cache agar perubahan daftar berkas eksternal terlihat saat refresh. */
export function clearWorkspaceFilesCache(root?: string): void {
  if (root) workspaceFilesCache.delete(root)
  else workspaceFilesCache.clear()
}
