import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildResumeSpawnArgs } from "../cli/commands.ts"
import {
  beginTurnSnapshot,
  recordCheckpointFromSnapshots,
  snapshotCompleteFilesForTurn,
  workspaceChangedPaths,
} from "../src/session/checkpoint.ts"
import { createRun, transitionRun } from "../src/session/db/runs.ts"
import { beginSessionDbScope, dbPath, endSessionDbScope } from "../src/session/db/schema.ts"
import { resolveSessionDisplayTarget } from "../src/session/identity.ts"
import {
  beginSessionTurn,
  createChildSession,
  ensureDefaultThread,
  listSessions,
  listSessionTurns,
  saveSession,
  settleSessionTurn,
} from "../src/session/persistence.ts"
import { listUserTurns, recoverRewindWorkspace, rewindToTurn } from "../src/session/rewind.ts"
import { TaskStore } from "../src/task/store.ts"
import { buildSessionStamp } from "../src/ui/tui/session-summary.ts"

const dirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    TaskStore.close(dir)
    if (process.platform === "win32") Bun.gc(true)
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {})
  }
})

describe("Wave S1–S3: undo/redo & session hardening", () => {
  test("S1: beginSessionDbScope mem-pin DB global meski TaskStore membuat .minicode lokal", () => {
    const prevHome = process.env.MINICODE_HOME
    const fakeHome = makeTemp("mc-home-")
    const ws = makeTemp("mc-ws-nopin-")
    process.env.MINICODE_HOME = fakeHome
    try {
      const globalDb = dbPath(ws)
      expect(globalDb).toBe(join(fakeHome, ".minicode", "sessions.db"))
      beginSessionDbScope(ws)
      new TaskStore(ws).listTasks("probe") // membuat `<ws>/.minicode/`
      expect(existsSync(join(ws, ".minicode"))).toBe(true)
      // Masih mengarah ke DB global yang di-pin selama scope aktif!
      expect(dbPath(ws)).toBe(globalDb)
      endSessionDbScope(ws)
    } finally {
      if (prevHome === undefined) delete process.env.MINICODE_HOME
      else process.env.MINICODE_HOME = prevHome
    }
  })

  test("S1: listSessions mengecualikan sub_*, excludeEmpty bekerja, dan stamp manusiawi di-resolve", async () => {
    const cwd = makeTemp("mc-list-")
    mkdirSync(join(cwd, ".minicode"), { recursive: true })
    await saveSession("parent-a", cwd, "sys", [{ role: "user", content: "hi" }], {})
    await saveSession("empty-b", cwd, "sys", [], {})
    createChildSession({
      parentSessionId: "parent-a",
      cwd,
      childSessionId: "sub_0123456789abcdef0123456789abcdef",
    })

    const defIds = listSessions(cwd).map((s) => s.id)
    expect(defIds).toContain("parent-a")
    expect(defIds).toContain("empty-b")
    expect(defIds.some((id) => id.startsWith("sub_"))).toBe(false)

    const nonEmptyIds = listSessions(cwd, { excludeEmpty: true }).map((s) => s.id)
    expect(nonEmptyIds).toEqual(["parent-a"])

    const row = listSessions(cwd).find((s) => s.id === "parent-a")!
    const stamp = buildSessionStamp(new Date(row.created_at))
    expect(resolveSessionDisplayTarget(stamp, cwd)).toBe("parent-a")
  })

  test("S1: buildResumeSpawnArgs mendukung --takeover & --allow-all tanpa mengubah default", () => {
    expect(buildResumeSpawnArgs("cli/index.ts", "s1", "/ws", "owned")).toEqual([
      "cli/index.ts",
      "--resume=s1",
      "--cwd=/ws",
      "--runtime",
      "owned",
    ])
    expect(
      buildResumeSpawnArgs("cli/index.ts", "s1", "/ws", "owned", {
        allowAll: true,
        takeover: true,
      }),
    ).toEqual([
      "cli/index.ts",
      "--resume=s1",
      "--cwd=/ws",
      "--runtime",
      "owned",
      "--allow-all",
      "--takeover",
    ])
  })

  test("S2: /undo > 5 turn tetap memulihkan pesan lewat SQL walau before_messages dipangkas", async () => {
    const cwd = makeTemp("mc-undo8-")
    mkdirSync(join(cwd, ".minicode"), { recursive: true })
    const sid = "sess-long-undo"
    const history: { role: "user" | "assistant"; content: string }[] = []

    await saveSession(sid, cwd, "sys", [], {})
    const thread = ensureDefaultThread(sid, cwd)

    for (let i = 1; i <= 8; i++) {
      const run = createRun(sid, thread.thread_id, cwd, { expectedEpoch: 0 })
      const lt = beginSessionTurn(
        sid,
        {
          runId: run.run_id,
          prompt: `prompt-${i}`,
          beforeMessages: history,
          beforeEventSeq: i - 1,
        },
        cwd,
        { expectedEpoch: 0 },
      )
      history.push({ role: "user", content: `prompt-${i}` })
      history.push({ role: "assistant", content: `reply-${i}` })
      await saveSession(sid, cwd, "sys", history, {}, { expectedEpoch: 0 })
      settleSessionTurn(sid, lt.ordinal, "COMPLETED", "none", cwd, { expectedEpoch: 0 })
      transitionRun(run.run_id, "COMPLETED", cwd, { expectedEpoch: 0 })
    }

    const ledgerTurns = listSessionTurns(sid, cwd)
    expect(ledgerTurns[1]!.beforeMessages).toEqual([])
    expect(ledgerTurns[1]!.beforeMessagesPruned).toBe(true)

    const userTurns = listUserTurns(sid, cwd)
    const target = userTurns.find((t) => t.ordinal === 2)!
    const result = await rewindToTurn({
      sourceSessionId: sid,
      target,
      cwd,
      beforeSeq: target.beforeSeq ?? 0,
    })

    const { loadSession } = await import("../src/session/persistence.ts")
    const branch = loadSession(result.branchId, cwd)
    expect(branch).not.toBeNull()
    expect(branch!.messages).toHaveLength(2)
    expect((branch!.messages[0] as { content: string }).content).toBe("prompt-1")
    expect((branch!.messages[1] as { content: string }).content).toBe("reply-1")
  })

  test("S2: turn INTERRUPTED tanpa mutasi file tidak memblokir /undo turn sebelumnya", async () => {
    const cwd = makeTemp("mc-int-undo-")
    mkdirSync(join(cwd, ".minicode"), { recursive: true })
    const sid = "sess-interrupted"
    writeFileSync(join(cwd, "work.txt"), "before\n", "utf8")
    await saveSession(sid, cwd, "sys", [], {})
    const thread = ensureDefaultThread(sid, cwd)

    // Turn 1: mengubah berkas & punya checkpoint
    const run1 = createRun(sid, thread.thread_id, cwd, { expectedEpoch: 0 })
    const t1 = beginSessionTurn(
      sid,
      { runId: run1.run_id, prompt: "edit work", beforeMessages: [], beforeEventSeq: 0 },
      cwd,
      { expectedEpoch: 0 },
    )
    writeFileSync(join(cwd, "work.txt"), "after\n", "utf8")
    const cp1 = await recordCheckpointFromSnapshots(
      sid,
      1,
      [{ path: "work.txt", content: "before\n" }],
      "turn 1",
      cwd,
      [{ path: "work.txt", content: "after\n" }],
    )
    const msgs1 = [
      { role: "user", content: "edit work" },
      { role: "assistant", content: "edited" },
    ]
    await saveSession(sid, cwd, "sys", msgs1, {}, { expectedEpoch: 0 })
    settleSessionTurn(sid, t1.ordinal, "COMPLETED", cp1!.id, cwd, { expectedEpoch: 0 })
    transitionRun(run1.run_id, "COMPLETED", cwd, { expectedEpoch: 0 })

    // Turn 2: INTERRUPTED (checkpoint_id null) tanpa mutasi file
    const run2 = createRun(sid, thread.thread_id, cwd, { expectedEpoch: 0 })
    const t2 = beginSessionTurn(
      sid,
      { runId: run2.run_id, prompt: "failed ask", beforeMessages: msgs1, beforeEventSeq: 1 },
      cwd,
      { expectedEpoch: 0 },
    )
    settleSessionTurn(sid, t2.ordinal, "INTERRUPTED", null, cwd, { expectedEpoch: 0 })
    transitionRun(run2.run_id, "INTERRUPTED", cwd, { expectedEpoch: 0 })

    const target = listUserTurns(sid, cwd)[0]!
    const res = await rewindToTurn({
      sourceSessionId: sid,
      target,
      cwd,
      beforeSeq: target.beforeSeq ?? 0,
    })
    expect(res.restoredFiles.length).toBeGreaterThan(0)
    expect(readFileSync(join(cwd, "work.txt"), "utf8")).toBe("before\n")
  })

  test("S2: recoverRewindWorkspace mengkarantina pending korup & tak membajak saat cabang dihapus/lewati", async () => {
    const cwd = makeTemp("mc-rec-")
    const rewindDir = join(cwd, ".minicode", "rewinds")
    mkdirSync(rewindDir, { recursive: true })
    await saveSession("src-1", cwd, "sys", [{ role: "user", content: "hi" }], {})

    writeFileSync(join(rewindDir, "pending.json"), "{broken-json", "utf8")
    writeFileSync(
      join(rewindDir, "active-session.json"),
      JSON.stringify({ source: "src-1", target: "missing-branch" }),
      "utf8",
    )

    const redirected = await recoverRewindWorkspace(cwd, "src-1")
    expect(redirected).toBeUndefined()
    expect(existsSync(join(rewindDir, "pending.json"))).toBe(false)
    expect(existsSync(join(rewindDir, "active-session.json"))).toBe(false)

    await saveSession("branch-1", cwd, "sys", [{ role: "user", content: "hi" }], {})
    writeFileSync(
      join(rewindDir, "active-session.json"),
      JSON.stringify({ source: "src-1", target: "branch-1" }),
      "utf8",
    )
    expect(await recoverRewindWorkspace(cwd, "src-1", { skipActiveRedirect: true })).toBeUndefined()
    expect(await recoverRewindWorkspace(cwd, "src-1")).toBe("branch-1")
  })

  test("S3: snapshot non-Git pre/post simetris atas dotfile, BOM, & skip berkas biner tanpa false conflict", async () => {
    const cwd = makeTemp("mc-nogit-sym-")
    writeFileSync(join(cwd, ".gitignore"), "dist/\n", "utf8")
    writeFileSync(join(cwd, "bom.ts"), "\uFEFFexport const x = 1\n", "utf8")
    writeFileSync(
      join(cwd, "icon.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]),
    )

    const pre = await beginTurnSnapshot("sym-sess", cwd)
    expect(pre.mode).toBe("files")
    if (pre.mode !== "files") return

    const post = await snapshotCompleteFilesForTurn(cwd)
    const changed = await workspaceChangedPaths(pre, { mode: "files", snapshots: post }, cwd)
    expect(changed).toEqual([])
    expect(pre.snapshots.some((s) => s.path === ".gitignore")).toBe(true)
    expect(pre.snapshots.some((s) => s.path === "icon.png")).toBe(false)
  })
})
