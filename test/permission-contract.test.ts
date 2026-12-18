// Kontrak permission lintas-slice (P12 S1.2) — test-only, tanpa perubahan src.
//
// Empat kontrak yang dikunci di sini:
//   A. Headless/abort: jalur approval yang tak tersedia → deny TANPA prompt;
//      request yang sudah di-abort → deny tanpa approval (fail-closed).
//   B. allow-all tetap menjalankan inspeksi bash (deny + alasan + kontrol jinak).
//   C. describeDenial: baca-sekali, terikat call id, dan tak mengubah keputusan.
//   D. K-1 `always`: grant sesi in-memory + tulis repo-lokal; entri lokal inert
//      secara default (aktif hanya dengan allowLocalConfig); kunci PENUH
//      (tanpa truncation); arg >2 KB tak dipersistenkan.
//
// Kenapa subproses (kontrak D): loadAllowlist (allowlist.ts) membaca
// `homedir()/.minicode/allowlist.json` global yang path-nya DIHITUNG SAAT
// IMPORT (modul-const) dan tak punya seam injeksi. Satu-satunya cara
// hermetik tanpa mengubah src adalah menjalankan handler asli di proses
// anak dengan HOME/USERPROFILE = tmp (pola yang sama dengan
// local-config-optin.test.ts:197-209). Pada kontrak A–C, jalur yang diuji
// (gated headless, abort dini, allow-all, describeDenial) tidak menyentuh
// allowlist sehingga aman in-process.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { matchAllowlist } from "../src/policy/allowlist.ts"
import { canAlwaysForCall, createPermissionHandler } from "../src/policy/permission.ts"
import type { ToolCall } from "../vendor/minicore/src/core/types.ts"
import { type FakeTty, installFakeTty } from "./helpers/tui-harness.ts"

let tty: FakeTty | undefined
afterEach(() => {
  tty?.restore()
  tty = undefined
})

let seq = 0
const call = (id: string, name: string, args: unknown): ToolCall => ({
  id: `${id}-${++seq}`,
  name,
  args,
})

// Handle describeDenial: createPermissionHandler dideklarasikan mengembalikan
// PermissionHandler polos; seam aditif diakses lewat cast (pola deny-reason).
type ReasonedHandler = {
  check(c: ToolCall, deps?: unknown): Promise<"allow" | "deny">
  describeDenial(c: ToolCall): string | undefined
}
function reasoned(opts: Parameters<typeof createPermissionHandler>[0]): ReasonedHandler {
  return createPermissionHandler(opts) as unknown as ReasonedHandler
}

function tmpRoot(tag: string): string {
  return mkdtempSync(join(tmpdir(), `mc-contract-${tag}-`))
}

const repoRoot = join(import.meta.dir, "..")
const permissionModule = JSON.stringify(join(repoRoot, "src", "policy", "permission.ts"))

// Runner terisolasi: handler ASLI di proses anak dengan home kosong. Output =
// satu baris JSON dari script; assertion tetap di proses induk.
async function runIsolated(script: string): Promise<Record<string, unknown>> {
  const home = tmpRoot("home")
  try {
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: home, USERPROFILE: home },
    })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (code !== 0) throw new Error(`runner terisolasi gagal (exit ${code}): ${err}`)
    const line = out.trim().split("\n").filter(Boolean).at(-1) ?? ""
    if (!line) throw new Error("runner terisolasi tanpa output")
    return JSON.parse(line) as Record<string, unknown>
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

// ── Contract A — headless approval & abort ──

describe("contract A — approval tak tersedia & abort", () => {
  test("A1 gated non-TTY: deny TANPA memanggil prompt walau ask tersedia", async () => {
    // TTY dipaksa false lewat harness agar deterministik di terminal dev
    // maupun CI (tanpa ini, mesin ber-TTY justru memanggil prompt).
    tty = installFakeTty({ isTTY: false })
    const root = tmpRoot("a1")
    try {
      const h = reasoned({
        // [mode-architecture] ASK modern: aksi elevated (path luar root) butuh
        // view approval; tanpa ask di non-TTY = fail-closed deny.
        mode: "ask",
        root,
      })
      const c = call("a1", "read_file", { path: join(tmpdir(), "mc-contract-outside-a1.txt") })
      expect(await h.check(c, {} as never)).toBe("deny")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("A2 request sudah aborted: deny, tanpa prompt, tanpa approval susulan", async () => {
    const root = tmpRoot("a2")
    try {
      let prompts = 0
      const h = reasoned({
        mode: "auto",
        root,
        ask: async () => {
          prompts++
          return "allow"
        },
      })
      const controller = new AbortController()
      controller.abort()
      const c = call("a2", "delegate_task", { prompt: "x" })
      expect(await h.check(c, { signal: controller.signal } as never)).toBe("deny")
      expect(prompts).toBe(0)
      // Abort dicek SEBELUM gerbang: tak ada alasan yang tercatat untuk call ini.
      expect(h.describeDenial(c)).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ── Contract B — allow-all tetap menginspeksi bash ──

describe("contract B — allow-all bukan bypass bash-guard", () => {
  test("B1 perintah berbahaya deny + alasan; kontrol jinak tetap allow", async () => {
    const root = tmpRoot("b1")
    try {
      const h = reasoned({ mode: "allow-all", root })
      const danger = call("b1-rm", "bash", { cmd: "rm -rf /" })
      expect(await h.check(danger, {} as never)).toBe("deny")
      // Cross-contract: keputusan deny dapat dijelaskan ke model (seam
      // describeDenial) dan berasal dari guard, bukan deny buta.
      expect(h.describeDenial(danger)).toBe("bash-guard: destructive rm")
      const benign = call("b1-echo", "bash", { cmd: "echo hi" })
      expect(await h.check(benign, {} as never)).toBe("allow")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ── Contract C — describeDenial: baca-sekali, scoped, observasional ──

describe("contract C — describeDenial observability", () => {
  test("C1 baca-sekali + terikat call id; membaca tak mengubah denial", async () => {
    const root = tmpRoot("c1")
    try {
      const h = reasoned({ mode: "allow-all", root })
      const c1 = call("c1", "bash", { cmd: "rm -rf /" })
      const c2 = call("c1b", "bash", { cmd: "rm -rf /" })
      expect(await h.check(c1, {} as never)).toBe("deny")
      expect(await h.check(c2, {} as never)).toBe("deny")
      // Baca pertama memberi alasan; baca kedua undefined (hapus-saat-baca).
      expect(h.describeDenial(c1)).toBe("bash-guard: destructive rm")
      expect(h.describeDenial(c1)).toBeUndefined()
      // Alasan call lain tak bocor; id tak dikenal = tak ada alasan.
      expect(h.describeDenial(c2)).toBe("bash-guard: destructive rm")
      expect(h.describeDenial(call("c1-asing", "bash", { cmd: "rm -rf /" }))).toBeUndefined()
      // Sisi "tak membatalkan/membuka": call yang diizinkan tak punya alasan,
      // dan membaca alasan tak mengubah keputusan check berikutnya.
      const benign = call("c1-echo", "bash", { cmd: "echo hi" })
      expect(await h.check(benign, {} as never)).toBe("allow")
      expect(h.describeDenial(benign)).toBeUndefined()
      const c3 = call("c1-ulang", "bash", { cmd: "rm -rf /" })
      expect(await h.check(c3, {} as never)).toBe("deny")
      expect(h.describeDenial(c3)).toBe("bash-guard: destructive rm")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ── Audit 2026-12-01 — alias `command` & pesan `cmd` yang actionable ──

describe("audit 2026-12-01 — alias command bash", () => {
  test("command diperiksa guard (bukan empty) dan pesan missing cmd menyebut key", async () => {
    const root = tmpRoot("cmd-alias")
    try {
      const all = reasoned({ mode: "allow-all", root })
      const safeAlias = call("alias-safe", "bash", { command: "echo hi" })
      expect(await all.check(safeAlias, {} as never)).toBe("allow")

      const dangerAlias = call("alias-danger", "bash", { command: "rm -rf /" })
      expect(await all.check(dangerAlias, {} as never)).toBe("deny")
      expect(all.describeDenial(dangerAlias)).toBe("bash-guard: destructive rm")

      const auto = reasoned({ mode: "auto", root })
      const missing = call("alias-missing", "bash", {})
      expect(await auto.check(missing, {} as never)).toBe("deny")
      const reason = auto.describeDenial(missing)
      expect(reason).toContain("missing required argument 'cmd'")
      expect(reason).toContain("bash needs")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ── Contract D — K-1 `always` (subproses HOME terisolasi) ──

describe("contract D — K-1 always: persistensi repo-lokal & scope kunci", () => {
  test("D1/D2 always = grant sesi + tulis <root>/.minicode/allowlist.json", async () => {
    const root = tmpRoot("d12")
    try {
      // Aksi elevated di ASK (bash-guard non-hard-deny): selalu minta izin.
      const args = { cmd: "rm -rf /" }
      const script = `
        const { createPermissionHandler } = await import(${permissionModule})
        const { existsSync, readFileSync } = await import("node:fs")
        const { join } = await import("node:path")
        const root = ${JSON.stringify(root)}
        const args = ${JSON.stringify(args)}
        let asks = 0
        const h = createPermissionHandler({ mode: "ask", root, allowNonTtyAsk: true, ask: async () => { asks++; return "always" } })
        const first = await h.check({ id: "d1-1", name: "bash", args }, {})
        const asksAfterFirst = asks
        const second = await h.check({ id: "d1-2", name: "bash", args }, {})
        const asksAfterSecond = asks
        const file = join(root, ".minicode", "allowlist.json")
        const allowed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).allowed : null
        console.log(JSON.stringify({ first, second, asksAfterFirst, asksAfterSecond, allowed, key: "bash:" + JSON.stringify(args) }))
      `
      const r = await runIsolated(script)
      expect(r.first).toBe("allow")
      expect(r.asksAfterFirst).toBe(1)
      // Grant sesi in-memory: call berikutnya dengan kunci sama tidak ditanya.
      expect(r.second).toBe("allow")
      expect(r.asksAfterSecond).toBe(1)
      // K-1/M4: persistensi tetap repo-lokal di bawah root temp (bukan global).
      expect(r.allowed).toEqual([`bash:${JSON.stringify(args)}`])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("D3/D4 entri lokal inert default; aktif dengan allowLocalConfig opt-in", async () => {
    const root = tmpRoot("d34")
    try {
      const args = { cmd: "rm -rf /" }
      const script = `
        const { createPermissionHandler } = await import(${permissionModule})
        const { mkdirSync, writeFileSync } = await import("node:fs")
        const { join } = await import("node:path")
        const root = ${JSON.stringify(root)}
        const args = ${JSON.stringify(args)}
        const key = "bash:" + JSON.stringify(args)
        mkdirSync(join(root, ".minicode"), { recursive: true })
        writeFileSync(join(root, ".minicode", "allowlist.json"), JSON.stringify({ allowed: [key] }))
        let askedDefault = 0
        const hDefault = createPermissionHandler({ mode: "ask", root, allowNonTtyAsk: true, ask: async () => { askedDefault++; return "deny" } })
        const dDefault = await hDefault.check({ id: "d3", name: "bash", args }, {})
        let askedOptIn = 0
        const hOptIn = createPermissionHandler({ mode: "ask", root, allowLocalConfig: true, allowNonTtyAsk: true, ask: async () => { askedOptIn++; return "deny" } })
        const dOptIn = await hOptIn.check({ id: "d4", name: "bash", args }, {})
        console.log(JSON.stringify({ dDefault, askedDefault, dOptIn, askedOptIn }))
      `
      const r = await runIsolated(script)
      // D3/M5: tanpa opt-in, entri repo-lokal TIDAK dibaca → tetap bertanya.
      expect(r.dDefault).toBe("deny")
      expect(r.askedDefault).toBe(1)
      // D4: dengan opt-in, entri lokal cocok → allow tanpa prompt.
      expect(r.dOptIn).toBe("allow")
      expect(r.askedOptIn).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("D5 kunci = nama + JSON arg PENUH (prefix 200-char ala bug lama tak cocok)", async () => {
    const root = tmpRoot("d5")
    try {
      // Reproduksi temuan audit #07: dua arg dengan 200 karakter pertama
      // identik, ekor berbeda. Matching lama (slice 0,200) menganggapnya
      // kunci yang sama → entri jinak me-allow perintah jahat.
      const pad = "A".repeat(260)
      const prefix = `npx agent-browser install ${pad}`
      const storedArgs = { cmd: `${prefix}benign` }
      const callArgs = { cmd: `${prefix}evil` }
      const storedKey = `bash:${JSON.stringify(storedArgs)}`
      const callKey = `bash:${JSON.stringify(callArgs)}`
      // Prasyarat fixture: prefix 200 char memang identik (kalau tidak,
      // test tak membuktikan apa-apa soal truncation).
      expect(storedKey.slice(0, 200)).toBe(callKey.slice(0, 200))
      // Unit-level: matchAllowlist penuh-kunci menolak kunci prefix ini.
      expect(matchAllowlist({ name: "bash", args: callArgs } as never, [storedKey])).toBe(false)
      const script = `
        const { createPermissionHandler } = await import(${permissionModule})
        const { mkdirSync, writeFileSync } = await import("node:fs")
        const { join } = await import("node:path")
        const root = ${JSON.stringify(root)}
        const callArgs = ${JSON.stringify(callArgs)}
        mkdirSync(join(root, ".minicode"), { recursive: true })
        writeFileSync(join(root, ".minicode", "allowlist.json"), JSON.stringify({ allowed: [${JSON.stringify(storedKey)}] }))
        let asked = 0
        const h = createPermissionHandler({ mode: "ask", root, allowLocalConfig: true, allowNonTtyAsk: true, ask: async () => { asked++; return "deny" } })
        const decision = await h.check({ id: "d5", name: "bash", args: callArgs }, {})
        console.log(JSON.stringify({ decision, asked }))
      `
      const r = await runIsolated(script)
      expect(r.decision).toBe("deny")
      expect(r.asked).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("D6 arg >2 KB: 'Always' fail-closed untuk aksi elevated (ditanya ulang)", async () => {
    const root = tmpRoot("d6")
    try {
      const outside = join(tmpdir(), `mc-contract-d6-${Date.now()}.txt`)
      const bigArgs = { path: outside, content: "A".repeat(2500) }
      const script = `
        const { createPermissionHandler } = await import(${permissionModule})
        const root = ${JSON.stringify(root)}
        const args = ${JSON.stringify(bigArgs)}
        let asks = 0
        const h = createPermissionHandler({ mode: "ask", root, allowNonTtyAsk: true, ask: async () => { asks++; return "always" } })
        const first = await h.check({ id: "d6-1", name: "write_file", args }, {})
        const second = await h.check({ id: "d6-2", name: "write_file", args: { ...args, content: "B".repeat(2600) } }, {})
        const other = await h.check({ id: "d6-3", name: "write_file", args: { path: ${JSON.stringify(join(tmpdir(), `mc-contract-d6-other-${Date.now()}.txt`))}, content: "x" } }, {})
        let bashAsks = 0
        const hb = createPermissionHandler({ mode: "ask", root, allowNonTtyAsk: true, ask: async () => { bashAsks++; return "always" } })
        const bashArgs = { cmd: "rm -rf /", padding: "x".repeat(2500) }
        const b1 = await hb.check({ id: "d6-b1", name: "bash", args: bashArgs }, {})
        const b2 = await hb.check({ id: "d6-b2", name: "bash", args: bashArgs }, {})
        console.log(JSON.stringify({ argsLength: JSON.stringify(args).length, first, second, other, totalWriteAsks: asks, bashAsks, b1, b2 }))
      `
      const r = await runIsolated(script)
      expect(r.argsLength as number).toBeGreaterThan(2000)
      expect(r.first).toBe("allow")
      expect(r.second).toBe("allow")
      expect(r.other).toBe("allow")
      // Path di luar root tidak punya grant path-scoped dan args >2 KB tak
      // bisa dipersistenkan → fail-closed: setiap call elevated ditanya ulang.
      expect(r.totalWriteAsks).toBe(3)
      // Tool non-path (bash) dengan args >2 KB juga fail-closed: ditanya dua kali.
      expect(r.b1).toBe("allow")
      expect(r.b2).toBe("allow")
      expect(r.bashAsks).toBe(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ── Audit deep-mode — gerbang network read & delegate_task "Always" ──

describe("audit deep-mode — network read butuh approval di plan/readonly (EXECUTE)", () => {
  test("plan: web_fetch/web_search ditanya+ditolak; read_file tetap allow tanpa prompt", async () => {
    tty = installFakeTty({ isTTY: true })
    const root = tmpRoot("net-plan")
    try {
      let asks = 0
      const h = reasoned({
        mode: "plan",
        root,
        ask: async () => {
          asks++
          return "deny"
        },
      })
      expect(
        await h.check(call("np-1", "web_fetch", { url: "https://example.com" }), {} as never),
      ).toBe("deny")
      expect(await h.check(call("np-2", "web_search", { query: "x" }), {} as never)).toBe("deny")
      expect(asks).toBe(2)
      // Read-only lokal tak kena gerbang network.
      expect(await h.check(call("np-3", "read_file", { path: "a.txt" }), {} as never)).toBe("allow")
      expect(asks).toBe(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("readonly: network read juga digerbang walau WorkMode wrapper absen", async () => {
    tty = installFakeTty({ isTTY: true })
    const root = tmpRoot("net-ro")
    try {
      let asks = 0
      const h = reasoned({
        mode: "readonly",
        root,
        ask: async () => {
          asks++
          return "deny"
        },
      })
      expect(
        await h.check(call("nr-1", "web_fetch", { url: "https://example.com" }), {} as never),
      ).toBe("deny")
      expect(asks).toBe(1)
      expect(await h.check(call("nr-2", "read_file", { path: "a.txt" }), {} as never)).toBe("allow")
      expect(asks).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("audit deep-mode — AGENT-CONTROL-4: 'Always' tak berlaku ulang untuk delegate_task", () => {
  test("delegate_task gated langsung boleh di ASK; tak ada grant 'always' tersimpan", async () => {
    tty = installFakeTty({ isTTY: true })
    const root = tmpRoot("dlg-always")
    try {
      let asks = 0
      const h = reasoned({
        mode: "ask",
        root,
        ask: async () => {
          asks++
          return "always"
        },
      })
      const args = { prompt: "delegasi yang sama persis" }
      expect(await h.check(call("da-1", "delegate_task", args), {} as never)).toBe("allow")
      expect(await h.check(call("da-2", "delegate_task", args), {} as never)).toBe("allow")
      // ASK modern: tool gated berjalan tanpa prompt; 'always' tetap tak boleh
      // berlaku untuk delegate_task (canAlwaysForCall false, tak ada grant).
      expect(asks).toBe(0)
      expect(canAlwaysForCall(call("da-3", "delegate_task", args))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
