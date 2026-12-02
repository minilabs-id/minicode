/**
 * [Audit 2026-12-02 / R1b] Coercion argumen tool di boundary, terinspirasi
 * pendekatan provider-agnostic OpenCode (kontrak runtime) dan Cline
 * (`coerce_tool_args`): alias field, decode JSON-string untuk properti
 * array/object, dan item nested yang dikirim sebagai string.
 *
 * Sengaja SANGAT sempit:
 * - hanya alias yang terdaftar per tool;
 * - hanya properti yang dideklarasikan schema;
 * - tidak mengubah tipe primitif yang ambigu dan tidak membuang properti asing.
 * Dengan begitu error asli (mis. properti tak dikenal) tidak tertutupi.
 */

interface SchemaLike {
  type?: string
  properties?: Record<string, SchemaLike>
  items?: SchemaLike
}

export interface CoerceToolArgsResult {
  args: unknown
  notes: string[]
}

/** Alias nama field per tool. `cmd` tetap kanonik untuk bash. */
const TOOL_ARG_ALIASES: Record<string, Record<string, string>> = {
  bash: { command: "cmd" },
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function decodeForSchema(
  value: unknown,
  schema: SchemaLike,
  notes: string[],
  path: string,
): unknown {
  if (typeof value === "string" && (schema.type === "array" || schema.type === "object")) {
    const text = value.trim()
    if (text) {
      try {
        const parsed = JSON.parse(text)
        const valid = schema.type === "array" ? Array.isArray(parsed) : isPlainObject(parsed)
        if (valid) {
          notes.push(`${path}:json`)
          return decodeForSchema(parsed, schema, notes, path)
        }
      } catch {}
    }
  }
  if (Array.isArray(value) && schema.type === "array" && schema.items) {
    return value.map((item, i) => decodeForSchema(item, schema.items!, notes, `${path}[${i}]`))
  }
  if (isPlainObject(value) && schema.type === "object" && schema.properties) {
    const out: Record<string, unknown> = { ...value }
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (key in out) out[key] = decodeForSchema(out[key], sub, notes, `${path}.${key}`)
    }
    return out
  }
  return value
}

/**
 * Normalisasi argumen model. `changed` true bila ada alias/JSON yang diubah;
 * pemanggil boleh memakai objek asli bila false untuk menghindari alokasi.
 */
export function coerceToolArgs(
  toolName: string,
  schema: SchemaLike | undefined,
  args: unknown,
): { args: unknown; notes: string[]; changed: boolean } {
  if (!isPlainObject(args)) return { args, notes: [], changed: false }
  let out: Record<string, unknown> = { ...args }
  const notes: string[] = []

  const aliases = TOOL_ARG_ALIASES[toolName]
  if (aliases) {
    for (const [alias, canonical] of Object.entries(aliases)) {
      if (!Object.hasOwn(out, alias)) continue
      const aliasValue = out[alias]
      if (typeof aliasValue !== "string") continue
      const current = out[canonical]
      const currentEmpty =
        current === undefined || (typeof current === "string" && current.trim() === "")
      if (currentEmpty) {
        out[canonical] = aliasValue
        notes.push(`${alias}->${canonical}`)
      }
      delete out[alias]
      notes.push(`${alias}:dropped`)
    }
  }

  if (schema?.properties) {
    let changed = notes.length > 0
    const decoded: Record<string, unknown> = { ...out }
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (!(key in decoded)) continue
      const before = notes.length
      decoded[key] = decodeForSchema(decoded[key], sub, notes, key)
      if (notes.length !== before) changed = true
    }
    out = decoded
    return { args: out, notes, changed }
  }

  return { args: out, notes, changed: notes.length > 0 }
}
