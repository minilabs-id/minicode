// Benchmark backend lokal (tanpa jaringan): persistensi turn teks murni.
// Dijalankan dengan temp workspace terisolasi dan dibersihkan di akhir.
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  beginSessionTurn,
  countThreadMessages,
  ensureDefaultThread,
  saveSession,
  settleSessionTurn,
} from "../src/session/persistence.ts"

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

async function main(): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "mc-bench-backend-"))
  const sid = `sid-${randomUUID().slice(0, 8)}`
  const messages: Array<Record<string, unknown>> = []
  const output: Array<Record<string, number>> = []
  try {
    let ordinal = 0
    for (const size of [100, 400, 800]) {
      while (messages.length < size) {
        messages.push(
          { role: "user", content: `p${messages.length}` },
          { role: "assistant", content: `a${messages.length}` },
        )
      }
      const saveTimes: number[] = []
      for (let i = 0; i < 5; i++) {
        const t = performance.now()
        await saveSession(sid, cwd, "", messages, undefined, { expectedEpoch: 0 })
        saveTimes.push(performance.now() - t)
      }
      const appendTimes: number[] = []
      const beginTimes: number[] = []
      const settleTimes: number[] = []
      for (let i = 0; i < 10; i++) {
        messages.push({ role: "user", content: `q${i}` })
        let t = performance.now()
        await saveSession(sid, cwd, "", messages, undefined, { expectedEpoch: 0 })
        appendTimes.push(performance.now() - t)
        const tid = ensureDefaultThread(sid, cwd, { expectedEpoch: 0 }).thread_id
        t = performance.now()
        const turn = beginSessionTurn(
          sid,
          {
            runId: `run_${randomUUID()}`,
            prompt: "q",
            beforeSeq: countThreadMessages(sid, tid, cwd),
            beforeEventSeq: ordinal + 1,
          },
          cwd,
          { expectedEpoch: 0 },
        )
        beginTimes.push(performance.now() - t)
        t = performance.now()
        settleSessionTurn(sid, turn.ordinal, "COMPLETED", null, cwd, { expectedEpoch: 0 })
        settleTimes.push(performance.now() - t)
        ordinal++
      }
      output.push({
        messages: messages.length,
        saveMs: Number(median(saveTimes).toFixed(3)),
        appendMs: Number(median(appendTimes).toFixed(3)),
        beginMs: Number(median(beginTimes).toFixed(3)),
        settleMs: Number(median(settleTimes).toFixed(3)),
      })
    }
    console.log(JSON.stringify({ workload: "persist-text", results: output }, null, 2))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

await main()
