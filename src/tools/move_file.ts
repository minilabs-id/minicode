import { lstat, mkdir, rename, stat } from "node:fs/promises"
import { dirname, extname } from "node:path"
import type { Tool } from "#minicore"
import { LIMITS } from "../constants.ts"
import { assertSafeWriteTarget, resolveSafePath, safeReadFile } from "../lib/safe-open.ts"
import { trashFile } from "../lib/trash.ts"
import { closeLspDocument, getConfiguredExts } from "../lsp/client.ts"
import { appendLspDiagnostics } from "../policy/verifier.ts"
import { invalidateRepoGraphCache, lookupDependentImporters } from "../repo/repomap.ts"
import { resolveToolPath } from "./context.ts"

export const moveFileTool: Tool = {
  name: "move_file",
  // v7.38 (wire contract): `from`/`to` DISATUKAN ke `path`/`destination` agar
  // satu konvensi path dengan seluruh tool lain. Perilaku persis identik —
  // hanya nama field wire yang berubah; pembaca argumen ikut diselaraskan.
  description:
    "FILE EDIT: Move/rename a file (atomic rename; auto-creates parent dirs). Normally workspace-only; unrestricted accepts absolute or ../ paths to any repo/folder.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "source file path in the workspace; unrestricted also accepts absolute paths and ../",
      },
      destination: {
        type: "string",
        description:
          "destination file path in the workspace; unrestricted also accepts absolute paths and ../",
      },
    },
    required: ["path", "destination"],
    additionalProperties: false,
  },
  async execute({ path, destination }, ctx) {
    ctx.signal.throwIfAborted()
    const source = resolveToolPath(path as string, ctx)
    const target = resolveToolPath(destination as string, ctx)
    if (source.root !== target.root || source.workspaceId !== target.workspaceId) {
      throw new Error("move_file source and destination must belong to the same granted workspace")
    }
    const { root, relaxed } = source
    const f = path as string
    const t = destination as string
    const absFrom = source.path
    const absTo = target.path
    // Verifikasi kedua ujung via pemilik tunggal (logis + target nyata).
    const { real: realFrom } = await resolveSafePath(absFrom, root, relaxed)
    const st = await stat(realFrom).catch(() => null)
    if (!st) throw new Error(`source not found: ${f}`)
    const { real: realTo } = await resolveSafePath(absTo, root, relaxed)
    await assertSafeWriteTarget(absTo, root, relaxed)
    await mkdir(dirname(absTo), { recursive: true, mode: 0o700 }).catch(() => {})

    // Deteksi rename case-only (mis. foo.ts → Foo.ts di Windows NTFS) atau
    // alias path ke berkas fisik yang sama sebelum trashFile, agar sumber
    // tidak dipindahkan ke .trash sebelum rename dijalankan.
    const fromLstat = await lstat(absFrom, { bigint: true }).catch(() => null)
    const destLstat = await lstat(absTo, { bigint: true }).catch(() => null)
    const sameInode =
      fromLstat !== null &&
      destLstat !== null &&
      fromLstat.ino !== 0n &&
      fromLstat.dev === destLstat.dev &&
      fromLstat.ino === destLstat.ino
    const sameWinCasePath =
      process.platform === "win32" &&
      absFrom.toLowerCase() === absTo.toLowerCase() &&
      !destLstat?.isSymbolicLink()
    const sameFileRename = sameInode || sameWinCasePath

    // S3 — dest yang sudah ada dibackup ke trash dulu (jangan timpa diam-diam).
    // Pakai lstat agar symlink tujuan di-trash sebagai entry link, bukan targetnya.
    let backup = ""
    if (destLstat && !sameFileRename) {
      if (destLstat.isDirectory()) throw new Error(`destination is a directory: ${t}`)
      const trashed = await trashFile(root, absTo)
      backup = ` (previous dest backed up to ${trashed})`
    }
    const staleImporters = st.isFile() ? await lookupDependentImporters(root, absFrom) : []
    await rename(absFrom, absTo)
    closeLspDocument(absFrom, root)
    invalidateRepoGraphCache(root)
    const depWarn =
      staleImporters.length > 0
        ? `\n[dep-graph] warning: ${staleImporters.length} file(s) still reference ${f}: ${staleImporters.slice(0, 5).join(", ")}${staleImporters.length > 5 ? ` (+${staleImporters.length - 5} more)` : ""}`
        : ""
    const base = `moved ${f} -> ${t}${backup}${depWarn}`
    if (!st.isFile() || st.size > LIMITS.READ_FILE_MAX_BYTES) return base
    const ext = extname(absTo).toLowerCase()
    if (!getConfiguredExts().includes(ext)) return base
    const text = await safeReadFile(absTo, root, relaxed).catch(() => null)
    if (text === null) return base
    return await appendLspDiagnostics(realTo, text, base, undefined, root)
  },
}
