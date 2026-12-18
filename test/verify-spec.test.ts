import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runVerifySpec } from "../src/policy/verifier.ts"

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "minicode-verify-spec-"))
  await writeFile(join(dir, "ok.js"), "console.log('(pass) ok')\n")
  await writeFile(
    join(dir, "fail.js"),
    ["console.log('(fail) suite > gagal satu [1.20ms]')", "process.exit(1)"].join("\n"),
  )
  await writeFile(join(dir, "slow.js"), "setTimeout(() => console.log('late'), 5000)\n")
  return dir
}

describe("verifier: rangkaian multi-perintah", () => {
  test("semua lolos = ok, satu run per perintah", async () => {
    const dir = await project()
    try {
      const res = await runVerifySpec(
        [
          { id: "a", run: "bun ok.js" },
          { id: "b", run: "bun ok.js", parser: "bun" },
        ],
        dir,
      )
      expect(res.ok).toBe(true)
      expect(res.runs?.map((r) => r.id)).toEqual(["a", "b"])
      expect(res.output).toContain("[verify] a: ok")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("fail-fast: berhenti di kegagalan pertama & nama test terparse", async () => {
    const dir = await project()
    try {
      const res = await runVerifySpec(
        [
          { id: "typecheck", run: "bun ok.js" },
          { id: "test", run: "bun fail.js", parser: "bun" },
          { id: "setelah", run: "bun ok.js" },
        ],
        dir,
      )
      expect(res.ok).toBe(false)
      expect(res.runs?.map((r) => r.id)).toEqual(["typecheck", "test"])
      expect(res.runs?.[1]?.failures[0]?.name).toContain("gagal satu")
      expect(res.output).toContain("gagal satu")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("mode always: semua perintah dijalankan walau ada kegagalan", async () => {
    const dir = await project()
    try {
      const res = await runVerifySpec(
        [
          { id: "satu", run: "bun fail.js", parser: "bun" },
          { id: "dua", run: "bun ok.js" },
        ],
        dir,
        { mode: "always" },
      )
      expect(res.runs).toHaveLength(2)
      expect(res.ok).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("timeout per perintah ditandai, bukan digantung", async () => {
    const dir = await project()
    try {
      const res = await runVerifySpec([{ id: "slow", run: "bun slow.js", timeoutMs: 100 }], dir)
      expect(res.ok).toBe(false)
      expect(res.runs?.[0]?.timedOut).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)

  test("tanpa perintah = ok tanpa menjalankan apa pun", async () => {
    const res = await runVerifySpec([], process.cwd())
    expect(res.ok).toBe(true)
    expect(res.runs).toEqual([])
    expect(res.output).toBe("")
  })
})
