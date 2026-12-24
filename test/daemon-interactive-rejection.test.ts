// Regresi: aksi interaktif host yang melempar tidak boleh menjadi
// unhandledRejection (mematikan daemon) dan tidak boleh membuat klien
// menggantung sampai interactive timeout.

import { afterEach, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApprovalBroker } from "../src/daemon/approvals.ts"
import { mintCapability } from "../src/daemon/capability.ts"
import { DaemonClient } from "../src/daemon/client.ts"
import { IdempotencyStore } from "../src/daemon/control.ts"
import type { InteractiveActions } from "../src/daemon/interactive.ts"
import { DaemonServer } from "../src/daemon/server.ts"
import { Telemetry } from "../src/daemon/telemetry.ts"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

test("DaemonServer: aksi interaktif yang melempar dibalas INTERNAL dan daemon tetap hidup", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "mc-daemon-int-err-"))
  dirs.push(cwd)
  const secret = randomBytes(32)
  const telemetry = new Telemetry()
  const actions = {
    saveConfig: async (args: Record<string, unknown>) => {
      if (args.action === "boom") throw new Error("EACCES: config.json")
      return { ok: true, result: { saved: true } }
    },
  } as unknown as InteractiveActions
  const server = new DaemonServer({
    incarnation: "inc-int-err",
    secret,
    host: "127.0.0.1",
    port: 0,
    cwd,
    feeds: { get: () => undefined, known: () => [] },
    approvals: new ApprovalBroker({ incarnation: "inc-int-err", propose: () => {}, cwd }),
    interactive: actions,
    control: {
      actions: null,
      idem: new IdempotencyStore(),
      telemetry,
      storageOk: () => true,
      shuttingDown: () => false,
    },
    telemetry,
  })
  const { port } = await server.start()
  const cap = mintCapability(secret, {
    incarnation: "inc-int-err",
    scopes: ["control:session"],
    ttlMs: 60_000,
    who: "tester",
  })
  const client = await DaemonClient.connect({
    target: { host: "127.0.0.1", port },
    capability: cap,
    consumer: "tester",
  })
  try {
    const failed = await client.interactive("config.save", { action: "boom" }, "boom-1", 2_000)
    expect(failed.ok).toBe(false)
    expect(failed.refusal?.code).toBe("INTERNAL")
    expect(failed.refusal?.message).toMatch(/operasi interaktif gagal/)
    expect(failed.refusal?.message).toContain("EACCES")

    // Daemon tidak mati: request berikutnya tetap dilayani.
    const ok = await client.interactive("config.save", { action: "save" }, "ok-1", 2_000)
    expect(ok.ok).toBe(true)
    expect(ok.result).toEqual({ saved: true })
  } finally {
    client.close()
    await server.close()
  }
})
