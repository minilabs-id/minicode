import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { toResponsesInput } from "../src/providers/responses.ts"
import { acquireSessionWriter, releaseSessionWriter } from "../src/session/authority.ts"
import {
  createRun,
  listSessionRuns,
  tombstoneDeadRuns,
  transitionRun,
} from "../src/session/db/runs.ts"
import {
  appendMutationIntent,
  appendMutationTerminal,
  finalizeJournal,
  loadJournal,
  planRecoveryForSession,
  resolvePending,
} from "../src/session/journal.ts"
import {
  beginSessionTurn,
  ensureDefaultThread,
  listSessionTurns,
  saveSession,
  settleSessionTurn,
} from "../src/session/persistence.ts"
import { rewindToTurn } from "../src/session/rewind.ts"
import {
  executeCanonicalInvocation,
  findIdempotentInvocation,
} from "../src/session/verification.ts"
import { TaskStore } from "../src/task/store.ts"

const dirs: string[] = []
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mc-wb-"))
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

test("B1: timeout [TOOL_OUTCOME state=UNKNOWN] di jalur kanonik tercatat sebagai unknown (bukan failed)", async () => {
  const cwd = tmpDir()
  const tool = {
    name: "bash",
    description: "bash",
    parameters: {},
    execute: async () => {
      throw new Error(
        "[TOOL_OUTCOME state=UNKNOWN reason=TIMEOUT side_effect_tier=EXTERNAL_UNVERIFIED] timed out",
      )
    },
  }
  const ctx = {
    cwd,
    signal: new AbortController().signal,
    state: { history: [], turnCount: 1, stepCount: 1 },
    emit: () => {},
  }
  await expect(
    executeCanonicalInvocation(tool as never, { cmd: "sleep 99" }, ctx as never, {
      sessionId: "s-unk",
      threadId: "main",
      cwd,
      idempotencyKeyFor: () => "bash:timeout:gen1",
    }),
  ).rejects.toThrow(/state=UNKNOWN/)

  await finalizeJournal("s-unk", cwd)
  const loaded = await loadJournal("s-unk", cwd)
  const terminal = loaded.records.find((r) => r.state === "unknown")
  expect(terminal).toBeDefined()
  expect(terminal?.outcome?.uncertainty).toBe("ambiguous-effect")

  const plan = await planRecoveryForSession("s-unk", cwd)
  expect(plan.clean).toBe(false)
  expect(plan.stats.unknown).toBe(1)
})

test("B1: resolvePending bisa menyelesaikan record unknown & menjaga idempotencyKey", async () => {
  const cwd = tmpDir()
  const key = "p210:intent:session:s-rp:bash:abc:gen1"
  const rec = await appendMutationIntent({
    session: "s-rp",
    tool: "bash",
    argsHash: "abcd1234",
    cwd,
    turn: 1,
    note: key,
  })
  await appendMutationTerminal(
    "s-rp",
    cwd,
    rec.id,
    rec.seq,
    "bash",
    "unknown",
    { note: key, uncertainty: "ambiguous-effect" },
    undefined,
    { dedup: true, argsHash: "abcd1234" },
  )
  const resolved = await resolvePending("s-rp", cwd, rec.seq, "applied", "sudah masuk")
  expect(resolved).toBe(true)

  const found = await findIdempotentInvocation({
    sessionId: "s-rp",
    cwd,
    idempotencyKey: key,
    argsHash: "abcd1234",
  })
  expect(found.status).toBe("committed")
  expect(found.message).toContain("ack=human-verified:applied sudah masuk")
})

test("B2: write_file kanonik merekam preTargetHash untuk rekonsiliasi workspace", async () => {
  const cwd = tmpDir()
  writeFileSync(join(cwd, "f.txt"), "awal", "utf8")
  const tool = {
    name: "write_file",
    description: "write_file",
    parameters: {},
    execute: async () => "ok",
  }
  const ctx = {
    cwd,
    signal: new AbortController().signal,
    state: { history: [], turnCount: 0, stepCount: 0 },
    emit: () => {},
  }
  await executeCanonicalInvocation(
    tool as never,
    { path: "f.txt", content: "baru" },
    ctx as never,
    { sessionId: "s-hash", threadId: "main", cwd },
  )
  const loaded = await loadJournal("s-hash", cwd)
  const intent = loaded.records.find((r) => r.state === "pending")
  expect(typeof intent?.preTargetHash).toBe("string")
  expect(intent?.postTargetHash).toBeDefined()
})

test("B3: tombstoneDeadRuns menutup turn_ledger RUNNING & filePlan mengizinkan turn tanpa mutasi ('none')", async () => {
  const cwd = tmpDir()
  const sid = "s-tb"
  await saveSession(
    sid,
    cwd,
    "sys",
    [
      { role: "user", content: "p1" },
      { role: "assistant", content: "a1" },
    ],
    undefined,
  )
  const res = acquireSessionWriter({ sessionId: sid, cwd, bootId: "b1" })
  if (!res.ok) throw new Error("gagal lease")
  const { epoch, token } = res.admission
  try {
    const thread = ensureDefaultThread(sid, cwd, { expectedEpoch: epoch })
    const run1 = createRun(sid, thread.thread_id, cwd, { expectedEpoch: epoch })
    transitionRun(run1.run_id, "RUNNING", cwd, { expectedEpoch: epoch })
    const t1 = beginSessionTurn(
      sid,
      { runId: run1.run_id, prompt: "p1", beforeMessages: [], beforeEventSeq: 0 },
      cwd,
      { expectedEpoch: epoch },
    )
    // Turn 1 selesai tanpa mutasi berkas ("none")
    settleSessionTurn(sid, t1.ordinal, "COMPLETED", "none", cwd, { expectedEpoch: epoch })
    const { completeRun } = await import("../src/session/db/runs.ts")
    completeRun(run1.run_id, cwd, { expectedEpoch: epoch })

    // Turn 2 crash saat RUNNING
    const run2 = createRun(sid, thread.thread_id, cwd, { expectedEpoch: epoch })
    transitionRun(run2.run_id, "RUNNING", cwd, { expectedEpoch: epoch })
    beginSessionTurn(
      sid,
      { runId: run2.run_id, prompt: "p2", beforeMessages: [], beforeEventSeq: 0 },
      cwd,
      { expectedEpoch: epoch },
    )

    const tombstoned = tombstoneDeadRuns(sid, cwd, { expectedEpoch: epoch })
    expect(tombstoned).toBe(1)
    expect(listSessionRuns(sid, cwd).every((r) => r.status !== "RUNNING")).toBe(true)
    const turns = listSessionTurns(sid, cwd)
    expect(turns[1]?.status).toBe("INTERRUPTED")

    // Rewind ke turn 1 (yang melewati turn 1 "none" & turn 2 INTERRUPTED tanpa mutasi) tetap berhasil
    const rew = await rewindToTurn({
      sourceSessionId: sid,
      target: {
        turnId: 0,
        ordinal: 1,
        prompt: "p1",
        ts: 0,
        eventSeq: -1,
        beforeSeq: 0,
        beforeMessages: [],
        checkpointId: "none",
      },
      cwd,
      beforeSeq: 0,
    })
    expect(rew.branchId).toContain("rewind_")
  } finally {
    releaseSessionWriter(sid, token, cwd)
  }
})

test("B4: toResponsesInput mempertahankan ContentPart[] multimodal user dan membuang content kosong pada assistant tool_call", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const input = toResponsesInput([
    {
      role: "user",
      content: [
        { type: "text", text: "lihat gambar" },
        { type: "image", mime: "image/png", data: png },
      ],
    },
    {
      role: "assistant",
      content: [],
      toolCalls: [{ id: "tc1", name: "read_file", args: { path: "a.ts" } }],
    },
  ]) as Array<{ role?: string; type?: string; content?: unknown }>

  expect(input[0]?.role).toBe("user")
  expect(Array.isArray(input[0]?.content)).toBe(true)
  const userParts = input[0]?.content as Array<{ type: string }> | undefined
  expect(userParts?.[1]?.type).toBe("input_image")
  // Tidak ada pesan assistant kosong "[]" sebelum function_call
  expect(input[1]?.type).toBe("function_call")
  expect(input).toHaveLength(2)
})
