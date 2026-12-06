import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

test("publish workflow requires matching semver tag and runs release gates on checked-out ref", async () => {
  const workflow = await readFile(
    join(import.meta.dir, "..", ".github", "workflows", "publish.yml"),
    "utf8",
  )
  expect(workflow).toContain("workflow_dispatch:")
  expect(workflow).toContain("REQUESTED_TAG")
  expect(workflow).toMatch(/ref:\s*\$\{\{[^\n]*refs\/tags\/\{0\}/)
  expect(workflow).toMatch(/git rev-parse.*TAG.*commit/)
  expect(workflow).toMatch(/HEAD_COMMIT/)
  expect(workflow).toContain("bun install --cwd desktop --frozen-lockfile")
  expect(workflow).toContain("GITHUB_REF_TYPE")
  expect(workflow).toContain("GITHUB_EVENT_NAME")
  expect(workflow).toMatch(/!.*TAG.*=~.*\^v\[0-9\]/)
  expect(workflow).toMatch(/TAG.*PKG_VERSION/)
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

test("release-sync check passes and desktop-release workflow covers CLI + Desktop assets", async () => {
  const rootDir = join(import.meta.dir, "..")
  const proc = Bun.spawnSync(["bun", "scripts/release-sync.ts", "--check"], {
    cwd: rootDir,
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(proc.exitCode).toBe(0)

  const desktopRelease = await readFile(
    join(rootDir, ".github", "workflows", "desktop-release.yml"),
    "utf8",
  )
  expect(desktopRelease).toContain("bun run release:check")
  expect(desktopRelease).toContain("bun run gate:pack")
  expect(desktopRelease).toContain("bun run build:stable")
  expect(desktopRelease).toContain("windows-latest")
  expect(desktopRelease).toContain("macos-latest")
  expect(desktopRelease).toContain("ubuntu-latest")
})
