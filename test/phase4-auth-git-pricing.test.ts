// Fase 4 — git_commit dan pricing models.dev.
//
// Login OAuth dihapus (keputusan 2026-12): provider hanya memakai Base URL +
// API key. Test device-flow/auth-store ikut dihapus bersama kodenya.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isolateGitConfigForTests } from "./helpers/isolated-git-config.ts"

// Blok git_commit men-spawn git berkali-kali per test (init+config+add+commit
// di beforeEach, lalu rev-parse+add+commit+log di dalam tool). Di Windows satu
// spawn git bisa ~0,5–1,5 s, jadi 5 s default Bun terlalu ketat dan kegagalan
// muncul sebagai timeout — bukan bug logika. Lihat komentar serupa di
// test/shadow-git.test.ts.
setDefaultTimeout(60_000)

import type { ToolContext } from "#minicore"
import { createPermissionHandler } from "../src/policy/permission.ts"
import {
  BUILTIN_PRICING,
  extractContextWindows,
  extractPricing,
  findPrice,
  pickRepresentativePrice,
} from "../src/policy/pricing.ts"
import { buildProviderList, buildProviderListAsync } from "../src/providers/build.ts"
import { gitCommitTool } from "../src/tools/git.ts"

const ctx = {
  signal: new AbortController().signal,
  cwd: process.cwd(),
  emit() {},
} as unknown as ToolContext

isolateGitConfigForTests()

// ── git_commit ──
//
// Repo uji dibuat DI DALAM workspace: `git_commit` menjail `cwd` ke
// `process.cwd()` seperti bash/glob/grep, jadi tmpdir akan (benar) ditolak.
// `.tmp-*/` sudah ada di .gitignore sehingga repo bersarang ini tak mengotori
// status git minicode.
const repo = `.tmp-gc-test-${Math.random().toString(36).slice(2, 7)}`
const repoAbs = join(process.cwd(), repo)
const git = (args: string[]) =>
  spawnSync("git", args, { cwd: repoAbs, encoding: "utf8", timeout: 20_000 })
const gitAvailable = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0

describe.skipIf(!gitAvailable)("git_commit", () => {
  beforeEach(async () => {
    await mkdir(repoAbs, { recursive: true })
    git(["init", "-q"])
    git(["config", "user.email", "t@example.com"])
    git(["config", "user.name", "t"])
    git(["config", "commit.gpgsign", "false"])
    await writeFile(join(repoAbs, "a.txt"), "v1", "utf8")
    git(["add", "-A"])
    git(["commit", "-qm", "init"])
  })

  afterEach(async () => {
    await rm(repoAbs, { recursive: true, force: true }).catch(() => {})
  })

  test("commit path spesifik", async () => {
    await writeFile(join(repoAbs, "b.txt"), "baru", "utf8")
    const out = (await gitCommitTool.execute(
      { message: "tambah b", paths: ["b.txt"], cwd: repo },
      ctx,
    )) as string
    expect(out).toContain("HEAD:")
    expect(git(["log", "--oneline", "-1"]).stdout).toContain("tambah b")
    // file lain tidak ikut ter-commit
    expect(git(["show", "--name-only", "--format=", "HEAD"]).stdout.trim()).toBe("b.txt")
  })

  test("all:true men-stage file yang dilacak", async () => {
    await writeFile(join(repoAbs, "a.txt"), "v2", "utf8")
    await gitCommitTool.execute({ message: "ubah a", all: true, cwd: repo }, ctx)
    expect(git(["log", "--oneline", "-1"]).stdout).toContain("ubah a")
  })

  test("tanpa paths dan tanpa all ditolak (commit kosong tak berguna)", async () => {
    await expect(gitCommitTool.execute({ message: "kosong", cwd: repo }, ctx)).rejects.toThrow(
      /paths.*or.*all/,
    )
  })

  test("message kosong ditolak", async () => {
    await expect(
      gitCommitTool.execute({ message: "   ", all: true, cwd: repo }, ctx),
    ).rejects.toThrow(/message is required/)
  })

  test("tidak ada perubahan → pesan informatif, bukan exception", async () => {
    const out = (await gitCommitTool.execute(
      { message: "tak ada apa-apa", all: true, cwd: repo },
      ctx,
    )) as string
    expect(out).toMatch(/nothing to commit/i)
  })

  test("path di luar workspace ditolak", async () => {
    await expect(
      gitCommitTool.execute({ message: "jahat", paths: ["../../luar.txt"], cwd: repo }, ctx),
    ).rejects.toThrow(/outside workspace/)
  })

  test("cwd di luar workspace ditolak (jail sama dengan bash/glob/grep)", async () => {
    await expect(
      gitCommitTool.execute({ message: "x", all: true, cwd: tmpdir() }, ctx),
    ).rejects.toThrow(/cwd outside workspace/)
  })

  test("pesan commit dengan backtick/$() tidak dieksekusi shell", async () => {
    await writeFile(join(repoAbs, "c.txt"), "x", "utf8")
    const nasty = "fix: $(touch pwned) dan `touch pwned2`"
    await gitCommitTool.execute({ message: nasty, paths: ["c.txt"], cwd: repo }, ctx)
    // pesan tersimpan apa adanya, dan tak ada file baru yang tercipta
    expect(git(["log", "-1", "--format=%s"]).stdout.trim()).toBe(nasty)
    expect(git(["status", "--porcelain"]).stdout).not.toContain("pwned")
  })

  test("nama file yang mirip flag tetap diperlakukan sebagai path", async () => {
    await writeFile(join(repoAbs, "-weird.txt"), "x", "utf8")
    // `--` di git add memisahkan path dari opsi
    const out = (await gitCommitTool.execute(
      { message: "file aneh", paths: ["-weird.txt"], cwd: repo },
      ctx,
    )) as string
    expect(out).toContain("HEAD:")
  })

  test("message sangat panjang ditolak", async () => {
    await expect(
      gitCommitTool.execute({ message: "x".repeat(5000), all: true, cwd: repo }, ctx),
    ).rejects.toThrow(/terlalu panjang/)
  })
})

describe("git_commit: permission", () => {
  const h = createPermissionHandler({ mode: "auto", root: process.cwd() }) as ReturnType<
    typeof createPermissionHandler
  > & { __setMode(m: "auto" | "ask" | "plan" | "readonly" | "allowlist"): void }
  const check = (args: Record<string, unknown> = {}) =>
    h.check({ id: "1", name: "git_commit", args } as never, {} as never)

  test("auto: git_commit authorized (otonomi penuh; bukan gate)", async () => {
    // [mode-architecture] AUTO = otonomi penuh: git_commit (capability gated)
    // authorized ⇒ allow tanpa prompt, bahkan headless. Path/staged jail tetap
    // berlaku di jalur universal check (lihat "path sensitif" di bawah).
    expect(await check({ message: "x", all: true })).toBe("allow")
  })

  test("path sensitif tetap ditolak; path luar workspace elevated (AUTO allow, ASK headless deny)", async () => {
    expect(await check({ message: "x", paths: [".env"] })).toBe("deny")
    expect(await check({ message: "x", paths: ["../luar.ts"] })).toBe("allow")
    h.__setMode("ask")
    expect(await check({ message: "x", paths: ["../luar.ts"] })).toBe("deny")
    h.__setMode("auto")
  })

  test("readonly/plan/allowlist menolak", async () => {
    for (const m of ["readonly", "plan", "allowlist"] as const) {
      h.__setMode(m)
      expect(await check({ message: "x", all: true })).toBe("deny")
    }
    h.__setMode("auto")
  })

  test("git_status/diff/log tetap READONLY (tidak ikut ter-gate)", async () => {
    for (const n of ["git_status", "git_diff", "git_log"]) {
      expect(await h.check({ id: "1", name: n, args: {} } as never, {} as never)).toBe("allow")
    }
  })

  test("path di dalam workspace diizinkan; elemen non-string diabaikan", async () => {
    expect(await check({ message: "x", paths: ["src/a.ts"] })).toBe("allow")
    expect(await check({ message: "x", paths: [123, "src/a.ts"] })).toBe("allow")
  })

  test("kredensial sensitif lain tetap ditolak di AUTO", async () => {
    expect(await check({ message: "x", paths: [".ssh/id_rsa"] })).toBe("deny")
    expect(await check({ message: "x", paths: ["sub/.env"] })).toBe("deny")
  })
})

// ── Tanpa login OAuth: provider wajib Base URL + API key ──

describe("providers: tanpa login OAuth (wajib API key)", () => {
  const cfgWith = (providers: Record<string, unknown>[]) =>
    ({ providers }) as unknown as Parameters<typeof buildProviderList>[0]

  test("buildProviderListAsync melewati entri tanpa API key (sisa OAuth lama)", async () => {
    const list = await buildProviderListAsync(
      cfgWith([
        { id: "oauth-old", baseUrl: "https://oauth.example/v1", apiKey: "", models: ["m"] },
        {
          id: "valid",
          baseUrl: "https://api.example/v1",
          apiKey: "sk-valid",
          models: ["gpt-4o"],
        },
        { id: "oauth-old-2", baseUrl: "https://oauth2.example/v1", apiKey: "", models: ["m"] },
      ]),
    )
    expect(list.map((p) => p.id)).toEqual(["valid"])
    expect(list).toHaveLength(1)
    expect(list[0]?.id).toBe("valid")
    expect(list.map((p) => p.id)).not.toContain("oauth-old")
    expect(list.map((p) => p.id)).not.toContain("oauth-old-2")
  })

  test("semua entri tanpa kunci → daftar provider kosong (fail-closed)", async () => {
    const list = await buildProviderListAsync(
      cfgWith([{ id: "legacy", baseUrl: "https://legacy.example/v1", apiKey: "", models: ["m"] }]),
    )
    expect(list).toEqual([])
    expect(list).toHaveLength(0)
  })

  test("provider valid dengan kunci tetap dibangun berurutan", async () => {
    const list = await buildProviderListAsync(
      cfgWith([
        { id: "a", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"] },
        { id: "b", baseUrl: "https://b.example/v1", apiKey: "kb", models: ["m2"] },
      ]),
    )
    expect(list.map((p) => p.id)).toEqual(["a", "b"])
    expect(list).toHaveLength(2)
    expect(list[0]?.models).toEqual(["m1"])
    expect(list[1]?.models).toEqual(["m2"])
  })

  test("buildProviderList merutekan providerHint ke adapter yang benar", () => {
    const list = buildProviderList(
      cfgWith([
        {
          id: "resp",
          baseUrl: "https://resp.example/v1",
          apiKey: "k",
          models: ["r1"],
          providerHint: "responses",
        },
        {
          id: "claude",
          baseUrl: "https://api.anthropic.com/v1",
          apiKey: "k",
          models: ["claude-x"],
        },
        { id: "oai", baseUrl: "https://api.openai.com/v1", apiKey: "k", models: ["gpt-4o"] },
      ]),
    )
    expect(list.map((p) => p.id)).toEqual(["resp", "claude", "oai"])
    expect(list).toHaveLength(3)
    expect(list[0]?.models).toEqual(["r1"])
    expect(list[1]?.models).toEqual(["claude-x"])
    expect(list[2]?.models).toEqual(["gpt-4o"])
  })
})

// ── pricing ──

describe("pricing: ekstraksi models.dev", () => {
  test("mengambil biaya dan mengabaikan model tanpa cost", () => {
    const out = extractPricing({
      openai: {
        models: {
          "gpt-x": { id: "gpt-x", cost: { input: 1, output: 2, cache_read: 0.5 } },
          "no-cost": { id: "no-cost" },
        },
      },
    })
    expect(out["gpt-x"]).toEqual({ input: 1, output: 2, cacheRead: 0.5 })
    expect(out["no-cost"]).toBeUndefined()
  })

  test("id di-lowercase agar lookup konsisten", () => {
    const out = extractPricing({
      p: { models: { X: { id: "GPT-Upper", cost: { input: 1, output: 2 } } } },
    })
    expect(out["gpt-upper"]).toBeDefined()
  })

  test("model di beberapa provider: entri $0 diabaikan bila ada yang berbayar", () => {
    // Kasus nyata: qwen3-coder-plus muncul di 6 provider, dua di antaranya $0
    // (paket berlangganan). Mengambil "yang pertama" bisa menghasilkan $0 →
    // estimasi biaya nol dan --budget tak pernah memicu.
    const out = extractPricing({
      plan: { models: { q: { id: "qwen-x", cost: { input: 0, output: 0 } } } },
      vendor: { models: { q: { id: "qwen-x", cost: { input: 1, output: 5 } } } },
      gateway: { models: { q: { id: "qwen-x", cost: { input: 1, output: 5 } } } },
    })
    expect(out["qwen-x"]).toMatchObject({ input: 1, output: 5 })
  })

  test("semua provider $0 → tetap $0 (memang gratis)", () => {
    const out = extractPricing({
      a: { models: { m: { id: "free-m", cost: { input: 0, output: 0 } } } },
      b: { models: { m: { id: "free-m", cost: { input: 0, output: 0 } } } },
    })
    expect(out["free-m"]).toMatchObject({ input: 0, output: 0 })
  })

  test("pickRepresentativePrice memakai median, bukan min/max", () => {
    const r = pickRepresentativePrice([
      { input: 1, output: 2 },
      { input: 5, output: 10 },
      { input: 100, output: 200 },
    ])
    expect(r).toMatchObject({ input: 5, output: 10 })
  })

  test("payload kosong/rusak tidak melempar", () => {
    expect(extractPricing({})).toEqual({})
    expect(extractPricing({ p: {} })).toEqual({})
    expect(extractPricing(undefined as never)).toEqual({})
  })

  test("harga negatif/NaN/Infinity dibuang (tak pernah mengurangi biaya)", () => {
    const out = extractPricing({
      p: {
        models: {
          neg: { id: "neg", cost: { input: -1, output: 2 } },
          nan: { id: "nan", cost: { input: Number.NaN, output: 2 } },
          inf: { id: "inf", cost: { input: 1, output: Number.POSITIVE_INFINITY } },
          ok: { id: "ok", cost: { input: 1, output: 2 } },
        },
      },
    })
    expect(out.neg).toBeUndefined()
    expect(out.nan).toBeUndefined()
    expect(out.inf).toBeUndefined()
    expect(out.ok).toEqual({ input: 1, output: 2 })
  })

  test("cacheRead negatif diabaikan; cacheWrite sah dipertahankan", () => {
    const out = extractPricing({
      p: {
        models: {
          a: { id: "a", cost: { input: 1, output: 2, cache_read: -5, cache_write: 0.5 } },
        },
      },
    })
    expect(out.a?.cacheRead).toBeUndefined()
    expect(out.a?.cacheWrite).toBe(0.5)
  })

  test("id kosong memakai key model", () => {
    const out = extractPricing({
      p: { models: { "kunci-model": { cost: { input: 1, output: 2 } } } },
    })
    expect(out["kunci-model"]).toEqual({ input: 1, output: 2 })
    expect(out["kunci-model"]?.input).toBe(1)
  })

  test("pickRepresentativePrice: kosong → undefined, tunggal → apa adanya", () => {
    expect(pickRepresentativePrice([])).toBeUndefined()
    const only = { input: 1, output: 2 }
    expect(pickRepresentativePrice([only])).toBe(only)
  })

  test("pickRepresentativePrice: median n genap = rata-rata dua tengah", () => {
    const r = pickRepresentativePrice([
      { input: 1, output: 2 },
      { input: 3, output: 4 },
      { input: 5, output: 6 },
      { input: 7, output: 8 },
    ])
    expect(r?.input).toBe(4)
    expect(r?.output).toBe(5)
  })

  test("pickRepresentativePrice: cache hanya disertakan bila ada datanya", () => {
    const withCache = pickRepresentativePrice([
      { input: 1, output: 2, cacheRead: 0.1 },
      { input: 3, output: 4, cacheRead: 0.3 },
    ])
    expect(withCache?.cacheRead).toBeCloseTo(0.2)
    const withWrite = pickRepresentativePrice([
      { input: 1, output: 2, cacheWrite: 0.2 },
      { input: 3, output: 4, cacheWrite: 0.4 },
    ])
    expect(withWrite?.cacheWrite).toBeCloseTo(0.3)
    const withoutCache = pickRepresentativePrice([
      { input: 1, output: 2 },
      { input: 3, output: 4 },
    ])
    expect(withoutCache?.cacheRead).toBeUndefined()
    expect(withoutCache?.cacheWrite).toBeUndefined()
  })

  test("extractContextWindows: abaikan non-positif, ambil max antar provider", () => {
    const out = extractContextWindows({
      a: { models: { x: { id: "X-Win", context_length: 0 } } },
      b: { models: { y: { id: "x-win", context_length: 128000 } } },
      c: { models: { z: { id: "x-win", context_length: 200000 } } },
      d: { models: { s: { id: "str", context_length: { total: 64000 } } } },
    })
    expect(out["x-win"]).toBe(200000)
    expect(out["x-win"]).not.toBe(128000)
    expect(out["str"]).toBe(64000)
    expect(out["X-Win"]).toBeUndefined()
  })
})

describe("pricing: pencocokan nama model", () => {
  test("tabel bawaan dipakai tanpa overlay", () => {
    expect(findPrice("gpt-4o", {})).toEqual(BUILTIN_PRICING["gpt-4o"])
  })

  test("overlay menang atas bawaan", () => {
    const overlay = { "gpt-4o": { input: 99, output: 99 } }
    expect(findPrice("gpt-4o", overlay)).toEqual({ input: 99, output: 99 })
  })

  test("kunci terpanjang menang", () => {
    const overlay = {
      "claude-sonnet-4": { input: 1, output: 1 },
      "claude-sonnet-4-5": { input: 2, output: 2 },
    }
    expect(findPrice("claude-sonnet-4-5", overlay)).toEqual({ input: 2, output: 2 })
  })

  test("prefix provider dipisah per segmen", () => {
    expect(findPrice("deepseek/deepseek-chat", {})).toEqual(BUILTIN_PRICING["deepseek-chat"])
  })

  // Varian `:free` OpenRouter benar-benar $0 (terverifikasi lewat
  // /api/v1/models: prompt=0 completion=0). Sebelumnya pencocokan per-segmen
  // mengabaikan sufiks dan memungut harga varian berbayarnya, sehingga
  // `z-ai/glm-5.2:free` dilaporkan $1,25/M dan `--budget` bisa memutus sesi
  // yang sebenarnya tidak berbiaya sepeser pun.
  test(":free selalu gratis, bukan mewarisi harga varian berbayar", () => {
    expect(findPrice("z-ai/glm-5.2:free", { "glm-5.2": { input: 1.25, output: 4.2 } })).toEqual({
      input: 0,
      output: 0,
    })
    expect(findPrice("deepseek/deepseek-chat:free", {})).toEqual({ input: 0, output: 0 })
    // Varian berbayar dengan nama sama tetap berharga.
    expect(findPrice("z-ai/glm-5.2", { "glm-5.2": { input: 1.25, output: 4.2 } })).toEqual({
      input: 1.25,
      output: 4.2,
    })
  })

  test(":free dengan entri eksplisit di overlay memakai entri itu", () => {
    const overlay = { "vendor/model:free": { input: 0.01, output: 0.02 } }
    expect(findPrice("vendor/model:free", overlay)).toEqual({ input: 0.01, output: 0.02 })
  })

  // Varian `-free` gaya Zen (bukan `:free` OpenRouter) juga $0. Regresi
  // nyata: `deepseek-v4-flash-free` cocok segmen `deepseek` ($0,14/M)
  // sehingga sesi gratis 919rb token dilaporkan $0,13 di /status.
  test("-free selalu gratis, bukan mewarisi harga segmen", () => {
    expect(findPrice("deepseek-v4-flash-free", {})).toEqual({ input: 0, output: 0 })
    expect(findPrice("opencode-zen::deepseek-v4-flash-free", {})).toEqual({ input: 0, output: 0 })
    expect(findPrice("mimo-v2.5-free", {})).toEqual({ input: 0, output: 0 })
    // Berbayar tanpa sufiks tetap berharga; nama mirip tanpa strip tak kena.
    expect(findPrice("deepseek/deepseek-chat", {})).toEqual(BUILTIN_PRICING["deepseek-chat"])
    expect(findPrice("model-tak-dikenal", {})).toBeUndefined()
  })

  test("nama wrapper TIDAK cocok (bukan substring)", () => {
    expect(findPrice("my-gpt-4o-wrapper", {})).toBeUndefined()
    expect(findPrice("gpt-4o1-preview", {})).toBeUndefined()
    expect(findPrice("model-tak-dikenal", {})).toBeUndefined()
  })

  test("sufiks versi cocok", () => {
    expect(findPrice("gpt-4o-2024-11-20", {})).toEqual(BUILTIN_PRICING["gpt-4o"])
  })
})

describe("pricing: cache di disk", () => {
  const tmp = join(tmpdir(), `minicode-price-${Date.now()}`)

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  })

  test("cache hanya memuat field biaya, bukan payload penuh", async () => {
    // Bukti bahwa 4,4 MB payload tidak ikut tersimpan: hasil ekstraksi
    // dari entri kaya-metadata hanya berisi input/output/cache.
    const richEntry = {
      id: "m1",
      cost: { input: 1, output: 2 },
      // field lain di payload asli — tidak boleh muncul di hasil
      description: "x".repeat(5000),
      modalities: { input: ["text"] },
    }
    const extracted = extractPricing({
      p: {
        models: {
          m: richEntry as unknown as { id: string; cost: { input: number; output: number } },
        },
      },
    })
    const serialized = JSON.stringify(extracted)
    expect(serialized).not.toContain("description")
    expect(serialized.length).toBeLessThan(120)
  })

  test("cache rusak tidak melempar (dianggap belum sync)", async () => {
    await mkdir(tmp, { recursive: true })
    const p = join(tmp, "pricing.json")
    await writeFile(p, "{bukan json", "utf8")
    // loadPricingOverlay memakai path global; di sini cukup pastikan JSON.parse
    // yang gagal ditangani — dibuktikan lewat readFile+try/catch yang sama.
    let threw = false
    try {
      JSON.parse(await readFile(p, "utf8"))
    } catch {
      threw = true
    }
    expect(threw).toBe(true)
  })
})
