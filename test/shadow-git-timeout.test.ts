// P3 (2026-12-21): checkpoint shadow-git timeout 60 dtk (bukan 20 dtk) +
// override env berbatas untuk repo besar yang `git add -A`-nya lambat.
import { afterEach, expect, test } from "bun:test"
import { LIMITS } from "../src/constants.ts"
import { shadowGitTimeoutMs } from "../src/session/shadow-git.ts"

const orig = process.env.MINICODE_SHADOW_GIT_TIMEOUT_MS

afterEach(() => {
  if (orig === undefined) delete process.env.MINICODE_SHADOW_GIT_TIMEOUT_MS
  else process.env.MINICODE_SHADOW_GIT_TIMEOUT_MS = orig
})

test("default shadow-git timeout minimal 60 dtk", () => {
  delete process.env.MINICODE_SHADOW_GIT_TIMEOUT_MS
  expect(LIMITS.SHADOW_GIT_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000)
  expect(shadowGitTimeoutMs()).toBe(LIMITS.SHADOW_GIT_TIMEOUT_MS)
})

test("override env dipakai dan dijepit ke rentang aman 5–300 dtk", () => {
  process.env.MINICODE_SHADOW_GIT_TIMEOUT_MS = "90000"
  expect(shadowGitTimeoutMs()).toBe(90_000)
  process.env.MINICODE_SHADOW_GIT_TIMEOUT_MS = "1"
  expect(shadowGitTimeoutMs()).toBe(5_000)
  process.env.MINICODE_SHADOW_GIT_TIMEOUT_MS = "999999"
  expect(shadowGitTimeoutMs()).toBe(300_000)
  process.env.MINICODE_SHADOW_GIT_TIMEOUT_MS = "bukan-angka"
  expect(shadowGitTimeoutMs()).toBe(LIMITS.SHADOW_GIT_TIMEOUT_MS)
})
