// test:fast — subset suite untuk loop verifikasi lokal (<8 menit wall).
//
// Data (audit performa 2026-12-10): full suite >15 menit wall / ~579 s test-time
// di 380+ file; dominasi = test yang SPAWN proses CLI penuh per test
// (cli-session 133,8 s; phase6ab 25,4 s; cli-subcommands 21,5 s; dst) + wait
// backoff yang kini diskalakan via env (Q2a). Daftar HEAVY di bawah = file
// dengan test-time >=6 s pada pengukuran itu (spawn-heavy e2e). Regresi pada
// area itu tetap tertangkap oleh `bun run test` (full) di CI/gate.
//
// Pemakaian: `bun run test:fast`  (opsional argumen diteruskan ke bun test)

import { spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"
import { join } from "node:path"

const HEAVY = new Set([
  "cli-session.test.ts",
  "phase6ab-process-boundary.test.ts",
  "cli-subcommands.test.ts",
  "acp.test.ts",
  "m15-production-integration.test.ts",
  "phase4-auth-git-pricing.test.ts",
  "p14-full-scope.test.ts",
  "exit-codes.test.ts",
  "cli-config-coverage.test.ts",
  "keystore-concurrency.test.ts",
  "p2-mcp-reliability.test.ts",
  "persistence-rewrite.test.ts",
  "context-escalation-session.test.ts",
  "phase1-tools.test.ts",
  "git-filter-process.test.ts",
  "p2-daemon.test.ts",
  "bash-tree-cleanup.test.ts",
  "git-commit-index.test.ts",
  "agent-contract.test.ts",
  "p13-lsp-production.test.ts",
  // Stress/property-timing: panjang by design (menit per file), bukan regresi loop.
  "phase6y-property-stress-timing.test.ts",
  "long-running-autonomy.test.ts",
])

const testDir = join(import.meta.dirname, "..", "test")
const files = readdirSync(testDir)
  .filter((f) => f.endsWith(".test.ts"))
  .filter((f) => !HEAVY.has(f))
  .sort()

const passthrough = process.argv.slice(2)
const args = ["test", "--timeout", "15000", ...files.map((f) => join("test", f)), ...passthrough]
console.log(
  `[test:fast] ${files.length} file (exclude ${HEAVY.size} heavy) + ${passthrough.length} arg extra`,
)
const res = spawnSync(process.execPath, args, {
  stdio: "inherit",
  windowsHide: true,
})
process.exit(res.status ?? 1)
