import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LIMITS } from "../src/constants.ts"
import {
  detectVerifyCommands,
  normalizeVerifyMode,
  normalizeVerifySpecs,
} from "../src/policy/verify-detect.ts"

async function fixture(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "minicode-verify-detect-"))
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content)
  return dir
}

describe("verify-detect: deteksi per proyek", () => {
  test("Node: scripts typecheck→lint→test berurutan", async () => {
    const dir = await fixture({
      "package.json": JSON.stringify({
        scripts: { test: "bun test", typecheck: "tsc --noEmit", lint: "biome check" },
      }),
    })
    try {
      const specs = detectVerifyCommands(dir)
      expect(specs.map((s) => s.id)).toEqual(["typecheck", "lint", "test"])
      expect(specs[0]?.run).toBe("bun run typecheck")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("tsconfig tanpa scripts → tsc", async () => {
    const dir = await fixture({ "tsconfig.json": "{}" })
    try {
      expect(detectVerifyCommands(dir).map((s) => s.run)).toEqual(["bun x tsc --noEmit"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("Python: pyproject → pytest", async () => {
    const dir = await fixture({ "pyproject.toml": "[tool.pytest.ini_options]\n" })
    try {
      const specs = detectVerifyCommands(dir)
      expect(specs).toHaveLength(1)
      expect(specs[0]).toMatchObject({ id: "pytest", parser: "pytest" })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("Rust + Go + Makefile check", async () => {
    const dir = await fixture({
      "Cargo.toml": "[package]\nname='x'\n",
      "go.mod": "module example.com/x\n",
      Makefile: "check:\n\techo ok\n",
    })
    try {
      expect(detectVerifyCommands(dir).map((s) => s.id)).toEqual([
        "cargo-test",
        "go-test",
        "make-check",
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("direktori kosong = tanpa verify (jangan mengarang)", async () => {
    const dir = await fixture({})
    try {
      expect(detectVerifyCommands(dir)).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("verify-detect: normalisasi config", () => {
  test("string tunggal lama tetap jalan", () => {
    expect(normalizeVerifySpecs("bun test")).toEqual([{ id: "verify", run: "bun test" }])
  })

  test("array string & objek, plus parser/timeout", () => {
    const specs = normalizeVerifySpecs([
      "bun run typecheck",
      { id: "test", run: "bun test", parser: "bun", timeoutMs: 120000 },
    ])
    expect(specs).toHaveLength(2)
    expect(specs[1]).toMatchObject({ id: "test", parser: "bun", timeoutMs: 120000 })
  })

  test("bentuk nested { commands } diterima", () => {
    expect(normalizeVerifySpecs({ commands: ["a", "b"] }).map((s) => s.run)).toEqual(["a", "b"])
  })

  test("entri kosong dibuang & jumlah dibatasi", () => {
    expect(normalizeVerifySpecs(["", "  "])).toEqual([])
    const many = Array.from({ length: LIMITS.VERIFY_MAX_COMMANDS + 5 }, (_, i) => `cmd${i}`)
    expect(normalizeVerifySpecs(many)).toHaveLength(LIMITS.VERIFY_MAX_COMMANDS)
  })

  test("mode hanya fail-fast/always", () => {
    expect(normalizeVerifyMode("always")).toBe("always")
    expect(normalizeVerifyMode("FAIL-FAST")).toBe("fail-fast")
    expect(normalizeVerifyMode("kadang")).toBeUndefined()
    expect(normalizeVerifyMode(undefined)).toBeUndefined()
  })
})
