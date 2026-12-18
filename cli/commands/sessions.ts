import { Database } from "bun:sqlite"
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { LIMITS } from "../../src/constants.ts"
import { discover } from "../../src/daemon/discovery.ts"
import { homeDir } from "../../src/lib/db-path.ts"
import { isProcessAlive } from "../../src/session/authority.ts"
import { blobPath, collectImageMarkers } from "../../src/session/blobs.ts"
import { resolveSessionDisplayTarget } from "../../src/session/identity.ts"
import { deleteJournalFile, findOrphanJournals } from "../../src/session/journal.ts"
import {
  getSessionTtlDays,
  listRunningSessionsReadOnly,
  listSessionSummariesReadOnly,
  loadSession,
  purgeExpired,
  setSessionTitle,
  sweepBlobsForDatabase,
} from "../../src/session/persistence.ts"
import { normalizeUserSessionTitle } from "../../src/session/title.ts"
import { readActiveSessionAuthoritiesReadOnly } from "../../src/task/store.ts"
import { t } from "../../src/ui/i18n/locale.ts"
import { sanitizeAnsiLine } from "../../src/ui/render/sanitize.ts"
import { renderTable } from "../../src/ui/render/table.ts"
import { c } from "../../src/ui/render/theme.ts"
import { hasHelpFlag, positionalSubArg } from "../args.ts"

const SESSIONS_HELP = `minicode sessions — session history

  minicode sessions list                 list recent sessions
  minicode sessions rename <id> <nama>   rename a session
  minicode sessions export <id> [--jsonl]  export message history
  minicode sessions purge                remove expired sessions (TTL)`

const out = (msg: string): void => console.log(msg)
const err = (msg: string): void => console.error(msg)

export async function handleSessions(
  args: string[],
  getArg: (name: string) => string | undefined,
): Promise<never> {
  const sub = args[1]
  if (hasHelpFlag(args)) {
    out(SESSIONS_HELP)
    process.exit(0)
  }
  if (sub === "list" || !sub) {
    const cwdArg = getArg("--cwd")
    const showAll = args.includes("--all")
    const onlyArchived = args.includes("--archived")
    // Hitung scope lokal SEBELUM pembacaan apa pun agar status `.minicode` selalu jujur.
    const base = cwdArg ?? process.cwd()
    const usesLocal =
      existsSync(resolve(base, ".minicode", "sessions.db")) ||
      existsSync(resolve(base, ".minicode"))
    const rawRows = listSessionSummariesReadOnly(cwdArg, { excludeEmpty: false })
    const rows = rawRows.filter((r) => {
      if (onlyArchived) return Boolean(r.archived)
      if (showAll) return true
      return !r.archived
    })
    const authorities = usesLocal ? readActiveSessionAuthoritiesReadOnly(cwdArg) : []
    const authBySid = new Map(authorities.map((a) => [a.sessionId, a]))
    const runningBySid = listRunningSessionsReadOnly(cwdArg)
    const disc = usesLocal ? discover(cwdArg) : null
    const daemonPid = disc?.lease?.pid ?? null
    const formatStatus = (sid: string): string => {
      const auth = authBySid.get(sid)
      if (!auth || !isProcessAlive(auth.ownerPid)) return c.dim("-")
      const src = daemonPid !== null && auth.ownerPid === daemonPid ? "daemon" : "cli"
      return runningBySid.has(sid) ? c.yellow(`${src}:run`) : c.green(src)
    }
    if (!usesLocal)
      out(c.dim(`(global scope — no local .minicode/sessions.db in ${sanitizeAnsiLine(base)})`))
    if (rows.length === 0) out(c.dim("(no recorded sessions yet)"))
    else {
      const tableData = rows.map((r) => {
        const label = r.title
          ? sanitizeAnsiLine(r.title)
          : r.preview
            ? sanitizeAnsiLine(r.preview.slice(0, 34))
            : ""
        const prefix = r.pinned ? "* " : r.archived ? "[arsip] " : ""
        return {
          id: c.cyan(sanitizeAnsiLine(r.id)),
          title: `${prefix}${label || c.dim("(untitled)")}`,
          status: formatStatus(r.id),
          turns: String(r.turnCount),
          date: new Date(r.updated_at).toLocaleString(),
          cwd: c.dim(sanitizeAnsiLine(r.cwd)),
        }
      })
      out(
        `\n${c.bold("Recent Sessions")}\n` +
          renderTable(
            [
              { header: "Session ID", key: "id", width: 12 },
              { header: "Title", key: "title", width: 32 },
              { header: "Active", key: "status", width: 11 },
              { header: "Turns", key: "turns", width: 5 },
              { header: "Updated", key: "date", width: 20 },
              { header: "Workspace", key: "cwd", width: 30 },
            ],
            tableData,
          ) +
          "\n",
      )
    }
    process.exit(0)
  } else if (sub === "export") {
    const id = positionalSubArg(args, 2)
    const asJsonl = args.includes("--jsonl")
    const withBlobs = args.includes("--with-blobs")
    const outDir = getArg("--out")
    if (!id) {
      err("usage: minicode sessions export <id> [--jsonl] [--with-blobs --out <dir>]")
      process.exit(2)
    }
    // P2.1 read-compat: alias eksak resolve ke kanonik; selain itu input
    // apa adanya (lenien untuk baca; tulis tetap jalur kanonik tunggal).
    const sess = loadSession(
      resolveSessionDisplayTarget(id, getArg("--cwd")),
      getArg("--cwd"),
      // Export menulis marker JSON, bukan index map Uint8Array hasil hidrasi.
      { hydrate: false },
    )
    if (!sess) {
      err(`session "${sanitizeAnsiLine(id)}" not found - see: minicode sessions list`)
      process.exit(1)
    }
    if (withBlobs) {
      if (!outDir) {
        err("usage: minicode sessions export <id> --with-blobs --out <dir>")
        process.exit(2)
      }
      const target = resolve(outDir)
      const blobsDir = join(target, "blobs")
      mkdirSync(blobsDir, { recursive: true })
      const manifest: {
        id: string
        cwd?: string
        exportedAt: number
        blobs: { hash: string; mime: string; bytes: number; file: string }[]
      } = { id, cwd: sess.cwd, exportedAt: Date.now(), blobs: [] }
      const seen = new Set<string>()
      for (const message of sess.messages) {
        for (const marker of collectImageMarkers((message as { content?: unknown }).content)) {
          if (seen.has(marker.hash)) continue
          seen.add(marker.hash)
          const source = blobPath(sess.cwd, marker.hash)
          if (!existsSync(source)) continue
          copyFileSync(source, join(blobsDir, marker.hash))
          manifest.blobs.push({
            hash: marker.hash,
            mime: marker.mime,
            bytes: marker.bytes,
            file: `blobs/${marker.hash}`,
          })
        }
      }
      writeFileSync(
        join(target, "messages.jsonl"),
        `${sess.messages.map((m) => JSON.stringify(m)).join("\n")}\n`,
      )
      writeFileSync(join(target, "manifest.json"), JSON.stringify(manifest, null, 2))
      out(
        `Exported ${manifest.blobs.length} blob(s) and ${sess.messages.length} message(s) to ${target}`,
      )
      process.exit(0)
    }
    if (asJsonl) for (const m of sess.messages) out(JSON.stringify(m))
    else out(JSON.stringify(sess, null, 2))
    process.exit(0)
  } else if (sub === "rename") {
    // Judul operator (`source: "user"`) tidak akan ditimpa auto-title model.
    const id = positionalSubArg(args, 2)
    // Kata judul = token posisional; flag (`--cwd path`) tidak boleh ikut menjadi
    // bagian nama sesi.
    const words: string[] = []
    for (let i = 3; i < args.length; i++) {
      const a = args[i]!
      if (a === "--cwd") {
        i++
        continue
      }
      if (a.startsWith("--")) continue
      words.push(a)
    }
    const rawTitle = words.join(" ")
    if (!id || !rawTitle.trim()) {
      err("usage: minicode sessions rename <id> <nama sesi>")
      process.exit(2)
    }
    const cwdArg = getArg("--cwd")
    const title = normalizeUserSessionTitle(rawTitle)
    if (!title) {
      err("judul sesi tidak valid (kosong atau placeholder)")
      process.exit(2)
    }
    const sid = resolveSessionDisplayTarget(id, cwdArg)
    if (!setSessionTitle(sid, title, cwdArg, { source: "user" })) {
      err(`session "${sanitizeAnsiLine(id)}" not found`)
      process.exit(1)
    }
    out(`Renamed ${sanitizeAnsiLine(sid)} -> ${sanitizeAnsiLine(title)}`)
    process.exit(0)
  } else if (sub === "purge") {
    const cwdArg = getArg("--cwd")
    const localPath = resolve(cwdArg ?? process.cwd(), ".minicode", "sessions.db")
    let dbPath: string
    if (existsSync(localPath)) {
      dbPath = localPath
    } else {
      // Fallback ke DB global harus terlihat: user di repo tanpa .minicode
      // bisa mengira memurge sesi lokal, padahal menghapus sesi global.
      const g = join(homeDir(), ".minicode")
      mkdirSync(g, { recursive: true })
      dbPath = join(g, "sessions.db")
      process.stderr.write(
        `[warn] no local sessions.db at ${localPath}; purging global ${dbPath}\n`,
      )
    }
    const db = new Database(dbPath)
    try {
      try {
        db.exec(`PRAGMA busy_timeout=${LIMITS.SQLITE_BUSY_TIMEOUT_MS}`)
      } catch {}
      let staleIds: string[] = []
      try {
        const days = getSessionTtlDays()
        if (days > 0) {
          const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
          staleIds = (
            db
              .prepare("SELECT id FROM sessions WHERE COALESCE(updated_at, created_at) < ?")
              .all(cutoff) as { id: string }[]
          ).map((r) => r.id)
        }
      } catch {}
      const expiredCwds = new Set<string>()
      const removed = purgeExpired(db, Date.now(), expiredCwds)
      // File blob TIDAK dihapus di dalam transaksi purge; sweep setelah commit
      // memakai handle DB yang sama agar tidak membuka DB workspace lain.
      for (const expiredCwd of expiredCwds) {
        sweepBlobsForDatabase(db, expiredCwd)
      }
      // Yatim & jurnal sesi terhapus dibersihkan SETELAH `purgeExpired` sukses
      // agar gagal purge tidak meninggalkan baris DB hidup tanpa file jurnalnya.
      let orphans = 0
      try {
        const journalCwd = existsSync(localPath) ? (cwdArg ?? process.cwd()) : homeDir()
        const journalDir = join(dirname(dbPath), "")
        const alive = new Set(
          (
            db.prepare("SELECT id FROM sessions").all() as {
              id: string
            }[]
          ).map((r) => r.id),
        )
        for (const id of staleIds) {
          if (!alive.has(id)) deleteJournalFile(id, journalCwd)
        }
        const { unlinkSync } = await import("node:fs")
        for (const f of await findOrphanJournals(journalDir, alive, getSessionTtlDays())) {
          try {
            unlinkSync(f)
            orphans += 1
          } catch {}
        }
      } catch {}
      const ttl = getSessionTtlDays()
      out(t("cli.purgeSessions", { n: removed, days: ttl }))
      if (orphans > 0) out(t("cli.purgeOrphans", { n: orphans }))
    } finally {
      db.close()
    }
    process.exit(0)
  } else {
    err(`unknown sessions subcommand: ${sanitizeAnsiLine(sub)}\n`)
    out(SESSIONS_HELP)
    process.exit(2)
  }
}
