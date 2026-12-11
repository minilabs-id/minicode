// Isolasi keystore OS untuk test yang menyentuh saveProvider/detectAndSave
// (jalur `local-keystore:` menulis apiKey ke store global user).
//
// Tanpa isolasi, test bergantung pada kondisi mesin dev: store global nyata +
// lock lintas proses + powershell DPAPI. Kunci lock yang tertinggal (proses
// crash) membuat SEMUA tulis keystore gagal fail-closed — test jadi rapuh
// meski produk berperilaku benar. Pola sama dengan keystore.test.ts:
// MINICODE_HOME tmp (storePath dibaca per panggilan, bukan di-cache) +
// MINICODE_KEYSTORE_DISABLE=1 (backend plain, deterministik, tanpa DPAPI).
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export function useHermeticKeystore(): { home: string; restore: () => void } {
  const prevHome = process.env.MINICODE_HOME
  const prevDisable = process.env.MINICODE_KEYSTORE_DISABLE
  const home = mkdtempSync(join(tmpdir(), "mc-ks-hermetic-"))
  process.env.MINICODE_HOME = home
  process.env.MINICODE_KEYSTORE_DISABLE = "1"
  return {
    home,
    restore() {
      if (prevHome === undefined) delete process.env.MINICODE_HOME
      else process.env.MINICODE_HOME = prevHome
      if (prevDisable === undefined) delete process.env.MINICODE_KEYSTORE_DISABLE
      else process.env.MINICODE_KEYSTORE_DISABLE = prevDisable
      try {
        rmSync(home, { recursive: true, force: true })
      } catch {}
    },
  }
}
