import { extname, isAbsolute, relative, resolve as resolvePath } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Tool } from "#minicore"
import { LIMITS, LSP_SYMBOL_KINDS } from "../constants.ts"
import { sanitizeIncoming } from "../daemon/sanitize.ts"
import { safeReadFile } from "../lib/safe-open.ts"
import {
  findSymbolPosition,
  getConfiguredExts,
  lspCall,
  lspDiagnostics,
  workspaceSymbols,
} from "../lsp/client.ts"
import { isPathOutsideRoot, isRealPathOutsideRoot, isSensitive } from "../policy/jail.ts"
import { fenceUntrustedToolOutput, isAlreadyFenced, scrubSecrets } from "../policy/scrub.ts"
import { contextUnrestricted, requireToolCwd } from "./context.ts"
import {
  applyBatchText,
  applyPreparedBatches,
  applyWorkspaceEdit,
  collectWorkspaceEditMap,
  prepareWorkspaceEditBatches,
  type WorkspaceTextEdit,
} from "./lsp-edit.ts"

const SEVERITY = ["Error", "Warn", "Info", "Hint"]

/**
 * Pagar data tak-terpercaya untuk output LSP berupa TEKS BEBAS.
 *
 * Server LSP adalah proses eksternal (binary bisa berasal dari config repo
 * bila `--allow-local-config` aktif). `hover` mengembalikan markdown dan
 * `diagnostics` mengembalikan pesan server — keduanya bisa memuat instruksi
 * yang mencoba menimpa policy. Kontrak data tidak berubah; hanya ditandai
 * sebagai DATA tak-terpercaya, sama seperti `web_fetch`/`mcp_call`.
 */
function fenceLspOutput(tool: string, content: string): string {
  return isAlreadyFenced(content) ? content : fenceUntrustedToolOutput(tool, content)
}

/**
 * v7.33 (wire contract): satu kalimat posisi untuk definition/references/hover.
 * Verifikasi terhadap implementasi: argumen `line`/`character` = 0-based
 * (diteruskan apa adanya sebagai LSP `position`), sedangkan `formatPos()`
 * menambah +1 pada line dan character → keluaran 1-based. Jadi klaim ini jujur.
 */
const POSITION_NOTE =
  "Supply `symbol` for name lookup, or 0-based `line`/`character` for a precise position. Output positions are 1-based."

// Balapan request LSP melawan abort: server daemon tetap hidup (seperti MCP
// stdio), tetapi tool berhenti menunggu — late result tidak kembali sebagai
// success ke turn yang sudah dibatalkan.
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"))
  let onAbort: (() => void) | undefined
  return Promise.race([
    p,
    new Promise<never>((_, rej) => {
      onAbort = () => rej(signal.reason ?? new Error("aborted"))
      signal.addEventListener("abort", onAbort, { once: true })
    }),
  ]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  })
}

function toUri(abs: string): string {
  return pathToFileURL(abs).href
}

// v7.38 (wire contract): argumen `file` DISATUKAN menjadi `path` di semua tool
// LSP. Nama helper internal ikut diganti supaya tak ada call site yang masih
// mengira field wire-nya `file`. Pesan error sengaja mempertahankan substring
// "outside workspace" agar test jail lama tetap hijau.
async function readTarget(
  path: string,
  cwd: string,
  relaxed = false,
): Promise<{ abs: string; text: string }> {
  if (!relaxed && isPathOutsideRoot(path, cwd)) throw new Error(`path outside workspace: ${path}`)
  if (isSensitive(path)) throw new Error(`blocked sensitive file: ${path}`)
  const abs = isAbsolute(path) ? resolvePath(path) : resolvePath(cwd, path)
  if (!relaxed && isRealPathOutsideRoot(abs, cwd))
    throw new Error(`path outside workspace: ${path}`)
  // Baca via safeReadFile (O_NOFOLLOW + verifikasi ulang target saat open):
  // readFile biasa membuka hasil realpath LAMA sehingga swap symlink di
  // antara cek dan baca lolos + membaca target sensitif. relevan ganda di
  // jalur MCP yang permission handler-nya minim (tanpa pre-check jail).
  const text = await safeReadFile(abs, cwd, relaxed)
  return { abs, text }
}

function formatWorkspaceUri(uri: string, cwd?: string): string {
  const cleanUri = sanitizeIncoming(uri)
  if (!cwd || !uri.startsWith("file:")) return cleanUri
  try {
    const abs = fileURLToPath(uri)
    const rel = relative(resolvePath(cwd), abs)
    if (!rel) return "."
    if (!rel.startsWith("..") && !isAbsolute(rel)) {
      return sanitizeIncoming(rel.replace(/\\/g, "/"))
    }
  } catch {}
  return cleanUri
}

function formatPos(p: unknown, cwd?: string): string {
  const r = p as {
    range?: { start?: { line?: number; character?: number } }
    targetSelectionRange?: { start?: { line?: number; character?: number } }
    targetRange?: { start?: { line?: number; character?: number } }
    uri?: string
    targetUri?: string
  }
  const uri = formatWorkspaceUri(r.uri ?? r.targetUri ?? "?", cwd)
  const start = r.range?.start ?? r.targetSelectionRange?.start ?? r.targetRange?.start
  const line = start?.line != null ? `:${(start.line ?? 0) + 1}:${(start.character ?? 0) + 1}` : ""
  return `${uri}${line}`
}

interface PosArgs {
  path: string
  symbol?: string
  line?: number
  character?: number
}

async function resolvePosition(
  args: PosArgs,
  cwd: string,
  relaxed = false,
): Promise<{ abs: string; text: string; position: { line: number; character: number } } | string> {
  // Baca + cek jail/sensitive lebih dulu agar penolakan path terlarang tetap konsisten meski LSP belum terpasang.
  const { abs, text } = await readTarget(args.path, cwd, relaxed)
  const configured = getConfiguredExts()
  if (configured.length === 0)
    throw new Error("no LSP servers configured — add via minicode config lsp add")
  const ext = extname(abs).toLowerCase()
  if (!configured.includes(ext))
    throw new Error(`no LSP configured for '${ext}' — add via minicode config lsp add`)
  let position: { line: number; character: number } | null = null
  if (args.line != null) position = { line: args.line, character: args.character ?? 0 }
  else if (args.symbol) position = findSymbolPosition(text, args.symbol)
  if (!position) return `[lsp] symbol '${args.symbol}' not found in ${args.path}`
  return { abs, text, position }
}

export function formatHover(result: unknown): string {
  const c = (result as { contents?: unknown })?.contents
  const txt =
    typeof c === "object" && c !== null && "value" in (c as Record<string, unknown>)
      ? String((c as Record<string, unknown>).value)
      : typeof c === "string"
        ? c
        : JSON.stringify(c)
  // Temuan audit #02: slice diam-diam tampak utuh — tandai bila dipotong.
  return txt.length > 4_000
    ? `${txt.slice(0, 4_000)}\n… [truncated: hover too long]`
    : txt || "(empty hover)"
}

// Potong daftar lokasi dengan penanda (def/refs tak boleh tampak lengkap).
// Diekspor untuk test (perilaku cap adalah kontrak audit #02).
export function capLocations(lines: string[], limit: number): string {
  if (lines.length <= limit) return lines.join("\n")
  return `${lines.slice(0, limit).join("\n")}\n… [truncated: showing first ${limit} of ${lines.length}]`
}

function posTool(
  name: string,
  method: string,
  describe: string,
  extraParams: Record<string, unknown> = {},
  limit = 50,
): Tool {
  return {
    name,
    description: describe,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "file path in the workspace; unrestricted also accepts absolute paths and ../",
        },
        symbol: {
          type: "string",
          description: "symbol name in the file (alternative to line/character)",
        },
        line: { type: "number", description: "0-based line (optional)" },
        character: { type: "number", description: "0-based column (optional)" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args, ctx) {
      ctx.signal.throwIfAborted()
      const cwd = requireToolCwd(ctx)
      try {
        const resolved = await resolvePosition(args as PosArgs, cwd, contextUnrestricted(ctx))
        if (typeof resolved === "string") return resolved
        const { abs, text, position } = resolved
        const result = await raceAbort(
          lspCall(
            abs,
            text,
            method,
            {
              textDocument: { uri: toUri(abs) },
              position,
              ...extraParams,
            },
            cwd,
          ),
          ctx.signal,
        )
        if (!result || (Array.isArray(result) && result.length === 0)) return "(not found)"
        if (method === "textDocument/hover")
          return fenceLspOutput("lsp_hover", scrubSecrets(sanitizeIncoming(formatHover(result))))
        if (Array.isArray(result))
          return scrubSecrets(
            capLocations(
              result.map((item) => formatPos(item, cwd)),
              limit,
            ),
          )
        return scrubSecrets(formatPos(result, cwd))
      } catch (e) {
        // v7.32: kegagalan (abort/head-of-penjara) WAJIB jadi isError. Dulu
        // setiap catch dibungkus string `[lsp] …` sehingga kernel menandainya
        // sukses (isError=false) dan model mengira panggilan berhasil. Sentinel
        // "not found"/"(not found)" di atas sengaja tetap string sukses.
        ctx.signal.throwIfAborted()
        throw e
      }
    },
  }
}

export const lspDiagnosticsTool: Tool = {
  name: "lsp_diagnostics",
  // v7.33 (wire contract): tag family + hapus pengulangan "Params: file".
  description:
    "LSP: Diagnostics (errors/warnings) for one file from the language server. Requires a registered LSP server for the file extension.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "file path in the workspace; unrestricted also accepts absolute paths and ../",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async execute({ path }, ctx) {
    ctx.signal.throwIfAborted()
    const cwd = requireToolCwd(ctx)
    try {
      const { abs, text } = await readTarget(String(path), cwd, contextUnrestricted(ctx))
      const { items } = await raceAbort(lspDiagnostics(abs, text, undefined, cwd), ctx.signal)
      // v7.33 (wire contract): sentinel kosong dibubuhi langkah lanjutan.
      // CATATAN: test lama `audit-fix-tool-errors.test.ts` mem-pin teks persis
      // "(no diagnostics)" — pemilik test perlu mengupdate ke `toContain`.
      if (!items.length)
        return "(no diagnostics) — confirm an LSP server is configured for this extension; cross-check with project typechecker"
      const lines = items.map((d) => {
        const dd = d as {
          range?: { start?: { line?: number; character?: number } }
          severity?: number
          message?: string
          source?: string
        }
        const sev = SEVERITY[(dd.severity ?? 1) - 1] ?? "?"
        const pos = `${(dd.range?.start?.line ?? 0) + 1}:${(dd.range?.start?.character ?? 0) + 1}`
        const msg = sanitizeIncoming(String(dd.message ?? ""))
        const src = dd.source ? ` (${sanitizeIncoming(String(dd.source))})` : ""
        return `${pos} [${sev}] ${msg}${src}`
      })
      // M3: cap seperti def/refs — daftar diagnostik raksasa tak boleh
      // tampak utuh (kontrak cap #02). 50 sejajar batas definitions.
      return fenceLspOutput("lsp_diagnostics", scrubSecrets(capLocations(lines, 50)))
    } catch (e) {
      // v7.32: error wajib isError; jangan kembali sebagai string sukses.
      ctx.signal.throwIfAborted()
      throw e
    }
  },
}

export const lspDefinitionTool = posTool(
  "lsp_definition",
  "textDocument/definition",
  `LSP: Location of a symbol definition (file + line). ${POSITION_NOTE}`,
)

export const lspReferencesTool = posTool(
  "lsp_references",
  "textDocument/references",
  `LSP: All references to a symbol in the repo (file + line). ${POSITION_NOTE}`,
  { context: { includeDeclaration: true } },
  100,
)

export const lspHoverTool = posTool(
  "lsp_hover",
  "textDocument/hover",
  `LSP: Hover info and type signature for a symbol. ${POSITION_NOTE}`,
)

type RawLspSymbol = {
  name?: string
  detail?: string
  kind?: number
  range?: { start?: { line?: number } }
  selectionRange?: { start?: { line?: number } }
  location?: { range?: { start?: { line?: number } } }
  children?: RawLspSymbol[]
  containerName?: string
}

/** Dukungan ganda DocumentSymbol (hierarkis .range) dan SymbolInformation (.location.range). */
function formatDocumentSymbols(
  items: RawLspSymbol[],
  KIND: readonly string[],
  depth = 0,
): string[] {
  const out: string[] = []
  const indent = depth > 0 ? "  ".repeat(Math.min(depth, 4)) : ""
  for (const sym of items) {
    if (!sym || typeof sym !== "object") continue
    const kind = KIND[(sym.kind ?? 1) - 1] ?? "?"
    const rawLine =
      sym.selectionRange?.start?.line ?? sym.range?.start?.line ?? sym.location?.range?.start?.line
    const line = (rawLine ?? 0) + 1
    const name = sanitizeIncoming(String(sym.name ?? "?"))
    const extra = sym.detail
      ? ` — ${sanitizeIncoming(String(sym.detail))}`
      : sym.containerName
        ? ` (${sanitizeIncoming(String(sym.containerName))})`
        : ""
    out.push(`${line}: ${indent}[${kind}] ${name}${extra}`)
    if (Array.isArray(sym.children) && sym.children.length > 0) {
      out.push(...formatDocumentSymbols(sym.children, KIND, depth + 1))
    }
  }
  return out
}

export const lspSymbolsTool: Tool = {
  name: "lsp_symbols",
  // v7.33: nomor baris keluaran sudah di-+1 di bawah (1-based).
  description:
    "LSP: Document symbol outline (functions/classes/variables) for one file; output lines are 1-based.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "file path in the workspace; unrestricted also accepts absolute paths and ../",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async execute({ path }, ctx) {
    ctx.signal.throwIfAborted()
    const cwd = requireToolCwd(ctx)
    try {
      const { abs, text } = await readTarget(String(path), cwd, contextUnrestricted(ctx))
      const result = await raceAbort(
        lspCall(
          abs,
          text,
          "textDocument/documentSymbol",
          {
            textDocument: { uri: toUri(abs) },
          },
          cwd,
        ),
        ctx.signal,
      )
      // v7.33 (wire contract): sentinel kosong dibubuhi langkah lanjutan.
      if (!result || !Array.isArray(result) || result.length === 0)
        return "(no symbols) — confirm an LSP server is configured for this extension; cross-check with project typechecker"
      const lines = formatDocumentSymbols(result as RawLspSymbol[], LSP_SYMBOL_KINDS)
      // M3: outline simbol pun ikut cap (100, sejajar references) supaya
      // pemotongan selalu ditandai — bukan join penuh yang tampak lengkap.
      return scrubSecrets(capLocations(lines, 100))
    } catch (e) {
      // v7.32: error wajib isError; jangan kembali sebagai string sukses.
      ctx.signal.throwIfAborted()
      throw e
    }
  },
}

export const lspWorkspaceSymbolsTool: Tool = {
  name: "lsp_workspace_symbols",
  // v7.33 (wire contract): tag family LSP, isi dipadatkan.
  description:
    "LSP: Search symbols across the workspace (workspace/symbol); an empty query returns popular symbols. Requires a configured LSP server.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "symbol keyword, empty for all" } },
    required: [],
    additionalProperties: false,
  },
  async execute({ query }, ctx) {
    ctx.signal.throwIfAborted()
    const cwd = requireToolCwd(ctx)
    if (getConfiguredExts().length === 0)
      return "(no LSP servers configured — add via minicode config lsp add)"
    try {
      const symbols = await raceAbort(
        workspaceSymbols((query as string) ?? "", 5000, cwd),
        ctx.signal,
      )
      // v7.33 (wire contract): samakan petunjuk dengan lsp_symbols.
      if (!symbols.length)
        return "(no symbols) — confirm an LSP server is configured for this extension; cross-check with project typechecker"
      const KIND = LSP_SYMBOL_KINDS
      const rows = symbols.map((s) => {
        const kind = KIND[(s.kind ?? 1) - 1] ?? "?"
        const loc = formatWorkspaceUri(s.location.uri ?? "?", cwd)
        const name = sanitizeIncoming(s.name)
        const container = s.containerName ? ` (${sanitizeIncoming(s.containerName)})` : ""
        return `[${kind}] ${name}${container} — ${loc}`
      })
      return scrubSecrets(capLocations(rows, 50))
    } catch (e) {
      // v7.32: error wajib isError; jangan kembali sebagai string sukses.
      ctx.signal.throwIfAborted()
      throw e
    }
  },
}

/**
 * v7.38: `lsp_rename` = SATU-SATUNYA tool LSP yang menulis workspace.
 * Klien TIDAK pernah mengklaim kapabilitas rename secara statis: ia memanggil
 * `textDocument/rename`, lalu hanya menulis bila server benar-benar mengirim
 * WorkspaceEdit. Tanpa server / tanpa edit / operasi selain edit → isError
 * (fail-closed). Kontrak WORKSPACE_MUTATION + jail per-file dipakai (lihat
 * tool-contract.ts); `LSP_WIRE_TOOLS` menyembunyikannya saat tak ada server.
 */
export const lspRenameTool: Tool = {
  name: "lsp_rename",
  description:
    "LSP: WRITE — Rename a symbol across the workspace via textDocument/rename and apply the returned WorkspaceEdit. Requires a configured LSP server that supports rename; if the server returns no edit the call FAILS rather than faking success. Gated like git_commit.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "file path in the workspace; unrestricted also accepts absolute paths and ../",
      },
      symbol: {
        type: "string",
        description: "symbol name to rename (alternative to line/character)",
      },
      newName: { type: "string", description: "replacement symbol name" },
      line: { type: "number", description: "0-based line (optional)" },
      character: { type: "number", description: "0-based column (optional)" },
    },
    required: ["path", "newName"],
    additionalProperties: false,
  },
  async execute({ path, symbol, newName, line, character }, ctx) {
    ctx.signal.throwIfAborted()
    const cwd = requireToolCwd(ctx)
    const relaxed = contextUnrestricted(ctx)
    // H1 (v7.32): tanpa server terdaftar, lemparkan error — jangan pernah
    // mengembalikan string "renamed" yang dibaca model sebagai keberhasilan.
    if (getConfiguredExts().length === 0)
      throw new Error("lsp_rename: no LSP servers configured — add via minicode config lsp add")
    try {
      const target = String(path ?? "")
      const next = String(newName ?? "").trim()
      if (!next) throw new Error("lsp_rename: newName is required")
      if (next.length > LIMITS.LSP_RENAME_MAX_NAME_CHARS)
        throw new Error(
          `lsp_rename: newName terlalu panjang (max ${LIMITS.LSP_RENAME_MAX_NAME_CHARS})`,
        )
      if (/[\0\r\n]/.test(next))
        throw new Error("lsp_rename: newName mengandung karakter terlarang")

      const { abs, text } = await readTarget(target, cwd, relaxed)
      let position: { line: number; character: number } | null = null
      if (line != null) position = { line: Number(line), character: Number(character ?? 0) }
      else if (symbol) position = findSymbolPosition(text, String(symbol))
      if (!position)
        throw new Error(`lsp_rename: symbol '${String(symbol)}' not found in ${target}`)

      const result = await raceAbort(
        lspCall(
          abs,
          text,
          "textDocument/rename",
          { textDocument: { uri: toUri(abs) }, position, newName: next },
          cwd,
        ),
        ctx.signal,
      )
      // Server tak mengembalikan WorkspaceEdit = rename tak didukung untuk
      // simbol ini. Jangan mengarang kapabilitas atau mengembalikan sukses.
      if (!result || typeof result !== "object")
        throw new Error("lsp_rename: server returned no WorkspaceEdit (rename not supported)")
      const byUri = collectWorkspaceEditMap(result, "lsp_rename")
      if (byUri.size === 0)
        throw new Error("lsp_rename: empty WorkspaceEdit (rename not supported for this symbol)")

      const applied = await applyWorkspaceEdit(byUri, {
        cwd,
        relaxed,
        label: "lsp_rename",
        signal: ctx.signal,
      })
      return `renamed ${String(symbol ?? "symbol")} -> ${next} in ${applied.files} file(s), ${applied.edits} edit(s)`
    } catch (e) {
      // v7.32: error wajib isError; abort di tengah tak boleh jadi sukses.
      ctx.signal.throwIfAborted()
      throw e
    }
  },
}

/**
 * `lsp_format` — format satu berkas/range lewat server LSP.
 *
 * Default `apply:true` karena format satu berkas adalah operasi rutin dan murah
 * (setara `write_file`); `apply:false` memberi ringkasan dry-run tanpa menulis.
 * "Tidak ada perubahan" = SUKSES (berbeda dari rename, yang kosong berarti
 * kapabilitas tak didukung). Semua validasi target memakai jalur bersama
 * `lsp-edit.ts`, jadi jail/owned-state/limit identik dengan rename.
 */
export const lspFormatTool: Tool = {
  name: "lsp_format",
  description:
    "LSP: WRITE — Format a file (or a range) via textDocument/formatting and apply the returned edits. `apply:false` returns a dry-run summary instead of writing. No changes is a success; a missing server/capability fails instead of faking a format.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "file path in the workspace; unrestricted also accepts absolute paths and ../",
      },
      apply: {
        type: "boolean",
        description: "apply the edits (default true); false = dry-run summary",
      },
      startLine: { type: "number", description: "0-based start line for range formatting" },
      startCharacter: { type: "number", description: "0-based start column (default 0)" },
      endLine: { type: "number", description: "0-based end line for range formatting" },
      endCharacter: { type: "number", description: "0-based end column (default 0)" },
      tabSize: { type: "number", description: "tab size passed to the formatter (default 2)" },
      insertSpaces: { type: "boolean", description: "use spaces instead of tabs (default true)" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async execute(
    { path, apply, startLine, startCharacter, endLine, endCharacter, tabSize, insertSpaces },
    ctx,
  ) {
    ctx.signal.throwIfAborted()
    const cwd = requireToolCwd(ctx)
    const relaxed = contextUnrestricted(ctx)
    if (getConfiguredExts().length === 0)
      throw new Error("lsp_format: no LSP servers configured — add via minicode config lsp add")
    const target = String(path ?? "")
    const withRange = startLine != null && endLine != null
    const options = {
      tabSize: Number.isFinite(Number(tabSize)) ? Number(tabSize) : 2,
      insertSpaces: insertSpaces !== false,
    }
    const { abs, text } = await readTarget(target, cwd, relaxed)
    const params = withRange
      ? {
          textDocument: { uri: toUri(abs) },
          range: {
            start: { line: Number(startLine), character: Number(startCharacter ?? 0) },
            end: { line: Number(endLine), character: Number(endCharacter ?? 0) },
          },
          options,
        }
      : { textDocument: { uri: toUri(abs) }, options }
    const result = await raceAbort(
      lspCall(
        abs,
        text,
        withRange ? "textDocument/rangeFormatting" : "textDocument/formatting",
        params,
        cwd,
      ),
      ctx.signal,
    )
    const edits = Array.isArray(result) ? (result as WorkspaceTextEdit[]) : []
    if (edits.length === 0) return `lsp_format: no changes for ${target}`
    const byUri = new Map<string, WorkspaceTextEdit[]>([[toUri(abs), edits]])
    const batches = await prepareWorkspaceEditBatches(byUri, { cwd, relaxed, label: "lsp_format" })
    if (apply === false) {
      const batch = batches[0]!
      const after = applyBatchText(batch)
      return `lsp_format (dry-run) ${target}: ${batch.edits.length} edit(s), ${batch.text.length} -> ${after.length} chars`
    }
    const applied = await applyPreparedBatches(batches, { signal: ctx.signal, label: "lsp_format" })
    return `lsp_format: ${target} — ${applied.edits} edit(s) in ${applied.files} file(s)`
  },
}

interface CodeActionLike {
  title?: string
  kind?: string
  isPreferred?: boolean
  disabled?: { reason?: string }
  edit?: unknown
  command?: unknown
}

/**
 * `lsp_code_action` — daftar quickfix/refactor di satu range, lalu terapkan
 * SATU action berdasarkan `title` persis.
 *
 * Default dry-run: daftar action murah dan tidak mengubah apa pun. `apply:true`
 * di-gate seperti `git_commit` (satu action bisa menyentuh banyak berkas).
 * Action berbasis `command` (tanpa WorkspaceEdit) DITOLAK, bukan dieksekusi
 * buta: menjalankan command server sembarang di luar authority tool ini terlalu
 * luas.
 */
export const lspCodeActionTool: Tool = {
  name: "lsp_code_action",
  description:
    "LSP: WRITE — List code actions (quickfix/refactor) at a range and optionally apply ONE by exact `title`. Default is dry-run (`apply:false`). Gated like git_commit because one action may edit many files; command-only actions are rejected.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "file path in the workspace; unrestricted also accepts absolute paths and ../",
      },
      line: { type: "number", description: "0-based line of the range start" },
      character: { type: "number", description: "0-based column of the range start (default 0)" },
      endLine: { type: "number", description: "0-based end line (default: line)" },
      endCharacter: { type: "number", description: "0-based end column (default: character)" },
      kinds: {
        type: "array",
        items: { type: "string" },
        description: "restrict to these kinds, e.g. quickfix or source.organizeImports",
      },
      title: {
        type: "string",
        description: "exact action title to apply (required with apply:true)",
      },
      apply: {
        type: "boolean",
        description: "apply the chosen action (default false = list only)",
      },
    },
    required: ["path", "line"],
    additionalProperties: false,
  },
  async execute({ path, line, character, endLine, endCharacter, kinds, title, apply }, ctx) {
    ctx.signal.throwIfAborted()
    const cwd = requireToolCwd(ctx)
    const relaxed = contextUnrestricted(ctx)
    if (getConfiguredExts().length === 0)
      throw new Error(
        "lsp_code_action: no LSP servers configured — add via minicode config lsp add",
      )
    const target = String(path ?? "")
    const startLine = Number(line)
    if (!Number.isFinite(startLine) || startLine < 0)
      throw new Error("lsp_code_action: line harus >= 0")
    const startChar = Number.isFinite(Number(character)) ? Number(character ?? 0) : 0
    const finishLine = endLine != null ? Number(endLine) : startLine
    const finishChar = endCharacter != null ? Number(endCharacter) : startChar
    const { abs, text } = await readTarget(target, cwd, relaxed)
    const only = Array.isArray(kinds)
      ? kinds.map((k) => String(k).trim()).filter((k) => k.length > 0)
      : []
    const result = await raceAbort(
      lspCall(
        abs,
        text,
        "textDocument/codeAction",
        {
          textDocument: { uri: toUri(abs) },
          range: {
            start: { line: startLine, character: startChar },
            end: { line: finishLine, character: finishChar },
          },
          context: { diagnostics: [], ...(only.length > 0 ? { only } : {}) },
        },
        cwd,
      ),
      ctx.signal,
    )
    const actions = (Array.isArray(result) ? result : []).filter(
      (a): a is CodeActionLike => Boolean(a) && typeof a === "object",
    )
    if (apply !== true) {
      if (actions.length === 0)
        return `lsp_code_action: no actions available at ${target}:${startLine + 1}`
      const lines = actions.slice(0, 20).map((a, i) => {
        const kind = a.kind ? ` [${a.kind}]` : ""
        const preferred = a.isPreferred ? " (preferred)" : ""
        const edit = a.edit ? "" : " (no edit)"
        return `${i + 1}. ${a.title ?? "(untitled)"}${kind}${preferred}${edit}`
      })
      return fenceLspOutput(
        "lsp_code_action",
        `lsp_code_action: ${actions.length} action(s) at ${target}:${startLine + 1} (dry-run; pass title + apply:true to apply)\n${lines.join("\n")}`,
      )
    }
    const wanted = String(title ?? "").trim()
    if (!wanted) throw new Error("lsp_code_action: `title` wajib saat apply:true")
    const chosen = actions.find((a) => String(a.title ?? "") === wanted)
    if (!chosen) {
      const available = actions
        .map((a) => String(a.title ?? "(untitled)"))
        .slice(0, 10)
        .join(", ")
      throw new Error(`lsp_code_action: action '${wanted}' tidak ada. Tersedia: ${available}`)
    }
    if (!chosen.edit)
      throw new Error(
        "lsp_code_action: action tanpa WorkspaceEdit (command-only) tidak didukung — jalankan lewat tool lain bila perlu",
      )
    const byUri = collectWorkspaceEditMap(chosen.edit, "lsp_code_action")
    if (byUri.size === 0)
      throw new Error("lsp_code_action: WorkspaceEdit kosong — tidak ada yang diterapkan")
    const applied = await applyWorkspaceEdit(byUri, {
      cwd,
      relaxed,
      label: "lsp_code_action",
      signal: ctx.signal,
    })
    return `lsp_code_action: applied '${wanted}' in ${applied.files} file(s), ${applied.edits} edit(s)`
  },
}
