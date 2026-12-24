import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  beginSessionTurn,
  branchSession,
  countThreadMessages,
  ensureDefaultThread,
  listSessionTurnMetadataWindow,
  listSessionTurns,
  loadSession,
  saveSession,
  settleSessionTurn,
} from "../src/session/persistence.ts"

const dirs: string[] = []

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "mc-perf-history-"))
  mkdirSync(join(d, ".minicode"), { recursive: true })
  dirs.push(d)
  return d
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

describe("perf: window histori + beforeSeq ringan", () => {
  test("beginSessionTurn tanpa beforeMessages menyimpan beforeSeq dan sebelum payload kosong", async () => {
    const cwd = tmp()
    const sid = `sid-${randomUUID().slice(0, 8)}`
    const messages: Array<Record<string, unknown>> = []
    for (let i = 0; i < 6; i++) {
      messages.push({ role: "user", content: `p${i}` }, { role: "assistant", content: `a${i}` })
      await saveSession(sid, cwd, "", messages, undefined, { expectedEpoch: 0 })
      const turn = beginSessionTurn(
        sid,
        {
          runId: `run_${randomUUID()}`,
          prompt: `p${i}`,
          beforeSeq: i * 2,
          beforeEventSeq: i + 1,
          kind: "user",
        },
        cwd,
        { expectedEpoch: 0 },
      )
      expect(turn.beforeSeq).toBe(i * 2)
      expect(turn.beforeMessages).toEqual([])
      settleSessionTurn(sid, turn.ordinal, "COMPLETED", null, cwd, { expectedEpoch: 0 })
    }
    const turns = listSessionTurns(sid, cwd)
    expect(turns).toHaveLength(6)
    expect(turns[0]!.beforeSeq).toBe(0)
    expect(turns[0]!.beforeMessages).toEqual([])
    expect(turns[0]!.beforeMessagesPruned).toBeUndefined()
    expect(turns[5]!.beforeSeq).toBe(10)
    expect(turns[5]!.beforeMessages).toEqual([])
    expect(turns[5]!.beforeMessagesPruned).toBe(true)
    expect(
      countThreadMessages(sid, ensureDefaultThread(sid, cwd, { expectedEpoch: 0 }).thread_id, cwd),
    ).toBe(12)

    const win = listSessionTurnMetadataWindow(sid, cwd, { limit: 2, beforeOrdinal: 6 })
    expect(win.totalUsers).toBe(6)
    expect(win.olderCount).toBe(3)
    expect(win.hasLegacy).toBe(false)
    expect(win.rows.map((t) => t.ordinal)).toEqual([4, 5])

    const tail = loadSession(sid, cwd, { hydrate: false, fromSeq: 6 })
    expect(tail?.messages).toHaveLength(6)
    expect((tail?.messages[0] as { content?: unknown })?.content).toBe("p3")

    // Rewind fallback SQL tetap bekerja walau before_messages sengaja kosong.
    const branchId = `branch-${randomUUID().slice(0, 8)}`
    const copied = await branchSession(sid, branchId, cwd, {
      beforeSeq: 4,
      beforeOrdinal: 3,
      beforeEventSeq: 3,
    })
    expect(copied).toBe(4)
    const branch = loadSession(branchId, cwd, { hydrate: false })
    expect(branch?.messages).toHaveLength(4)
    expect((branch?.messages[3] as { content?: unknown })?.content).toBe("a1")
  })
})
