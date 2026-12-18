// Protokol bench: identitas yang membuat dua artifact boleh dibandingkan.
//
// KENAPA: angka "resolve rate" tanpa protokol tidak bisa dipakai untuk
// menyimpulkan apa pun — model, batas langkah, timeout, dan isi task semuanya
// mengubah hasil. Audit leaderboard coding-agent (arXiv 2612.00693) menunjukkan
// perbandingan baru sah bila protokol/versi cocok dan run berpasangan.
// Karena itu artifact menyimpan blok `protocol`, dan gate regresi menolak
// membandingkan dua artifact dengan `tasksHash`/model yang berbeda.

import { createHash } from "node:crypto"

export interface BenchTaskLike {
  readonly id: string
  readonly prompt: string
  readonly verify: unknown
}

export interface BenchProtocol {
  harnessSha: string | null
  fake: boolean
  model: string | null
  provider: string | null
  maxSteps: number | null
  timeoutMs: number | null
  runsPerTask: number
  tasksHash: string
  tasksCount: number
  judgeModel: string | null
  startedAt: string
}

/**
 * Sidik isi baterai task: id + prompt + sumber `verify`. Perubahan apa pun
 * pada ketiganya berarti angka lama tidak sebanding lagi.
 */
export function tasksFingerprint(tasks: readonly BenchTaskLike[]): string {
  const stable = tasks
    .map((t) => `${t.id}\u0000${t.prompt}\u0000${String(t.verify)}`)
    .sort()
    .join("\u0001")
  return createHash("sha256").update(stable).digest("hex").slice(0, 16)
}

/** Filter subset (`--only a,b,c`) dengan laporan id yang tidak dikenal. */
export function selectTasks<T extends BenchTaskLike>(
  tasks: readonly T[],
  only: string | undefined,
): { tasks: T[]; missing: string[] } {
  const wanted = (only ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  if (wanted.length === 0) return { tasks: [...tasks], missing: [] }
  const set = new Set(wanted)
  const picked = tasks.filter((t) => set.has(t.id))
  const found = new Set(picked.map((t) => t.id))
  return { tasks: picked, missing: wanted.filter((id) => !found.has(id)) }
}

export function buildProtocol(input: {
  harnessSha?: string | null
  fake: boolean
  model?: string | null
  provider?: string | null
  maxSteps?: number | null
  timeoutMs?: number | null
  runsPerTask: number
  tasks: readonly BenchTaskLike[]
  judgeModel?: string | null
  startedAt: string
}): BenchProtocol {
  return {
    harnessSha: input.harnessSha ?? null,
    fake: input.fake,
    model: input.model ?? null,
    provider: input.provider ?? null,
    maxSteps: input.maxSteps ?? null,
    timeoutMs: input.timeoutMs ?? null,
    runsPerTask: input.runsPerTask,
    tasksHash: tasksFingerprint(input.tasks),
    tasksCount: input.tasks.length,
    judgeModel: input.judgeModel ?? null,
    startedAt: input.startedAt,
  }
}

/** Dua artifact sebanding? Kembalikan alasan bila tidak. */
export function protocolMismatches(
  current: Partial<BenchProtocol> | undefined,
  baseline: Partial<BenchProtocol> | undefined,
): string[] {
  const out: string[] = []
  if (!current || !baseline) {
    out.push("protokol hilang di salah satu artifact (jalankan ulang dengan runner terbaru)")
    return out
  }
  if (current.tasksHash !== baseline.tasksHash)
    out.push(`tasksHash beda (${current.tasksHash ?? "?"} vs ${baseline.tasksHash ?? "?"})`)
  if ((current.model ?? null) !== (baseline.model ?? null))
    out.push(`model beda (${current.model ?? "?"} vs ${baseline.model ?? "?"})`)
  if ((current.maxSteps ?? null) !== (baseline.maxSteps ?? null))
    out.push(`maxSteps beda (${current.maxSteps ?? "?"} vs ${baseline.maxSteps ?? "?"})`)
  if ((current.timeoutMs ?? null) !== (baseline.timeoutMs ?? null))
    out.push(`timeoutMs beda (${current.timeoutMs ?? "?"} vs ${baseline.timeoutMs ?? "?"})`)
  if (current.fake !== false || baseline.fake !== false)
    out.push("artifact --fake tidak boleh dipakai sebagai baseline/regresi")
  if ((current.runsPerTask ?? 0) < 2) out.push(`runsPerTask ${current.runsPerTask ?? 0} < 2`)
  return out
}
