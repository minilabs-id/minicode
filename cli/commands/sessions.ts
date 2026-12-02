import { Database } from "bun:sqlite"
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { LIMITS } from "../../src/constants.ts"
import { homeDir } from "../../src/lib/db-path.ts"
import { blobPath, collectImageMarkers } from "../../src/session/blobs.ts"
import { resolveSessionDisplayTarget } from "../../src/session/identity.ts"
import { deleteJournalFile, findOrphanJournals } from "../../src/session/journal.ts"
import {
  getSessionTtlDays,
  listSessions,
  loadSession,
  purgeExpired,
  sweepBlobsForDatabase,
} from "../../src/session/persistence.ts"
import { t } from "../../src/ui/i18n/locale.ts"
import { sanitizeAnsiLine } from "../../src/ui/render/sanitize.ts"
import { renderTable } from "../../src/ui/render/table.ts"
import { c } from "../../src/ui/render/theme.ts"
import { hasHelpFlag, positionalSubArg } from "../args.ts"

const SESSIONS_HELP = `minicode sessions — session history

  minicode sessions list                 list recent sessions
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
    const rows = listSessions(cwdArg)
    // resolveDbPath jatuh ke global ~/.minicode bila workspace tanpa
    // .minicode/ — umumkan scope agar daftar lintas-workspace tak dibaca
    // sebagai isi workspace ini (temuan F-C audit terminal UI/UX).
    const base = cwdArg ?? process.cwd()
    const usesLocal =
      existsSync(resolve(base, ".minicode", "sessions.db")) ||
      existsSync(resolve(base, ".minicode"))
    if (!usesLocal)
      out(c.dim(`(global scope — no local .minicode/sessions.db in ${sanitizeAnsiLine(base)})`))
    if (rows.length === 0) out(c.dim("(no recorded sessions yet)"))
    else {
      const tableData = rows.map((r) => ({
        id: c.cyan(sanitizeAnsiLine(r.id)),
        date: new Date(r.created_at).toLocaleString(),
        cwd: c.dim(sanitizeAnsiLine(r.cwd)),
      }))
      out(
        `\n${c.bold("Recent Sessions")}\n` +
          renderTable(
            [
              { header: "Session ID", key: "id", width: 14 },
              { header: "Created", key: "date", width: 22 },
              { header: "Workspace", key: "cwd", width: 40 },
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
  } else if (sub === "purge") {
    const cwdArg = getArg("--cwd")
    const localPath = resolve(cwdArg ?? process.cwd(), ".minicode", "sessions.db")
    const dbPath = existsSync(localPath)
      ? localPath
      : (() => {
          const g = join(homeDir(), ".minicode")
          mkdirSync(g, { recursive: true })
          return join(g, "sessions.db")
        })()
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
