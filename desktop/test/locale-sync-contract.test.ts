import { expect, test } from "bun:test"
import { readText } from "./eol.ts"

const src = readText(new URL("../src/mainview/index.ts", import.meta.url), "utf8")

function functionBody(name: string): string {
  const start = src.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`missing function ${name}`)
  const end = src.indexOf("\nfunction ", start + 1)
  return src.slice(start, end < 0 ? undefined : end)
}

test("sinkronisasi bahasa memperbarui label statis sidebar, notifikasi, dan splash", () => {
  const syncBody = functionBody("syncStaticLangUi")
  expect(syncBody).toContain("syncSidebarToggleLabel()")
  expect(syncBody).toContain("syncBootSplashCopy()")
  expect(syncBody).toContain('"Notifications" : "Notifikasi"')
  expect(syncBody).toContain("renderWatchBanner()")
  expect(syncBody).toContain("renderRunningBanner()")
  expect(functionBody("syncSidebarLayout")).toContain("syncSidebarToggleLabel()")
  expect(functionBody("syncSidebarToggleLabel")).toContain("Hide sidebar (Ctrl+B)")
  expect(functionBody("syncSidebarToggleLabel")).toContain("Sembunyikan sidebar (Ctrl+B)")
})

test("label Live dan splash tetap mengikuti locale setelah boot", () => {
  const liveBody = functionBody("renderLiveSidebarSection")
  const ariaAt = liveBody.indexOf('elSidebarLive.setAttribute("aria-label"')
  const earlyReturnAt = liveBody.indexOf("if (hasSearch || items.length === 0)")
  expect(ariaAt).toBeGreaterThanOrEqual(0)
  expect(earlyReturnAt).toBeGreaterThan(ariaAt)

  const bootBody = functionBody("syncBootSplashCopy")
  expect(bootBody).toContain('"Try connecting again" : "Coba lagi menghubungkan"')
  expect(src).not.toContain("setBootSplashStatus(tr(")
})
