import { performance } from "node:perf_hooks"
import { applyDomainEventToStore, applyLiveDeltaToStore, createInitialDesktopStore } from "../src/mainview/store.ts"
import { renderMarkdownHtml } from "../src/mainview/markdown.ts"

function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0
}

function createHistory(turnCount: number) {
  const state = createInitialDesktopStore()
  let seq = 0
  for (let turnId = 1; turnId <= turnCount; turnId++) {
    const ts = 1_000 + turnId
    applyDomainEventToStore(state, seq++, "LIVE", {
      type: "user.message",
      turnId,
      text: `Fixture prompt ${turnId}`,
      ts,
    })
    applyDomainEventToStore(
      state,
      seq++,
      "LIVE",
      turnId === turnCount
        ? { type: "turn.started", turnId, ts: ts + 1 }
        : { type: "turn.completed", turnId, summary: { durationMs: 12 }, ts: ts + 12 },
    )
  }
  return state
}

function measureMarkdown(sizeBytes: number): number[] {
  const paragraph = "A short response paragraph checks markdown parsing without external data.\n\n"
  const source = paragraph.repeat(Math.ceil(sizeBytes / paragraph.length)).slice(0, sizeBytes)
  for (let i = 0; i < 5; i++) renderMarkdownHtml(source)
  const samples: number[] = []
  for (let i = 0; i < 30; i++) {
    const start = performance.now()
    renderMarkdownHtml(source)
    samples.push(performance.now() - start)
  }
  return samples
}

const deltaCount = 120
const deltaText = "token "
const storeResults = []
for (const turnCount of [50, 250, 1_000]) {
  const state = createHistory(turnCount)
  for (let i = 0; i < 20; i++) {
    applyLiveDeltaToStore(state, {
      sid: "ui-benchmark",
      turnId: turnCount,
      textDelta: deltaText,
      ts: 1_900 + i,
    })
  }
  const samples: number[] = []
  for (let i = 0; i < deltaCount; i++) {
    const start = performance.now()
    applyLiveDeltaToStore(state, {
      sid: "ui-benchmark",
      turnId: turnCount,
      textDelta: deltaText,
      ts: 2_000 + i,
    })
    samples.push(performance.now() - start)
  }
  storeResults.push({
    turns: turnCount,
    deltas: deltaCount,
    p50Ms: Number(percentile(samples, 0.5).toFixed(3)),
    p95Ms: Number(percentile(samples, 0.95).toFixed(3)),
    p99Ms: Number(percentile(samples, 0.99).toFixed(3)),
    lastTurnTextBytes: state.turns.at(-1)?.assistantText.length ?? 0,
  })
}

const markdownResults = [1_000, 10_000, 50_000].map((sizeBytes) => {
  const samples = measureMarkdown(sizeBytes)
  return {
    sourceBytes: sizeBytes,
    iterations: samples.length,
    p50Ms: Number(percentile(samples, 0.5).toFixed(3)),
    p95Ms: Number(percentile(samples, 0.95).toFixed(3)),
  }
})

console.log(JSON.stringify({
  note: "Pure reducer and markdown CPU timings only; this does not measure WebView DOM/layout/paint.",
  storeResults,
  markdownResults,
}, null, 2))
