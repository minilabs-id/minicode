import { describe, expect, test } from "bun:test"
import { estimateMessages, estimateMessagesDual } from "#minicore/core/tokens.ts"
import type { Message } from "#minicore/core/types.ts"
import { createCalibratedEstimator, minicodeEstimator } from "../src/policy/context.ts"

describe("token dual-count parity", () => {
  test("calibrated factor >1 identik dengan estimator kalibrasi lama", () => {
    const messages: Message[] = [
      { role: "user", content: `Halo 🌱 世界\n${"kode: {a:1}\n".repeat(40)}` },
      {
        role: "assistant",
        content: "```ts\nconst x = 1\n```\n".repeat(20),
        reasoning: `analisis ${"x".repeat(200)}`,
      },
      { role: "tool", name: "read_file", toolCallId: "t1", content: "hasil\n".repeat(100) },
    ]
    const cal = createCalibratedEstimator()
    // factor = 2.5 setelah observasi provider
    cal.observeProviderUsage({ localEstimatedTokens: 100, providerInputTokens: 250 })
    const factor = cal.snapshot().factor
    expect(factor).toBeGreaterThan(1)
    const expected = estimateMessages(messages, cal.estimator)
    const dual = estimateMessagesDual(messages, minicodeEstimator, factor)
    expect(dual.calibrated).toBe(expected)
    // Cache dual: pemanggilan kedua tetap nilai sama.
    expect(estimateMessagesDual(messages, minicodeEstimator, factor).calibrated).toBe(expected)
  })
})
