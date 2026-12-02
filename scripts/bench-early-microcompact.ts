/**
 * [Audit 2026-12-02 / R7] Benchmark offline untuk early microcompact.
 *
 * Bukan gate: hanya memberi angka penghematan pada transkrip sintetis yang
 * meniru sesi panjang (banyak hasil tool besar + beberapa turn terakhir).
 * Jalankan: `bun scripts/bench-early-microcompact.ts`
 *
 * KENAPA sintetis: hasil sesi nyata mengandung data pribadi dan tidak stabil
 * antar mesin; yang ingin diukur adalah efek pemangkasan pada distribusi token,
 * bukan konten tertentu.
 */
import { applyMicrocompact } from "../src/policy/microcompact.ts"

const CHARS_PER_TOKEN = 4
const estimate = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN)

function syntheticTranscript(toolResults: number, resultChars: number) {
  const messages: {
    role: "user" | "assistant" | "tool"
    content: string
    toolCallId?: string
    name?: string
  }[] = [{ role: "user", content: "kerjakan tugas" }]
  for (let i = 0; i < toolResults; i++) {
    messages.push({ role: "assistant", content: `langkah ${i}` })
    messages.push({
      role: "tool",
      toolCallId: `t${i}`,
      name: "bash",
      content: `hasil ${i}\n${"x".repeat(resultChars)}`,
    })
  }
  messages.push({ role: "user", content: "lanjutkan" })
  return messages
}

function totalTokens(messages: readonly { content: unknown }[]): number {
  return messages.reduce((sum, m) => sum + estimate(String(m.content ?? "")), 0)
}

const scenarios = [
  { name: "sesi sedang", toolResults: 40, resultChars: 4_000 },
  { name: "sesi panjang", toolResults: 120, resultChars: 6_000 },
  { name: "sesi ekstrem", toolResults: 250, resultChars: 8_000 },
]

for (const sc of scenarios) {
  const messages = syntheticTranscript(sc.toolResults, sc.resultChars)
  const before = totalTokens(messages)
  const result = applyMicrocompact(messages as never, {
    keepRecent: 5,
    estimateTokens: estimate,
    // Paksa pemangkasan di skenario apa pun: tujuan bench = potensi maksimum.
    minSavingTokens: 1,
    minToolShare: 0.1,
    budgetTokens: before,
  })
  const after = totalTokens(result.messages)
  const pct = before > 0 ? ((before - after) / before) * 100 : 0
  console.log(
    `${sc.name.padEnd(14)} ${String(before).padStart(8)} → ${String(after).padStart(8)} token ` +
      `(-${pct.toFixed(1)}%, ${result.clearedCount} hasil tool dipangkas)`,
  )
}
