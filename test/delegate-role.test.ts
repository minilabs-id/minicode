// Phase B: delegate_task(role=...) — role hanya mempersempit, prompt peran +
// skill per peran masuk spec.systemExtra, toolset anak menyempit sesuai role.
// Hermetic: factory fake, tmp cwd, tanpa network.

import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  clearSubAgentHistory,
  clearSubAgentSessionFactory,
  delegateTaskTool,
  EXPLORE_TOOL_NAMES,
  type SubAgentSpec,
  setSubAgentSessionFactory,
  setSubAgentWorkMode,
} from "../src/tools/task.ts"
import { todoSession } from "../src/tools/todo.ts"

const dirs: string[] = []
const prevHome = process.env.MINICODE_HOME

function tmpRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "mc-deleg-role-"))
  dirs.push(d)
  return d
}

function providerEnv(): () => void {
  const savedKey = process.env.OPENAI_API_KEY
  const savedAgent = process.env.AGENT_API_KEY
  const dummy = ["sk", "test", "dummy"].join("-")
  if (!savedKey && !savedAgent) {
    process.env.OPENAI_API_KEY = dummy
    process.env.AGENT_BASE_URL = "http://127.0.0.1:9"
  }
  return () => {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = savedKey
    if (savedAgent === undefined) delete process.env.AGENT_API_KEY
    else process.env.AGENT_API_KEY = savedAgent
  }
}

const ctxFor = (cwd: string, permissionMode?: string) =>
  ({
    signal: new AbortController().signal,
    emit: () => {},
    cwd,
    ...(permissionMode ? { permissionMode } : {}),
  }) as never

function fakeFactory(seen: SubAgentSpec[]) {
  return async (spec: SubAgentSpec) => {
    seen.push(spec)
    return {
      events: { on: () => () => {} },
      run: async () => ({ finalText: "ringkasan anak", usage: { steps: 2 } }),
    }
  }
}

test("delegate role: role tak dikenal ditolak dengan daftar role", async () => {
  const restore = providerEnv()
  const dir = tmpRoot()
  const prevTodo = todoSession.id
  todoSession.id = "p-role-unknown"
  try {
    clearSubAgentSessionFactory()
    setSubAgentWorkMode(() => "EXECUTE")
    await expect(
      delegateTaskTool.execute({ prompt: "x", role: "tidak-ada" }, ctxFor(dir, "auto")),
    ).rejects.toThrow(/unknown role "tidak-ada"/)
  } finally {
    todoSession.id = prevTodo
    clearSubAgentSessionFactory()
    restore()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

test("delegate role: toolset menyempit, prompt peran + output contract masuk systemExtra", async () => {
  const restore = providerEnv()
  const dir = tmpRoot()
  const prevTodo = todoSession.id
  todoSession.id = "p-role-reviewer"
  try {
    const seen: SubAgentSpec[] = []
    setSubAgentSessionFactory(fakeFactory(seen))
    setSubAgentWorkMode(() => "EXECUTE")
    const out = (await delegateTaskTool.execute(
      { prompt: "review perubahan ini", role: "reviewer", mode: "plan", maxSteps: 500 },
      ctxFor(dir, "auto"),
    )) as string
    expect(out).toContain("sub-agent (explore) done")
    const spec = seen[0]!
    const names = spec.tools.map((t) => t.name).sort()
    // Role reviewer = subset read-only; tidak boleh ada tool tulis/bash.
    for (const n of names) expect(EXPLORE_TOOL_NAMES).toContain(n)
    expect(names).toContain("read_file")
    expect(names).not.toContain("write_file")
    expect(names).not.toContain("bash")
    expect(names).not.toContain("delegate_task")
    // Role hanya mempersempit: langkah anak ≤ ceiling role (48), bukan 500.
    expect(spec.maxSteps).toBeLessThanOrEqual(48)
    // Prompt peran + kontrak keluaran ada di systemExtra anak.
    expect(spec.systemExtra).toContain("ROLE: reviewer")
    expect(spec.systemExtra).toContain("OUTPUT CONTRACT (reviewer)")
    expect(spec.systemExtra).toContain("senior code reviewer")
    // Label default memakai nama role bila caller tidak memberi name.
    expect(spec.label).toBe("reviewer")
  } finally {
    todoSession.id = prevTodo
    clearSubAgentSessionFactory()
    restore()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

test("delegate tanpa role: perilaku lama (spec.systemExtra tanpa blok ROLE)", async () => {
  const restore = providerEnv()
  const dir = tmpRoot()
  const prevTodo = todoSession.id
  todoSession.id = "p-role-none"
  try {
    clearSubAgentHistory()
    const seen: SubAgentSpec[] = []
    setSubAgentSessionFactory(fakeFactory(seen))
    setSubAgentWorkMode(() => "EXECUTE")
    await delegateTaskTool.execute({ prompt: "recon saja" }, ctxFor(dir, "auto"))
    const spec = seen[0]!
    expect(spec.systemExtra).not.toContain("ROLE: ")
    expect(spec.systemExtra).not.toContain("OUTPUT CONTRACT")
    expect(spec.tools.map((t) => t.name).sort()).toEqual([...EXPLORE_TOOL_NAMES].sort())
  } finally {
    todoSession.id = prevTodo
    clearSubAgentSessionFactory()
    restore()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

test("delegate role writer: hanya tool baca+skill, prompt editor prosa", async () => {
  const restore = providerEnv()
  const dir = tmpRoot()
  const prevTodo = todoSession.id
  todoSession.id = "p-role-writer"
  try {
    const seen: SubAgentSpec[] = []
    setSubAgentSessionFactory(fakeFactory(seen))
    setSubAgentWorkMode(() => "EXECUTE")
    await delegateTaskTool.execute(
      { prompt: "humanize paragraf ini", role: "writer", name: "Editor Prosa" },
      ctxFor(dir, "auto"),
    )
    const spec = seen[0]!
    const names = spec.tools.map((t) => t.name).sort()
    expect(names).toEqual(["glob", "grep", "read_file", "skill"])
    expect(spec.systemExtra).toContain("ROLE: writer")
    expect(spec.systemExtra).toContain("OUTPUT CONTRACT (writer)")
    expect(spec.label).toBe("Editor Prosa")
  } finally {
    todoSession.id = prevTodo
    clearSubAgentSessionFactory()
    restore()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

// Pastikan tmp home bersih tidak bocor antar file.
test("delegate role: tidak menyentuh MINICODE_HOME asli", () => {
  expect(process.env.MINICODE_HOME).toBe(prevHome)
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})
