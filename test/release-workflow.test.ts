import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

test("publish workflow requires matching semver tag and runs release gates on checked-out ref", async () => {
  const workflow = await readFile(
    join(import.meta.dir, "..", ".github", "workflows", "publish.yml"),
    "utf8",
  )
  expect(workflow).toContain("GITHUB_REF_TYPE")
  expect(workflow).toMatch(/GITHUB_REF_TYPE.*!=.*tag/)
  expect(workflow).toMatch(/refs\/tags\/v\[0-9\]/)
  expect(workflow).toMatch(/refs\/tags\/v\$\{PKG_VERSION\}/)
  expect(workflow).toContain("bun x tsc --noEmit")
  expect(workflow).toContain("bun run lint")
  // `bun test` hanya muncul di komentar publish.yml; gate:coverage-lah yang
  // menjalankan suite penuh. Periksa langkah aktif + sumber gate, bukan komentar.
  const activeWorkflow = workflow
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
  expect(activeWorkflow).toMatch(/run: bun run gate:coverage\b/)
  const coverageGate = await readFile(
    join(import.meta.dir, "..", "scripts", "coverage-gate.ts"),
    "utf8",
  )
  expect(coverageGate).toContain('"test", "--coverage"')
  expect(workflow).toContain("bun run gate:pack")
  expect(workflow).toContain("bun run audit:harness")
})
