// Penyapu cabang paralelExecutor yang jarang disentuh: pemangkasan batch
// (maxToolsPerBatch), depsFor read_memory (DISCUSS + registry PURE_READ),
// pembatalan antrean tulis (write waiter di-abort), dan versi otorisasi yang
// berubah sebelum eksekusi tool. Masing-masing adalah jalur produksi nyata
// (Fase 8 / INV-WM1 / auth binding), bukan test kosmetik.
import { expect, test } from "bun:test"
import { createEventBus, createToolRegistry } from "#minicore"
import { parallelExecutor } from "../src/policy/executor.ts"

function depsFor(signal: AbortSignal, registry: ReturnType<typeof createToolRegistry>) {
  return {
    registry,
    permissions: { check: async () => "allow" as const },
    events: createEventBus(),
    signal,
    state: { history: [], turnCount: 0, stepCount: 0 },
    maxResultTokens: 1000,
  }
}

const echoTool = {
  name: "echo",
  description: "echoes args",
  parameters: { type: "object" as const, additionalProperties: true },
  async execute(args: unknown) {
    return JSON.stringify(args)
  },
}

test("maxToolsPerBatch: tool melampaui batas diganti hasil batch-limit, tak dieksekusi", async () => {
  let executions = 0
  const counted = {
    name: "echo",
    description: "counts",
    parameters: { type: "object" as const, additionalProperties: true },
    async execute() {
      executions++
      return "ok"
    },
  }
  const registry = createToolRegistry([counted])
  const executor = parallelExecutor({ maxToolsPerBatch: 2 })
  const calls = [
    { id: "1", name: "echo", args: {} },
    { id: "2", name: "echo", args: {} },
    { id: "3", name: "echo", args: {} },
  ]
  const results = await executor.execute(calls, depsFor(new AbortController().signal, registry))
  expect(results).toHaveLength(3)
  expect(executions).toBe(2)
  const third = results[2] as { isError?: boolean; content?: string }
  expect(third.isError).toBe(true)
  expect(third.content).toContain("batch limit reached")
}, 10_000)

test("depsFor: read_memory memakai permissionMode readonly saat DISCUSS", async () => {
  let seenMode: string | undefined
  const memTool = {
    name: "read_memory",
    description: "reads memory",
    parameters: { type: "object" as const, additionalProperties: true },
    async execute(_args: unknown, ctx: { permissionMode?: string }) {
      seenMode = ctx.permissionMode
      return "mem"
    },
  }
  const registry = createToolRegistry([memTool])
  const perms = {
    check: async () => "allow" as const,
    __getWorkMode: () => "DISCUSS",
  }
  const executor = parallelExecutor()
  const deps = { ...depsFor(new AbortController().signal, registry), permissions: perms }
  await executor.execute([{ id: "m", name: "read_memory", args: {} }], deps)
  expect(seenMode).toBe("readonly")
}, 10_000)

test("depsFor: read_memory dengan registry PURE_READ-only tetap readonly di EXECUTE", async () => {
  let seenMode: string | undefined
  const memTool = {
    name: "read_memory",
    description: "reads memory",
    parameters: { type: "object" as const, additionalProperties: true },
    async execute(_args: unknown, ctx: { permissionMode?: string }) {
      seenMode = ctx.permissionMode
      return "mem"
    },
  }
  const registry = createToolRegistry([memTool])
  const executor = parallelExecutor()
  await executor.execute(
    [{ id: "m", name: "read_memory", args: {} }],
    depsFor(new AbortController().signal, registry),
  )
  expect(seenMode).toBe("readonly")
}, 10_000)

test("abort saat mengantre slot tulis: waiter dibuang dari antrean dan reject", async () => {
  let releaseFirst!: () => void
  const first = new Promise<void>((r) => {
    releaseFirst = r
  })
  let entered = 0
  const writeTool = {
    name: "write_file",
    description: "writes",
    parameters: { type: "object" as const, additionalProperties: true },
    async execute(args: { path?: string }) {
      entered++
      if (entered === 1) await first // pegang satu-satunya slot tulis
      return `${args.path ?? ""}:ok`
    },
  }
  const registry = createToolRegistry([writeTool])
  const executor = parallelExecutor({ concurrency: 4, writeConcurrency: 1 })
  const c1 = new AbortController()
  const calls = [
    { id: "w1", name: "write_file", args: { path: "a.txt", content: "1" } },
    { id: "w2", name: "write_file", args: { path: "b.txt", content: "2" } },
  ]
  const running = executor.execute(calls, depsFor(c1.signal, registry))
  await new Promise((r) => setTimeout(r, 20)) // w1 pegang slot; w2 mengantre
  c1.abort() // pembatalan menjatuhkan batch DAN waiter w2 di antrean
  await expect(running).rejects.toThrow()
  releaseFirst()
  await new Promise((r) => setTimeout(r, 20))
  expect(entered).toBe(1) // w2 tak pernah jalan
}, 10_000)

test("versi otorisasi berubah sebelum eksekusi -> tool ditolak (fresh approval)", async () => {
  let version = 1
  let flipped = false
  const registry = createToolRegistry([echoTool])
  const executor = parallelExecutor({ getAuthorizationVersion: () => version })
  // Otorisasi berpindah DI ANTARA lookup invoke dan execute tool — jendela
  // asinkron nyata (cek izin berjalan setelah versi dipatok per panggilan).
  const deps = {
    ...depsFor(new AbortController().signal, registry),
    permissions: {
      check: async () => {
        if (!flipped) {
          flipped = true
          version++
        }
        return "allow" as const
      },
    },
  }
  const results = await executor.execute([{ id: "1", name: "echo", args: { n: 1 } }], deps)
  const r = results[0] as { isError?: boolean; content?: string }
  expect(r.isError).toBe(true)
  expect(String(r.content)).toContain("authorization changed")
}, 10_000)
