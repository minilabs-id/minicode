// Proyeksi sesi READ-ONLY untuk boot/pindah sesi Desktop tanpa daemon.
//
// Modul ini sengaja netral: tidak mengimpor tipe Desktop, tidak mengambil
// lease, tidak membangun kernel, dan TIDAK PERNAH menulis `.minicode/`.
// `session.open`/daemon tetap satu-satunya sumber state live (run, approval,
// skills) karena semuanya hidup di kernel.
import { loadConfig } from "../config.ts"
import { resolveContextWindow } from "../policy/context-window.ts"
import { readActiveSessionAuthoritiesReadOnly } from "../task/store.ts"
import { isProcessAlive } from "./authority.ts"
import type { SessionUsageSummary } from "./persistence.ts"
import {
  listRunningSessionsReadOnly,
  listSessionSummariesReadOnly,
  loadSession,
  loadSessionPermissionMode,
  loadSessionUsageSummary,
} from "./persistence.ts"
import { listUserTurns, type UserTurn } from "./rewind.ts"

export interface PeekedOwner {
  source: "daemon" | "cli"
  pid: number
  alive: boolean
  running: boolean
  runId?: string | null
}

export interface PeekedSession {
  sid: string
  cwd: string
  title?: string
  workMode: "DISCUSS" | "EXECUTE"
  permissionMode: string
  model: string
  contextWindow: number
  runState: { runId: string | null; status: "RUNNING" | null }
  messages: unknown[]
  turns: UserTurn[]
  usageSummary: SessionUsageSummary
  owner?: PeekedOwner
}

/**
 * Baca state satu sesi dari SQLite/config saja.
 *
 * `null` = sesi belum ada di DB (draft/tidak dikenal), BUKAN error. Pemanggil
 * boleh menampilkan draft kosong tanpa membuat baris DB.
 */
export async function peekSession(opts: {
  cwd: string
  sid: string
}): Promise<PeekedSession | null> {
  const { cwd, sid } = opts
  const stored = loadSession(sid, cwd, { readOnly: true, hydrate: false })
  if (!stored) return null

  const [cfg, authorities, running] = await Promise.all([
    loadConfig(cwd).catch(() => null),
    Promise.resolve(readActiveSessionAuthoritiesReadOnly(cwd)),
    Promise.resolve(listRunningSessionsReadOnly(cwd, { localOnly: true })),
  ])

  const run = running.get(sid)
  const auth = authorities.find((a) => a.sessionId === sid)
  let owner: PeekedOwner | undefined
  if (auth) {
    const alive = isProcessAlive(auth.ownerPid)
    owner = {
      source: "cli",
      pid: auth.ownerPid,
      alive,
      running: Boolean(run),
      ...(run?.runId ? { runId: run.runId } : {}),
    }
  }

  const model = stored.model ?? ""
  return {
    sid,
    cwd: stored.cwd || cwd,
    ...(stored.title ? { title: stored.title } : {}),
    // Sesi lama tanpa work_mode diperlakukan DISCUSS: menjalankan tool tanpa
    // grant EXECUTE eksplisit adalah default yang fail-closed.
    workMode: stored.workMode === "EXECUTE" ? "EXECUTE" : "DISCUSS",
    permissionMode:
      stored.permissionMode ?? loadSessionPermissionMode(sid, cwd, { readOnly: true }) ?? "auto",
    model,
    contextWindow: cfg ? resolveContextWindow(cfg, model).tokens : 0,
    runState: run ? { runId: run.runId, status: "RUNNING" } : { runId: null, status: null },
    messages: stored.messages,
    turns: listUserTurns(sid, cwd, { includeMessages: false, readOnly: true }),
    usageSummary: loadSessionUsageSummary(sid, cwd, { readOnly: true }),
    ...(owner ? { owner } : {}),
  }
}

/**
 * Pilih sesi yang paling masuk akal untuk dibuka saat boot: sesi non-archived
 * terbaru yang sudah punya isi. Mengembalikan null bila workspace belum punya
 * sesi (pemanggil lalu memakai draft).
 */
export async function peekLatestSession(opts: {
  cwd: string
  preferSid?: string
}): Promise<PeekedSession | null> {
  const { cwd, preferSid } = opts
  if (preferSid) {
    const preferred = await peekSession({ cwd, sid: preferSid })
    if (preferred) return preferred
  }
  const summaries = listSessionSummariesReadOnly(cwd, {
    excludeEmpty: true,
    localOnly: true,
  })
  for (const s of summaries) {
    if (s.archived) continue
    const peeked = await peekSession({ cwd, sid: s.id })
    if (peeked) return peeked
  }
  return null
}
