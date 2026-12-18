import { describe, expect, test } from "bun:test"
import { shouldFallbackStandaloneOnNoProvider } from "../cli/daemon-tui-session.ts"
import { NoProviderError } from "../src/app/provider-layer.ts"

describe("fallback standalone saat daemon belum punya provider", () => {
  test("NoProviderError di REPL TTY → fallback ke standalone (wizard bisa jalan)", () => {
    expect(
      shouldFallbackStandaloneOnNoProvider(new NoProviderError("no provider configured"), {
        enterRepl: true,
        stdinIsTTY: true,
      }),
    ).toBe(true)
  })

  test("NoProviderError dengan prompt di TTY → fallback", () => {
    expect(
      shouldFallbackStandaloneOnNoProvider(new NoProviderError("no provider configured"), {
        enterRepl: false,
        prompt: "hello",
        stdinIsTTY: true,
      }),
    ).toBe(true)
  })

  test("NoProviderError headless/non-TTY → tidak fallback", () => {
    expect(
      shouldFallbackStandaloneOnNoProvider(new NoProviderError("no provider configured"), {
        enterRepl: false,
        stdinIsTTY: false,
      }),
    ).toBe(false)
  })

  test("error lain → tidak fallback", () => {
    expect(
      shouldFallbackStandaloneOnNoProvider(new Error("lease lost"), {
        enterRepl: true,
        stdinIsTTY: true,
      }),
    ).toBe(false)
  })
})
