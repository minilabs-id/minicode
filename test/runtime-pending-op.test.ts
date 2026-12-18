// Kontrak op aditif `runtime.pending`: satu panggilan mengembalikan dialog
// approval + ask yang masih terbuka untuk satu sesi, dan menolak tanpa sid.
// Op ini jalur pemulihan deterministik untuk desktop (event dialog ephemeral
// tidak di-replay saat reconnect).

import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApprovalBroker } from "../src/daemon/approvals.ts"
import { AskBroker } from "../src/daemon/ask.ts"
import { dispatchInteractive, type InteractiveDeps } from "../src/daemon/interactive.ts"
import { Telemetry } from "../src/daemon/telemetry.ts"

function deps(dir: string): InteractiveDeps {
  return {
    actions: null,
    approvals: new ApprovalBroker({
      incarnation: "inc-runtime-pending",
      cwd: dir,
      propose: () => {},
    }),
    asks: new AskBroker({ propose: () => {} }),
    telemetry: new Telemetry(),
    storageOk: () => true,
    shuttingDown: () => false,
  }
}

describe("runtime.pending", () => {
  test("mengembalikan approval+ask milik sid dan menolak tanpa sid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-runtime-pending-"))
    try {
      const d = deps(dir)
      const approvalPromise = d.approvals.request({
        sid: "sid-a",
        tool: "web_fetch",
        summary: "GET url",
      })
      const askPromise = d.asks.request({ sid: "sid-a", question: "lanjut?" })

      const res = await dispatchInteractive(
        {
          consumerId: "test",
          scopes: ["approve"],
          op: "runtime.pending",
          id: "op-1",
          args: { sid: "sid-a" },
        },
        d,
      )
      expect(res.ok).toBe(true)
      if (!res.ok) return
      const data = res.result as { approvals: unknown[]; asks: unknown[] }
      expect(data.approvals).toHaveLength(1)
      expect(data.asks).toHaveLength(1)

      const other = await dispatchInteractive(
        {
          consumerId: "test",
          scopes: ["approve"],
          op: "runtime.pending",
          id: "op-2",
          args: { sid: "sid-b" },
        },
        d,
      )
      expect(other.ok).toBe(true)
      if (!other.ok) return
      const otherData = other.result as { approvals: unknown[]; asks: unknown[] }
      expect(otherData.approvals).toHaveLength(0)
      expect(otherData.asks).toHaveLength(0)

      const noSid = await dispatchInteractive(
        { consumerId: "test", scopes: ["approve"], op: "runtime.pending", id: "op-3", args: {} },
        d,
      )
      expect(noSid.ok).toBe(false)

      d.approvals.cancelSession("sid-a")
      d.asks.cancelSession("sid-a")
      await approvalPromise
      await askPromise
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      } catch {
        // Windows: handle SQLite bisa belum lepas; sisa file temp tidak fatal.
      }
    }
  })

  test("menolak konsumen tanpa cakupan approve", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mc-runtime-pending-scope-"))
    try {
      const res = await dispatchInteractive(
        {
          consumerId: "test",
          scopes: ["read:session"],
          op: "runtime.pending",
          id: "op-scope",
          args: { sid: "sid-a" },
        },
        deps(dir),
      )
      expect(res.ok).toBe(false)
      if (res.ok) return
      expect(res.refusal.code).toBe("SCOPE_DENIED")
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      } catch {
        // Windows: handle SQLite bisa belum lepas; sisa file temp tidak fatal.
      }
    }
  })
})
