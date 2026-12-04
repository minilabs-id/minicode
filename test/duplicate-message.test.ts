import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { appendMutationIntent, appendMutationTerminal } from "../src/session/journal.ts"
import { findIdempotentInvocation } from "../src/session/verification.ts"

const dirs: string[] = []
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mc-r2-dup-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

test("R2: pesan dedup committed menyebut fakta tanpa 'new key'", async () => {
  const cwd = tmpDir()
  const key = "apply_patch:abc:gen1"
  const rec = await appendMutationIntent({
    session: "s-dup-1",
    tool: "apply_patch",
    argsHash: "abcdef1234567890",
    cwd,
    turn: 1,
    note: key,
  })
  await appendMutationTerminal(
    "s-dup-1",
    cwd,
    rec.id,
    rec.seq,
    "apply_patch",
    "committed",
    { code: 0, ack: "0 changes", note: key },
    undefined,
    { argsHash: "abcdef1234567890", receipt: { observedAt: Date.UTC(2026, 11, 2, 10, 0, 0) } },
  )
  const found = await findIdempotentInvocation({
    sessionId: "s-dup-1",
    cwd,
    idempotencyKey: key,
    argsHash: "abcdef1234567890",
  })
  expect(found.status).toBe("committed")
  expect(found.message).toContain("already committed")
  expect(found.message).toContain("2026-12-02T10:00:00.000Z")
  expect(found.message).toContain("ack=0 changes")
  expect(found.message).not.toContain("new key")
  expect(found.message!.length).toBeLessThan(300)
})

test("R2: pesan dedup failed & pending berbasis fakta dan tanpa 'new key'", async () => {
  const cwd = tmpDir()
  const kFail = "bash:fail:gen1"
  const rFail = await appendMutationIntent({
    session: "s-dup-2",
    tool: "bash",
    argsHash: "1111222233334444",
    cwd,
    turn: 1,
    note: kFail,
  })
  await appendMutationTerminal(
    "s-dup-2",
    cwd,
    rFail.id,
    rFail.seq,
    "bash",
    "failed",
    { code: 1, note: kFail, observedAt: Date.UTC(2026, 11, 2, 10, 5, 0) },
    undefined,
    { argsHash: "1111222233334444" },
  )
  const foundFail = await findIdempotentInvocation({
    sessionId: "s-dup-2",
    cwd,
    idempotencyKey: kFail,
    argsHash: "1111222233334444",
  })
  expect(foundFail.status).toBe("failed")
  expect(foundFail.message).toContain("code=1")
  expect(foundFail.message).not.toContain("new key")

  const kPend = "bash:pend:gen1"
  await appendMutationIntent({
    session: "s-dup-2",
    tool: "bash",
    argsHash: "9999888877776666",
    cwd,
    turn: 2,
    note: kPend,
  })
  const foundPend = await findIdempotentInvocation({
    sessionId: "s-dup-2",
    cwd,
    idempotencyKey: kPend,
    argsHash: "9999888877776666",
  })
  expect(foundPend.status).toBe("pending")
  expect(foundPend.message).toContain("status unknown")
  expect(foundPend.message).not.toContain("new key")
})
