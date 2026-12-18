// Deteksi perintah verifikasi untuk proyek non-Node juga.
//
// KENAPA: `detectVerifyCommand` lama hanya membaca package.json{typecheck,test}
// dan tsconfig.json, jadi repo Python/Rust/Go/PHP tidak punya verify otomatis —
// padahal verify-lah yang membuat "selesai" bisa dibuktikan.
//
// Aturan aman:
// - hanya dipanggil saat repo dipercaya (`--allow-local-config`), karena
//   perintah ini dieksekusi via shell;
// - deteksi hanya dari keberadaan berkas marker (tanpa menjalankan apa pun);
// - urutan murah → mahal (typecheck/lint dulu, test kemudian);
// - maksimal `VERIFY_MAX_COMMANDS` entri.

import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { LIMITS } from "../constants.ts"

export interface VerifyCommandSpec {
  id: string
  run: string
  timeoutMs?: number
  /** Hint parser keluaran: bun|node|jest|pytest|go|cargo|tap|junit. */
  parser?: string
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function makefileHas(path: string, target: string): boolean {
  try {
    return new RegExp(`^${target}\\s*:`, "m").test(readFileSync(path, "utf8"))
  } catch {
    return false
  }
}

/** Normalisasi config: string tunggal lama, array string, atau array objek. */
export function normalizeVerifySpecs(input: unknown): VerifyCommandSpec[] {
  const out: VerifyCommandSpec[] = []
  const push = (spec: VerifyCommandSpec): void => {
    const run = String(spec.run ?? "").trim()
    if (!run) return
    const id = String(spec.id ?? "").trim() || `verify-${out.length + 1}`
    out.push({
      id,
      run,
      ...(typeof spec.timeoutMs === "number" && spec.timeoutMs > 0
        ? { timeoutMs: Math.floor(spec.timeoutMs) }
        : {}),
      ...(typeof spec.parser === "string" && spec.parser ? { parser: spec.parser } : {}),
    })
  }
  if (typeof input === "string") push({ id: "verify", run: input })
  else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") push({ id: `verify-${out.length + 1}`, run: item })
      else if (item && typeof item === "object") push(item as unknown as VerifyCommandSpec)
    }
  } else if (input && typeof input === "object") {
    // Bentuk nested aditif: { commands: [...], mode?: "fail-fast"|"always" }
    const commands = (input as { commands?: unknown }).commands
    return normalizeVerifySpecs(commands)
  }
  return out.slice(0, LIMITS.VERIFY_MAX_COMMANDS)
}

/** Mode rangkaian: berhenti di kegagalan pertama (default) atau jalankan semua. */
export function normalizeVerifyMode(input: unknown): "fail-fast" | "always" | undefined {
  const v = typeof input === "string" ? input.trim().toLowerCase() : ""
  return v === "always" || v === "fail-fast" ? (v as "always" | "fail-fast") : undefined
}

export function detectVerifyCommands(cwd?: string): VerifyCommandSpec[] {
  const root = resolve(cwd ?? ".")
  const specs: VerifyCommandSpec[] = []
  const add = (spec: VerifyCommandSpec): void => {
    if (specs.length >= LIMITS.VERIFY_MAX_COMMANDS) return
    if (specs.some((s) => s.run === spec.run)) return
    specs.push(spec)
  }

  // ── Node/TS ───────────────────────────────────────────────────────────────
  const pkg = existsSync(resolve(root, "package.json"))
    ? readJson(resolve(root, "package.json"))
    : null
  const scripts = (pkg?.scripts ?? {}) as Record<string, unknown>
  for (const [id, parser] of [
    ["typecheck", "bun"],
    ["lint", "bun"],
    ["test", "bun"],
  ] as const) {
    if (typeof scripts[id] === "string" && scripts[id]) add({ id, run: `bun run ${id}`, parser })
  }
  if (specs.length === 0 && existsSync(resolve(root, "tsconfig.json"))) {
    add({ id: "typecheck", run: "bun x tsc --noEmit" })
  }

  // ── Python ────────────────────────────────────────────────────────────────
  if (
    existsSync(resolve(root, "pyproject.toml")) ||
    existsSync(resolve(root, "pytest.ini")) ||
    existsSync(resolve(root, "setup.cfg")) ||
    existsSync(resolve(root, "tox.ini"))
  ) {
    add({ id: "pytest", run: "python -m pytest -q", parser: "pytest" })
  }

  // ── Rust / Go / PHP / Make ────────────────────────────────────────────────
  if (existsSync(resolve(root, "Cargo.toml")))
    add({ id: "cargo-test", run: "cargo test -q", parser: "cargo" })
  if (existsSync(resolve(root, "go.mod")))
    add({ id: "go-test", run: "go test ./...", parser: "go" })
  if (existsSync(resolve(root, "composer.json"))) {
    const composer = readJson(resolve(root, "composer.json"))
    const composerScripts = (composer?.scripts ?? {}) as Record<string, unknown>
    if (typeof composerScripts.test === "string" || composerScripts.test)
      add({ id: "composer-test", run: "composer test", parser: "junit" })
  }
  const makefile = resolve(root, "Makefile")
  if (existsSync(makefile)) {
    if (makefileHas(makefile, "check")) add({ id: "make-check", run: "make check" })
    else if (makefileHas(makefile, "test")) add({ id: "make-test", run: "make test" })
  }

  return specs
}
