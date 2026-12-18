import { existsSync, statSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { globalConfigPath, loadConfig } from "../../src/config.ts"
import { resolveTrustedExecutable } from "../../src/lib/trusted-exec.ts"
import { getMemoryStats } from "../../src/memory/vector.ts"
import { inspectBashCommand } from "../../src/policy/bash-guard.ts"
import { isPathOutsideRoot, isSensitive } from "../../src/policy/jail.ts"
import { loadPricingOverlay, pricingOverlayMeta } from "../../src/policy/pricing.ts"
import { scrubSecrets } from "../../src/policy/scrub.ts"
import { dockerAvailable } from "../../src/sandbox/docker.ts"
import { osSandboxAvailable, osSandboxTypeName } from "../../src/sandbox/os.ts"
import { c } from "../../src/ui/render/theme.ts"
import { allowLocalSubcommand, guardSubcommand } from "../args.ts"

const DOCTOR_HELP = `minicode doctor — diagnosis lingkungan lokal (tanpa jaringan)

  minicode doctor [--json] [--allow-local-config] [--cwd <dir>]`

const out = (msg: string): void => console.log(msg)
const err = (msg: string): void => console.error(msg)

interface DoctorReport {
  bun: string
  platform: string
  providers: number
  providerModels: number
  pricing: { models: number; ageH: number | null; stale: boolean }
  memoryRows: number
  sandboxOs: string
  sandboxDocker: boolean
  fallbackNote: string
  configGlobal: boolean
  configLocal: boolean
  configError?: string
  memoryError?: string
  hardening: { bashGuard: boolean; jail: boolean; scrub: boolean; perms: boolean }
  lsp?: { configured: number; available: number; exts: string[] }
}

// Agregasi status yang sebelumnya tersebar di providers/pricing/memory —
// pola `codex doctor`: satu perintah untuk "apakah mesin ini siap jalan".
// Murni baca lokal: tanpa request jaringan, tanpa LLM, tanpa tulis file.
export async function buildDoctorReport(cwd?: string, allowLocal?: boolean): Promise<DoctorReport> {
  let configError: string | undefined
  const cfg = await loadConfig(cwd, { allowLocal }).catch((e) => {
    configError = String((e as Error)?.message ?? e)
    return { providers: [] }
  })
  const providers = cfg.providers ?? []
  await loadPricingOverlay().catch(() => {})
  const meta = pricingOverlayMeta()
  let memRows = 0
  let memoryError: string | undefined
  try {
    memRows = getMemoryStats(cwd).rows
  } catch (e) {
    memoryError = String((e as Error)?.message ?? e)
  }
  const osSandbox = osSandboxAvailable() ? osSandboxTypeName() : "none"
  const docker = dockerAvailable()
  // Hardening probes — ringan, offline, tanpa LLM/jaringan
  const bashGuard = !inspectBashCommand("echo hi").denied && inspectBashCommand("rm -rf /").denied
  const jail =
    isPathOutsideRoot("../outside", cwd ?? ".") &&
    !isPathOutsideRoot("inside.txt", cwd ?? ".") &&
    isSensitive(".env")
  const scrub = scrubSecrets("sk-123456789012345678901234567890").includes("[REDACTED]")
  let perms = true
  try {
    const p = resolve(cwd ?? ".", ".minicode", "sessions.db")
    if (existsSync(p)) {
      const mode = statSync(p).mode & 0o777
      perms = process.platform === "win32" ? true : (mode & 0o077) === 0
    }
  } catch {
    perms = true
  }
  const lspServers = "lspServers" in cfg && Array.isArray(cfg.lspServers) ? cfg.lspServers : []
  const lspAvailable = lspServers.filter((s) =>
    isAbsolute(resolveTrustedExecutable(s.command)),
  ).length
  return {
    bun: process.version,
    platform: process.platform,
    providers: providers.length,
    providerModels: providers.reduce((n, p) => n + (p.models?.length ?? 0), 0),
    pricing: {
      models: meta?.count ?? 0,
      ageH: meta ? Math.round((Date.now() - meta.fetchedAt) / 3_600_000) : null,
      stale: meta?.stale ?? true,
    },
    memoryRows: memRows,
    sandboxOs: osSandbox,
    sandboxDocker: docker,
    // Tanpa isolasi OS (termasuk Windows tanpa Docker), bash berjalan di host dengan
    // detektor allowlist (restrictBash): ASK bertanya saat miss, AUTO meloloskan.
    fallbackNote:
      osSandbox === "none" && !docker
        ? process.platform === "win32"
          ? "no native Windows sandbox (Docker not detected): bash runs on host with restrictBash allowlist guard (ASK asks on miss, AUTO allows)"
          : "no OS/docker sandbox: bash runs on host with restrictBash allowlist guard (ASK asks on miss, AUTO allows)"
        : osSandbox === "none" && docker
          ? "Docker sandbox available (no native OS sandbox)"
          : "sandbox available",
    configGlobal: existsSync(globalConfigPath()),
    configLocal: existsSync(resolve(cwd ?? ".", ".minicode", "config.json")),
    ...(configError ? { configError } : {}),
    ...(memoryError ? { memoryError } : {}),
    hardening: { bashGuard, jail, scrub, perms },
    lsp: {
      configured: lspServers.length,
      available: lspAvailable,
      exts: lspServers.map((s) => s.ext),
    },
  }
}

export async function handleDoctor(
  args: string[],
  getArg: (name: string) => string | undefined,
): Promise<never> {
  guardSubcommand(args, "doctor", DOCTOR_HELP, out, err)
  const r = await buildDoctorReport(getArg("--cwd"), allowLocalSubcommand(args))
  if (getArg("--json") !== undefined || args.includes("--json")) {
    out(JSON.stringify(r))
    process.exit(0)
  }
  out(`${renderDoctorText(r)}\n`)
  process.exit(0)
}

/** Render teks dipisah agar teruji in-process (handleDoctor sendiri
 * memanggil process.exit sehingga hanya bisa diuji via subprocess). */
export function renderDoctorText(r: DoctorReport): string {
  const ok = c.green("ok")
  const warn = c.yellow("warn")
  const hk = r.hardening
  const hardOk = hk.bashGuard && hk.jail && hk.scrub && hk.perms
  const lines = [
    `\n${c.bold("minicode doctor")}`,
    `  runtime    ${r.bun} on ${r.platform}`,
    `  providers  ${r.providers} (${r.providerModels} models) ${r.providers && r.providerModels ? ok : `${warn} ${r.providers ? "(no models — run: minicode providers sync)" : "(run wizard or config add)"}`}`,
    `  pricing    ${r.pricing.models} overlay models` +
      (r.pricing.ageH == null
        ? ` ${warn} (never synced — run: minicode pricing sync)`
        : `, age ${r.pricing.ageH}h${r.pricing.stale ? ` ${warn} (stale)` : ""}`),
    `  memory     ${r.memoryError ? `${warn} (${r.memoryError})` : `${r.memoryRows} rows`}`,
    `  sandbox    os=${r.sandboxOs} docker=${r.sandboxDocker ? "yes" : "no"} — ${r.fallbackNote}`,
    `  config     global=${r.configGlobal ? "yes" : "no"} ~/.minicode/config.json local=${r.configLocal ? "yes" : "no"}${r.configError ? ` ${warn} (${r.configError})` : ""}`,
    ...(r.lsp
      ? [
          `  lsp        ${r.lsp.configured === 0 ? "none configured (use: minicode config lsp add)" : `${r.lsp.configured} configured (${r.lsp.available} ready: ${r.lsp.exts.join(", ")}) ${r.lsp.available === r.lsp.configured ? ok : warn}`}`,
        ]
      : []),
    `  hardening  bash-guard:${hk.bashGuard ? ok : warn} jail:${hk.jail ? ok : warn} scrub:${hk.scrub ? ok : warn} perms:${hk.perms ? ok : warn} ${hardOk ? ok : warn}`,
  ]
  return lines.join("\n")
}
