import { Database } from "bun:sqlite"
import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import { LIMITS } from "../constants.ts"
import {
  homeDir,
  isSqliteContention,
  resolveDbPath,
  withSqliteBusyRetrySync,
} from "../lib/db-path.ts"
import { isPrivateHostWithDns } from "../lib/net.ts"
import { scrubSecrets } from "../policy/scrub.ts"

let warnedMemoryScope = false

/**
 * Normalisasi MINICODE_MEMORY_SCOPE: `cwd` | `global` | `all`. Nilai lain
 * (typo, spasi) memberi peringatan sekali lalu jatuh eksplisit ke `cwd`,
 * bukan diam-diam memilih lokal.
 */
function normalizeMemoryScope(raw: unknown): "cwd" | "global" | "all" {
  const v = String(raw ?? "cwd")
    .trim()
    .toLowerCase()
  if (v === "cwd" || v === "global" || v === "all") return v
  if (!warnedMemoryScope) {
    warnedMemoryScope = true
    process.stderr.write(
      `[warn] MINICODE_MEMORY_SCOPE: nilai "${String(raw)}" tidak dikenal — memakai "cwd" (pilihan: cwd|global|all)\n`,
    )
  }
  return "cwd"
}

const dbPath = (cwd?: string) => resolveDbPath("vector.db", cwd)
const globalVectorPath = () => join(homeDir(), ".minicode", "vector.db")

const initializedPaths = new Set<string>()

/**
 * E-23: kunci inisialisasi DDL/migrasi memakai `PRAGMA user_version` yang
 * tersimpan DI DALAM berkas SQLite, bukan `Set` per-proses. Set per-proses
 * lolos saat dua proses membuka DB yang sama → DDL/migrasi jalan dua kali.
 * user_version dibaca ulang tiap `openAt`, jadi tahan multi-proses & restart.
 */
const VECTOR_SCHEMA_VERSION = 1
let vectorDdlRuns = 0

/** Seam uji: jumlah blok DDL/migrasi yang benar-benar dijalankan. */
export function __vectorDdlRunsForTest(): number {
  return vectorDdlRuns
}

/** Seam uji: reset penghitung (bukan state DB). */
export function __resetVectorDdlCounterForTest(): void {
  vectorDdlRuns = 0
}

/**
 * Kolom yang ditambahkan migrasi DDL ke DB lama. Dipakai POST-CHECK: snapshot
 * `cols` diambil SEBELUM ALTER, jadi tidak boleh dipakai untuk verifikasi akhir
 * (kolom baru belum ada di snapshot itu). user_version hanya boleh naik bila
 * query ULANG `PRAGMA table_info(memory)` menunjukkan semua kolom ini hadir.
 */
const VECTOR_MIGRATED_COLUMNS = [
  "model",
  "dim",
  "parent",
  "category",
  "tags",
  "access_count",
  "session_id",
  "turn_id",
  "source_kind",
  "source_ref",
  "validation_status",
  "supersedes",
  "superseded_by",
] as const

/** Seam uji: nomor ALTER 1-based yang akan digagalkan. null = tak ada fault (produksi). */
let vectorDdlFaultStage: number | null = null

/** Seam uji: pasang/lepas fault pada ALTER ke-N (null = reset). Default produksi: null. */
export function setVectorDdlFaultForTest(stage: number | null): void {
  vectorDdlFaultStage = stage
}

/** Dipanggil tepat SEBELUM ALTER ke-N; melempar bila stage fault cocok. */
function maybeInjectVectorDdlFault(alterNo: number): void {
  if (vectorDdlFaultStage === alterNo) {
    throw new Error(`[test] vector DDL fault injected at ALTER #${alterNo}`)
  }
}

function readSchemaVersion(db: Database): number {
  try {
    const row = db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | null
    const v = row?.user_version
    return typeof v === "number" && Number.isFinite(v) ? v : 0
  } catch {
    return 0
  }
}

/** Jangan pernah pasangkan DEEPSEEK_API_KEY ke default host api.openai.com. */
export function resolveEnvEmbeddingAuth(): { baseUrl: string; apiKey: string } {
  const explicitBaseUrl = process.env.AGENT_BASE_URL?.trim()
  if (explicitBaseUrl) {
    return {
      baseUrl: explicitBaseUrl,
      apiKey:
        process.env.OPENAI_API_KEY ??
        process.env.DEEPSEEK_API_KEY ??
        process.env.AGENT_API_KEY ??
        "",
    }
  }
  return {
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY ?? process.env.AGENT_API_KEY ?? "",
  }
}

function chmodMemoryDbSync(p: string): void {
  try {
    for (const f of [p, `${p}-wal`, `${p}-shm`]) {
      try {
        chmodSync(f, 0o600)
      } catch {}
    }
  } catch {}
}

// [Fase 7 / Live #3] Circuit-breaker embedding per-endpoint.
// Gateway tanpa endpoint `/embeddings` memicu timeout 3,5 dtk (per-attempt)
// pada SETIAP operasi memori sebelum jatuh ke fallback FTS5/keyword. Ini
// membengkakkan wall-clock setiap write_memory/read_memory. Circuit-breaker
// menandai endpoint yang GAGAL (timeout/404/405/501/koneksi ditolak) dengan
// TTL cooldown 5 menit, sehingga panggilan berikutnya LANGSUNG lompat ke
// fallback keyword dalam <5ms tanpa menunggu timeout jaringan lagi.
const EMBEDDING_CIRCUIT_BREAKER_TTL_MS = 5 * 60 * 1000

export interface EmbeddingCircuitState {
  readonly brokenAt: number
  readonly reason: string
}

/** endpoint (normalized baseUrl) → state circuit-breaker. */
const embeddingCircuitBrokenByEndpoint = new Map<string, EmbeddingCircuitState>()

/** Normalisasi kunci endpoint circuit-breaker (bentuk baseUrl + model). */
function embeddingCircuitKey(baseUrl: string, model?: string): string {
  return `${baseUrl.replace(/\/+$/, "").toLowerCase()}|${model ?? "default"}`
}

/** Cek apakah endpoint dalam cooldown circuit-breaker (belum kedaluwarsa). */
function embeddingCircuitBroken(baseUrl: string, model?: string): boolean {
  const st = embeddingCircuitBrokenByEndpoint.get(embeddingCircuitKey(baseUrl, model))
  if (!st) return false
  if (Date.now() - st.brokenAt < EMBEDDING_CIRCUIT_BREAKER_TTL_MS) return true
  embeddingCircuitBrokenByEndpoint.delete(embeddingCircuitKey(baseUrl, model))
  return false
}

/** Tandai endpoint sebagai broken (masuk cooldown). */
function markEmbeddingCircuitBroken(
  baseUrl: string,
  model: string | undefined,
  reason: string,
): void {
  embeddingCircuitBrokenByEndpoint.set(embeddingCircuitKey(baseUrl, model), {
    brokenAt: Date.now(),
    reason,
  })
}

/** Seam uji: reset circuit-breaker (dan seluruh state memori global) agar test
 *  hermetik bisa memulai dari keadaan bersih. */
export function resetEmbeddingCircuitBreaker(): void {
  embeddingCircuitBrokenByEndpoint.clear()
}

/**
 * [Fase 7 / seam uji] Trip circuit-breaker EKSPLISIT untuk pengujian hermetik.
 * Production code tidak memanggil ini — hanya dipakai oleh `test/p19-*.test.ts`
 * untuk memverifikasi jalur fast-fallback (<20ms, 0 request jaringan) tanpa
 * bergantung pada kegagalan DNS/jaringan nyata yang tidak deterministik.
 */
export function tripEmbeddingCircuitForTest(
  baseUrl: string,
  model: string | undefined,
  reason: string,
): void {
  markEmbeddingCircuitBroken(baseUrl, model, reason)
}

// ── [Fase 9 / 9.2 MEM-04 / U7] Fault-Injection seam untuk split-brain memori ──
//
// Menyediakan hook uji yang mensimulasikan crash TEPAT di antara dua write
// penyimpanan memori (vector.db dan MEMORY.md). `stage` menandakan titik crash:
//   - "after_vector_before_file" : vector.db sudah ketulis, MEMORY.md belum
//   - "after_file_before_vector" : MEMORY.md sudah ketulis, vector.db belum
// Dengan begitu `reconcileMemoryStores` dapat diuji memulihkan kedua arah
// split-brain (vector-only → dihapus; file-only → ditambah ke vector) tanpa
// duplikasi dan tanpa kehilangan entri valid.
//
// Production code tidak memanggil hook ini kecuali via writeMemoryTool: saat
// injector di-set, writeMemoryTool memanggilnya di titik boundary lalu
// meneruskan exception (simulasi crash). Default = null (tak ada fault).

export type MemoryWriteFaultStage = "after_vector_before_file" | "after_file_before_vector"

let memoryWriteFaultInjector: ((stage: MemoryWriteFaultStage) => void) | null = null

/** Seam uji: pasang/lepas injector fault untuk batas write memori. */
export function setMemoryWriteFaultInjectorForTest(
  fn: ((stage: MemoryWriteFaultStage) => void) | null,
): void {
  memoryWriteFaultInjector = fn
}

/** Internal: panggil injector (bila ada) pada stage tertentu. */
export function invokeMemoryWriteFaultForTest(stage: MemoryWriteFaultStage): void {
  if (memoryWriteFaultInjector) memoryWriteFaultInjector(stage)
}

function open(cwd?: string): Database {
  return openAt(dbPath(cwd))
}

/**
 * DB global eksplisit untuk scope="global" (audit 2026-09-16 B9).
 * Sebelumnya scope global jatuh ke open(cwd) = resolveDbPath yang memilih
 * LOKAL bila .minicode ada — env MINICODE_MEMORY_SCOPE=global yang
 * didokumentasikan tak pernah dihormati. Global yang belum pernah ada
 * dilewati (fallback resolusi normal) agar baca tak membuat DB kosong.
 */
function openGlobalDb(): Database | null {
  try {
    const g = globalVectorPath()
    if (existsSync(g)) return openAt(g)
  } catch {}
  return null
}

const DB_INIT_ATTEMPTS = 8
const withBusyRetrySync = <T>(fn: () => T, attempts = DB_INIT_ATTEMPTS): T | null =>
  withSqliteBusyRetrySync(fn, { attempts, backoffMs: 15, jitterMaxMs: 15 })

function openReadOnlyAt(p: string): Database | null {
  if (!existsSync(p)) return null
  const db = new Database(p, { readonly: true })
  try {
    db.exec(`PRAGMA busy_timeout=${LIMITS.SQLITE_BUSY_TIMEOUT_MS}`)
  } catch {
    db.close()
    return null
  }
  return db
}

function openAt(p: string): Database {
  const db = new Database(p)
  // [Audit #3 RL-2] Langkah pasca-konstruksi (busy_timeout + WAL + DDL/migrasi)
  // dibungkus agar kegagalan IOERR/CORRUPT menutup handle, bukan bocor. busy_timeout
  // diatur SEBELUM journal_mode (audit #09 P1 §27).
  try {
    // busy_timeout DULU seperti sessions.db (audit #09 P1 §27): pola yang sama
    // (journal_mode sebelum timeout aktif) gagal SQLITE_BUSY saat dua proses
    // membuka bersamaan.
    try {
      db.exec(`PRAGMA busy_timeout=${LIMITS.SQLITE_BUSY_TIMEOUT_MS}`)
    } catch {}
    if (!initializedPaths.has(p)) {
      // journal_size_limit + wal_autocheckpoint: WAL tidak tumbuh tak terbatas.
      // [Phase 12.2] Setup WAL di-retry kontensi transien (SQLITE_IOERR_TRUNCATE
      // dkk.) seperti sessions.db; bila semua percobaan habis, tunda (jangan tandai
      // initialized) agar open berikutnya mencoba lagi — mode rollback tetap terbaca.
      const walOk = withBusyRetrySync(() => {
        db.exec(
          `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=${LIMITS.SQLITE_BUSY_TIMEOUT_MS}; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=${LIMITS.SQLITE_WAL_SIZE_LIMIT_BYTES}; PRAGMA wal_autocheckpoint=${LIMITS.SQLITE_WAL_AUTOCHECKPOINT_PAGES};`,
        )
        initializedPaths.add(p)
        return true
      })
      if (walOk === null) {
        process.stderr.write(`[warn] vector: wal setup deferred, retry next open: ${p}\n`)
      }
    }
    // E-23: SELURUH DDL/migrasi masuk guard inisialisasi. Kuncinya
    // `PRAGMA user_version` di dalam DB (tahan multi-proses & restart), bukan
    // `Set` per-proses. Urutan busy_timeout → journal_mode=WAL → synchronous=NORMAL
    // di atas TIDAK diubah. FTS rebuild untuk DB lama tetap terjadi sekali,
    // tepat sebelum user_version dinaikkan.
    if (readSchemaVersion(db) < VECTOR_SCHEMA_VERSION) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS memory(id TEXT PRIMARY KEY, text TEXT, embedding BLOB, created_at INTEGER, category TEXT DEFAULT 'fact', tags TEXT, model TEXT, dim INTEGER, parent TEXT, access_count INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS idx_memory_created ON memory(created_at);
      CREATE INDEX IF NOT EXISTS idx_memory_text ON memory(text);
    `)
      // P1.3: kolom model/dim untuk deteksi embedding-mismatch (best-effort migrasi)
      // P2.2: kolom parent untuk chunk entri panjang (chunk berbagi parent id)
      // P13 S2: kategori terstruktur untuk retrieval presisi
      // P13 P1: access_count untuk bukti manfaat (berapa kali row ikut jadi hit)
      // MEM-01 / Fase 5A: provenance tracking (session/turn/source) untuk revokasi selektif
      // Jangan telan error ALTER: simpan dulu, lalu post-check memutuskan apakah
      // user_version boleh naik. `cols` adalah snapshot SEBELUM ALTER (benar untuk
      // idempoten), jadi tidak bisa dipakai untuk verifikasi akhir.
      let ddlError: unknown = null
      let alterNo = 0
      try {
        const cols = db.prepare(`PRAGMA table_info(memory)`).all() as { name: string }[]
        if (!cols.some((c) => c.name === "model")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN model TEXT`)
        }
        if (!cols.some((c) => c.name === "dim")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN dim INTEGER`)
        }
        if (!cols.some((c) => c.name === "parent")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN parent TEXT`)
        }
        if (!cols.some((c) => c.name === "category")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN category TEXT DEFAULT 'fact'`)
        }
        if (!cols.some((c) => c.name === "tags")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN tags TEXT`)
        }
        if (!cols.some((c) => c.name === "access_count")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN access_count INTEGER DEFAULT 0`)
        }
        // MEM-01: provenance columns (idempoten — skip bila sudah ada)
        if (!cols.some((c) => c.name === "session_id")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN session_id TEXT`)
        }
        if (!cols.some((c) => c.name === "turn_id")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN turn_id TEXT`)
        }
        if (!cols.some((c) => c.name === "source_kind")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN source_kind TEXT`)
        }
        if (!cols.some((c) => c.name === "source_ref")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN source_ref TEXT`)
        }
        // [Fase 6A / ACE-03] Gate pelajaran kandidat: hanya pelajaran yang sudah
        // lolos verifikasi yang boleh muncul di retrieval default. Baris legacy
        // (NULL) diperlakukan sebagai `validated` agar perilaku lama tak berubah.
        if (!cols.some((c) => c.name === "validation_status")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN validation_status TEXT DEFAULT 'validated'`)
        }
        // F8.1: Supersession tracking untuk memory replacement. Idempoten — skip bila
        // sudah ada (migration dari versi sebelumnya). `superseded_by IS NOT NULL` menandai
        // baris yang telah digantikan oleh fakta/keputusan baru; recall default mengabaikan
        // baris superseded untuk prevent staleness.
        if (!cols.some((c) => c.name === "supersedes")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN supersedes TEXT NULL`)
        }
        if (!cols.some((c) => c.name === "superseded_by")) {
          maybeInjectVectorDdlFault(++alterNo)
          db.exec(`ALTER TABLE memory ADD COLUMN superseded_by TEXT NULL`)
        }
        // F8.1: Index untuk query performan (filter row yang tidak superseded)
        try {
          db.exec(
            `CREATE INDEX IF NOT EXISTS idx_memory_not_superseded ON memory(rowid) WHERE superseded_by IS NULL OR superseded_by = '';`,
          )
        } catch {}
        try {
          db.exec(
            `CREATE INDEX IF NOT EXISTS idx_memory_supersedes ON memory(supersedes) WHERE supersedes IS NOT NULL AND supersedes != '';`,
          )
        } catch {}
      } catch (e) {
        // Best-effort index tetap dilanjutkan (FTS di blok terpisah), tapi error
        // ini MENGAGALKAN commit versi — jangan pernah ditelan seperti dulu.
        ddlError = e
      }
      // P1.1: expression index + FTS5 untuk keyword pre-filter (10-50× vs instr scan)
      try {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_text_lower ON memory(lower(text));`)
      } catch {}
      try {
        db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(text, content='memory', content_rowid='rowid', tokenize='porter unicode61');
        CREATE TRIGGER IF NOT EXISTS memory_ai AFTER INSERT ON memory BEGIN INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, new.text); END;
        CREATE TRIGGER IF NOT EXISTS memory_ad AFTER DELETE ON memory BEGIN INSERT INTO memory_fts(memory_fts, rowid, text) VALUES('delete', old.rowid, old.text); END;
        CREATE TRIGGER IF NOT EXISTS memory_au AFTER UPDATE ON memory BEGIN INSERT INTO memory_fts(memory_fts, rowid, text) VALUES('delete', old.rowid, old.text); INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, new.text); END;
      `)
        // populate FTS untuk DB lama yang sudah ada sebelum trigger
        const cnt =
          (db.prepare(`SELECT count(*) as c FROM memory_fts`).get() as { c: number } | null)?.c ?? 0
        const total =
          (db.prepare(`SELECT count(*) as c FROM memory`).get() as { c: number } | null)?.c ?? 0
        if (cnt === 0 && total > 0) {
          db.exec(`INSERT INTO memory_fts(memory_fts) VALUES('rebuild')`)
        }
      } catch {}
      // POST-CHECK: query ULANG table_info(memory) — jangan pakai `cols` stale dari
      // atas, karena snapshot itu diambil SEBELUM ALTER dan tak mencerminkan kolom
      // yang baru ditambahkan. Tanpa ini, satu ALTER yang gagal (SQLITE_BUSY, disk
      // penuh) tetap menaikkan user_version → guard di atas selamanya false, kolom
      // hilang tak pernah dicoba lagi, dan pemanggil dapat "no such column" tanpa log.
      const postCols = db.prepare(`PRAGMA table_info(memory)`).all() as { name: string }[]
      const postNames = new Set(postCols.map((c) => c.name))
      const missing = VECTOR_MIGRATED_COLUMNS.filter((c) => !postNames.has(c))
      if (ddlError !== null || missing.length > 0) {
        // Pastikan open berikutnya mengulang seluruh init. DDL memang dijaga
        // user_version (bukan Set ini), tapi jangan biarkan path ditandai siap
        // saat migrasi setengah jadi.
        initializedPaths.delete(p)
        const detail =
          ddlError !== null
            ? `error ALTER/index: ${ddlError instanceof Error ? ddlError.message : String(ddlError)}`
            : `kolom hilang: ${missing.join(", ")}`
        throw new Error(`[vector] migrasi DDL gagal, user_version tidak dinaikkan: ${detail}`)
      }
      // Baru tandai SELESAI setelah post-check lolos. Error di sini dibiarkan naik
      // ke outer catch (handle ditutup, lalu dilempar) — jangan catch {} diam-diam.
      db.exec(`PRAGMA user_version=${VECTOR_SCHEMA_VERSION}`)
      vectorDdlRuns++
    }
    return db
  } catch (err) {
    try {
      db.close()
    } catch {}
    throw err
  } finally {
    chmodMemoryDbSync(p)
  }
}

function toBlob(vec: number[]): Buffer {
  // copy to avoid byteOffset alignment issues
  const f32 = new Float32Array(vec)
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength)
}
function fromBlob(blob: Buffer | Uint8Array): Float32Array {
  const byteOffset = blob.byteOffset
  const byteLength = blob.byteLength
  // View Float32Array zero-copy bila offset sudah sejajar 4-byte; salin hanya jika tidak sejajar.
  if (byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, byteOffset, Math.floor(byteLength / 4))
  }
  const copy = new Uint8Array(byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer, 0, Math.floor(byteLength / 4))
}

type VectorLike = Float32Array | number[]

function cosine(a: VectorLike, b: VectorLike): number {
  if (a.length !== b.length) return 0
  let dot = 0,
    na = 0,
    nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9)
}

function keywordScoreWords(q: readonly string[], text: string): number {
  if (q.length === 0) return 0
  const t = text.toLowerCase()
  let hits = 0
  for (const w of q) if (t.includes(w)) hits++
  return hits / q.length
}

async function fetchEmbeddingsOnce(
  url: string,
  headers: Record<string, string>,
  body: string,
  parentSignal?: AbortSignal,
  attemptMs: number = LIMITS.EMBEDDING_TIMEOUT_MS,
): Promise<{ data?: { embedding: number[] }[] } | null> {
  // P1.4: redirect manual max 2 hop, tiap hop dicek SSRF strict (fail-close,
  // tanpa cache agar DNS rebinding tidak lolos via cache basi).
  let current = url
  let initialOrigin: string
  try {
    initialOrigin = new URL(url).origin
  } catch {
    return null
  }
  const hasAuthHeader = Object.keys(headers).some((k) => /^(?:authorization|x-api-key)$/i.test(k))
  for (let hop = 0; hop <= 2; hop++) {
    let curUrl: URL
    try {
      curUrl = new URL(current)
      const hostname = curUrl.hostname
      if (await isPrivateHostWithDns(hostname, { strict: true, timeoutMs: 1000, noCache: true })) {
        process.stderr.write(`[vector] private host rejected: ${hostname}\n`)
        return null
      }
    } catch {
      return null
    }
    let res: Response
    try {
      // Budget total (parent) di-race dengan timeout per-attempt: attempt
      // lambat tetap dibunuh 3,5 dtk, TAPI seluruh matriks 3×2 tak boleh
      // melewati budget total — tanpa ini setup RAG macet ~21 dtk.
      const perAttempt = AbortSignal.timeout(attemptMs)
      const attemptSignal = parentSignal ? AbortSignal.any([parentSignal, perAttempt]) : perAttempt
      res = await fetch(current, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: attemptSignal,
      })
    } catch (e) {
      // fallback keyword-only tetap berjalan, tapi jangan senyap total
      process.stderr.write(`[warn] vector: embedding attempt failed: ${(e as Error).message}\n`)
      return null
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location")
      if (!loc || hop === 2) return null
      try {
        const nextUrl = new URL(loc, current)
        const proto = nextUrl.protocol
        if (proto !== "https:" && proto !== "http:") return null
        // Tolak downgrade HTTPS→HTTP dan redirect lintas-origin yang membawa kredensial.
        if (curUrl.protocol === "https:" && proto === "http:") return null
        if (hasAuthHeader && nextUrl.origin !== initialOrigin) return null
        current = nextUrl.toString()
        continue
      } catch {
        return null
      }
    }
    if (!res.ok) return null
    try {
      return (await res.json()) as { data?: { embedding: number[] }[] }
    } catch {
      return null
    }
  }
  return null
}

// Diekspor agar bisa diuji (budget total vs per-attempt) tanpa DB —
// pemakaian produksi lewat addMemory/query yang memakai default.
export async function embedTexts(
  baseUrl: string,
  apiKey: string,
  texts: string[],
  model?: string,
  timeouts?: { attemptMs?: number; totalMs?: number },
): Promise<number[][] | null> {
  if (!apiKey || !baseUrl) return null
  // [Fase 7 / Live #3] Circuit-breaker: endpoint yang baru saja gagal
  // (timeout/404/koneksi ditolak) langsung di-skip <5ms — tanpa menunggu
  // timeout jaringan lagi. Fallback keyword/FTS5 berjalan apa adanya.
  if (embeddingCircuitBroken(baseUrl, model)) {
    return null
  }
  try {
    const hostname = new URL(baseUrl).hostname
    if (await isPrivateHostWithDns(hostname, { strict: true, timeoutMs: 1000, noCache: true })) {
      process.stderr.write(`[vector] private host rejected: ${hostname}\n`)
      return null
    }
  } catch {
    return null
  }
  const urls = [
    `${baseUrl.replace(/\/+$/, "")}/embeddings`,
    `${baseUrl.replace(/\/+$/, "")}/v1/embeddings`,
  ]
  const headersList = [
    { Authorization: `Bearer ${apiKey}`, "x-api-key": apiKey, "content-type": "application/json" },
    { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    { "x-api-key": apiKey, "content-type": "application/json" },
  ]
  const body = JSON.stringify({
    model: model ?? process.env.MINICODE_EMBED_MODEL ?? "text-embedding-3-small",
    input: texts,
  })
  // Budget total untuk seluruh matriks attempt (lihat EMBEDDING_TOTAL_TIMEOUT_MS).
  const budget = AbortSignal.timeout(timeouts?.totalMs ?? LIMITS.EMBEDDING_TOTAL_TIMEOUT_MS)
  // Jangan tahan process hidup hanya karena timer budget ini.
  try {
    ;(budget as unknown as { unref?: () => void }).unref?.()
  } catch {}
  for (const headers of headersList) {
    for (const url of urls) {
      if (budget.aborted) return null
      const json = await fetchEmbeddingsOnce(
        url,
        headers as Record<string, string>,
        body,
        budget,
        timeouts?.attemptMs,
      )
      // [Area E / D12] Bentuk salah = fallback keyword (bukan vektor sampah).
      // Provider/gateway bisa mengembalikan `{data: []}`/`embedding: null`;
      // dulu itu lolos jadi baris `dim=0`/BLOB rusak yang ikut dibandingkan.
      if (json?.data && Array.isArray(json.data) && json.data.length === texts.length) {
        const vecs = json.data.map((d) => d?.embedding)
        const valid =
          vecs.length > 0 &&
          vecs.every(
            (v) =>
              Array.isArray(v) &&
              v.length > 0 &&
              v.every((n) => typeof n === "number" && Number.isFinite(n)),
          ) &&
          vecs.every((v) => v.length === vecs[0]!.length)
        if (valid) return vecs
      }
    }
  }
  // Semua attempt gagal (timeout/404/405/501/koneksi ditolak) → tandai endpoint
  // di circuit-breaker agar panggilan berikutnya langsung fallback.
  markEmbeddingCircuitBroken(baseUrl, model, "all embedding attempts failed")
  return null
}

// Retry singkat utk kontensi SQLite transien saat beberapa sub-agent menulis
// bersamaan — SQLITE_BUSY + kontensi WAL lintas-proses Windows (lihat
// isSqliteContention). P0.2: async + Bun.sleep agar tidak block event-loop
// (sebelumnya Atomics.wait freeze 175ms).
async function withBusyRetry<T>(fn: () => T, attempts = 3): Promise<T> {
  let last: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return fn()
    } catch (e) {
      if (!isSqliteContention(e)) throw e
      last = e
      await Bun.sleep(25 * 2 ** i)
    }
  }
  throw last
}

// Escape nilai untuk LIKE: % _ \ jadi literal (dipakai dengan ESCAPE '\').
function escapeLike(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")
}

export async function deleteMemoryByQuery(query: string, cwd?: string): Promise<number> {
  if (!query.trim()) return 0
  // Hapus dari DB lokal DAN global (bila berkasnya beda): searchHybrid
  // scope=all menggabung keduanya, sehingga hapus satu sisi membuat "lupa"
  // tak tuntas. Lewati file yang belum ada agar forget tak membuat DB kosong.
  const pattern = escapeLike(query.toLowerCase())
  const candidates = [dbPath(cwd)]
  try {
    const g = globalVectorPath()
    if (g !== candidates[0]) candidates.push(g)
  } catch {}
  const paths = candidates.filter((p) => existsSync(p))
  let total = 0
  for (const p of paths) {
    const db = openAt(p)
    try {
      // [Area E / D8] Hapus SELURUH entri (semua chunk berbagi `parent`), bukan
      // hanya baris yang teksnya cocok. Menghapus chunk 0 saja meninggalkan
      // chunk 1..N hidup dengan `parent` menggantung; menghapus chunk tengah
      // meninggalkan fakta separuh. Query bisa mengenai chunk mana pun.
      const matched = db
        .prepare(
          "SELECT DISTINCT COALESCE(parent, id) AS head FROM memory WHERE lower(text) LIKE '%' || ? || '%' ESCAPE '\\'",
        )
        .all(pattern) as { head: string }[]
      if (matched.length === 0) continue
      const placeholders = matched.map(() => "?").join(",")
      const heads = matched.map((m) => m.head)
      // Hitung dulu (trigger FTS ikut terhitung di changes DELETE).
      const before = db
        .prepare(
          `SELECT count(*) as c FROM memory WHERE id IN (${placeholders}) OR parent IN (${placeholders})`,
        )
        .get(...heads, ...heads) as { c: number } | null
      const n = before?.c ?? 0
      if (n === 0) continue
      await withBusyRetry(() =>
        db
          .prepare(
            `DELETE FROM memory WHERE id IN (${placeholders}) OR parent IN (${placeholders})`,
          )
          .run(...heads, ...heads),
      )
      total += n
    } finally {
      db.close()
    }
  }
  return total
}

export async function clearAllMemory(cwd?: string): Promise<void> {
  const db = open(cwd)
  try {
    await withBusyRetry(() => {
      db.exec("DELETE FROM memory")
      db.exec("VACUUM")
    })
  } finally {
    db.close()
  }
}

// P2.2: pecah teks panjang jadi chunk ber-overlap agar embedding mean-pool
// tidak menghilangkan detail catatan panjang. Tiap chunk satu baris DB.
export function splitMemoryChunks(text: string): string[] {
  const size = LIMITS.MEMORY_CHUNK_CHARS
  const overlap = LIMITS.MEMORY_CHUNK_OVERLAP
  if (text.length <= size) return [text]
  const out: string[] = []
  let start = 0
  while (start < text.length) {
    out.push(text.slice(start, start + size))
    if (start + size >= text.length) break
    start += size - overlap
  }
  return out
}

async function pruneExpiredMemoryRows(db: Database, nowMs: number): Promise<number> {
  let deleted = 0
  const day = 24 * 60 * 60 * 1000
  const cuts = [
    { cats: ["snippet"], ms: LIMITS.MEMORY_TTL_SNIPPET_DAYS * day },
    { cats: ["summary"], ms: LIMITS.MEMORY_TTL_SUMMARY_DAYS * day },
    { cats: ["fact", "decision", "preference", "manual"], ms: LIMITS.MEMORY_TTL_FACT_DAYS * day },
  ]
  for (const c of cuts) {
    if (c.ms <= 0) continue
    const ph = c.cats.map(() => "?").join(",")
    const nullCatch = c.cats.includes("fact") ? " OR category IS NULL" : ""
    const result = await withBusyRetry(() =>
      db
        .prepare(`DELETE FROM memory WHERE (category IN (${ph})${nullCatch}) AND created_at < ?`)
        .run(...c.cats, nowMs - c.ms),
    )
    deleted += result.changes ?? 0
  }
  const cnt = (db.prepare("SELECT count(*) as c FROM memory").get() as { c: number } | null)?.c ?? 0
  if (cnt > LIMITS.MEMORY_MAX_ROWS) {
    deleted += await withBusyRetry(() => pruneMemoryCap(db))
  }
  return deleted
}

export async function addMemory(
  text: string,
  opts: {
    baseUrl?: string
    apiKey?: string
    cwd?: string
    embeddingModel?: string
    category?: string
    tags?: string[]
    // MEM-01 / Fase 5A: provenance tracking untuk revokasi selektif & forensik poison memory
    sessionId?: string | null
    turnId?: string | null
    sourceKind?: "user" | "tool" | "agent" | "compaction" | "manual" | "legacy" | null
    sourceRef?: string | null
    // [Fase 6A / ACE-03] Pelajaran kandidat disimpan `provisional` sampai
    // verifikasi berikutnya memutuskan promote/reject.
    validationStatus?: "validated" | "provisional" | "rejected"
    // [Fase 8 / 8.1] Id baris memory LAMA yang digantikan oleh entri baru ini
    // (supersession). Saat diisi, baris lama di-tombstone (superseded_by = newId)
    // dan baris baru ditautkan (supersedes = oldId) dalam transaksi yang sama.
    supersedesId?: string | null
  } = {},
) {
  const clean = scrubSecrets(text)
  const chunks = splitMemoryChunks(clean)
  ensureLocalMemoryDir(opts.cwd)
  const embedModel =
    opts.embeddingModel ?? process.env.MINICODE_EMBED_MODEL ?? "text-embedding-3-small"
  // Satu panggilan batch untuk semua chunk — hemat round-trip embedding.
  let vecs: number[][] | null = null
  if (opts.baseUrl && opts.apiKey) {
    vecs = await embedTexts(opts.baseUrl, opts.apiKey, chunks, embedModel)
  }
  const parentId = randomUUID()
  const now = Date.now()
  const db = open(opts.cwd)
  let supersededHeadId: string | null = null
  let supersededHeadText: string | null = null
  // E-23: chmod duplikat dihapus — `openAt` sudah menjalankan
  // chmodMemoryDbSync di `finally` setiap open (termasuk sidecar WAL/SHM).
  try {
    // F8.1 + Live Hardening §7.5: validasi supersedesId + insert semua chunk +
    // tombstone baris lama dalam SATU transaksi SQLite. Sebelumnya tiap INSERT dan
    // tombstone berjalan sebagai statement terpisah lewat withBusyRetry, sehingga
    // (a) crash di antaranya bisa menyisakan baris baru hidup tanpa baris lama
    // tertombstone, dan (b) supersedesId tak dikenal hanya no-op diam-diam.
    await withBusyRetry(() =>
      db
        .transaction(() => {
          // §7.5 + P1.3: target harus ada, AKTIF, dan dinormalisasi ke kepala
          // entri. Id chunk non-kepala dulu hanya menombstone chunk itu sendiri
          // (kepala + sibling tetap hidup → split-brain dengan MEMORY.md), dan
          // target yang sudah di-supersede dulu ditimpa diam-diam (dua penerus
          // hidup). Keduanya kini throw → rollback penuh, nol tulisan parsial.
          const oldRow = opts.supersedesId
            ? requireActiveSupersessionTarget(db, opts.supersedesId as string)
            : null
          const oldHeadId = oldRow?.headId ?? null
          supersededHeadId = oldHeadId
          supersededHeadText = oldRow?.headText ?? null
          for (let i = 0; i < chunks.length; i++) {
            const v = vecs?.[i]
            const embedding = v ? toBlob(v) : null
            const id = i === 0 ? parentId : randomUUID()
            const category = (opts.category as string) ?? "fact"
            const tagsJson = opts.tags ? JSON.stringify(opts.tags) : null
            // MEM-01: insert provenance columns (nullable; legacy DBs get NULL default)
            // P1.3: `supersedes` selalu id KEPALA kanonik, bukan id chunk mentah.
            const supersedes = i === 0 ? oldHeadId : null
            db.prepare(
              "INSERT INTO memory (id, text, embedding, created_at, model, dim, parent, category, tags, access_count, session_id, turn_id, source_kind, source_ref, validation_status, supersedes, superseded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, NULL)",
            ).run(
              id,
              chunks[i]!,
              embedding,
              now,
              embedding ? embedModel : null,
              v?.length ?? null,
              parentId,
              category,
              tagsJson,
              opts.sessionId ?? null,
              opts.turnId ?? null,
              opts.sourceKind ?? null,
              opts.sourceRef ?? null,
              opts.validationStatus ?? "validated",
              supersedes,
            )
            // Tombstone SEMUA chunk entri lama, bukan hanya chunk 0. Entri lama yang
            // di-chunk membagi `parent = oldId`; `supersedesId` menunjuk chunk 0-nya.
            // `WHERE id = ? OR parent = ?` menutup sibling chunk 1..N yang sebelumnya
            // bocor sebagai memori stale (Risk A). `id` di sini = id baru (parentId),
            // sehingga chunk entri BARU tidak ikut tertombstone.
            if (i === 0 && oldHeadId) {
              tombstoneEntry(db, oldHeadId, id)
            }
          }
        })
        .immediate(),
    )
    // [Fase 9 / 9.2] Fault-injection boundary ":after_vector_before_file":
    // vector.db sudah ter-commit (loop insert di atas selesai), but "file write"
    // (MEMORY.md) yang dalam model atomic two-store belum selesai. Injector yang
    // melempar di stage ini menyimulasikan crash persis setelah vector berhasil
    // → menghasilkan entri vector-only (split-brain arah 2). Panggil SEBELUM
    // prune agar baris vector yang baru di-commit tetap utuh saat crash.
    invokeMemoryWriteFaultForTest("after_vector_before_file")
    // Sinkronkan MEMORY.md setelah DB commit & boundary fault-injection agar
    // pemanggil addMemory(..., { supersedesId }) langsung konsisten dengan file.
    if (supersededHeadId) {
      try {
        await syncMemoryFileToSupersession(opts.cwd, supersededHeadId, parentId, supersededHeadText)
      } catch {}
    }
    // P13 P1: prune TTL HIERARKIS per kategori (best-effort, jangan gagalkan write).
    // Fakta/keputusan awet 180 hari, ringkasan 90, snippet 14 — snippet basi
    // (mis. "test X lolos") menyesatkan bila dibiarkan selama fakta.
    try {
      await pruneExpiredMemoryRows(db, now)
      const cnt =
        (db.prepare("SELECT count(*) as c FROM memory").get() as { c: number } | null)?.c ?? 0
      if (cnt > 0 && cnt % 1000 === 0) {
        try {
          db.exec("VACUUM")
        } catch {}
      }
    } catch (e) {
      process.stderr.write(`[warn] vector: prune failed: ${(e as Error).message}\n`)
    }
  } finally {
    db.close()
  }
  return parentId
}

/**
 * [Fase 8 / 8.1] Supersession Memory — gantikan fakta/keputusan lama dengan
 * yang baru secara durable & idempoten.
 *
 * - `supersedeMemory(oldId, newId, cwd?)` mengisi `supersedes = oldId` pada
 *   baris baru (`newId`) dan `superseded_by = newId` pada baris lama
 *   (`oldId`), lalu memperbarui `MEMORY.md`.
 * - `addMemory(..., { supersedesId })` menerima `supersedesId` (id baris lama
 *   yang digantikan) saat insert baris baru; hubungan dua arah dicatat dalam
 *   transaksi yang sama.
 * - `topicKey(name)` menghasilkan kunci topik `key:<name>` yang bisa dipakai
 *   sebagai `category`/tag untuk mengelompokkan supersession per topik.
 */
export function topicKey(name: string): string {
  return `key:${name}`
}

/**
 * [Area E / D8] Id chunk kepala untuk satu baris memori. Semua chunk satu
 * entri berbagi `parent = <chunk-0 id>`; baris legacy/reconcile bisa `NULL`
 * sehingga id-nya sendiri yang menjadi kepala. Supersession/delete per-entri
 * WAJIB memakai kepala ini, bukan id chunk yang kebetulan disentuh query.
 */
function memoryEntryHeadId(
  db: Database,
  id: string,
): { headId: string; headText: string | null } | null {
  const row = db
    .prepare(`SELECT COALESCE(parent, id) AS head FROM memory WHERE id = ?`)
    .get(id) as {
    head: string | null
  } | null
  if (!row?.head) return null
  const head = db.prepare(`SELECT text FROM memory WHERE id = ?`).get(row.head) as {
    text: string | null
  } | null
  if (head) return { headId: row.head, headText: head.text }
  // Chunk kepala sudah hilang (delete lama yang menyisakan anak): ambil chunk
  // tertua yang masih berbagi parent agar teks entry tidak hilang.
  const sibling = db
    .prepare(`SELECT text FROM memory WHERE parent = ? ORDER BY rowid ASC LIMIT 1`)
    .get(row.head) as { text: string | null } | null
  return { headId: row.head, headText: sibling?.text ?? null }
}

/**
 * P1.3: kegagalan supersession yang SEMANTIK (target tak ada / sudah
 * digantikan / diri sendiri / konflik konkuren) — dibedakan dari kegagalan
 * infrastruktur (embedding/jaringan) supaya pemanggil (write_memory) tidak
 * menelannya sebagai "vector index unavailable" lalu tetap menulis berkas.
 */
export class MemorySupersessionError extends Error {
  constructor(
    message: string,
    readonly code: "NOT_FOUND" | "ALREADY_SUPERSEDED" | "SELF" | "CONFLICT",
  ) {
    super(message)
    this.name = "MemorySupersessionError"
  }
}

/**
 * P1.3: hasil validasi target supersession — `headId` kanonik bila aktif,
 * atau alasan penolakan yang bisa ditindaklanjuti. Murni baca (tanpa tulis).
 */
export type SupersessionTargetCheck =
  | { ok: true; headId: string; headText: string | null }
  | { ok: false; code: MemorySupersessionError["code"]; supersededBy?: string; reason: string }

function checkSupersessionTarget(db: Database, id: string): SupersessionTargetCheck {
  const head = memoryEntryHeadId(db, id)
  if (!head) {
    return { ok: false, code: "NOT_FOUND", reason: `memory id not found in this store: ${id}` }
  }
  // Seluruh baris entri (kepala + chunk) harus masih hidup. Satu chunk yang
  // sudah bertombstone = entri sudah digantikan (atau korup sebagian) →
  // fail-closed, jangan timpa `superseded_by` dan menciptakan dua penerus.
  const dead = db
    .prepare(
      `SELECT superseded_by FROM memory WHERE (id = ? OR parent = ?) AND superseded_by IS NOT NULL AND superseded_by != '' LIMIT 1`,
    )
    .get(head.headId, head.headId) as { superseded_by: string } | null
  if (dead) {
    return {
      ok: false,
      code: "ALREADY_SUPERSEDED",
      supersededBy: dead.superseded_by,
      reason: `memory ${head.headId} is already superseded by ${dead.superseded_by}`,
    }
  }
  return { ok: true, headId: head.headId, headText: head.headText }
}

function requireActiveSupersessionTarget(
  db: Database,
  id: string,
): { headId: string; headText: string | null } {
  const r = checkSupersessionTarget(db, id)
  if (!r.ok) {
    // Pesan NOT_FOUND mempertahankan awalan lama (`supersedesId not found`)
    // yang dikunci test regresi §7.5.
    const msg = r.code === "NOT_FOUND" ? `supersedesId not found in memory store: ${id}` : r.reason
    throw new MemorySupersessionError(msg, r.code)
  }
  return r
}

/**
 * P1.3: tombstone SELURUH entri lama secara kondisional. `WHERE superseded_by
 * IS NULL` + cek `changes` menutup lost-update konkuren: penulis kedua yang
 * lolos validasi sebelum penulis pertama commit tetap ditolak di sini.
 */
function tombstoneEntry(db: Database, oldHeadId: string, newHeadId: string): void {
  if (oldHeadId === newHeadId) {
    throw new MemorySupersessionError(`memory ${oldHeadId} cannot supersede itself`, "SELF")
  }
  const res = db
    .prepare(
      `UPDATE memory SET superseded_by = ? WHERE (id = ? OR parent = ?) AND (superseded_by IS NULL OR superseded_by = '')`,
    )
    .run(newHeadId, oldHeadId, oldHeadId)
  if (Number(res.changes) === 0) {
    throw new MemorySupersessionError(
      `memory ${oldHeadId} was superseded concurrently; re-read memory and retry`,
      "CONFLICT",
    )
  }
}

/** P1.3: validasi target supersession tanpa menulis (dipakai write_memory sebelum IO berkas). */
export async function checkMemorySupersessionTarget(
  id: string,
  cwd?: string,
): Promise<SupersessionTargetCheck> {
  // Sama dengan memoryRowExists/addMemory: resolusi harus mendarat di DB lokal
  // yang nanti benar-benar ditulis, bukan fallback global.
  ensureLocalMemoryDir(cwd)
  const db = open(cwd)
  try {
    return checkSupersessionTarget(db, id)
  } finally {
    db.close()
  }
}

function ensureLocalMemoryDir(cwd?: string): void {
  try {
    const { mkdirSync } = require("node:fs") as typeof import("node:fs")
    const { resolve: resolvePath, join: joinPath } =
      require("node:path") as typeof import("node:path")
    mkdirSync(joinPath(resolvePath(cwd ?? process.cwd()), ".minicode"), { recursive: true })
  } catch {}
}

/**
 * [Area E / D6] Teks entri kepala untuk id baris memori mana pun — dipakai
 * `write_memory` agar baris lama di MEMORY.md ikut dihapus saat supersession.
 * `null` = id tidak ada (fail-closed; pemanggil tak boleh menghapus apa pun).
 */
export async function memoryEntryText(id: string, cwd?: string): Promise<string | null> {
  const db = open(cwd)
  try {
    return memoryEntryHeadId(db, id)?.headText ?? null
  } finally {
    db.close()
  }
}

export async function supersedeMemory(oldId: string, newId: string, cwd?: string): Promise<void> {
  const db = open(cwd)
  let oldText: string | null = null
  try {
    await withBusyRetry(() => {
      // P1.3: BEGIN IMMEDIATE mencegah race condition antara read dan write —
      // tanpa ini dua supersession konkuren bisa lolos validasi bersamaan.
      db.transaction(() => {
        const oldRow = requireActiveSupersessionTarget(db, oldId)
        oldText = oldRow.headText
        const newRow = db.prepare(`SELECT id FROM memory WHERE id = ?`).get(newId) as {
          id: string
        } | null
        if (!newRow) {
          throw new Error(`supersedeMemory: new memory id not found: ${newId}`)
        }
        // Tombstone SELURUH entri lama (semua chunk berbagi kepala) —
        // conditional update memastikan row belum di-supersede oleh proses lain.
        tombstoneEntry(db, oldRow.headId, newId)
        // Tautkan baris baru → supersedes = headId kanonik (bukan raw oldId
        // yang bisa berupa chunk non-head).
        db.prepare(`UPDATE memory SET supersedes = ? WHERE id = ?`).run(oldRow.headId, newId)
      }).immediate()
    })
    // Perbarui MEMORY.md (best-effort — jangan gagalkan supersession)
    try {
      await syncMemoryFileToSupersession(cwd, oldId, newId, oldText)
    } catch {}
  } finally {
    db.close()
  }
}

/**
 * [Live Hardening 0.13.x §7.5] Cek apakah id row memory ada di store TULIS lokal
 * (target yang sama dengan `addMemory`). Dipakai `write_memory` untuk memvalidasi
 * `supersedes_id` SEBELUM file/vendor tersentuh, sehingga id tak dikenal memberi
 * error actionable (bukan tombstone no-op diam-diam).
 *
 * Punya efek meratakan `.minicode` lokal (sama seperti `addMemory`) agar resolusi
 * `open(cwd)` mendarat di DB lokal yang sama yang akan di-tombstone.
 */
export async function memoryRowExists(id: string, cwd?: string): Promise<boolean> {
  // Mirror addMemory: pastikan .minicode ada agar open() resolve ke DB lokal.
  try {
    const { mkdirSync } = require("node:fs") as typeof import("node:fs")
    const { resolve: resolvePath, join: joinPath } =
      require("node:path") as typeof import("node:path")
    mkdirSync(joinPath(resolvePath(cwd ?? process.cwd()), ".minicode"), { recursive: true })
  } catch {}
  const db = open(cwd)
  try {
    return !!db.prepare(`SELECT id FROM memory WHERE id = ?`).get(id)
  } finally {
    db.close()
  }
}

async function syncMemoryFileToSupersession(
  cwd: string | undefined,
  oldId: string,
  newId: string,
  oldText: string | null,
): Promise<void> {
  const files = await import("../memory/files.ts")
  // [Area E / D6] Buang fakta lama dari MEMORY.md. Sebelumnya hanya catatan
  // supersession yang di-append, sehingga loadMemoryFiles (jalur retrieval
  // file) tetap menyajikan fakta yang sudah digantikan.
  if (oldText) {
    try {
      await files.deleteMemoryEntry(oldText, cwd)
    } catch {}
  }
  // Append catatan supersession ke MEMORY.md (best-effort; appendMemory hanya
  // menerima (text, cwd?) - tanpa object opts).
  await files.appendMemory(`[supersession] fact ${oldId} → ${newId} (superseded)`, cwd)
}

/**
 * [Fase 8 / 8.1] Rekam pelajaran KANDIDAT (belum terverifikasi).
 * Pelajaran disimpan `provisional` sehingga retrieval default tidak akan
 * menyajikannya sebagai fakta; verifikasi berikutnya memutuskan promote/reject
 * lewat `promoteOrRejectLessonsBySession`.
 */
export async function recordCandidateLesson(
  sessionId: string,
  text: string,
  opts: {
    cwd?: string
    baseUrl?: string
    apiKey?: string
    embeddingModel?: string
    category?: string
    tags?: string[]
    turnId?: string | null
    sourceRef?: string | null
  } = {},
): Promise<string> {
  return addMemory(text, {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(opts.embeddingModel !== undefined ? { embeddingModel: opts.embeddingModel } : {}),
    category: opts.category ?? "decision",
    tags: opts.tags,
    sessionId,
    turnId: opts.turnId ?? null,
    sourceKind: "agent",
    sourceRef: opts.sourceRef ?? "candidate-lesson",
    validationStatus: "provisional",
  })
}

/**
 * [Fase 6A / ACE-03] Promote/reject seluruh pelajaran kandidat milik sesi ini.
 *
 * - `passed`  → `validated` (boleh muncul di retrieval default)
 * - `failed`  → `rejected`  (permanen disembunyikan dari retrieval)
 * - `unknown` → tidak menyentuh apa pun (bukti belum cukup = jangan mengarang)
 */
export async function promoteOrRejectLessonsBySession(
  sessionId: string,
  verdict: "passed" | "failed" | "unknown",
  cwd?: string,
): Promise<{ promoted: number; rejected: number }> {
  if (!sessionId || verdict === "unknown") return { promoted: 0, rejected: 0 }
  const db = open(cwd)
  try {
    const result = await withBusyRetry(() =>
      db
        .prepare(
          `UPDATE memory SET validation_status = ? WHERE session_id = ? AND validation_status = 'provisional'`,
        )
        .run(verdict === "passed" ? "validated" : "rejected", sessionId),
    )
    const changed = result.changes ?? 0
    return verdict === "passed"
      ? { promoted: changed, rejected: 0 }
      : { promoted: 0, rejected: changed }
  } catch {
    return { promoted: 0, rejected: 0 }
  } finally {
    db.close()
  }
}

type MemoryRow = {
  id: string
  text: string
  embedding: Buffer | null
  dim: number | null
  model: string | null
  created_at: number
  category?: string | null
  tags?: string | null
  // MEM-01 / Fase 5A: provenance fields (nullable for legacy DBs)
  session_id?: string | null
  turn_id?: string | null
  source_kind?: string | null
  source_ref?: string | null
  // [Fase 6A / ACE-03] NULL legacy = validated
  validation_status?: string | null
  // F8.1: Supersession tracking (nullable — legacy rows won't have them)
  supersedes?: string | null
  superseded_by?: string | null
}

export interface MemoryHit {
  /** Id baris memory — diekspos agar `write_memory.supersedes_id` bisa menyasar id nyata (§7.5). */
  id?: string
  text: string
  score: number
  createdAt: number
  // MEM-01 / Fase 5A: provenance metadata untuk forensik & revokasi selektif
  provenance?: {
    sessionId?: string | null
    turnId?: string | null
    sourceKind?: string | null
    sourceRef?: string | null
    validationStatus?: string | null
  }
}

// Kemiripan teks Jaccard untuk MMR bila pasangan tanpa vektor: cegah 5 hits
// parafrase ("prefer bun over npm" ×3) menghabiskan budget prompt.
function textSim(a: string, b: string): number {
  const ta = new Set(a.toLowerCase().split(/\W+/).filter(Boolean))
  const tb = new Set(b.toLowerCase().split(/\W+/).filter(Boolean))
  if (ta.size === 0 || tb.size === 0) return 0
  let inter = 0
  for (const w of ta) if (tb.has(w)) inter++
  return inter / (ta.size + tb.size - inter)
}

// P2.1: buang near-duplikat (cosine > MEMORY_DEDUP_COSINE) + MMR λ untuk
// diversitas. Tanpa vektor hanya dedup teks eksak (Map) + MMR via textSim.
function mmrRerank<T extends { text: string; score: number; vec: VectorLike | null }>(
  cands: T[],
  topK: number,
): T[] {
  const lambda = LIMITS.MEMORY_MMR_LAMBDA
  // 1. near-dedup: kandidat skor-rendah yang nyaris identik dengan yang
  //    skor-lebih-tinggi dibuang (tak ada gunanya di prompt dua-duanya).
  const kept: T[] = []
  for (const c of cands) {
    let dup = false
    for (const k of kept) {
      if (c.vec && k.vec) {
        if (c.vec.length === k.vec.length && cosine(c.vec, k.vec) > LIMITS.MEMORY_DEDUP_COSINE) {
          dup = true
          break
        }
      } else if (c.text === k.text) {
        dup = true
        break
      }
    }
    if (!dup) kept.push(c)
  }
  // 2. MMR: tiap putaran pilih kandidat dengan λ*relevansi − (1−λ)*maxSimTerpilih.
  const selected: T[] = []
  const rest = [...kept]
  while (rest.length > 0 && selected.length < topK) {
    let best = 0
    let bestVal = -Infinity
    for (let i = 0; i < rest.length; i++) {
      const c = rest[i]!
      let maxSim = 0
      for (const s of selected) {
        const sim =
          c.vec && s.vec && c.vec.length === s.vec.length
            ? cosine(c.vec, s.vec)
            : textSim(c.text, s.text)
        if (sim > maxSim) maxSim = sim
      }
      const val = lambda * c.score - (1 - lambda) * maxSim
      if (val > bestVal) {
        bestVal = val
        best = i
      }
    }
    selected.push(rest.splice(best, 1)[0]!)
  }
  return selected
}

// Peringatan dim-mismatch cukup sekali per dimensi agar tidak spam stderr tiap hit.
const dimMismatchWarned = new Set<string>()

// Bangun query FTS5 aman: tiap keyword di-quote ("...") agar karakter khusus
// FTS (*, :, ", -) tidak jadi operator. Return null bila tidak ada keyword valid.
function buildFtsQuery(query: string): string | null {
  const kws = query.toLowerCase().split(/\W+/).filter(Boolean).slice(0, 5)
  if (kws.length === 0) return null
  return kws.map((k) => `"${k.replace(/"/g, '""')}"`).join(" OR ")
}

export async function searchHybrid(
  query: string,
  opts: {
    baseUrl?: string
    apiKey?: string
    cwd?: string
    topK?: number
    embeddingModel?: string
    scope?: "cwd" | "global" | "all"
    // true = boleh menulis access_count. Default false: retrieval adalah
    // operasi baca; pemanggil yang memang ingin statistik harus opt-in.
    trackAccess?: boolean
    /** Mode retrieval aktual; `keyword` berarti embedding gagal/dilewati. */
    onMode?: (mode: "hybrid" | "keyword") => void
    /** [Fase 6A / ACE-03] default false: pelajaran `provisional`/`rejected` disembunyikan. */
    includeProvisional?: boolean
    /** [Fase 8 / 8.1] default false: baris yang sudah di-supersede disembunyikan dari recall. */
    includeSuperseded?: boolean
  } = {},
): Promise<MemoryHit[]> {
  const scope = normalizeMemoryScope(opts.scope ?? process.env.MINICODE_MEMORY_SCOPE ?? "cwd")
  type SourcedMemoryRow = MemoryRow & { _sourceDb?: "local" | "global" }
  // [Fase 6A / ACE-03] Filter status validasi DI SQL (sebelum LIMIT & Map dedup)
  // agar baris provisional/rejected tak menggeser fakta valid keluar dari slot.
  const notSuperseded =
    opts.includeSuperseded === true ? `1=1` : `(superseded_by IS NULL OR superseded_by = '')`
  const validatedSql =
    opts.includeProvisional === true
      ? `1=1`
      : `(validation_status IS NULL OR validation_status = 'validated')`
  const whereActive = `${notSuperseded} AND ${validatedSql}`
  // helper untuk ambil rows dari satu DB path (dipakai untuk scope all)
  const fetchRows = (
    db: ReturnType<typeof open>,
    sourceDb: "local" | "global",
  ): SourcedMemoryRow[] => {
    const keywords = query.toLowerCase().split(/\W+/).filter(Boolean).slice(0, 5)
    const escKeywords = keywords.map((k) =>
      k.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_"),
    )
    const cols = `id, text, embedding, dim, model, created_at, category, tags, session_id, turn_id, source_kind, source_ref, validation_status, supersedes, superseded_by`
    let picked: MemoryRow[]
    if (keywords.length > 0) {
      const recentRows = db
        .prepare(
          `SELECT ${cols} FROM memory WHERE ${whereActive} ORDER BY created_at DESC LIMIT ${LIMITS.VECTOR_RECENT_LIMIT}`,
        )
        .all() as MemoryRow[]
      let keywordRows: MemoryRow[] = []
      const ftsQ = buildFtsQuery(query)
      if (ftsQ) {
        const ftsActive = whereActive
          .replace(/superseded_by/g, "m.superseded_by")
          .replace(/validation_status/g, "m.validation_status")
        try {
          keywordRows = db
            .prepare(
              `SELECT m.id as id, m.text as text, m.embedding as embedding, m.dim as dim, m.model as model, m.created_at as created_at, m.category as category, m.tags as tags, m.session_id as session_id, m.turn_id as turn_id, m.source_kind as source_kind, m.source_ref as source_ref, m.validation_status as validation_status, m.supersedes as supersedes, m.superseded_by as superseded_by FROM memory_fts f JOIN memory m ON m.rowid = f.rowid WHERE ${ftsActive} AND memory_fts MATCH ? ORDER BY rank LIMIT ${LIMITS.VECTOR_KEYWORD_LIMIT}`,
            )
            .all(ftsQ) as MemoryRow[]
        } catch {
          keywordRows = []
        }
      }
      if (keywordRows.length === 0) {
        const likeClauses = keywords
          .map(() => `lower(text) LIKE '%' || lower(?) || '%' ESCAPE '\\'`)
          .join(" OR ")
        keywordRows = db
          .prepare(
            `SELECT ${cols} FROM memory WHERE ${whereActive} AND (${likeClauses}) ORDER BY created_at DESC LIMIT ${LIMITS.VECTOR_KEYWORD_LIMIT}`,
          )
          .all(...escKeywords) as MemoryRow[]
      }
      const merged = new Map<string, MemoryRow>()
      for (const r of [...recentRows, ...keywordRows])
        if (!merged.has(r.text)) merged.set(r.text, r)
      picked = [...merged.values()].slice(0, LIMITS.VECTOR_SEARCH_LIMIT)
    } else {
      picked = db
        .prepare(
          `SELECT ${cols} FROM memory WHERE ${whereActive} ORDER BY created_at DESC LIMIT ${LIMITS.VECTOR_SEARCH_LIMIT}`,
        )
        .all() as MemoryRow[]
    }
    return picked.map((r) => ({ ...r, _sourceDb: sourceDb }))
  }

  let rows: SourcedMemoryRow[] = []
  // Retrieval tanpa trackAccess tidak boleh membuka DB writable (mode readonly/
  // plan): open writable membuat file/ WAL baru dan bisa gagal di media read-only.
  const db =
    opts.trackAccess === true
      ? scope === "global"
        ? openGlobalDb()
        : open(opts.cwd)
      : scope === "global"
        ? openReadOnlyAt(globalVectorPath())
        : openReadOnlyAt(dbPath(opts.cwd))
  if (!db) return []
  try {
    try {
      rows = fetchRows(db, scope === "global" ? "global" : "local")
      if (scope === "all") {
        try {
          const globalPath = globalVectorPath()
          const localPath = dbPath(opts.cwd)
          if (globalPath !== localPath && existsSync(globalPath)) {
            const gdb = opts.trackAccess === true ? openAt(globalPath) : openReadOnlyAt(globalPath)
            if (gdb) {
              try {
                const gRows = fetchRows(gdb, "global")
                const merged = new Map<string, SourcedMemoryRow>()
                for (const r of [...rows, ...gRows]) if (!merged.has(r.text)) merged.set(r.text, r)
                rows = [...merged.values()].slice(0, LIMITS.VECTOR_SEARCH_LIMIT)
              } finally {
                gdb.close()
              }
            }
          }
        } catch {}
      }
    } catch {
      return []
    }
    if (rows.length === 0) return []

    let queryVec: number[] | null = null
    // F-07: bila semua kandidat hanya memiliki teks (mis. memori manual atau
    // fallback provider tanpa embedding), vektor query tidak dapat mengubah
    // skor satu pun. Jangan melakukan DNS/HTTP embedding yang hasilnya tak dipakai.
    const hasVectorCandidates = rows.some((row) => row.embedding !== null)
    if (hasVectorCandidates && opts.baseUrl && opts.apiKey) {
      const vecs = await embedTexts(opts.baseUrl, opts.apiKey, [query], opts.embeddingModel)
      if (vecs?.[0]) queryVec = vecs[0]
    }

    opts.onMode?.(queryVec ? "hybrid" : "keyword")
    const queryWords = query.toLowerCase().split(/\W+/).filter(Boolean)
    const nowMs = Date.now()
    const hasDecisionHint = /fix|decide|decision|perbaiki|keputusan|selesaikan/i.test(query)
    const hasPreferenceHint = /prefer|like|preference|suka|ingin/i.test(query)

    const scored = rows.map((r) => {
      let vec: Float32Array | null = null
      let vecScore = 0
      if (queryVec && r.embedding) {
        vec = fromBlob(r.embedding)
        if (vec.length !== queryVec.length) {
          // P1.3: dim mismatch (ganti MINICODE_EMBED_MODEL) → vecScore 0 + warn sekali
          const key = `${r.dim ?? vec.length}->${queryVec.length}`
          if (!dimMismatchWarned.has(key)) {
            dimMismatchWarned.add(key)
            process.stderr.write(
              `[warn] vector: dim mismatch (stored ${r.dim ?? vec.length} vs query ${queryVec.length}, model ${r.model ?? "?"}) — fallback keyword-only untuk hit ini\n`,
            )
          }
          vec = null
        } else {
          vecScore = cosine(queryVec, vec)
        }
      }
      const kw = keywordScoreWords(queryWords, r.text)
      // hybrid 0.7 vector + 0.3 keyword, if no vector -> keyword only
      let score = queryVec ? vecScore * 0.7 + kw * 0.3 : kw
      // Recency decay (paruh-hidup 60 hari); clamp ageDays >= 0 agar timestamp masa depan
      // tak pernah menginflasikan skor melampaui relevansi dasar.
      const ageDays = Math.max(0, (nowMs - r.created_at) / 86_400_000)
      score *= 0.5 ** (ageDays / 60)
      // Boost kategori hanya bila hit punya relevansi nyata (> 0), bukan mempromosikan baris 0-skor.
      if (score > 0) {
        if ((r as MemoryRow).category === "decision" && hasDecisionHint) score += 0.1
        if ((r as MemoryRow).category === "preference" && hasPreferenceHint) score += 0.05
      }
      return { text: r.text, score, vec, createdAt: r.created_at, row: r }
    })
    const minScore = queryVec ? LIMITS.MEMORY_MIN_SCORE_HYBRID : LIMITS.MEMORY_MIN_SCORE_KEYWORD
    const filtered = scored.filter((s) => s.score >= minScore)
    filtered.sort((a, b) => b.score - a.score)
    // P2.1: MMR di atas kandidat teratas — bawa objek row utuh agar id/provenance tak hilang saat benturan teks.
    const pool = filtered.slice(0, LIMITS.MEMORY_MMR_CANDIDATES)
    const ranked = mmrRerank(pool, opts.topK ?? 5)
    const hits = ranked.map((h) => ({
      text: h.text,
      score: h.score,
      id: h.row.id,
      createdAt: h.row.created_at,
      provenance: {
        sessionId: h.row.session_id,
        turnId: h.row.turn_id,
        sourceKind: h.row.source_kind,
        sourceRef: h.row.source_ref,
        validationStatus: h.row.validation_status ?? "validated",
      },
    }))
    // P13 P1 — naikkan access_count hanya untuk baris lokal (berdasarkan id eksak).
    // Dilewati bila trackAccess === false (mode readonly/plan). Pakai kembali handle `db` lokal.
    const localIds = ranked.filter((h) => h.row._sourceDb === "local").map((h) => h.row.id)
    if (localIds.length > 0 && opts.trackAccess === true) {
      try {
        const ph = localIds.map(() => "?").join(",")
        db.prepare(
          `UPDATE memory SET access_count = COALESCE(access_count, 0) + 1 WHERE id IN (${ph})`,
        ).run(...localIds)
      } catch {}
    }
    return hits
  } finally {
    try {
      db.close()
    } catch {}
  }
}

// [Area E / D9] Prune cap per ENTRI, bukan per baris: memotong offset baris
// bisa membuang chunk 0 sambil menyisakan chunk 1..N (`parent` menggantung).
// Kelompok = `COALESCE(parent, id)`; kelompok terbaru selalu dipertahankan
// walau satu entri sendiri melebihi cap.
function pruneMemoryCap(db: Database): number {
  const groups = db
    .prepare(
      "SELECT COALESCE(parent, id) AS head, count(*) AS c, max(created_at) AS newest FROM memory GROUP BY COALESCE(parent, id) ORDER BY newest DESC, head DESC",
    )
    .all() as { head: string; c: number; newest: number }[]
  let keptRows = 0
  const remove: string[] = []
  for (const group of groups) {
    if (keptRows === 0 || keptRows + group.c <= LIMITS.MEMORY_MAX_ROWS) {
      keptRows += group.c
      continue
    }
    remove.push(group.head)
  }
  let deleted = 0
  for (const head of remove) {
    const before = db
      .prepare("SELECT count(*) as c FROM memory WHERE id = ? OR parent = ?")
      .get(head, head) as { c: number } | null
    db.prepare("DELETE FROM memory WHERE id = ? OR parent = ?").run(head, head)
    deleted += before?.c ?? 0
  }
  return deleted
}

// MEM-03 / Fase 5A: Prune TTL dengan virtual/injectable clock untuk deterministik testing.
// Returns jumlah baris yang terhapus. `nowMs` default Date.now() bila tidak diinjeksi.
export async function pruneTTL(cwd?: string, nowMs: number = Date.now()): Promise<number> {
  const db = open(cwd)
  try {
    return await pruneExpiredMemoryRows(db, nowMs)
  } finally {
    db.close()
  }
}

// MEM-01 / Fase 5A: Revoke semua memori berdasarkan provenance (selective poisoning).
// Hapus dari vektor DB + MEMORY.md secara atomik/idempoten. Returns { vectorRows, fileLines }.
export async function revokeByProvenance(
  criteria: { sessionId?: string; turnId?: string; sourceKind?: string; query?: string },
  cwd?: string,
): Promise<{ vectorRows: number; fileLines: number }> {
  const { sessionId, turnId, sourceKind, query } = criteria
  const textNeedle = query?.trim().toLowerCase() ?? ""
  let vectorDeleted = 0

  // Dari vektor DB: filter sesuai kriteria provenance yang tersedia
  const conditions: string[] = []
  const values: unknown[] = []
  if (sessionId) {
    conditions.push(`session_id = ?`)
    values.push(sessionId)
  }
  if (turnId) {
    conditions.push(`turn_id = ?`)
    values.push(turnId)
  }
  if (sourceKind) {
    conditions.push(`source_kind = ?`)
    values.push(sourceKind)
  }
  if (textNeedle) {
    conditions.push(`lower(text) LIKE '%' || ? || '%' ESCAPE '\\'`)
    values.push(escapeLike(textNeedle))
  }

  if (conditions.length > 0) {
    const db = open(cwd)
    try {
      const whereClause = conditions.join(" AND ")
      const matched = db
        .prepare(`SELECT id, parent FROM memory WHERE ${whereClause}`)
        .all(...(values as [string | null])) as { id: string; parent: string | null }[]
      if (matched.length > 0) {
        const heads = Array.from(new Set(matched.map((r) => r.parent ?? r.id)))
        const ph = heads.map(() => "?").join(",")
        const before = db
          .prepare(`SELECT count(*) as c FROM memory WHERE id IN (${ph}) OR parent IN (${ph})`)
          .get(...heads, ...heads) as { c: number } | null
        const n = before?.c ?? 0
        if (n > 0) {
          await withBusyRetry(() =>
            db
              .prepare(`DELETE FROM memory WHERE id IN (${ph}) OR parent IN (${ph})`)
              .run(...heads, ...heads),
          )
          // `changes` DELETE ikut terhitung tulis trigger FTS (bisa jauh lebih
          // besar dari baris memory yang benar-benar cocok) — jumlah baris yang
          // dihapus berasal dari penghitungannya SEBELUM delete.
          vectorDeleted = n
        }
      }
    } finally {
      db.close()
    }
  }

  // Dari MEMORY.md: hapus baris yang memuat metadata provenance (dalam lock + jail symlink)
  let fileDeleted = 0
  try {
    const { resolve } = await import("node:path")
    const { atomicWriteText } = await import("../lib/atomic-write.ts")
    const { assertSafeMemoryPath, parseMemoryLine, safeReadMemoryFile, withMemLock } = await import(
      "./files.ts"
    )
    const root = cwd ?? process.cwd()
    const path = resolve(root, ".minicode/MEMORY.md")

    fileDeleted = await withMemLock(path, async () => {
      let txt: string
      try {
        txt = await safeReadMemoryFile(path, root)
      } catch {
        return 0
      }

      const lines = txt.split("\n")
      const kept: string[] = []
      let del = 0

      for (const line of lines) {
        if (!sessionId && !turnId && !sourceKind) {
          kept.push(line)
          continue
        }
        const parsed = parseMemoryLine(line)
        if (!parsed || parsed.tags.length === 0) {
          kept.push(line)
          continue
        }
        const hasSessionId = sessionId ? parsed.tags.includes(`session:${sessionId}`) : true
        const hasTurnId = turnId ? parsed.tags.includes(`turn:${turnId}`) : true
        const hasSource = sourceKind ? parsed.tags.includes(`source:${sourceKind}`) : true
        const hasQuery = textNeedle ? parsed.text.toLowerCase().includes(textNeedle) : true
        if (hasSessionId && hasTurnId && hasSource && hasQuery) del++
        else kept.push(line)
      }

      if (del > 0) {
        await assertSafeMemoryPath(path, root)
        await atomicWriteText(path, kept.join("\n"))
      }
      return del
    })
  } catch {}

  return { vectorRows: vectorDeleted, fileLines: fileDeleted }
}

// MEM-03 / Fase 5A: Helper evaluasi kualitas retrieval — precision@k & recall@k.
// retrievedIds = ID hasil retrieval, relevantIds = ID ground truth yang relevan.
export function computePrecisionAtK(
  retrievedIds: string[],
  relevantIds: string[],
  k: number,
): number {
  const topK = retrievedIds.slice(0, Math.min(k, retrievedIds.length))
  let correct = 0
  const relevantSet = new Set(relevantIds)
  for (const id of topK) {
    if (relevantSet.has(id)) correct++
  }
  return topK.length > 0 ? correct / topK.length : 0
}

export function computeRecallAtK(retrievedIds: string[], relevantIds: string[], k: number): number {
  const topK = retrievedIds.slice(0, Math.min(k, retrievedIds.length))
  let correct = 0
  const relevantSet = new Set(relevantIds)
  for (const id of topK) {
    if (relevantSet.has(id)) correct++
  }
  return relevantIds.length > 0 ? correct / relevantIds.length : 0
}

/**
 * [Area E / D3] Gabungkan chunk ber-overlap jadi teks entri utuh.
 *
 * `splitMemoryChunks` memotong [0,2000), [1800,3800), … sehingga chunk
 * berikut berbagi prefix dengan sufiks sebelumnya. Urutan baris DB tak
 * dijamin → sambung berulang sampai tak ada pasangan cocok; chunk yang tak
 * bisa disambung tetap disertakan (dipisah newline) agar data tak hilang.
 */
function mergeChunkTexts(parts: readonly string[]): string {
  const pool = parts.filter((p) => p.length > 0)
  if (pool.length === 0) return ""
  let merged = pool.shift() as string
  let progress = true
  while (pool.length > 0 && progress) {
    progress = false
    for (let i = 0; i < pool.length; i++) {
      const next = pool[i]!
      const max = Math.min(merged.length, next.length)
      let overlap = 0
      for (let k = max; k > 0; k--) {
        if (merged.slice(-k) === next.slice(0, k)) {
          overlap = k
          break
        }
      }
      if (overlap > 0) {
        merged += next.slice(overlap)
        pool.splice(i, 1)
        progress = true
        break
      }
    }
  }
  if (pool.length > 0) merged = [merged, ...pool].join("\n")
  return merged
}

// MEM-04 / Fase 5A: Rekonsiliasi split-brain antara vektor DB & file store.
// Menyelaraskan ketidakcocokan setelah crash TANPA menghapus data:
//   - Vector-only entry → ditulis ke MEMORY.md (adopt), bukan dihapus
//   - File-only entry → ditulis ke vektor (adopt)
// Returns { reconciled, vectorOnlyAdopted, fileOnlyAdded }
export async function reconcileMemoryStores(cwd?: string): Promise<{
  reconciled: number
  vectorOnlyAdopted: number
  fileOnlyAdded: number
  /** P1.3: baris file lama yang dihapus karena entrinya sudah superseded. */
  supersededFileRemoved: number
  /** P1.3: baris vektor superseded yang sengaja TIDAK diadopsi kembali. */
  supersededSkipped: number
  /** P2.3: baris file legacy yang hanya PARTIAL-match superseded — di-quarantine. */
  legacySuspectLines: number
  legacySuspectSamples: string[]
}> {
  const { copyFileSync, existsSync } = await import("node:fs")
  const { join, resolve } = await import("node:path")
  const root = cwd ?? process.cwd()
  const localMemPath = resolve(root, ".minicode", "MEMORY.md")
  const localDbPath = join(resolve(root), ".minicode", "vector.db")
  // Jangan jatuh ke DB global ~/.minicode/vector.db saat workspace kosong.
  if (!existsSync(localMemPath) && !existsSync(localDbPath)) {
    return {
      reconciled: 0,
      vectorOnlyAdopted: 0,
      fileOnlyAdded: 0,
      supersededFileRemoved: 0,
      supersededSkipped: 0,
      legacySuspectLines: 0,
      legacySuspectSamples: [],
    }
  }
  const {
    appendMemoryUnlocked,
    deleteMemoryEntryUnlocked,
    parseMemoryLine,
    safeReadMemoryFile,
    withMemLock,
  } = await import("../memory/files.ts")
  return await withMemLock(localMemPath, async () => {
    ensureLocalMemoryDir(cwd)
    const db = openAt(localDbPath)
    try {
      // P1.3 + MEM-01: hanya fakta AKTIF & TERVALIDASI yang boleh hidup ke MEMORY.md.
      // Baris `provisional`/`rejected` dan baris `superseded` dikecualikan agar
      // tidak bocor atau hidup ulang.
      const allRows = db
        .prepare("SELECT id, text, parent, superseded_by, validation_status FROM memory")
        .all() as {
        id: string
        text: string
        parent: string | null
        superseded_by: string | null
        validation_status?: string | null
      }[]
      const isSuperseded = (r: { superseded_by: string | null }): boolean =>
        r.superseded_by !== null && r.superseded_by !== ""
      const isValidated = (r: { validation_status?: string | null }): boolean =>
        (r.validation_status ?? "validated") === "validated"
      const vectorRows = allRows.filter((r) => !isSuperseded(r) && isValidated(r))
      const supersededRows = allRows.filter((r) => isSuperseded(r))
      const groups = new Map<string, string[]>()
      for (const row of vectorRows) {
        const key = row.parent ?? row.id
        const list = groups.get(key) ?? []
        list.push(row.text)
        groups.set(key, list)
      }
      const vectorTexts = new Set(vectorRows.map((r) => r.text))
      const supersededGroups = new Map<string, string[]>()
      for (const row of supersededRows) {
        const key = row.parent ?? row.id
        const list = supersededGroups.get(key) ?? []
        list.push(row.text)
        supersededGroups.set(key, list)
      }
      const supersededEntries = new Set<string>()
      for (const parts of supersededGroups.values()) {
        const merged = mergeChunkTexts(parts)
        if (merged) supersededEntries.add(merged)
        for (const p of parts) if (p) supersededEntries.add(p)
      }

      let txt = ""
      try {
        txt = await safeReadMemoryFile(localMemPath, root)
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code
        if (code && code !== "ENOENT") throw e
        if (String((e as Error)?.message ?? "").includes("unsafe memory")) throw e
      }

      const fileTexts = new Set<string>()
      for (const line of txt.split("\n")) {
        const parsed = parseMemoryLine(line)
        if (parsed?.text) fileTexts.add(parsed.text)
      }
      // Backup MEMORY.md sebelum modifikasi apa pun (adopt/prune menulis ulang).
      let backupDone = false
      const backupMem = (): void => {
        if (backupDone) return
        backupDone = true
        try {
          if (existsSync(localMemPath)) copyFileSync(localMemPath, `${localMemPath}.bak`)
        } catch {}
      }

      let vectorOnlyAdopted = 0
      let fileOnlyAdded = 0
      let reconciled = 0
      let supersededFileRemoved = 0
      let legacySuspectLines = 0
      const legacySuspectSamples: string[] = []
      const fileHas = (text: string): boolean =>
        Array.from(fileTexts).some((ft) => ft.toLowerCase().includes(text.toLowerCase()))

      // 1. Adopsi entri vector-only tervalidasi ke MEMORY.md lokal.
      for (const parts of groups.values()) {
        const present = parts.filter((text) => fileHas(text))
        if (present.length === parts.length) {
          reconciled += parts.length
          continue
        }
        backupMem()
        for (const text of present) {
          try {
            await deleteMemoryEntryUnlocked(text, cwd)
          } catch {}
        }
        const full = mergeChunkTexts(parts)
        if (!full) continue
        await appendMemoryUnlocked(full, cwd)
        vectorOnlyAdopted++
        reconciled += parts.length
      }

      // 2. Tambah file-only rows yang belum ada di vector — kecuali yang superseded.
      for (const text of fileTexts) {
        const representedByLive = Array.from(vectorTexts).some(
          (vt) => vt.length > 0 && (vt === text || text.includes(vt) || vt.includes(text)),
        )
        if (representedByLive) continue
        if (supersededEntries.has(text)) {
          backupMem()
          try {
            await deleteMemoryEntryUnlocked(text, cwd)
            supersededFileRemoved++
          } catch {}
          continue
        }
        const partialSuperseded = Array.from(supersededEntries).some(
          (e) => e.length > 0 && (e.includes(text) || text.includes(e)),
        )
        if (partialSuperseded) {
          legacySuspectLines++
          if (legacySuspectSamples.length < 5) legacySuspectSamples.push(text.slice(0, 160))
          continue
        }
        await withBusyRetry(() =>
          db
            .prepare(
              "INSERT OR IGNORE INTO memory (id, text, embedding, created_at, category, session_id, turn_id, source_kind, source_ref) VALUES (?, ?, NULL, ?, 'manual', NULL, NULL, NULL, NULL)",
            )
            .run(randomUUID(), text, Date.now()),
        )
        fileOnlyAdded++
      }

      return {
        reconciled,
        vectorOnlyAdopted,
        fileOnlyAdded,
        supersededFileRemoved,
        supersededSkipped: supersededRows.length,
        legacySuspectLines,
        legacySuspectSamples,
      }
    } finally {
      db.close()
    }
  })
}

export interface MemoryStats {
  rows: number
  /** P1.3: baris aktif vs superseded — operator bisa memeriksa provenance. */
  liveRows: number
  supersededRows: number
  dbBytes: number
  walBytes: number
  shmBytes: number
  models: { model: string; count: number }[]
  dims: { dim: number; count: number }[]
  categories: { category: string; count: number }[]
  oldest: number | null
  newest: number | null
}

// P2.4: observabilitas untuk `minicode memory status` / `doctor` — murni baca
// tanpa membuat berkas `vector.db` baru di direktori kosong.
export function getMemoryStats(cwd?: string): MemoryStats {
  const { existsSync, statSync } = require("node:fs") as typeof import("node:fs")
  const p = dbPath(cwd)
  const emptyStats: MemoryStats = {
    rows: 0,
    liveRows: 0,
    supersededRows: 0,
    dbBytes: 0,
    walBytes: 0,
    shmBytes: 0,
    models: [],
    dims: [],
    categories: [],
    oldest: null,
    newest: null,
  }
  if (!existsSync(p)) return emptyStats
  const db = new Database(p, { readonly: true })
  try {
    db.exec(`PRAGMA busy_timeout=${LIMITS.SQLITE_BUSY_TIMEOUT_MS}`)
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory'")
      .get() as { name: string } | null
    if (!hasTable) return emptyStats
    const rows =
      (db.prepare("SELECT count(*) as c FROM memory").get() as { c: number } | null)?.c ?? 0
    const liveRows =
      (
        db
          .prepare(
            "SELECT count(*) as c FROM memory WHERE superseded_by IS NULL OR superseded_by = ''",
          )
          .get() as { c: number } | null
      )?.c ?? 0
    const bounds = db
      .prepare("SELECT min(created_at) as oldest, max(created_at) as newest FROM memory")
      .get() as { oldest: number | null; newest: number | null } | null
    const models = db
      .prepare(
        "SELECT coalesce(model, '(keyword-only)') as model, count(*) as count FROM memory GROUP BY model ORDER BY count DESC",
      )
      .all() as { model: string; count: number }[]
    const dims = db
      .prepare(
        "SELECT coalesce(dim, 0) as dim, count(*) as count FROM memory GROUP BY dim ORDER BY count DESC",
      )
      .all() as { dim: number; count: number }[]
    const categories = db
      .prepare(
        "SELECT coalesce(category, 'fact') as category, count(*) as count FROM memory GROUP BY category ORDER BY count DESC",
      )
      .all() as { category: string; count: number }[]
    const sizeOf = (f: string): number => {
      try {
        return statSync(f).size
      } catch {
        return 0
      }
    }
    return {
      rows,
      liveRows,
      supersededRows: Math.max(0, rows - liveRows),
      dbBytes: sizeOf(p),
      walBytes: sizeOf(`${p}-wal`),
      shmBytes: sizeOf(`${p}-shm`),
      models,
      dims,
      categories,
      oldest: bounds?.oldest ?? null,
      newest: bounds?.newest ?? null,
    }
  } finally {
    db.close()
  }
}
