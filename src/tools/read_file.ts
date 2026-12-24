import type { FileHandle } from "node:fs/promises"
import type { Tool } from "#minicore"
import { LIMITS } from "../constants.ts"
import { scrubSecrets } from "../policy/scrub.ts"
import { openSafeToolReadHandle, sliceSafeChars } from "./context.ts"

// defense-in-depth: also jail inside tool (permission layer is primary)

/**
 * Format isi file sebagai `N: <line>` dengan paging.
 *
 * Sebelum ini tool hanya bisa membaca file utuh, jadi file di atas
 * READ_FILE_MAX_BYTES sama sekali tak terjangkau. Nomor baris juga penting:
 * tanpa itu model harus menghitung sendiri saat menyusun `edit`/`apply_patch`
 * dan sering salah rujuk.
 *
 * Diekspor untuk test.
 */
export function formatLines(
  raw: string,
  opts: { offset?: number; limit?: number } = {},
): { text: string; totalLines: number; from: number; to: number } {
  // File yang diakhiri newline tidak menghasilkan baris kosong tambahan.
  const all = raw.split("\n")
  if (all.length > 1 && all[all.length - 1] === "") all.pop()
  const totalLines = all.length

  const rawOffset = Number(opts.offset ?? 1)
  // 1-indexed; offset 0 diperlakukan sebagai 1 supaya model tak perlu menebak.
  const from = Number.isFinite(rawOffset) ? Math.max(1, Math.floor(rawOffset)) : 1
  const rawLimit = Number(opts.limit ?? LIMITS.READ_FILE_DEFAULT_LINE_LIMIT)
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(1, Math.floor(rawLimit)), LIMITS.READ_FILE_MAX_LINE_LIMIT)
    : LIMITS.READ_FILE_DEFAULT_LINE_LIMIT

  if (from > totalLines) {
    return {
      text: `(offset ${from} is past the end of the file — ${totalLines} lines total)`,
      totalLines,
      from,
      to: from,
    }
  }

  const to = Math.min(totalLines, from + limit - 1)
  const width = String(to).length
  const body = all
    .slice(from - 1, to)
    .map((line, i) => {
      const n = String(from + i).padStart(width, " ")
      const capped =
        line.length > LIMITS.READ_FILE_MAX_LINE_CHARS
          ? `${sliceSafeChars(line, LIMITS.READ_FILE_MAX_LINE_CHARS)}… [line truncated]`
          : line
      return `${n}: ${capped}`
    })
    .join("\n")

  const remaining = totalLines - to
  const footer =
    remaining > 0
      ? `\n… ${remaining} more lines (continue: offset=${to + 1})`
      : from > 1
        ? "\n(end of file)"
        : ""
  return { text: body + footer, totalLines, from, to }
}

async function formatHandleRange(
  handle: FileHandle,
  from: number,
  limit: number,
  signal: AbortSignal,
  fileLabel: string,
  stopAfterEnd = false,
): Promise<string> {
  const chunk = Buffer.alloc(64 * 1024)
  const decoder = new TextDecoder()
  const selected: string[] = []
  const end = from + limit - 1
  let line = ""
  let lineNumber = 1
  let totalLines = 0
  let position = 0
  let sawBytes = false
  let checkedBinary = false
  let endedWithNewline = false
  let hasMore = false

  const appendSegment = (segment: string): void => {
    if (!segment) return
    const keep = LIMITS.READ_FILE_MAX_LINE_CHARS + 1 - line.length
    if (keep > 0) line += segment.slice(0, keep)
  }
  const finishLine = (): void => {
    if (lineNumber >= from && lineNumber <= end) selected.push(line)
    totalLines++
    lineNumber++
    line = ""
  }
  const consume = (text: string): void => {
    if (!text) return
    let start = 0
    for (let i = 0; i < text.length; i++) {
      // Pada file raksasa, berhenti begitu ada data setelah baris `end` agar
      // pembacaan halaman kecil tidak memindai seluruh sisa file sampai EOF.
      if (stopAfterEnd && lineNumber > end) {
        hasMore = true
        return
      }
      if (text[i] !== "\n") continue
      appendSegment(text.slice(start, i))
      finishLine()
      endedWithNewline = true
      start = i + 1
    }
    if (start < text.length) {
      if (stopAfterEnd && lineNumber > end) {
        hasMore = true
        return
      }
      appendSegment(text.slice(start))
      endedWithNewline = false
    }
  }

  while (!hasMore) {
    signal.throwIfAborted()
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
    if (bytesRead === 0) break
    sawBytes = true
    if (!checkedBinary) {
      checkedBinary = true
      if (chunk.subarray(0, Math.min(bytesRead, 8192)).includes(0)) {
        throw new Error(`cannot read binary file (NUL byte detected): ${fileLabel}`)
      }
    }
    position += bytesRead
    consume(decoder.decode(chunk.subarray(0, bytesRead), { stream: true }))
  }
  if (!hasMore) {
    consume(decoder.decode())
    // String.split treats an empty file as one empty line and does not add a
    // phantom line after a final newline; keep the same paging contract.
    if (!endedWithNewline || !sawBytes) finishLine()
  }
  totalLines = Math.max(1, totalLines)

  if (from > totalLines)
    return `(offset ${from} is past the end of the file — ${totalLines} lines total)`

  const to = Math.min(totalLines, end)
  const width = String(to).length
  const body = selected
    .map((raw, index) => {
      const capped =
        raw.length > LIMITS.READ_FILE_MAX_LINE_CHARS
          ? `${sliceSafeChars(raw, LIMITS.READ_FILE_MAX_LINE_CHARS)}… [line truncated]`
          : raw
      return `${String(from + index).padStart(width, " ")}: ${capped}`
    })
    .join("\n")
  const remaining = totalLines - to
  const footer = hasMore
    ? `\n… more lines (continue: offset=${to + 1})`
    : remaining > 0
      ? `\n… ${remaining} more lines (continue: offset=${to + 1})`
      : from > 1
        ? "\n(end of file)"
        : ""
  return body + footer
}

export const readFileTool: Tool = {
  name: "read_file",
  // v7.33 (wire contract): tag FILE SEARCH supaya model mengelompokkannya
  // dengan glob/grep tanpa membaca seluruh teks deskripsi.
  description:
    "FILE SEARCH: Read a text file with line numbers (N: <line>) and a next-offset footer. Large files MUST be paged via offset/limit (max 2MB per file, 5000 lines/call, 2000 chars/line). Prefer this (with offset/limit) over bash cat/sed/awk/head/tail. Normally workspace-only; unrestricted accepts absolute or ../ paths. Secrets and node_modules stay blocked.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "file path in the workspace; unrestricted also accepts absolute paths and ../",
      },
      offset: { type: "number", description: "starting line (1-indexed, default 1)" },
      limit: { type: "number", description: "number of lines (default 2000, max 5000)" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async execute({ path, offset, limit }, ctx) {
    ctx.signal.throwIfAborted()
    const p = path as string
    const { handle, st } = await openSafeToolReadHandle(p, ctx)
    let raw: string
    try {
      if (st.isDirectory()) throw new Error(`path is a directory, not a file: ${p}`)
      if (!st.isFile()) throw new Error(`refusing to read non-regular file: ${p}`)

      const paged = offset != null || limit != null
      // Hard cap absolut 50M bahkan untuk paged — cegah OOM 1GB via offset/limit
      const HARD_CAP = 50 * 1024 * 1024
      if (st.size > HARD_CAP)
        throw new Error(`file too large: ${p} (${st.size} bytes > ${HARD_CAP}) — hard cap`)
      // File raksasa tetap bisa dibaca SELAMA pemanggil menyebut rentang baris.
      // Tanpa offset/limit kita menolak seperti sebelumnya agar tidak diam-diam
      // memotong konteks yang model kira utuh.
      if (st.size > LIMITS.READ_FILE_MAX_BYTES && !paged) {
        throw new Error(
          `file too large: ${p} (${st.size} bytes > ${LIMITS.READ_FILE_MAX_BYTES}) — read it in chunks with offset/limit`,
        )
      }
      if (paged) {
        const rawOffset = Number(offset ?? 1)
        const from = Number.isFinite(rawOffset) ? Math.max(1, Math.floor(rawOffset)) : 1
        const rawLimit = Number(limit ?? LIMITS.READ_FILE_DEFAULT_LINE_LIMIT)
        const pageLimit = Number.isFinite(rawLimit)
          ? Math.min(Math.max(1, Math.floor(rawLimit)), LIMITS.READ_FILE_MAX_LINE_LIMIT)
          : LIMITS.READ_FILE_DEFAULT_LINE_LIMIT
        return scrubSecrets(
          await formatHandleRange(
            handle,
            from,
            pageLimit,
            ctx.signal,
            p,
            st.size > LIMITS.READ_FILE_MAX_BYTES,
          ),
        )
      }
      const buf = await handle.readFile()
      if (buf.subarray(0, 8192).includes(0)) {
        throw new Error(`cannot read binary file (NUL byte detected): ${p}`)
      }
      raw = buf.toString("utf8")
    } finally {
      await handle.close().catch(() => {})
    }
    const { text } = formatLines(raw, {
      offset: offset as number | undefined,
      limit: limit as number | undefined,
    })
    return scrubSecrets(text)
  },
}
