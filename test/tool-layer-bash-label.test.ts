import { expect, test } from "bun:test"
import { validateArgs } from "#minicore"
import { setupToolLayer } from "../src/app/tool-layer.ts"

// [Audit 2026-12-01] Instans bash produksi (`createBashJobTools`) dulu melewati
// `withActivityLabel`, sehingga schema kehilangan `label` padahal system prompt
// menyuruh model mengirimnya (3x `unknown property: label` di sesi 56136f35).
// Test ini mengunci bahwa rebind produksi tetap membawa `label` dan validasi
// menerimanya.
test("bash produksi membawa label dan validasi menerimanya", async () => {
  const { sessionTools } = await setupToolLayer(
    { providers: [] } as never,
    "full",
    undefined,
    undefined,
    "sid_label_test",
  )
  const bash = sessionTools.find((t) => t.name === "bash")
  expect(bash).toBeDefined()
  const props = bash?.parameters?.properties as Record<string, unknown> | undefined
  expect(props?.label).toBeDefined()

  const parsed = validateArgs(bash!.parameters, { cmd: "echo hi", label: "uji label" })
  expect(parsed.ok).toBe(true)
})
