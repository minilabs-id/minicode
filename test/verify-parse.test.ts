import { describe, expect, test } from "bun:test"
import { formatVerifyFailures, parseTestOutput } from "../src/policy/verify-parse.ts"

describe("verify-parse: bentuk keluaran test → daftar gagal", () => {
  test("bun: '(fail) suite > nama' + ringkasan", () => {
    const out = parseTestOutput(
      ["(pass) ok", "(fail) suite > gagal satu [1.20ms]", "2 pass", "1 fail"].join("\n"),
      "bun",
    )
    expect(out.failures).toHaveLength(1)
    expect(out.failures[0]?.name).toContain("gagal satu")
  })

  test("pytest: FAILED file::test - pesan", () => {
    const out = parseTestOutput(
      "FAILED tests/test_a.py::test_x - AssertionError: 1 != 2\n1 passed, 1 failed",
      "pytest",
    )
    expect(out.failures[0]?.file).toBe("tests/test_a.py")
    expect(out.failures[0]?.name).toBe("test_x")
    expect(out.failures[0]?.message).toContain("AssertionError")
    expect(out.counts).toEqual({ pass: 1, fail: 1 })
  })

  test("go: '--- FAIL: TestX'", () => {
    const out = parseTestOutput("--- FAIL: TestAlpha (0.00s)\n--- FAIL: TestBeta", "go")
    expect(out.failures.map((f) => f.name)).toEqual(["TestAlpha", "TestBeta"])
  })

  test("cargo: blok failures", () => {
    const text = [
      "running 2 tests",
      "test a ... ok",
      "test b ... FAILED",
      "",
      "failures:",
      "",
      "    b",
      "",
      "test result: FAILED. 1 passed; 1 failed",
    ].join("\n")
    const out = parseTestOutput(text, "cargo")
    expect(out.failures.map((f) => f.name)).toEqual(["b"])
    expect(out.counts).toEqual({ pass: 1, fail: 1 })
  })

  test("TAP: 'not ok N - nama'", () => {
    const out = parseTestOutput("1..2\nok 1 - a\nnot ok 2 - b", "tap")
    expect(out.failures.map((f) => f.name)).toEqual(["b"])
  })

  test("JUnit XML: testcase dengan <failure>", () => {
    const xml = [
      '<testsuite><testcase name="a" classname="S"><failure message="boom">trace</failure></testcase>',
      '<testcase name="b" classname="S"/></testsuite>',
    ].join("")
    const out = parseTestOutput(xml, "junit")
    expect(out.failures).toHaveLength(1)
    expect(out.failures[0]?.name).toBe("a")
    expect(out.failures[0]?.message).toContain("boom")
    expect(out.counts).toEqual({ pass: 1, fail: 1 })
  })

  test("tanpa pola dikenali = failures kosong (bukan klaim lulus)", () => {
    const out = parseTestOutput("segfault tanpa format test", "bun")
    expect(out.failures).toEqual([])
    expect(out.truncated).toBe(false)
  })

  test("dibatasi 20 kegagalan + penanda truncated", () => {
    const text = Array.from({ length: 30 }, (_, i) => `(fail) t${i}`).join("\n")
    const out = parseTestOutput(text, "bun")
    expect(out.failures).toHaveLength(20)
    expect(out.truncated).toBe(true)
  })

  test("formatVerifyFailures ringkas & aman saat kosong", () => {
    expect(formatVerifyFailures([], { pass: 1, fail: 0 })).toBe("counts: 1 passed, 0 failed")
    const text = formatVerifyFailures([{ name: "x", message: "y" }])
    expect(text).toBe("- x — y")
  })
})
