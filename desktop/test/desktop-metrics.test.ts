import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  desktopMetricsPath,
  readDesktopMetrics,
  recordDesktopMetric,
  roundMetricMs,
} from "../src/bun/desktop-metrics.ts"

const dirs: string[] = []
const prevHome = process.env.MINICODE_HOME
const prevFlag = process.env.MINICODE_DESKTOP_METRICS

afterEach(() => {
  if (prevHome === undefined) delete process.env.MINICODE_HOME
  else process.env.MINICODE_HOME = prevHome
  if (prevFlag === undefined) delete process.env.MINICODE_DESKTOP_METRICS
  else process.env.MINICODE_DESKTOP_METRICS = prevFlag
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe("metrik Desktop Fase 6", () => {
  test("opt-in: tanpa flag tidak menulis; dengan flag JSONL valid dan tahan baris rusak", () => {
    const home = mkdtempSync(join(tmpdir(), "mc-desktop-metrics-"))
    dirs.push(home)
    process.env.MINICODE_HOME = home

    delete process.env.MINICODE_DESKTOP_METRICS
    expect(desktopMetricsPath()).toBe(join(home, ".minicode", "desktop-metrics.jsonl"))
    recordDesktopMetric({ metric: "boot_ms", ms: 1.23, phase: "peek" })
    expect(existsSync(desktopMetricsPath())).toBe(false)

    process.env.MINICODE_DESKTOP_METRICS = "1"
    recordDesktopMetric({ metric: "boot_ms", ms: 12.34, phase: "peek", sid: "s1" })
    recordDesktopMetric({ metric: "peek_ms", ms: 5, sid: "s1", messages: 4 })
    recordDesktopMetric({ metric: "spawn_reason", reason: "prompt", ms: 900 })
    recordDesktopMetric({
      metric: "phase_transition",
      from: "peek",
      to: "live",
      reason: "first-prompt",
    })
    // Satu baris korup tidak boleh menjatuhkan pembaca diagnostik.
    appendFileSync(desktopMetricsPath(), "bukan-json\n", "utf8")

    const rows = readDesktopMetrics()
    expect(rows.map((row) => row.metric)).toEqual([
      "boot_ms",
      "peek_ms",
      "spawn_reason",
      "phase_transition",
    ])
    expect(rows[0]?.phase).toBe("peek")
    expect(rows[2]?.reason).toBe("prompt")
    expect(rows[3]?.from).toBe("peek")
    expect(rows[3]?.to).toBe("live")
    expect(typeof rows[0]?.ts).toBe("number")
    expect(roundMetricMs(1.26)).toBe(1.3)
  })
})
