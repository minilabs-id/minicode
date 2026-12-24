// P2.12 — toko durable daemon: offset konsumen + mesin persetujuan.
//
// Kenapa di sini, bukan di persistence.ts: persistence.ts adalah pemilik
// SKEMA (DDL ada di `open()`), sedangkan kebijakan transisi/monotonisitas adalah
// perilaku daemon. Memisahkan keduanya membuat aturan "apa yang boleh berubah"
// bisa diuji tanpa membuka SQLite, dan DDL tetap satu-satunya di `open()`.

import type { Database } from "bun:sqlite"
import { statSync } from "node:fs"
import { resolve } from "node:path"
import { openWorkspaceSessionDb } from "../session/persistence.ts"
import type { ApprovalState } from "./protocol.ts"
import { sanitizeLabel } from "./sanitize.ts"

const daemonDbHandles = new Map<string, { db: Database; ino: bigint | null }>()
let daemonDbScopeRefs = 0
const MAX_DAEMON_DB_HANDLES = 4

function daemonDbPath(cwd?: string): string {
  return resolve(cwd ?? process.cwd(), ".minicode", "sessions.db")
}

function closeDaemonDbHandle(key: string): void {
  const entry = daemonDbHandles.get(key)
  daemonDbCheckedAt.delete(key)
  if (!entry) return
  daemonDbHandles.delete(key)
  try {
    entry.db.close()
  } catch {}
}

/** Aktifkan pool handle SQLite selama daemon hidup; di luar scope kembali buka-tutup. */
export function beginDaemonStoreScope(): void {
  daemonDbScopeRefs++
}

export function endDaemonStoreScope(): void {
  daemonDbScopeRefs = Math.max(0, daemonDbScopeRefs - 1)
  if (daemonDbScopeRefs === 0) {
    for (const key of [...daemonDbHandles.keys()]) closeDaemonDbHandle(key)
  }
}

// Cache prepared statement per handle DB agar query berulang tidak dikompilasi ulang.
const preparedByDb = new WeakMap<Database, Map<string, ReturnType<Database["prepare"]>>>()
function prep(db: Database, sql: string): ReturnType<Database["prepare"]> {
  let map = preparedByDb.get(db)
  if (!map) {
    map = new Map()
    preparedByDb.set(db, map)
  }
  let stmt = map.get(sql)
  if (!stmt) {
    stmt = db.prepare(sql)
    map.set(sql, stmt)
  }
  return stmt
}

const DAEMON_DB_STAT_TTL_MS = 1_000
const daemonDbCheckedAt = new Map<string, number>()

function withDaemonDb<T>(cwd: string | undefined, fn: (db: Database) => T): T {
  if (daemonDbScopeRefs <= 0) {
    const db = openWorkspaceSessionDb(cwd)
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }
  const key = daemonDbPath(cwd)
  let entry = daemonDbHandles.get(key)
  const now = Date.now()
  const lastCheck = daemonDbCheckedAt.get(key) ?? 0
  const shouldCheck = entry !== undefined && now - lastCheck >= DAEMON_DB_STAT_TTL_MS
  if (entry && shouldCheck) {
    try {
      const st = statSync(key, { bigint: true })
      daemonDbCheckedAt.set(key, now)
      if (entry.ino === null || entry.ino !== st.ino) {
        closeDaemonDbHandle(key)
        entry = undefined
      }
    } catch (err) {
      daemonDbCheckedAt.set(key, now)
      // Berkas DB hilang (mis. dihapus/reset): jangan tahan handle ke inode lama.
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        closeDaemonDbHandle(key)
        entry = undefined
      }
      // Error sementara lain (mis. sedang di-rename/EPERM): cek ulang pada TTL berikutnya.
    }
  }
  if (!entry) {
    const db = openWorkspaceSessionDb(cwd)
    let ino: bigint | null = null
    try {
      ino = statSync(key, { bigint: true }).ino
    } catch {}
    entry = { db, ino }
    daemonDbHandles.set(key, entry)
    while (daemonDbHandles.size > MAX_DAEMON_DB_HANDLES) {
      const oldest = daemonDbHandles.keys().next().value
      if (oldest === undefined || oldest === key) break
      closeDaemonDbHandle(oldest)
    }
  }
  daemonDbHandles.delete(key)
  daemonDbHandles.set(key, entry)
  return fn(entry.db)
}

export function closeDaemonDbHandlesForTest(): void {
  for (const key of [...daemonDbHandles.keys()]) closeDaemonDbHandle(key)
}

// ---------------------------------------------------------------------------
// Offset konsumen
// ---------------------------------------------------------------------------

/**
 * Baca offset ack terakhir. `-1` = belum pernah ack (konsumen mulai dari
 * awal / tail sesuai permintaannya sendiri, bukan dari sini).
 */
export function readConsumerOffset(consumerId: string, sid: string, cwd?: string): number {
  return withDaemonDb(cwd, (db) => {
    const row = prep(
      db,
      "SELECT last_acked_seq AS seq FROM consumer_offsets WHERE consumer_id = ? AND session_id = ?",
    ).get(consumerId, sid) as { seq: number | null } | null
    return row?.seq ?? -1
  })
}

/**
 * Ack konsumen. MONOTONIK: ack mundur (bawaan koneksi lambat yang tiba
 * setelah ack lebih baru) diabaikan — kalau tidak, seekbolak-ke-depan akan
 * memutar konsumen mundur lalu memainkan ulang event yang sudah diproses.
 * Konsumen yang memang mau mulai ulang memakai `subscribe from=N` secara
 * eksplisit (reset terpisah di bawah), bukan lewat ack terselip.
 *
 * Mengembalikan offset tersimpan setelah tulis.
 */
export function writeConsumerOffset(
  consumerId: string,
  sid: string,
  seq: number,
  cwd?: string,
): number {
  if (!Number.isInteger(seq) || seq < -1) throw new Error("writeConsumerOffset: seq invalid")
  return withDaemonDb(cwd, (db) => {
    const now = Date.now()
    return db
      .transaction(() => {
        const cur = prep(
          db,
          "SELECT last_acked_seq AS seq FROM consumer_offsets WHERE consumer_id = ? AND session_id = ?",
        ).get(consumerId, sid) as { seq: number | null } | null
        const prev = cur?.seq ?? -1
        const next = Math.max(prev, seq)
        if (cur === null) {
          prep(
            db,
            "INSERT INTO consumer_offsets(consumer_id, session_id, last_acked_seq, updated_at) VALUES(?,?,?,?)",
          ).run(consumerId, sid, next, now)
        } else if (next !== prev) {
          prep(
            db,
            "UPDATE consumer_offsets SET last_acked_seq = ?, updated_at = ? WHERE consumer_id = ? AND session_id = ?",
          ).run(next, now, consumerId, sid)
        }
        return next
      })
      .immediate()
  })
}

// ---------------------------------------------------------------------------
// Persetujuan durable
// ---------------------------------------------------------------------------

export interface ApprovalRow {
  approvalId: string
  sid: string
  runId: string | null
  tool: string
  summary: string
  state: ApprovalState
  requestedAt: number
  expiresAt: number | null
  decidedAt: number | null
  decision: string | null
  incarnation: string
  /**
   * [Fase 2 / LOOP-INV-08] SHA-256 argumen kanonis saat approval DIMINTA.
   * `null` = baris legacy/pemanggil tanpa argumen; validasi memperlakukannya
   * sebagai tidak cocok bila eksekusi membawa hash (fail-closed).
   */
  argsHash?: string | null
  /** Identitas pemanggilan (tool call id) yang di-approve. */
  invocationId?: string | null
}

/** Transisi yang sah. UNKNOWN = terminal (hasil tak pernah diketahui). */
const ALLOWED: Record<ApprovalState, readonly ApprovalState[]> = {
  requested: ["pending", "accepted", "denied", "expired", "cancelled", "UNKNOWN"],
  pending: ["accepted", "denied", "expired", "cancelled", "UNKNOWN"],
  accepted: [],
  denied: [],
  expired: [],
  cancelled: [],
  UNKNOWN: [],
}

export function canTransition(from: ApprovalState, to: ApprovalState): boolean {
  return ALLOWED[from]?.includes(to) ?? false
}

class ApprovalTransitionError extends Error {
  readonly code = "APPROVAL_INVALID_STATE"
  constructor(
    readonly id: string,
    readonly from: ApprovalState,
    readonly to: ApprovalState,
  ) {
    super(`approval ${id}: ${from} -> ${to} tidak sah`)
    this.name = "ApprovalTransitionError"
  }
}

function toRow(r: Record<string, unknown>): ApprovalRow {
  return {
    approvalId: String(r.approval_id),
    sid: String(r.session_id),
    runId: r.run_id === null || r.run_id === undefined ? null : String(r.run_id),
    tool: String(r.tool),
    summary: String(r.summary ?? ""),
    state: String(r.state) as ApprovalState,
    requestedAt: Number(r.requested_at),
    expiresAt: r.expires_at === null || r.expires_at === undefined ? null : Number(r.expires_at),
    decidedAt: r.decided_at === null || r.decided_at === undefined ? null : Number(r.decided_at),
    decision: r.decision === null || r.decision === undefined ? null : String(r.decision),
    incarnation: String(r.incarnation),
    argsHash: r.args_hash === null || r.args_hash === undefined ? null : String(r.args_hash),
    invocationId:
      r.invocation_id === null || r.invocation_id === undefined ? null : String(r.invocation_id),
  }
}

export function createApproval(
  row: Omit<ApprovalRow, "state" | "decidedAt" | "decision"> & { state?: ApprovalState },
  cwd?: string,
): ApprovalRow {
  const state: ApprovalState = row.state ?? "requested"
  return withDaemonDb(cwd, (db) => {
    prep(
      db,
      `INSERT INTO daemon_approvals
        (approval_id, session_id, run_id, tool, summary, state, requested_at, expires_at, decided_at, decision, incarnation, args_hash, invocation_id)
       VALUES (?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)`,
    ).run(
      row.approvalId,
      row.sid,
      row.runId,
      sanitizeLabel(row.tool, 64),
      sanitizeLabel(row.summary, 500),
      state,
      row.requestedAt,
      row.expiresAt,
      row.incarnation,
      row.argsHash ?? null,
      row.invocationId ?? null,
    )
    return {
      ...row,
      state,
      decidedAt: null,
      decision: null,
      argsHash: row.argsHash ?? null,
      invocationId: row.invocationId ?? null,
    }
  })
}

export function getApproval(id: string, cwd?: string): ApprovalRow | null {
  return withDaemonDb(cwd, (db) => {
    const r = prep(db, "SELECT * FROM daemon_approvals WHERE approval_id = ?").get(id) as Record<
      string,
      unknown
    > | null
    return r ? toRow(r) : null
  })
}

export function listApprovals(sid: string, cwd?: string): ApprovalRow[] {
  return withDaemonDb(cwd, (db) => {
    const rows = prep(
      db,
      "SELECT * FROM daemon_approvals WHERE session_id = ? ORDER BY requested_at DESC",
    ).all(sid) as Record<string, unknown>[]
    return rows.map(toRow)
  })
}

/**
 * Pindahkan state. Melempar `ApprovalTransitionError` bila tak sah —
 * kegagalan transisi = bug pemanggil, bukan kondisi dunia, sehingga jangan
 * ditelan diam-diam.
 */
export function transitionApproval(
  id: string,
  to: ApprovalState,
  opts: { decision?: string | null; decidedAt?: number | null },
  cwd?: string,
): ApprovalRow {
  return withDaemonDb(cwd, (db) => {
    return db
      .transaction(() => {
        const r = prep(db, "SELECT * FROM daemon_approvals WHERE approval_id = ?").get(
          id,
        ) as Record<string, unknown> | null
        if (!r) throw new Error(`approval ${id} tidak ditemukan`)
        const cur = toRow(r)
        if (!canTransition(cur.state, to)) throw new ApprovalTransitionError(id, cur.state, to)
        const decidedAt = opts.decidedAt ?? (to === "pending" ? null : Date.now())
        const decision = to === "pending" ? null : (opts.decision ?? null)
        prep(
          db,
          "UPDATE daemon_approvals SET state = ?, decided_at = ?, decision = ? WHERE approval_id = ?",
        ).run(to, decidedAt, decision, id)
        return { ...cur, state: to, decidedAt, decision }
      })
      .immediate()
  })
}

/**
 * Ketika daemon START: semua persetujuan yang belum pernah memperoleh
 * keputusan (requested/pending) berpindah ke UNKNOWN.
 *
 * Kenapa UNKNOWN, bukan `denied`: `denied` adalah KEPUTUSAN — mencatat
 * "ditolak" padahal tidak ada siapa pun yang menolak = mengarang hasil.
 * UNKNOWN jujur: tak ada yang bisa melanjutkan keputusan lama setelah
 * prosesnya mati, dan konsumen yang melihatnya harus memperlakukan ulang
 * sebagai pertanyaan baru, bukan jawaban.
 *
 * Mengembalikan jumlah baris yang dipindahkan.
 */
export function markPendingApprovalsUnknown(incarnation: string, cwd?: string): number {
  return withDaemonDb(cwd, (db) => {
    const info = prep(
      db,
      `UPDATE daemon_approvals
            SET state = 'UNKNOWN', decided_at = ?, decision = 'daemon-restart', incarnation = ?
          WHERE state IN ('requested','pending')`,
    ).run(Date.now(), incarnation)
    return Number(info.changes ?? 0)
  })
}

/** Persetujuan yang masih menunggu keputusan (dipakai saat replay attach). */
export function listOpenApprovals(sid: string, cwd?: string): ApprovalRow[] {
  return listApprovals(sid, cwd).filter((a) => a.state === "requested" || a.state === "pending")
}
