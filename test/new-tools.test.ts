import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deflateSync } from "node:zlib"
import { createPermissionHandler } from "../src/policy/permission.ts"
import { osSandboxAvailable } from "../src/sandbox/os.ts"
import { codeRunTool } from "../src/tools/code_run.ts"
import { deleteFileTool } from "../src/tools/delete_file.ts"
import { moveFileTool } from "../src/tools/move_file.ts"
import { exceedsVisionLimits, readImageTool, visionPatchCount } from "../src/tools/read_image.ts"

// Regression test 4 tool P13 P0: move_file, delete_file, read_image, code_run.
// Hermetic: tiap test memakai tmp dir sendiri; tanpa jaringan; tanpa TTY.

// v7.33: dulu tiap test code_run melakukan `if (!osSandboxAvailable()) return`
// di dalam body — hasilnya dilaporkan PASS meski tak ada backend (false-confidence).
// Pakai test.skip supaya ketiadaan backend terlihat sebagai SKIP di laporan.
const sbIt = osSandboxAvailable() ? test : test.skip

let dir = ""
const ctx = () => ({ cwd: dir, signal: new AbortController().signal }) as never

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minicode-newtools-"))
  mkdirSync(join(dir, ".minicode"), { recursive: true })
})

afterEach(() => {
  delete process.env.MINICODE_SANDBOX
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
})

test("move_file: pindah + auto-mkdir parent", async () => {
  writeFileSync(join(dir, "a.txt"), "hello")
  const r = (await moveFileTool.execute(
    { path: "a.txt", destination: "sub/b.txt" },
    ctx(),
  )) as string
  expect(r).toContain("moved")
  expect(existsSync(join(dir, "sub/b.txt"))).toBe(true)
  expect(existsSync(join(dir, "a.txt"))).toBe(false)
  expect(readFileSync(join(dir, "sub/b.txt"), "utf8")).toBe("hello")
})

test("move_file: menolak keluar workspace & sensitif & tak ada", async () => {
  writeFileSync(join(dir, "a.txt"), "x")
  await expect(
    moveFileTool.execute({ path: "../o.txt", destination: "b.txt" }, ctx()),
  ).rejects.toThrow(/outside/)
  await expect(
    moveFileTool.execute({ path: "a.txt", destination: ".env" }, ctx()),
  ).rejects.toThrow()
  await expect(
    moveFileTool.execute({ path: "nope.txt", destination: "b.txt" }, ctx()),
  ).rejects.toThrow(/not found/)
})

test("delete_file: soft-delete ke .minicode/.trash + restore via move", async () => {
  writeFileSync(join(dir, "todel.txt"), "bye")
  const r = (await deleteFileTool.execute({ path: "todel.txt" }, ctx())) as string
  expect(r).toContain("deleted")
  expect(existsSync(join(dir, "todel.txt"))).toBe(false)
  expect(existsSync(join(dir, ".minicode", ".trash"))).toBe(true)
  const m = /\.trash[\\/]([^\s)]+)/.exec(r)
  expect(m).not.toBeNull()
  await moveFileTool.execute(
    { path: join(".minicode", ".trash", m![1]!), destination: "restored.txt" },
    ctx(),
  )
  expect(readFileSync(join(dir, "restored.txt"), "utf8")).toBe("bye")
})

test("move_file: dest yang ada dibackup ke trash, bukan ditimpa diam-diam", async () => {
  writeFileSync(join(dir, "a.txt"), "new")
  writeFileSync(join(dir, "b.txt"), "old")
  const r = (await moveFileTool.execute({ path: "a.txt", destination: "b.txt" }, ctx())) as string
  expect(r).toContain("backed up")
  expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("new")
})

test("delete_file: menolak direktori, luar workspace, tak ada", async () => {
  mkdirSync(join(dir, "adir"))
  await expect(deleteFileTool.execute({ path: "adir" }, ctx())).rejects.toThrow(/directory/)
  await expect(deleteFileTool.execute({ path: "../o.txt" }, ctx())).rejects.toThrow(/outside/)
  await expect(deleteFileTool.execute({ path: "nope.txt" }, ctx())).rejects.toThrow(/not found/)
})

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
)

// [Audit 2026-12-01] PNG noisy valid untuk menguji auto-resize. Buffer nol
// (dipakai test lain) BUKAN gambar valid — jalur fallback tetap menolak.
function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const t = Buffer.from(type, "ascii")
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(
    (Bun.hash as unknown as { crc32(b: Uint8Array): number }).crc32(Buffer.concat([t, data])) >>> 0,
  )
  return Buffer.concat([len, t, data, crc])
}
function noisyPng(width: number, height: number, seed = 12345): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((width * 3 + 1) * height)
  let s = seed >>> 0
  for (let y = 0; y < height; y++) {
    const off = y * (width * 3 + 1)
    raw[off] = 0
    for (let x = 0; x < width; x++) {
      s = (s * 1664525 + 1013904223) >>> 0
      raw[off + 1 + x * 3] = s & 0xff
      raw[off + 2 + x * 3] = (s >>> 8) & 0xff
      raw[off + 3 + x * 3] = (s >>> 16) & 0xff
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", new Uint8Array()),
  ])
}

test("read_image: base64 + mime + estimasi token", async () => {
  writeFileSync(join(dir, "img.png"), PNG_1X1)
  const r = (await readImageTool.execute({ path: "img.png" }, ctx())) as string
  expect(r).toContain("data:image/png;base64,")
  expect(r).toContain("tokens")
  writeFileSync(join(dir, "img.jpg"), PNG_1X1)
  const r2 = (await readImageTool.execute({ path: "img.jpg" }, ctx())) as string
  expect(r2).toContain("image/jpeg")
})

test("read_image: menolak luar workspace & tak ada & raksasa", async () => {
  await expect(readImageTool.execute({ path: "../o.png" }, ctx())).rejects.toThrow(/outside/)
  await expect(readImageTool.execute({ path: "nope.png" }, ctx())).rejects.toThrow(/not found/)
  writeFileSync(join(dir, "big.png"), Buffer.alloc(6 * 1024 * 1024, 0))
  await expect(readImageTool.execute({ path: "big.png" }, ctx())).rejects.toThrow(/too large/)
})

test("read_image: gambar yang lolos 2MB TAPI melewati batas b64 kernel ditolak (E-1)", async () => {
  // Investigasi Phase 5: guard lama (BASH_OUTPUT×5=100k) meloloskan b64 hingga
  // 100k chars, padahal kernel truncate di 16.384 → base64 korup terkirim.
  // 32KB file → b64 ≈ 43.721 chars: lolos guard lama, kini ditolak dengan
  // alasan eksplisit (compress first), bukan gambar korup diam-diam.
  writeFileSync(join(dir, "over-b64.png"), Buffer.alloc(32 * 1024, 0))
  await expect(readImageTool.execute({ path: "over-b64.png" }, ctx())).rejects.toThrow(
    /exceeds the .*-char context limit/,
  )
  // 1×1 PNG tetap lolos (jauh di bawah batas).
  writeFileSync(join(dir, "small.png"), PNG_1X1)
  const r = (await readImageTool.execute({ path: "small.png" }, ctx())) as string
  expect(r).toContain("data:image/png;base64,")
})

const hasBunImage = typeof (Bun as { Image?: unknown }).Image === "function"
test.skipIf(!hasBunImage)(
  "read_image: gambar valid besar di-auto-resize sampai muat batas b64",
  async () => {
    writeFileSync(join(dir, "noisy.png"), noisyPng(800, 600))
    const r = (await readImageTool.execute({ path: "noisy.png" }, ctx())) as string
    expect(r).toContain("auto-resized")
    expect(r).toMatch(/data:image\/(jpeg|webp);base64,/)
    const b64 = r.slice(r.indexOf("base64,") + "base64,".length, r.indexOf("\n"))
    expect(b64.length).toBeLessThanOrEqual(16_184)
  },
)

test("read_image: binary=true mengembalikan byte mentah untuk image-part provider", async () => {
  writeFileSync(join(dir, "raw.png"), PNG_1X1)
  const r = await readImageTool.execute({ path: "raw.png", binary: true }, ctx())
  expect(r).toBeInstanceOf(Uint8Array)
  expect((r as Uint8Array)[0]).toBe(0x89)
})

test("read_image: binary menolak berkas yang bukan gambar", async () => {
  writeFileSync(join(dir, "not-image.png"), Buffer.from("hello"))
  await expect(
    readImageTool.execute({ path: "not-image.png", binary: true }, ctx()),
  ).rejects.toThrow(/not a recognized image/)
})

test("vision limits: patch 32px + sisi maksimum", () => {
  expect(visionPatchCount(4536, 8064)).toBe(35_784)
  expect(exceedsVisionLimits(4536, 8064)).toBe(true)
  expect(exceedsVisionLimits(1024, 768)).toBe(false)
  expect(exceedsVisionLimits(8001, 100)).toBe(true)
})

test("code_run: menolak tanpa sandbox", async () => {
  delete process.env.MINICODE_SANDBOX
  await expect(
    codeRunTool.execute({ lang: "node", code: "console.log(1)" }, ctx()),
  ).rejects.toThrow(/requires MINICODE_SANDBOX/)
})

sbIt("code_run: node echo via sandbox", async () => {
  // Eksekusi nyata butuh backend sandbox (bwrap/seatbelt/docker) — tanpa itu
  // code_run fail-closed (lihat test fail-closed di bawah + hardening-boundary).
  // Skip via sbIt (bukan return diam-diam) agar tak ada klaim PASS tanpa backend.
  process.env.MINICODE_SANDBOX = "os"
  const r = (await codeRunTool.execute({ lang: "node", code: "console.log(2+3)" }, ctx())) as string
  expect(r).toContain("5")
})

sbIt("code_run: timeout membunuh loop tak berujung (tanpa hang)", async () => {
  // Butuh runner sandbox nyata untuk memicu timeout; tanpa backend test diskip
  // secara terlihat (sbIt), bukan dianggap lolos.
  process.env.MINICODE_SANDBOX = "os"
  const t0 = Date.now()
  // v7.32: timeout dilempar (isError), samakan dengan bash/tool lain — bukan
  // string sukses. Tetap menghentikan loop (bukan hang).
  let msg = ""
  try {
    await codeRunTool.execute({ lang: "node", code: "while(true){}", timeout: 500 }, ctx())
    throw new Error("expected timeout rejection")
  } catch (e) {
    msg = (e as Error).message
  }
  // Batas wall-clock longgar (60 dtk) — runner CI bisa jauh lebih lambat.
  expect(Date.now() - t0).toBeLessThan(60_000)
  expect(msg).toContain("state=UNKNOWN reason=TIMEOUT")
  expect(msg).toContain("timeout_ms=500")
})

sbIt("code_run: substitusi shell $(...) tidak dieksekusi (tanpa shell)", async () => {
  // Regresi S2: versi lama merangkai `node -e "<code>"` lewat shell:true,
  // sehingga $(...)/backtick di kode dieksekusi shell SEBELUM node.
  // Kini kode jadi satu argumen single-quoted untuk `sh -c` runner.
  // Butuh runner sandbox nyata; skip terlihat bila backend tak ada.
  process.env.MINICODE_SANDBOX = "os"
  const r = (await codeRunTool.execute(
    { lang: "node", code: 'console.log("$(echo PWNED)")' },
    ctx(),
  )) as string
  expect(r).toContain("$(")
  expect(r).not.toMatch(/^PWNED$/m)
})

test("permission: move/delete butuh tulis, read_image read-only", async () => {
  const ro = createPermissionHandler({ mode: "readonly", root: dir })
  const plan = createPermissionHandler({ mode: "plan", root: dir })
  const all = createPermissionHandler({ mode: "allow-all", root: dir })
  const deps = { signal: new AbortController().signal } as never
  const call = (name: string, args: unknown) => [{ name, args }, deps] as unknown as [never, never]
  expect(await ro.check(...call("move_file", { path: "a", destination: "b" }))).toBe("deny")
  expect(await ro.check(...call("delete_file", { path: "a" }))).toBe("deny")
  expect(await ro.check(...call("read_image", { path: "a.png" }))).toBe("allow")
  expect(await plan.check(...call("move_file", { path: "a", destination: "b" }))).toBe("deny")
  expect(await all.check(...call("move_file", { path: "a", destination: "b" }))).toBe("allow")
  expect(await all.check(...call("delete_file", { path: "a" }))).toBe("allow")
})
