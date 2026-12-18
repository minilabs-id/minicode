// Drain grace (kunci anti-wedge paralel): bila caller pertama membatalkan
// sementara tool mengabaikan abort, batch berikutnya menunggu drain dengan
// grace terbatas. Bila grace habis, executor menolak dengan pesan sementara
// ("no restart needed") DAN mengunci; bila tool yang menggantung akhirnya
// selesai, batch berikutnya boleh jalan lagi TANPA restart (reset latch).
// `drainGraceMs` di-inject agar jalur timeout teruji tanpa menunggu 30 detik.
import { expect, test } from "bun:test"
import { createEventBus, createToolRegistry } from "#minicore"
import { parallelExecutor } from "../src/policy/executor.ts"

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

test("drain grace habis -> batch berikutnya menolak dengan pesan temporary, pulih setelah drain", async () => {
  const started = deferred()
  const release = deferred()
  let executions = 0
  const tool = {
    name: "bash",
    description: "hangs while cancelling",
    parameters: { type: "object" as const, additionalProperties: true },
    async execute() {
      executions++
      if (executions === 1) {
        started.resolve()
        await release.promise // mengabaikan signal
      }
      return "ok"
    },
  }
  const controller = new AbortController()
  const deps = {
    registry: createToolRegistry([tool]),
    permissions: { check: async () => "allow" as const },
    events: createEventBus(),
    signal: controller.signal,
    state: { history: [], turnCount: 0, stepCount: 0 },
    maxResultTokens: 1000,
  }
  const executor = parallelExecutor({ drainGraceMs: 30 })
  const calls = [{ id: "a", name: "bash", args: { cmd: "sleep 999" } }]

  // Batch 1: tool menggantung; caller membatalkan dan pulang segera.
  const running = executor.execute(calls, deps)
  await started.promise
  controller.abort()
  await expect(running).rejects.toThrow()

  // Batch 2 (signal baru): drain masih macet -> grace 30ms habis -> timeout.
  const fresh = { ...deps, signal: new AbortController().signal }
  const t0 = Date.now()
  await expect(
    executor.execute([{ id: "b", name: "bash", args: { cmd: "echo" } }], fresh),
  ).rejects.toThrow(/still waiting for a previous tool that ignored cancellation/)
  // Bukti grace dipakai (bukan 30 detik penuh).
  expect(Date.now() - t0).toBeLessThan(5_000)
  expect(executions).toBe(1) // batch 2 tidak dieksekusi, hanya menunggu drain

  // Tool yang menggantung akhirnya selesai -> latch reset.
  release.resolve()
  await new Promise((r) => setTimeout(r, 20))

  // Batch 3: tanpa restart sesi, batch baru boleh jalan lagi.
  const result = await executor.execute([{ id: "c", name: "bash", args: { cmd: "echo" } }], {
    ...deps,
    signal: new AbortController().signal,
  })
  expect(result).toHaveLength(1)
  expect(executions).toBe(2)
}, 15_000)
