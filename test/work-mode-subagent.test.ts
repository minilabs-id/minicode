// Kontrak pewarisan WorkMode ke subagent (P12 S2.2, Slice 3) — prioritas
// keamanan tertinggi.
//
// MASALAH YANG DITUTUP: ToolContext.permissionMode hanya membawa permission
// mode (bukan WorkMode), dan kontrak vendor tak boleh diubah. Akibatnya jalur
// `PLAN × auto` (delegate_task di-approve; parentMode="auto" → forcedExplore
// false) melahirkan anak `auto` mode "plan" dengan tool penuh (29 nama,
// termasuk write_file/bash) — eskalasi terhadap ceiling WorkMode induk.
//
// SOLUSI: WorkMode induk disuntikkan ke task.ts dari composition root
// (setSubAgentWorkMode, pola identik setSubAgentParentRunId), lalu diwariskan
// ke SubAgentSpec → child createMinicodeSession → ceiling WorkMode anak
// menahan tulis (INV-WM1). Tanpa setter (default) perilaku lama utuh.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolCall } from "#minicore"
import { createPermissionHandler, type PermissionMode } from "../src/policy/permission.ts"
import { composeWorkModePermissionHandler } from "../src/policy/work-mode.ts"
import {
  clearSubAgentSessionFactory,
  delegateTaskTool,
  EXPLORE_TOOL_NAMES,
  type SubAgentSpec,
  setSubAgentGovernance,
  setSubAgentSessionFactory,
  setSubAgentWorkMode,
} from "../src/tools/task.ts"
import { todoSession } from "../src/tools/todo.ts"

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "mc-wm-sub-"))
}

async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

// Provider fallback agar getProvider() jalan tanpa config (pola hardening,
// sama seperti delegate-audit.test.ts).
function providerEnv(): () => void {
  const savedKey = process.env.OPENAI_API_KEY
  const savedAgent = process.env.AGENT_API_KEY
  if (!savedKey && !savedAgent) process.env.OPENAI_API_KEY = "sk-test-hermetic"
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

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await cleanup(d)
  clearSubAgentSessionFactory()
  // `setSubAgentWorkMode` & `setSubAgentGovernance` global lintas-test — reset.
  setSubAgentWorkMode(() => undefined)
  setSubAgentGovernance(() => ({}))
})

async function runDelegate(workMode: "DISCUSS", pm: PermissionMode, modeArg: string) {
  const restore = providerEnv()
  const dir = tmpRoot()
  dirs.push(dir)
  const prevTodo = todoSession.id
  todoSession.id = "p-wm-sub"
  const seen: SubAgentSpec[] = []
  setSubAgentSessionFactory(fakeFactory(seen))
  setSubAgentWorkMode(() => workMode)
  try {
    await delegateTaskTool.execute({ prompt: "x", mode: modeArg }, ctxFor(dir, pm))
    return { spec: seen[0]!, seen }
  } finally {
    todoSession.id = prevTodo
    restore()
  }
}

describe("parent DISCUSS — child tidak mewarisi EXECUTE hanya karena argumen mode child", () => {
  test("parent DISCUSS × auto + mode 'plan' → child workMode DISCUSS, tools explore (bukan 29)", async () => {
    const { spec } = await runDelegate("DISCUSS", "auto", "plan")
    // Propagar: WorkMode induk diwariskan ke child, TIDAK jatuh ke EXECUTE.
    expect(spec.workMode).toBe("DISCUSS")
    // Visibilitas: ceiling WorkMode child menyembunyikan tool tulis/eksekusi —
    // jalur lama yang berisiko (mode "plan" parent auto = 29 tool) TERTUTUP.
    const names = spec.tools.map((t) => t.name)
    for (const n of names) expect(EXPLORE_TOOL_NAMES).toContain(n)
    expect(names).toHaveLength(EXPLORE_TOOL_NAMES.length)
    for (const w of ["write_file", "bash", "code_run", "edit"]) expect(names).not.toContain(w)
  })

  test("parent DISCUSS × auto + mode 'explore' → child workMode DISCUSS, tools explore", async () => {
    const { spec } = await runDelegate("DISCUSS", "auto", "explore")
    expect(spec.workMode).toBe("DISCUSS")
    const names = spec.tools.map((t) => t.name)
    for (const n of names) expect(EXPLORE_TOOL_NAMES).toContain(n)
  })
})

describe("parent DISCUSS — child juga read-only", () => {
  test("parent DISCUSS × ask + mode 'plan' → child workMode DISCUSS, tools explore", async () => {
    const { spec } = await runDelegate("DISCUSS", "ask", "plan")
    expect(spec.workMode).toBe("DISCUSS")
    const names = spec.tools.map((t) => t.name)
    for (const n of names) expect(EXPLORE_TOOL_NAMES).toContain(n)
  })
})

describe("tanpa WorkMode induk — fail-closed DISCUSS", () => {
  test("default (tanpa setSubAgentWorkMode) → child workMode DISCUSS, tools read-only", async () => {
    const restore = providerEnv()
    const dir = tmpRoot()
    dirs.push(dir)
    const prevTodo = todoSession.id
    todoSession.id = "p-wm-none"
    const seen: SubAgentSpec[] = []
    setSubAgentSessionFactory(fakeFactory(seen))
    // TIDAK memanggil setSubAgentWorkMode → default undefined → DISCUSS (fail-closed).
    try {
      await delegateTaskTool.execute({ prompt: "x", mode: "plan" }, ctxFor(dir, "auto"))
      const spec = seen[0]!
      expect(spec.workMode).toBe("DISCUSS")
      // Tanpa getter WorkMode induk, child tidak boleh melebar ke tool tulis.
      const names = new Set(spec.tools.map((t) => t.name))
      expect(names.has("write_file")).toBe(false)
      expect(names.has("bash")).toBe(false)
    } finally {
      todoSession.id = prevTodo
      restore()
    }
  })
})

describe("child menerapkan ceiling WorkMode DISCUSS — operasi tulis ditolak", () => {
  // Bukti handler-layer bahwa spec.workMode "DISCUSS" dipasang pada
  // createMinicodeSession menghasilkan ceiling yang menolak tulis (sama
  // dengan jalur produksi: cli/index.ts factory meneruskan spec.workMode).
  //
  // [ISOLASI] Paksa non-TTY selama test: gate approver membaca
  // `process.stdin.isTTY`, yang bisa disetel true oleh test lain di suite
  // penuh — tanpa paksaan ini, "headless deny" jadi bergantung ambient
  // (pola sama di test/agent-contract.test.ts).
  const forceNonTty = (): (() => void) => {
    const prev = process.stdin.isTTY
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true })
    return () => {
      Object.defineProperty(process.stdin, "isTTY", { value: prev, configurable: true })
    }
  }
  test("workMode DISCUSS × PM auto: write_file deny, read_file allow, headless no prompt", async () => {
    const dir = tmpRoot()
    dirs.push(dir)
    const restoreTty = forceNonTty()
    let prompts = 0
    const base = createPermissionHandler({
      mode: "auto",
      root: dir,
      ask: async () => {
        prompts++
        return "allow"
      },
    })
    const h = composeWorkModePermissionHandler({
      workMode: "DISCUSS",
      base,
      root: dir,
    }) as unknown as {
      check(c: ToolCall, d: unknown): Promise<"allow" | "deny">
    }
    const write: ToolCall = { id: "w1", name: "write_file", args: { path: "p.txt", content: "x" } }
    try {
      expect(await h.check(write, {})).toBe("deny")
      expect(prompts).toBe(0)
      const read: ToolCall = { id: "r1", name: "read_file", args: { path: "p.txt" } }
      expect(await h.check(read, {})).toBe("allow")
      expect(prompts).toBe(0)
    } finally {
      restoreTty()
    }
  })

  test("workMode DISCUSS × PM auto: delegate_task ALLOW otonom (tak lagi gated di AUTO)", async () => {
    const dir = tmpRoot()
    dirs.push(dir)
    const restoreTty = forceNonTty()
    let prompts = 0
    const base = createPermissionHandler({
      mode: "auto",
      root: dir,
      ask: async () => {
        prompts++
        return "allow"
      },
    })
    const h = composeWorkModePermissionHandler({
      workMode: "DISCUSS",
      base,
      root: dir,
    }) as unknown as {
      check(c: ToolCall, d: unknown): Promise<"allow" | "deny">
    }
    // [mode-architecture] delegate_task authorized di ceiling DISCUSS; AUTO = full
    // autonomy → allow tanpa prompt (anak dipaksa explore via warisan WorkMode).
    const c: ToolCall = { id: "g1", name: "delegate_task", args: { prompt: "x" } }
    try {
      expect(await h.check(c, {})).toBe("allow")
      expect(prompts).toBe(0)
    } finally {
      restoreTty()
    }
  })
})

describe("interleaving dua parent — WorkMode dibaca LIVE per delegate (bukan snapshot)", () => {
  // Pertanyaan audit Tahap A: apakah WorkMode subagent terisolasi per parent?
  // `setSubAgentWorkMode` adalah state module-global (pola `setSubAgentParentRunId`),
  // dan arsitektur MiniCode membangun SATU createCliSession (parent) per proses
  // (index/exec/acp/daemon). Jadi tidak ada dua parent aktif bersamaan yang bisa
  // saling menimpa WorkMode dalam satu proses.
  //
  // Yang diuji di sini adalah inti mekanisme: `subAgentWorkMode()` dibaca LIVE
  // saat delegate_task dieksekusi (fn disuntikkan), BUKAN value yang terkunci di
  // setter pertama. Jadi bila sesi baru dibangun (setter dipanggil ulang), semua
  // delegate berikutnya memakai WorkMode sesi baru — tidak ada snapshot basi
  // yang mengikat child ke parent lama.
  test("dua parent bergantian (DISCUSS → EXECUTE → DISCUSS) — tiap child mewarisi WorkMode saat eksekusinya", async () => {
    const restore = providerEnv()
    const dir = tmpRoot()
    dirs.push(dir)
    const prevTodo = todoSession.id
    todoSession.id = "p-wm-inter"
    const seen: SubAgentSpec[] = []
    setSubAgentSessionFactory(fakeFactory(seen))
    try {
      // Parent #1: DISCUSS.
      setSubAgentWorkMode(() => "DISCUSS")
      await delegateTaskTool.execute({ prompt: "x", mode: "plan" }, ctxFor(dir, "auto"))
      const first = seen[0]!
      expect(first.workMode).toBe("DISCUSS")
      // Parent #1 berakhir, sesi #2 dibangun: EXECUTE (WorkMode berubah).
      setSubAgentWorkMode(() => "EXECUTE")
      await delegateTaskTool.execute({ prompt: "x", mode: "plan" }, ctxFor(dir, "auto"))
      const second = seen[1]!
      expect(second.workMode).toBe("EXECUTE")
      // Parent #3 kembali ke DISCUSS: setter baru, delegate berikutnya ikut.
      setSubAgentWorkMode(() => "DISCUSS")
      await delegateTaskTool.execute({ prompt: "x", mode: "plan" }, ctxFor(dir, "auto"))
      const third = seen[2]!
      expect(third.workMode).toBe("DISCUSS")
      // Bukti urutan: tiga child berbeda, masing-masing dari parent yang benar.
      expect(seen).toHaveLength(3)
    } finally {
      todoSession.id = prevTodo
      restore()
    }
  })
})

describe("child explore murni baca — read_memory tidak menaikkan access_count (Invariant #5)", () => {
  test("sesi anak dengan tool subset EXPLORE_TOOL_NAMES + PM auto memaksa read_memory non-mutating", async () => {
    const { Database } = await import("bun:sqlite")
    const { FakeProvider, finish, text, toolCall } = await import("#minicore/test/fakes.ts")
    const { createMinicodeSession } = await import("../src/app/session.ts")
    const { addMemory, tripEmbeddingCircuitForTest } = await import("../src/memory/vector.ts")
    const { allTools } = await import("../src/tools/index.ts")
    const dir = tmpRoot()
    dirs.push(dir)
    tripEmbeddingCircuitForTest("https://api.openai.com/v1", undefined, "test")
    await addMemory("invarian child explore P0", { cwd: dir, category: "fact" })

    const exploreTools = allTools.filter((t) => EXPLORE_TOOL_NAMES.includes(t.name))
    const provider = new FakeProvider([
      { events: [toolCall("read_memory", { query: "invarian" }, "c1"), finish("tool_calls")] },
      { events: [text("selesai"), finish("stop")] },
    ])
    setSubAgentWorkMode(() => "EXECUTE")
    const child = await createMinicodeSession({
      provider,
      tools: exploreTools,
      cwd: dir,
      permissionMode: "auto",
      workMode: "EXECUTE",
    })
    await child.run("cari memori")

    const db = new Database(join(dir, ".minicode", "vector.db"), { readonly: true })
    try {
      const row = db
        .query("SELECT access_count FROM memory WHERE text LIKE '%invarian child explore P0%'")
        .get() as { access_count: number } | null
      expect(row).not.toBeNull()
      expect(row!.access_count).toBe(0)
    } finally {
      db.close()
    }
  })

  test("Wave 2: hiddenWireTools dari governance menyaring skema wire LSP anak tanpa mengubah spec.tools", async () => {
    const { FakeProvider, finish, text } = await import("#minicore/test/fakes.ts")
    const { createMinicodeSession } = await import("../src/app/session.ts")
    const restore = providerEnv()
    const dir = tmpRoot()
    dirs.push(dir)
    const seen: SubAgentSpec[] = []
    setSubAgentWorkMode(() => "EXECUTE")
    setSubAgentGovernance(() => ({
      hiddenWireTools: new Set([
        "lsp_diagnostics",
        "lsp_definition",
        "lsp_references",
        "lsp_hover",
        "lsp_symbols",
        "lsp_workspace_symbols",
        "lsp_rename",
      ]),
    }))
    setSubAgentSessionFactory(fakeFactory(seen))
    try {
      await delegateTaskTool.execute({ prompt: "petakan", mode: "explore" }, ctxFor(dir, "auto"))
      const spec = seen[0]!
      // Kontrak `spec.tools` tetap penuh EXPLORE_TOOL_NAMES (menjaga audit sub-agent).
      expect(spec.tools).toHaveLength(EXPLORE_TOOL_NAMES.length)
      expect(spec.hiddenWireTools?.has("lsp_diagnostics")).toBe(true)

      const provider = new FakeProvider([{ events: [text("ok"), finish("stop")] }])
      const child = await createMinicodeSession({
        provider,
        tools: spec.tools,
        hiddenWireTools: spec.hiddenWireTools,
        cwd: dir,
        permissionMode: "auto",
        workMode: spec.workMode,
      })
      await child.run("cek tool wire")
      const seenWireNames = (provider.requests[0]?.tools ?? []).map((t) => t.name)
      expect(seenWireNames).toContain("read_file")
      expect(seenWireNames).toContain("grep")
      for (const n of seenWireNames) expect(n.startsWith("lsp_")).toBe(false)
    } finally {
      restore()
    }
  })
})
