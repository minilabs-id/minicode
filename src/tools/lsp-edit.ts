// Jalur bersama untuk SETIAP tool LSP yang menulis workspace (rename, format,
// code action).
//
// KENAPA dipisah: WorkspaceEdit berasal dari server LSP = input TAK TERPERCAYA.
// Validasi keamanannya tidak boleh punya dua implementasi yang bisa menyimpang:
//   - semua target divalidasi di FASE PERSIAPAN sebelum satu pun berkas ditulis;
//   - uri non-`file:` ditolak, owned-state ditolak, target harus lolos jail;
//   - ukuran newText dibatasi per edit dan per berkas;
//   - edit overlap ditolak;
//   - bila penulisan gagal di tengah, berkas yang sudah tertulis di-rollback
//     (best-effort) dan kegagalan rollback DILAPORKAN, bukan disembunyikan.

import { fileURLToPath } from "node:url"
import { LIMITS } from "../constants.ts"
import { atomicWriteText } from "../lib/atomic-write.ts"
import { assertSafeWriteTarget, resolveSafePath, safeReadFile } from "../lib/safe-open.ts"
import { isOwnedState, isOwnedStateReal } from "../policy/jail.ts"

export interface WorkspaceTextEdit {
  range?: {
    start?: { line?: number; character?: number }
    end?: { line?: number; character?: number }
  }
  newText?: string
}

export interface PreparedBatch {
  real: string
  text: string
  edits: { start: number; end: number; newText: string }[]
}

export interface ApplyResult {
  files: number
  edits: number
}

/** Batas `newText` per edit; total per berkas memakai pagu tulis normal. */
const MAX_EDIT_NEWTEXT = LIMITS.LSP_RENAME_MAX_NAME_CHARS * 4

/**
 * LSP position (line/character 0-based, UTF-16) → offset string JS.
 * `\r` dari CRLF ikut terhitung karena baris dipecah hanya pada `\n`.
 */
export function offsetForPosition(
  text: string,
  line: number,
  character: number,
  label: string,
): number {
  const lines = text.split("\n")
  if (line < 0 || line >= lines.length)
    throw new Error(`${label}: edit line ${line} di luar jangkauan`)
  if (character < 0 || character > lines[line]!.length)
    throw new Error(`${label}: edit character ${character} di luar jangkauan`)
  let off = 0
  for (let i = 0; i < line; i++) off += lines[i]!.length + 1
  return off + character
}

/**
 * Normalisasi `changes` + `documentChanges` menjadi satu peta uri → edits.
 * Operasi selain `edit` (create/rename/delete file) DITOLAK: itu di luar
 * authority tool ini dan akan menyisakan workspace setengah berubah.
 */
export function collectWorkspaceEditMap(
  workspaceEdit: unknown,
  label: string,
): Map<string, WorkspaceTextEdit[]> {
  const edit = (workspaceEdit ?? {}) as {
    changes?: Record<string, WorkspaceTextEdit[]>
    documentChanges?: {
      kind?: string
      textDocument?: { uri?: string }
      edits?: WorkspaceTextEdit[]
    }[]
  }
  const byUri = new Map<string, WorkspaceTextEdit[]>()
  if (edit.changes && typeof edit.changes === "object") {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      if (Array.isArray(edits)) byUri.set(uri, edits)
    }
  }
  for (const dc of Array.isArray(edit.documentChanges) ? edit.documentChanges : []) {
    if (dc?.kind !== undefined && dc.kind !== "edit")
      throw new Error(`${label}: unsupported WorkspaceEdit operation '${dc.kind}'`)
    const uri = dc?.textDocument?.uri
    if (uri && Array.isArray(dc.edits)) byUri.set(uri, [...(byUri.get(uri) ?? []), ...dc.edits])
  }
  return byUri
}

/** Validasi SEMUA target dulu; tidak menulis apa pun di fase ini. */
export async function prepareWorkspaceEditBatches(
  byUri: Map<string, WorkspaceTextEdit[]>,
  opts: { cwd: string; relaxed: boolean; label: string },
): Promise<PreparedBatch[]> {
  const batches: PreparedBatch[] = []
  let totalEdits = 0
  for (const [uri, edits] of byUri) {
    if (!uri.startsWith("file:")) throw new Error(`${opts.label}: unsupported URI '${uri}'`)
    const absTarget = fileURLToPath(uri)
    // WorkspaceEdit berasal dari server: setiap target WAJIB lolos jail logis
    // dan realpath sebelum boleh ditulis.
    const { real } = await resolveSafePath(absTarget, opts.cwd, opts.relaxed)
    if (!opts.relaxed && (isOwnedState(absTarget) || isOwnedStateReal(absTarget, opts.cwd)))
      throw new Error(`${opts.label}: blocked owned state: ${absTarget}`)
    await assertSafeWriteTarget(real, opts.cwd, opts.relaxed)
    const current = await safeReadFile(real, opts.cwd, opts.relaxed)

    const prepared: PreparedBatch["edits"] = []
    let fileNewTextTotal = 0
    for (const e of edits) {
      const s = e?.range?.start
      const en = e?.range?.end
      if (!s || !en) throw new Error(`${opts.label}: edit tanpa range ditolak`)
      const start = offsetForPosition(current, Number(s.line), Number(s.character), opts.label)
      const end = offsetForPosition(current, Number(en.line), Number(en.character), opts.label)
      if (end < start) throw new Error(`${opts.label}: range terbalik`)
      const newText = typeof e.newText === "string" ? e.newText : ""
      if (newText.length > MAX_EDIT_NEWTEXT)
        throw new Error(`${opts.label}: newText terlalu panjang (max ${MAX_EDIT_NEWTEXT}) per edit`)
      fileNewTextTotal += newText.length
      if (fileNewTextTotal > LIMITS.WRITE_FILE_MAX_CHARS)
        throw new Error(`${opts.label}: total newText per file terlalu besar`)
      prepared.push({ start, end, newText })
    }

    // Terapkan dari belakang supaya offset awal tak bergeser; tolak overlap.
    prepared.sort((a, b) => b.start - a.start || b.end - a.end)
    let lastStart = Number.POSITIVE_INFINITY
    for (const e of prepared) {
      if (e.end > lastStart) throw new Error(`${opts.label}: edit saling overlap — ditolak`)
      lastStart = e.start
    }
    totalEdits += prepared.length
    if (totalEdits > LIMITS.LSP_RENAME_MAX_EDITS)
      throw new Error(`${opts.label}: terlalu banyak edit (max ${LIMITS.LSP_RENAME_MAX_EDITS})`)
    batches.push({ real, text: current, edits: prepared })
  }
  return batches
}

/** Terapkan edit satu batch ke teks (murni; dipakai dry-run & apply). */
export function applyBatchText(batch: PreparedBatch): string {
  let out = batch.text
  for (const e of batch.edits) out = out.slice(0, e.start) + e.newText + out.slice(e.end)
  return out
}

/** Tulis semua batch; rollback berkas yang sudah tertulis bila ada yang gagal. */
export async function applyPreparedBatches(
  batches: readonly PreparedBatch[],
  opts: { signal?: AbortSignal; label: string },
): Promise<ApplyResult> {
  const written: { real: string; text: string }[] = []
  let edits = 0
  try {
    for (const b of batches) {
      opts.signal?.throwIfAborted()
      const out = applyBatchText(b)
      if (out.length > LIMITS.WRITE_FILE_MAX_CHARS)
        throw new Error(`${opts.label}: hasil edit terlalu besar`)
      await atomicWriteText(b.real, out)
      edits += b.edits.length
      written.push({ real: b.real, text: b.text })
    }
  } catch (e) {
    // Rollback best-effort, tapi kegagalannya HARUS terlihat: workspace
    // setengah-berubah tidak boleh dilaporkan seolah pulih sepenuhnya.
    const rollbackFailures: string[] = []
    for (const w of written) {
      try {
        await atomicWriteText(w.real, w.text)
      } catch (rollbackError) {
        rollbackFailures.push(
          `${w.real}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        )
      }
    }
    if (rollbackFailures.length > 0) {
      const detail = e instanceof Error ? e.message : String(e)
      throw new Error(
        `${detail}\n\n[rollback gagal] file berikut mungkin masih berisi perubahan parsial; pulihkan manual:\n${rollbackFailures.join("\n")}`,
      )
    }
    throw e
  }
  return { files: written.length, edits }
}

/** Satu langkah: validasi semua target, lalu tulis (dengan rollback). */
export async function applyWorkspaceEdit(
  byUri: Map<string, WorkspaceTextEdit[]>,
  opts: { cwd: string; relaxed: boolean; label: string; signal?: AbortSignal },
): Promise<ApplyResult> {
  const batches = await prepareWorkspaceEditBatches(byUri, opts)
  return applyPreparedBatches(batches, opts)
}
