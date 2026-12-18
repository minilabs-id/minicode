import { describe, expect, test } from "bun:test"
import {
  buildProtocol,
  protocolMismatches,
  selectTasks,
  tasksFingerprint,
} from "../bench/protocol.ts"

const task = (id: string, prompt = "p") => ({
  id,
  description: id,
  prompt,
  verify: () => ({ passed: true, detail: "" }),
})

describe("bench/protocol: sidik task & subset", () => {
  test("fingerprint stabil untuk isi sama, berubah bila prompt/verify berubah", () => {
    const a = tasksFingerprint([task("a"), task("b")])
    expect(tasksFingerprint([task("b"), task("a")])).toBe(a)
    expect(tasksFingerprint([task("a", "lain"), task("b")])).not.toBe(a)
    const differentVerify = {
      id: "a",
      prompt: "p",
      verify: () => ({ passed: false, detail: "x" }),
    }
    expect(tasksFingerprint([differentVerify])).not.toBe(tasksFingerprint([task("a")]))
  })

  test("selectTasks mengembalikan semua bila filter kosong", () => {
    const all = [task("a"), task("b")]
    expect(selectTasks(all, undefined).tasks).toHaveLength(2)
    expect(selectTasks(all, "  ").missing).toEqual([])
  })

  test("selectTasks melaporkan id yang tidak dikenal (tidak diam-diam)", () => {
    const picked = selectTasks([task("a"), task("b")], "b,zzz")
    expect(picked.tasks.map((t) => t.id)).toEqual(["b"])
    expect(picked.missing).toEqual(["zzz"])
  })

  test("buildProtocol menyimpan identitas yang menentukan perbandingan", () => {
    const p = buildProtocol({
      fake: false,
      model: "openai::m",
      provider: "openai",
      maxSteps: 40,
      timeoutMs: 300000,
      runsPerTask: 2,
      tasks: [task("a")],
      startedAt: "2026-12-14T00:00:00.000Z",
    })
    expect(p.tasksCount).toBe(1)
    expect(p.tasksHash).toBe(tasksFingerprint([task("a")]))
    expect(p.runsPerTask).toBe(2)
    expect(p.maxSteps).toBe(40)
  })

  test("protocolMismatches menolak artifact yang tak sebanding", () => {
    const base = {
      tasksHash: "aaaa",
      model: "openai::m",
      fake: false,
      runsPerTask: 2,
      maxSteps: 40,
      timeoutMs: 300000,
    }
    expect(protocolMismatches(base, base)).toEqual([])
    expect(protocolMismatches({ ...base, tasksHash: "bbbb" }, base)).toHaveLength(1)
    expect(protocolMismatches({ ...base, model: "x::y" }, base)).toHaveLength(1)
    expect(protocolMismatches({ ...base, fake: true }, base)).toHaveLength(1)
    expect(protocolMismatches({ ...base, runsPerTask: 1 }, base)).toHaveLength(1)
    expect(protocolMismatches({ ...base, maxSteps: 25 }, base).join(" ")).toContain("maxSteps")
    expect(protocolMismatches({ ...base, timeoutMs: 600000 }, base).join(" ")).toContain(
      "timeoutMs",
    )
    expect(protocolMismatches(undefined, base)).toHaveLength(1)
  })
})
