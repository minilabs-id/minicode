import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { validateWorkspaceRoots } from "../src/app/session.ts"
import { requireToolCwd, resolveToolPath } from "../src/tools/context.ts"

describe("tool workspace context", () => {
  test("uses only the runtime-provided workspace root", () => {
    expect(requireToolCwd({ cwd: "C:\\workspace\\project" })).toBe("C:\\workspace\\project")
  })

  test("missing or empty root fails closed instead of falling back to process cwd", () => {
    expect(() => requireToolCwd({})).toThrow("ToolContext.cwd is required")
    expect(() => requireToolCwd({ cwd: "" })).toThrow("ToolContext.cwd is required")
  })

  test("additional root aliases resolve only in full-access mode (ASK/AUTO/unrestricted)", () => {
    const primary = join(tmpdir(), "mc-primary-fixture")
    const labs = join(tmpdir(), "mc-labs-fixture")
    const context = {
      cwd: primary,
      permissionMode: "ask",
      workspaceRoots: [{ id: "labs", path: labs }],
    }
    expect(resolveToolPath("@labs/docs/README.md", context)).toMatchObject({
      path: join(labs, "docs", "README.md"),
      root: labs,
      workspaceId: "labs",
      relaxed: false,
    })
    for (const mode of ["auto", "unrestricted"]) {
      expect(
        resolveToolPath("@labs/docs/README.md", { ...context, permissionMode: mode }).workspaceId,
      ).toBe("labs")
    }
    expect(() => resolveToolPath("@labs/../outside.txt", context)).toThrow("invalid path")
    expect(() =>
      resolveToolPath("@labs/docs/README.md", { ...context, permissionMode: "readonly" }),
    ).toThrow("unknown or unavailable workspace alias")
  })

  test("full-access modes accept absolute and relative paths outside the primary root", () => {
    const primary = join(tmpdir(), "mc-primary-fixture")
    const labs = join(tmpdir(), "mc-labs-fixture")
    const context = {
      cwd: primary,
      permissionMode: "auto",
      workspaceRoots: [{ id: "labs", path: labs }],
    }
    expect(resolveToolPath(join(labs, "README.md"), context)).toMatchObject({
      path: join(labs, "README.md"),
      root: primary,
      workspaceId: "primary",
      relaxed: true,
    })
    expect(resolveToolPath(relative(primary, join(labs, "README.md")), context).path).toBe(
      join(labs, "README.md"),
    )
    expect(resolveToolPath("@labs/README.md", context).workspaceId).toBe("labs")
    expect(() =>
      resolveToolPath(join(labs, "README.md"), { ...context, permissionMode: "readonly" }),
    ).toThrow("outside workspace")
  })

  test("session accepts additional roots in full-access EXECUTE and rejects others/duplicates", async () => {
    const primary = await mkdtemp(join(tmpdir(), "mc-primary-root-"))
    const extra = await mkdtemp(join(tmpdir(), "mc-extra-root-"))
    try {
      await expect(
        validateWorkspaceRoots([{ id: "labs", path: extra }], primary, "readonly", "EXECUTE"),
      ).rejects.toThrow("require full-access")
      await expect(
        validateWorkspaceRoots([{ id: "labs", path: extra }], primary, "ask", "DISCUSS"),
      ).rejects.toThrow("require full-access")
      expect(
        await validateWorkspaceRoots([{ id: "labs", path: extra }], primary, "auto", "EXECUTE"),
      ).toEqual([
        {
          id: "labs",
          path: await import("node:fs/promises").then(({ realpath }) => realpath(extra)),
        },
      ])
      await expect(
        validateWorkspaceRoots([{ id: "bad/id", path: extra }], primary, "unrestricted", "EXECUTE"),
      ).rejects.toThrow("workspace root IDs must be unique")
      await expect(
        validateWorkspaceRoots(
          [
            { id: "first", path: extra },
            { id: "second", path: extra },
          ],
          primary,
          "unrestricted",
          "EXECUTE",
        ),
      ).rejects.toThrow("workspace root paths")
      const nested = join(extra, "nested")
      await mkdir(nested)
      await expect(
        validateWorkspaceRoots(
          [
            { id: "parent", path: extra },
            { id: "nested", path: nested },
          ],
          primary,
          "unrestricted",
          "EXECUTE",
        ),
      ).rejects.toThrow("non-overlapping")
      await expect(
        validateWorkspaceRoots(
          Array.from({ length: 5 }, (_, i) => ({ id: `root-${i}`, path: extra })),
          primary,
          "unrestricted",
          "EXECUTE",
        ),
      ).rejects.toThrow("at most 4 additional workspace roots")
    } finally {
      await rm(primary, { recursive: true, force: true })
      await rm(extra, { recursive: true, force: true })
    }
  })
})
