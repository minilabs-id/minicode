// Dispatcher operasi interaktif aditif untuk konsumen Desktop.
//
// Dipisahkan dari `control.ts` agar daftar `CONTROL_OPS` (8 op beku P2.12)
// tetap utuh sementara sesi daemon dapat menerima prompt, steer, pergantian
// mode/model, rewind, metadata workspace, dan jawaban `ask_user`.

import type { ApprovalBroker } from "./approvals.ts"
import type { AskBroker } from "./ask.ts"
import type {
  DaemonScope,
  InteractiveOp,
  RefusalBody,
  RefusalCode,
  ServerMessage,
} from "./protocol.ts"
import { isInteractiveOp, requiredInteractiveScope } from "./protocol.ts"
import { sanitizeLabel } from "./sanitize.ts"
import type { Telemetry } from "./telemetry.ts"

export type InteractiveOutcome = { ok: true; result: unknown } | { ok: false; refusal: RefusalBody }

export type InteractiveHandlerResult =
  | { ok: true; result: unknown }
  | { ok: false; code: RefusalCode; message: string; detail?: RefusalBody["detail"] }

/** Implementasi host untuk aksi sesi interaktif (di-inject composition root). */
export interface InteractiveActions {
  openSession(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  releaseSession?(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  forceStopSession?(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  listAllSessions(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  sessionHistory(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  sessionContext?(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  sessionMcpStatus?(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  manageSession?(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  submitTurn(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  steerTurn(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  setMode(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  setWorkspaceRoots?(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  setModel(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  rewindSession(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  schedulerAction?(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  allowAlwaysApproval(
    args: Record<string, unknown>,
    approvals: ApprovalBroker,
  ): Promise<InteractiveHandlerResult>
  workspaceMeta(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
  saveConfig(args: Record<string, unknown>): Promise<InteractiveHandlerResult>
}

export interface InteractiveRequest {
  consumerId: string
  scopes: readonly DaemonScope[]
  op: string
  id: string
  args: Record<string, unknown>
}

export interface InteractiveDeps {
  actions: InteractiveActions | null
  approvals: ApprovalBroker
  asks: AskBroker
  telemetry: Telemetry
  storageOk: () => boolean
  shuttingDown: () => boolean
}

function refuse(
  code: RefusalCode,
  message: string,
  detail?: RefusalBody["detail"],
): InteractiveOutcome {
  return { ok: false, refusal: { code, message, ...(detail ? { detail } : {}) } }
}

function toOutcome(r: InteractiveHandlerResult): InteractiveOutcome {
  if (r.ok) return { ok: true, result: r.result }
  return refuse(r.code, r.message, r.detail)
}

const MUTATING_OPS = new Set<InteractiveOp>([
  "session.open",
  "session.release",
  "session.forceStop",
  "session.manage",
  "turn.submit",
  "turn.steer",
  "mode.set",
  "workspace.roots.set",
  "model.set",
  "session.rewind",
  "scheduler.action",
  "approval.allowAlways",
  "config.save",
])

/** Validasi scope, status shutdown/storage, lalu teruskan ke broker/actions. */
export async function dispatchInteractive(
  req: InteractiveRequest,
  deps: InteractiveDeps,
): Promise<InteractiveOutcome> {
  if (!isInteractiveOp(req.op)) {
    deps.telemetry.inc("control.refused")
    return refuse("PROTOCOL_ERROR", `operasi interaktif tak dikenal: ${sanitizeLabel(req.op, 64)}`)
  }
  const op: InteractiveOp = req.op
  const need = requiredInteractiveScope(op)
  if (!req.scopes.includes(need)) {
    deps.telemetry.inc("control.refused")
    return refuse("SCOPE_DENIED", `operasi ${op} membutuhkan cakupan ${need}`, { need })
  }
  if (typeof req.id !== "string" || req.id.length === 0 || req.id.length > 200) {
    deps.telemetry.inc("control.refused")
    return refuse("PROTOCOL_ERROR", "id wajib berupa string 1..200 karakter")
  }
  if (deps.shuttingDown()) {
    return refuse("SHUTTING_DOWN", "daemon sedang berhenti")
  }
  if (MUTATING_OPS.has(op) && !deps.storageOk()) {
    return refuse("STORAGE_PRESSURE", "penyimpanan di bawah tekanan — operasi mutasi ditahan")
  }

  const args = req.args
  const sid = typeof args.sid === "string" ? args.sid : undefined

  if (op === "ask.list") {
    return { ok: true, result: deps.asks.listOpen(sid) }
  }
  // Satu op untuk merekonsiliasi dialog tertunda setelah RPC keputusan gagal
  // atau setelah desktop reconnect: event approval/ask bersifat ephemeral,
  // jadi snapshot ulang inilah jalur pemulihan yang deterministik.
  if (op === "runtime.pending") {
    if (!sid) return refuse("PROTOCOL_ERROR", "args.sid wajib diisi")
    return {
      ok: true,
      result: {
        approvals: deps.approvals.listOpen(sid),
        asks: deps.asks.listOpen(sid),
      },
    }
  }
  if (op === "ask.answer") {
    const askId = typeof args.askId === "string" ? args.askId : ""
    if (!askId) return refuse("PROTOCOL_ERROR", "args.askId wajib diisi")
    const answer =
      args.answer === null ? null : typeof args.answer === "string" ? args.answer : null
    const res = deps.asks.answer(askId, answer, sid)
    if (!res.ok) return { ok: false, refusal: res.refusal }
    deps.telemetry.inc("control.executed")
    return { ok: true, result: { askId, answered: answer !== null } }
  }

  if (!deps.actions) {
    deps.telemetry.inc("control.refused")
    return refuse("PROTOCOL_ERROR", "host interaktif tidak terpasang")
  }

  let outcome: InteractiveOutcome
  switch (op) {
    case "session.open":
      outcome = toOutcome(await deps.actions.openSession(args))
      break
    case "session.release":
      outcome = deps.actions.releaseSession
        ? toOutcome(await deps.actions.releaseSession(args))
        : refuse("PROTOCOL_ERROR", "host belum mendukung session.release")
      break
    case "session.forceStop":
      outcome = deps.actions.forceStopSession
        ? toOutcome(await deps.actions.forceStopSession(args))
        : refuse("PROTOCOL_ERROR", "host belum mendukung session.forceStop")
      break
    case "session.listAll":
      outcome = toOutcome(await deps.actions.listAllSessions(args))
      break
    case "session.history":
      outcome = toOutcome(await deps.actions.sessionHistory(args))
      break
    case "session.context":
      outcome = deps.actions.sessionContext
        ? toOutcome(await deps.actions.sessionContext(args))
        : refuse("PROTOCOL_ERROR", "host belum mendukung session.context")
      break
    case "session.mcpStatus":
      outcome = deps.actions.sessionMcpStatus
        ? toOutcome(await deps.actions.sessionMcpStatus(args))
        : refuse("PROTOCOL_ERROR", "host belum mendukung session.mcpStatus")
      break
    case "session.manage":
      outcome = deps.actions.manageSession
        ? toOutcome(await deps.actions.manageSession(args))
        : refuse("PROTOCOL_ERROR", "host belum mendukung session.manage")
      break
    case "turn.submit":
      outcome = toOutcome(await deps.actions.submitTurn(args))
      break
    case "turn.steer":
      outcome = toOutcome(await deps.actions.steerTurn(args))
      break
    case "mode.set":
      outcome = toOutcome(await deps.actions.setMode(args))
      break
    case "workspace.roots.set":
      outcome = deps.actions.setWorkspaceRoots
        ? toOutcome(await deps.actions.setWorkspaceRoots(args))
        : refuse("PROTOCOL_ERROR", "host belum mendukung workspace.roots.set")
      break
    case "model.set":
      outcome = toOutcome(await deps.actions.setModel(args))
      break
    case "session.rewind":
      outcome = toOutcome(await deps.actions.rewindSession(args))
      break
    case "scheduler.action":
      outcome = deps.actions.schedulerAction
        ? toOutcome(await deps.actions.schedulerAction(args))
        : refuse("PROTOCOL_ERROR", "host belum mendukung scheduler.action")
      break
    case "approval.allowAlways":
      outcome = toOutcome(await deps.actions.allowAlwaysApproval(args, deps.approvals))
      break
    case "workspace.meta":
      outcome = toOutcome(await deps.actions.workspaceMeta(args))
      break
    case "config.save":
      outcome = toOutcome(await deps.actions.saveConfig(args))
      break
  }
  deps.telemetry.inc(outcome.ok ? "control.executed" : "control.refused")
  return outcome
}

/** Susun pesan `interactive_result` dari hasil dispatch. */
export function toInteractiveMessage(outcome: InteractiveOutcome, id: string): ServerMessage {
  if (outcome.ok) return { t: "interactive_result", id, ok: true, result: outcome.result }
  return { t: "interactive_result", id, ok: false, refusal: outcome.refusal }
}
