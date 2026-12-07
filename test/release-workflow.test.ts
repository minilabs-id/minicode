import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

test("npm publish is reusable, tag-bound, and gated behind platform builds", async () => {
  const rootDir = join(import.meta.dir, "..")
  const workflow = await readFile(join(rootDir, ".github", "workflows", "publish.yml"), "utf8")
  expect(workflow).toContain("workflow_call:")
  expect(workflow).not.toContain("push:")
  expect(workflow).toContain("GITHUB_REF_TYPE")
  expect(workflow).toContain("TAG_COMMIT")
  expect(workflow).toContain("HEAD_COMMIT")
  expect(workflow).toContain("bun install --cwd desktop --frozen-lockfile")
  expect(workflow).toContain("bun x tsc --noEmit")
  expect(workflow).toContain("bun run lint")
  expect(workflow).toContain("bun run gate:coverage")
  expect(workflow).toContain("bun run gate:pack")
  expect(workflow).toContain("bun run gate:bash")
  expect(workflow).toContain("bun run bench:smoke")
  expect(workflow).toContain("bun run audit:harness")
  expect(workflow).toContain("npm publish --access public --provenance")

  const desktopRelease = await readFile(
    join(rootDir, ".github", "workflows", "desktop-release.yml"),
    "utf8",
  )
  expect(desktopRelease).toContain("needs: [release-cli-tarball, build-desktop]")
  expect(desktopRelease).toContain("uses: ./.github/workflows/publish.yml")
  expect(desktopRelease).toContain("needs: publish-github-release")
  expect(desktopRelease).toContain(
    "needs: [release-cli-tarball, build-desktop, verify-windows-headless]",
  )
})

test("release workflow validates packages and smoke-tests Windows before npm publish", async () => {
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
  expect(desktopRelease).toContain("pull_request:")
  expect(desktopRelease).toContain("bun run release:check")
  const prepareDevkit = "node ./node_modules/electrobun/bin/electrobun.cjs prepare"
  expect(desktopRelease).toContain(prepareDevkit)
  expect(desktopRelease.indexOf(prepareDevkit)).toBeLessThan(
    desktopRelease.indexOf("Typecheck & test Desktop"),
  )
  expect(desktopRelease).toContain("bun run gate:pack")
  expect(desktopRelease).toContain("bun run build:stable")
  expect(desktopRelease).toContain("windows-latest")
  expect(desktopRelease).toContain("ubuntu-latest")
  expect(desktopRelease).not.toContain("macos-latest")
  expect(desktopRelease).toContain("Verify Windows installers")
  expect(desktopRelease).toContain("win-x64-MiniCode-Headless-Setup.exe")
  expect(desktopRelease).toContain("$headless --help")
  expect(desktopRelease).toContain("MiniCode-Setup.tar.zst")
  expect(desktopRelease).toContain("Verify Linux installer archive")
  expect(desktopRelease).toContain("linux-x64-MiniCode-Setup.tar.gz")
  expect(desktopRelease).toContain("$installer --json")
  expect(desktopRelease).toContain("$uninstaller --quiet")
  expect(desktopRelease).toContain("function Stop-InstalledAppProcesses")
  expect(desktopRelease).toContain("$appRootPrefix")
  expect(desktopRelease).toContain("$cleanupDeadline = [DateTime]::UtcNow.AddSeconds(15)")
  expect(desktopRelease).toContain("Quiet uninstall left the application launcher behind")
  expect(desktopRelease).toContain("SHA256SUMS-release.txt")
})
