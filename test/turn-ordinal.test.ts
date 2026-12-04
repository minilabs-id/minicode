import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { acquireSessionWriter, releaseSessionWriter } from "../src/session/authority.ts"
import {
  beginSessionTurn,
  ensureDefaultThread,
  loadSession,
  loadSessionUsageSummary,
  recordTurnUsage,
  saveSession,
  settleSessionTurn,
} from "../src/session/persistence.ts"

import { TaskStore } from "../src/task/store.ts"

const dirs: string[] = []
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mc-r4-ord-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    TaskStore.close(d)
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

test("R4: turnCount memakai MAX(ordinal) turn_ledger dan turns.turn_idx selaras ordinal-1", async () => {
  const cwd = tmpDir()
  const sid = "s-ord-1"
  await saveSession(sid, cwd, "sys", [], undefined)
  const res = acquireSessionWriter({ sessionId: sid, cwd, bootId: "b1" })
  if (!res.ok) throw new Error("gagal mengambil lease test")
  const { epoch, token } = res.admission
  try {
    ensureDefaultThread(sid, cwd, { expectedEpoch: epoch })

    // Turn 1: gagal cepat (tidak menulis saveSession/turns)
    const t1 = beginSessionTurn(
      sid,
      { runId: "r1", prompt: "p1", beforeMessages: [], beforeEventSeq: 0 },
      cwd,
      { expectedEpoch: epoch },
    )
    expect(t1.ordinal).toBe(1)
    settleSessionTurn(sid, t1.ordinal, "FAILED", null, cwd, { expectedEpoch: epoch })

    // Turn 2: berhasil setelah 1 turn gagal → turn_idx harus 1 (ordinal - 1)
    const t2 = beginSessionTurn(
      sid,
      { runId: "r2", prompt: "p2", beforeMessages: [], beforeEventSeq: 0 },
      cwd,
      { expectedEpoch: epoch },
    )
    expect(t2.ordinal).toBe(2)
    await saveSession(
      sid,
      cwd,
      undefined,
      [
        { role: "user", content: "p2" },
        { role: "assistant", content: "ok2" },
      ],
      { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      { expectedEpoch: epoch, turnOrdinal: t2.ordinal },
    )
    settleSessionTurn(sid, t2.ordinal, "COMPLETED", null, cwd, { expectedEpoch: epoch })

    // Turn 3: gagal cepat lagi → max ordinal = 3
    const t3 = beginSessionTurn(
      sid,
      { runId: "r3", prompt: "p3", beforeMessages: [], beforeEventSeq: 0 },
      cwd,
      { expectedEpoch: epoch },
    )
    expect(t3.ordinal).toBe(3)
    settleSessionTurn(sid, t3.ordinal, "FAILED", null, cwd, { expectedEpoch: epoch })

    const summary = loadSessionUsageSummary(sid, cwd)
    expect(summary.turnCount).toBe(3)
    expect(summary.totalTokens).toBe(15)
    const loaded = loadSession(sid, cwd)
    expect(loaded?.turnCount).toBe(3)

    // recordTurnUsage dengan turnOrdinal tetap mengikuti ordinal - 1
    recordTurnUsage(sid, { inputTokens: 20, outputTokens: 5, totalTokens: 25 }, cwd, {
      expectedEpoch: epoch,
      turnOrdinal: 4,
    })
    const summary2 = loadSessionUsageSummary(sid, cwd)
    expect(summary2.totalTokens).toBe(40)
    expect(summary2.turnCount).toBe(4)
  } finally {
    releaseSessionWriter(sid, token, cwd)
  }
})
