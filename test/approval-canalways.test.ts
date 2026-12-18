// Otoritas `canAlways`: broker membawa hasil policy ke view, dan menolak
// `allowAlways` bila policy menyatakan args tidak dapat dipersist (>2KB /
// delegate_task). Nilai hidup di memori broker; restart = unknown = fail-closed.

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApprovalBroker } from "../src/daemon/approvals.ts"

const dirs: string[] = []
function broker(): ApprovalBroker {
  const dir = mkdtempSync(join(tmpdir(), "mc-canalways-"))
  dirs.push(dir)
  return new ApprovalBroker({ incarnation: "inc-canalways", cwd: dir, propose: () => {} })
}

afterAll(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch {}
  }
})

describe("canAlways mengikuti otoritas policy", () => {
  test("false: view menyatakan false dan allowAlways ditolak", async () => {
    const b = broker()
    const pending = b.request({
      sid: "s1",
      tool: "bash",
      summary: '{"args":"x"}',
      canAlways: false,
    })
    await Bun.sleep(10)
    const open = b.listOpen("s1")
    expect(open).toHaveLength(1)
    expect(open[0]!.canAlways).toBe(false)
    const r = b.decideAlways(open[0]!.approvalId)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.refusal.code).toBe("SCOPE_DENIED")
    b.cancelSession("s1")
    await pending
  })

  test("true: view menyatakan true dan allowAlways diterima", async () => {
    const b = broker()
    const pending = b.request({ sid: "s2", tool: "bash", summary: "ls", canAlways: true })
    await Bun.sleep(10)
    const open = b.listOpen("s2")
    expect(open[0]!.canAlways).toBe(true)
    const r = b.decideAlways(open[0]!.approvalId)
    expect(r.ok).toBe(true)
    expect(await pending).toBe("allow")
  })

  test("tanpa sinyal (legacy/restart): field absen, allowAlways tetap kompatibel", async () => {
    const b = broker()
    const pending = b.request({ sid: "s3", tool: "bash", summary: "ls" })
    await Bun.sleep(10)
    const open = b.listOpen("s3")
    expect(open[0]!.canAlways).toBeUndefined()
    const r = b.decideAlways(open[0]!.approvalId)
    expect(r.ok).toBe(true)
    expect(await pending).toBe("allow")
  })
})
