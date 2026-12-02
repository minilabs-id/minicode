import { coerceToolArgs } from "../policy/tool-args-coerce.ts"

/**
 * [Audit 2026-12-01] Normalisasi alias `command` → `cmd` untuk bash.
 * Dipertahankan sebagai entry point uji; implementasi kini memakai coercion
 * generik (R1b) agar aturan alias tidak terduplikasi.
 */
export function normalizeBashToolCallArgs(args: unknown): unknown {
  const result = coerceToolArgs("bash", undefined, args)
  return result.changed ? result.args : args
}
