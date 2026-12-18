// D3: `ask_user` di AUTO hanya untuk operator interaktif (broker tanya daemon /
// TTY prompt), dibatasi 5 per turn; headless tetap deny dan diarahkan ke
// `submit_result.blocked_on_user`.

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyWorkModeFilter, workModeVisible } from "../src/app/tool-layer.ts"
import { createPermissionHandler } from "../src/policy/permission.ts"

const roots: string[] = []
afterAll(() => {
  for (const d of roots.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {}
  }
})

function ws(): string {
  const dir = mkdtempSync(join(tmpdir(), "mc-auto-ask-"))
  roots.push(dir)
  return dir
}

function askCall(id: string) {
  return { id, name: "ask_user", args: { question: "Pilih A atau B?" } } as never
}

describe("D3: ask_user di AUTO", () => {
  test("headless (tanpa broker operator/TTY) → deny dengan arahan needs_input", async () => {
    const h = createPermissionHandler({ mode: "auto", root: ws() })
    const c = askCall("a1")
    expect(await h.check(c, {} as never)).toBe("deny")
    expect(h.describeDenial?.(c) ?? "").toContain("blocked_on_user")
  })

  test("broker tanya daemon (allowNonTtyAsk) → allow", async () => {
    const h = createPermissionHandler({ mode: "auto", root: ws(), allowNonTtyAsk: true })
    expect(await h.check(askCall("b1"), {} as never)).toBe("allow")
  })

  test("batas 5 per turn; turn baru (signal baru) direset", async () => {
    const h = createPermissionHandler({ mode: "auto", root: ws(), allowNonTtyAsk: true })
    const ac1 = new AbortController()
    for (let i = 0; i < 5; i++) {
      expect(await h.check(askCall(`c${i}`), { signal: ac1.signal } as never)).toBe("allow")
    }
    const over = askCall("c-over")
    expect(await h.check(over, { signal: ac1.signal } as never)).toBe("deny")
    expect(h.describeDenial?.(over) ?? "").toContain("limit")
    const ac2 = new AbortController()
    expect(await h.check(askCall("d1"), { signal: ac2.signal } as never)).toBe("allow")
  })
})

describe("visibilitas ask_user di tool-layer", () => {
  test("default (headless) tetap tersembunyi di AUTO; interactiveAsk menampilkannya", () => {
    expect(workModeVisible("ask_user", "EXECUTE", "auto")).toBe(false)
    expect(workModeVisible("ask_user", "EXECUTE", "auto", { interactiveAsk: true })).toBe(true)
    const tool = { name: "ask_user" } as never
    expect(applyWorkModeFilter([tool], "EXECUTE", "auto")).toHaveLength(0)
    expect(applyWorkModeFilter([tool], "EXECUTE", "auto", { interactiveAsk: true })).toHaveLength(1)
  })
})
