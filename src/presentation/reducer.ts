import type { ChildSessionLink, TurnSummary } from "./events.ts"
import { type DomainEvent, DURABILITY } from "./events.ts"
import { labelTool } from "./label.ts"
import {
  type ActivityEntry,
  type ApprovalEntry,
  activityKey,
  approvalKey,
  type ConversationEntry,
  conversationKey,
  createInitialState,
  type DiagnosticEntry,
  type FindingEntry,
  MAX_STATE_ENTRIES,
  type PlanEntry,
  type PresentationState,
  type ReasoningEntry,
  type ResultEntry,
  type SystemEntry,
  type ToolStatus,
  type TurnEntry,
  type TurnStatus,
  turnKey,
} from "./model.ts"

export interface ReducerDiagnostics {
  eventsIn: number
  duplicateTerminal: number
  lateEvent: number
  orphanTool: number
  orphanApproval: number
  duplicateTurn: number
  unknownEvent: number
  orphanEvidence: number
}

export function createReducerDiagnostics(): ReducerDiagnostics {
  return {
    eventsIn: 0,
    duplicateTerminal: 0,
    lateEvent: 0,
    orphanTool: 0,
    orphanApproval: 0,
    duplicateTurn: 0,
    unknownEvent: 0,
    orphanEvidence: 0,
  }
}

const TOOL_TERMINAL = new Set<ToolStatus>([
  "completed",
  "failed",
  "denied",
  "cancelled",
  "interrupted",
])
const TURN_TERMINAL = new Set<TurnStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "continued",
])
const MUTATION_TOOLS = new Set([
  "bash",
  "edit",
  "write_file",
  "apply_patch",
  "delete_file",
  "git_commit",
  "git_push",
])

function isToolTerminal(status: ToolStatus): boolean {
  return TOOL_TERMINAL.has(status)
}

function isTurnTerminal(status: TurnStatus): boolean {
  return TURN_TERMINAL.has(status)
}

// P2.2: index non-enumerable untuk `order`. Tanpa ini `addOrder`/`removeOrder`
// melakukan scan linear pada SETIAP event; saat transkrip panjang (cap 4096)
// burst 5k event menjadi O(n²). Index dibangun lazy dan tidak ikut serialisasi
// (cloneState/replay membangun ulang dari `order`).
const ORDER_KEYS = Symbol("minicode.orderKeys")
type OrderKeyedState = PresentationState & { [ORDER_KEYS]?: Set<string> }
const orderKey = (kind: string, id: string): string => `${kind}\u0000${id}`

function orderKeys(state: PresentationState): Set<string> {
  const holder = state as OrderKeyedState
  let keys = holder[ORDER_KEYS]
  if (!keys) {
    keys = new Set(state.order.map((o) => orderKey(o.kind, o.id)))
    Object.defineProperty(state, ORDER_KEYS, { value: keys, enumerable: false, configurable: true })
  }
  return keys
}

interface ActivityIndices {
  activities: Map<string, ActivityEntry>
  // Set (bukan array): eviction menghapus aktivitas tertua tiap event; splice
  // pada bucket turn berisi ribuan entri membuat reducer O(n²). Set menjaga
  // urutan insersi dan delete O(1).
  byTurn: Map<string, Set<ActivityEntry>>
  byChildSession: Map<string, Set<ActivityEntry>>
  byRootToolCallId: Map<string, Set<ActivityEntry>>
  syncedSize: number
}

const activityIndexCache = new WeakMap<PresentationState, ActivityIndices>()

function pushBucket<K>(map: Map<K, Set<ActivityEntry>>, key: K, entry: ActivityEntry): void {
  const bucket = map.get(key)
  if (bucket) bucket.add(entry)
  else map.set(key, new Set([entry]))
}

function removeBucket<K>(map: Map<K, Set<ActivityEntry>>, key: K, entry: ActivityEntry): void {
  const bucket = map.get(key)
  if (!bucket) return
  bucket.delete(entry)
  if (bucket.size === 0) map.delete(key)
}

function addToIndices(indices: ActivityIndices, entry: ActivityEntry): void {
  pushBucket(indices.byTurn, turnKey(entry.sessionId, entry.turnId), entry)
  if (entry.childSessionId) pushBucket(indices.byChildSession, entry.childSessionId, entry)
  if (!entry.parentToolCallId) pushBucket(indices.byRootToolCallId, entry.toolCallId, entry)
}

function buildActivityIndices(state: PresentationState): ActivityIndices {
  const indices: ActivityIndices = {
    activities: state.activities,
    byTurn: new Map(),
    byChildSession: new Map(),
    byRootToolCallId: new Map(),
    syncedSize: state.activities.size,
  }
  for (const entry of state.activities.values()) addToIndices(indices, entry)
  activityIndexCache.set(state, indices)
  return indices
}

function getActivityIndices(state: PresentationState): ActivityIndices {
  const cached = activityIndexCache.get(state)
  if (
    cached &&
    cached.activities === state.activities &&
    cached.syncedSize === state.activities.size
  ) {
    return cached
  }
  return buildActivityIndices(state)
}

function indexActivity(state: PresentationState, entry: ActivityEntry): void {
  const cached = activityIndexCache.get(state)
  if (!cached || cached.activities !== state.activities) {
    buildActivityIndices(state)
    syncSummaryAdd(state, entry)
    return
  }
  addToIndices(cached, entry)
  cached.syncedSize = state.activities.size
  syncSummaryAdd(state, entry)
}

function unindexActivity(state: PresentationState, entry: ActivityEntry): void {
  syncSummaryRemove(state, entry)
  const cached = activityIndexCache.get(state)
  if (!cached || cached.activities !== state.activities) return
  removeBucket(cached.byTurn, turnKey(entry.sessionId, entry.turnId), entry)
  if (entry.childSessionId) removeBucket(cached.byChildSession, entry.childSessionId, entry)
  if (!entry.parentToolCallId) removeBucket(cached.byRootToolCallId, entry.toolCallId, entry)
  cached.syncedSize = state.activities.size
}

// ── Ringkasan turn inkremental ────────────────────────────────────────────
// `refreshTurnSummary` dulu memindai ulang seluruh aktivitas turn tiap event
// terminal tool → O(n²) saat turn panjang (5000 tool: ~215 ms). Cache ini
// menyimpan agregat per turn dan memperbaruinya saat aktivitas tambah/ubah/
// evict; `deriveTurnSummary` tetap murni untuk pemanggil langsung.
interface ActivitySummaryContribution {
  status: ActivityEntry["status"]
  denyReason?: string
  mutationMissingReceipt: boolean
  paths: string[]
  checkpointId?: string
  testPassed: number
  testFailed: number
  testSummary?: string
}

interface TurnSummaryAccumulator {
  entries: Map<ActivityEntry, ActivitySummaryContribution>
  toolsOk: number
  toolsFailed: number
  toolsDenied: number
  toolsCancelled: number
  toolsInterrupted: number
  denialReasons: Record<string, number>
  pathCounts: Map<string, number>
  passed: number
  failed: number
  testEntries: Map<ActivityEntry, string>
  checkpointEntries: Map<ActivityEntry, string>
  mutationMissing: number
}

interface SummaryCache {
  activities: Map<string, ActivityEntry>
  turns: Map<string, TurnSummaryAccumulator>
}

const summaryCache = new WeakMap<PresentationState, SummaryCache>()

function getSummaryCache(state: PresentationState): SummaryCache {
  const cached = summaryCache.get(state)
  if (cached && cached.activities === state.activities) return cached
  const next: SummaryCache = { activities: state.activities, turns: new Map() }
  summaryCache.set(state, next)
  return next
}

function contributionOf(activity: ActivityEntry): ActivitySummaryContribution {
  const receipt = activity.receipt
  const test = receipt?.test
  return {
    status: activity.status,
    denyReason:
      activity.status === "denied" ? normalizeRecapDenial(activity.denyReason) : undefined,
    mutationMissingReceipt: !receipt && MUTATION_TOOLS.has(activity.identity.qualified),
    paths: receipt?.paths ? [...new Set(receipt.paths.map(normalizedPath))] : [],
    checkpointId: receipt?.checkpointId,
    testPassed: test?.passed ?? 0,
    testFailed: test?.failed ?? 0,
    testSummary: test?.summary,
  }
}

function createSummaryAccumulator(): TurnSummaryAccumulator {
  return {
    entries: new Map(),
    toolsOk: 0,
    toolsFailed: 0,
    toolsDenied: 0,
    toolsCancelled: 0,
    toolsInterrupted: 0,
    denialReasons: {},
    pathCounts: new Map(),
    passed: 0,
    failed: 0,
    testEntries: new Map(),
    checkpointEntries: new Map(),
    mutationMissing: 0,
  }
}

function applySummaryContribution(
  agg: TurnSummaryAccumulator,
  entry: ActivityEntry,
  c: ActivitySummaryContribution,
  delta: 1 | -1,
): void {
  if (c.status === "completed") agg.toolsOk += delta
  else if (c.status === "failed") agg.toolsFailed += delta
  else if (c.status === "denied") agg.toolsDenied += delta
  else if (c.status === "cancelled") agg.toolsCancelled += delta
  else if (c.status === "interrupted") agg.toolsInterrupted += delta
  if (c.denyReason) {
    const next = (agg.denialReasons[c.denyReason] ?? 0) + delta
    if (next > 0) agg.denialReasons[c.denyReason] = next
    else delete agg.denialReasons[c.denyReason]
  }
  if (c.mutationMissingReceipt) agg.mutationMissing += delta
  for (const path of c.paths) {
    const next = (agg.pathCounts.get(path) ?? 0) + delta
    if (next > 0) agg.pathCounts.set(path, next)
    else agg.pathCounts.delete(path)
  }
  agg.passed += c.testPassed * delta
  agg.failed += c.testFailed * delta
  if (c.testSummary !== undefined) {
    if (delta > 0) agg.testEntries.set(entry, c.testSummary)
    else agg.testEntries.delete(entry)
  }
  if (c.checkpointId) {
    if (delta > 0) agg.checkpointEntries.set(entry, c.checkpointId)
    else agg.checkpointEntries.delete(entry)
  }
}

function syncSummaryAdd(state: PresentationState, entry: ActivityEntry): void {
  const cache = summaryCache.get(state)
  if (!cache || cache.activities !== state.activities) return
  const agg = cache.turns.get(turnKey(entry.sessionId, entry.turnId))
  if (!agg) return
  if (agg.entries.has(entry)) return
  const contribution = contributionOf(entry)
  agg.entries.set(entry, contribution)
  applySummaryContribution(agg, entry, contribution, 1)
}

function syncSummaryChange(state: PresentationState, entry: ActivityEntry): void {
  const cache = summaryCache.get(state)
  if (!cache || cache.activities !== state.activities) return
  const agg = cache.turns.get(turnKey(entry.sessionId, entry.turnId))
  if (!agg) return
  const previous = agg.entries.get(entry)
  if (previous) applySummaryContribution(agg, entry, previous, -1)
  const contribution = contributionOf(entry)
  agg.entries.set(entry, contribution)
  applySummaryContribution(agg, entry, contribution, 1)
}

function syncSummaryRemove(state: PresentationState, entry: ActivityEntry): void {
  const cache = summaryCache.get(state)
  if (!cache || cache.activities !== state.activities) return
  const agg = cache.turns.get(turnKey(entry.sessionId, entry.turnId))
  if (!agg) return
  const previous = agg.entries.get(entry)
  if (!previous) return
  applySummaryContribution(agg, entry, previous, -1)
  agg.entries.delete(entry)
}

function invalidateTurnSummary(state: PresentationState, sessionId: string, turnId: number): void {
  const cache = summaryCache.get(state)
  if (cache && cache.activities === state.activities) cache.turns.delete(turnKey(sessionId, turnId))
}

function dropTurnSummaryKey(state: PresentationState, key: string): void {
  const cache = summaryCache.get(state)
  if (cache && cache.activities === state.activities) cache.turns.delete(key)
}

function resetSummaryCache(state: PresentationState): void {
  summaryCache.delete(state)
}

function getTurnSummaryAccumulator(state: PresentationState, key: string): TurnSummaryAccumulator {
  const cache = getSummaryCache(state)
  const byTurn = getActivityIndices(state).byTurn.get(key)
  let agg = cache.turns.get(key)
  if (!agg || agg.entries.size !== (byTurn?.size ?? 0)) {
    agg = createSummaryAccumulator()
    if (byTurn) {
      for (const activity of byTurn) {
        const contribution = contributionOf(activity)
        agg.entries.set(activity, contribution)
        applySummaryContribution(agg, activity, contribution, 1)
      }
    }
    cache.turns.set(key, agg)
  }
  return agg
}

function summarizeAccumulator(
  state: PresentationState,
  sessionId: string,
  turnId: number,
  fallback?: TurnSummary,
): TurnSummary {
  const turn = state.turns.get(turnKey(sessionId, turnId))
  const agg = getTurnSummaryAccumulator(state, turnKey(sessionId, turnId))
  let checkpointId = turn?.checkpointId
  if (!checkpointId && agg.checkpointEntries.size > 0) {
    if (agg.checkpointEntries.size === 1) {
      checkpointId = agg.checkpointEntries.values().next().value
    } else {
      for (const c of agg.entries.values()) {
        if (c.checkpointId) checkpointId = c.checkpointId
      }
    }
  }
  let testSummaries: string[]
  if (agg.testEntries.size <= 1) {
    testSummaries = agg.testEntries.size === 1 ? [agg.testEntries.values().next().value!] : []
  } else {
    testSummaries = []
    for (const c of agg.entries.values()) {
      if (c.testSummary !== undefined) testSummaries.push(c.testSummary)
    }
  }
  const durationMs =
    turn?.tsEnd !== undefined ? Math.max(0, turn.tsEnd - turn.tsStart) : (fallback?.durationMs ?? 0)
  return {
    toolsOk: agg.toolsOk,
    toolsFailed: agg.toolsFailed,
    toolsDenied: agg.toolsDenied,
    toolsCancelled: agg.toolsCancelled,
    toolsInterrupted: agg.toolsInterrupted,
    filesChanged: agg.pathCounts.size,
    ...(Object.keys(agg.denialReasons).length > 0
      ? { denialReasons: { ...agg.denialReasons } }
      : {}),
    ...(checkpointId ? { checkpointId } : {}),
    ...(testSummaries.length > 0
      ? {
          testSummary: {
            passed: agg.passed,
            failed: agg.failed,
            summary: testSummaries.join("; "),
          },
        }
      : {}),
    evidenceComplete: (turn?.evidenceComplete ?? true) && agg.mutationMissing === 0,
    durationMs,
  }
}

function addOrder(
  state: PresentationState,
  kind: PresentationState["order"][number]["kind"],
  id: string,
  seq: number,
): void {
  const keys = orderKeys(state)
  const key = orderKey(kind, id)
  if (keys.has(key)) return
  keys.add(key)
  state.order.push({ kind, id, seq })
}

function removeOrder(
  state: PresentationState,
  kind: PresentationState["order"][number]["kind"],
  id: string,
): void {
  const keys = orderKeys(state)
  keys.delete(orderKey(kind, id))
  // Scan dari depan: entri yang dievict adalah yang paling tua, jadi biasanya
  // ketemu di awal. Satu key hanya punya satu entri order.
  for (let i = 0; i < state.order.length; i++) {
    if (state.order[i]!.kind === kind && state.order[i]!.id === id) {
      state.order.splice(i, 1)
      return
    }
  }
}

function ensureTurn(
  state: PresentationState,
  sessionId: string,
  turnId: number,
  seq: number,
  ts: number,
  promptRef?: string,
): TurnEntry {
  const key = turnKey(sessionId, turnId)
  const existing = state.turns.get(key)
  if (existing) {
    if (promptRef && !existing.promptRef) existing.promptRef = promptRef
    return existing
  }
  const entry: TurnEntry = {
    kind: "turn",
    seq,
    turnId,
    sessionId,
    ...(promptRef ? { promptRef } : {}),
    status: "running",
    tsStart: ts,
    evidenceComplete: true,
  }
  state.turns.set(key, entry)
  addOrder(state, "turn", key, seq)
  return entry
}

function approvalMapKey(state: PresentationState, sessionId: string, approvalId: string): string {
  return sessionId === state.sessionId ? approvalId : approvalKey(sessionId, approvalId)
}

function evidenceActivity(
  state: PresentationState,
  event: Extract<
    DomainEvent,
    {
      type:
        | "file.changed"
        | "test.completed"
        | "tool.completed"
        | "tool.failed"
        | "tool.denied"
        | "tool.cancelled"
        | "verification.observed"
    }
  > & { parentLink?: ChildSessionLink },
  diag: ReducerDiagnostics,
): { entry: ActivityEntry; created: boolean } {
  const key = activityKey(event.sessionId, event.toolCallId)
  const existing = state.activities.get(key)
  if (existing) return { entry: existing, created: false }
  if (event.type.startsWith("tool.")) diag.orphanTool++
  diag.orphanEvidence++
  ensureTurn(state, event.sessionId, event.turnId, event.eventSeq, event.ts)
  const entry: ActivityEntry = {
    kind: "tool",
    seq: event.eventSeq,
    turnId: event.turnId,
    stepId: 0,
    toolCallId: event.toolCallId,
    sessionId: event.sessionId,
    identity: { origin: "builtin", name: event.toolCallId, qualified: event.toolCallId },
    ...(event.parentLink ? { parentToolCallId: event.parentLink.parentToolCallId } : {}),
    status: "completed",
    tsStart: event.ts,
    tsEnd: event.ts,
    durationMs: 0,
    incomplete: true,
  }
  state.activities.set(key, entry)
  indexActivity(state, entry)
  addOrder(state, "tool", key, event.eventSeq)
  return { entry, created: true }
}

export function deriveSupersedes(
  state: PresentationState,
  probe: {
    sessionId: string
    turnId: number
    qualified: string
    target?: string
    intent?: string
    startSeq: number
    excludeId?: string
  },
): string | undefined {
  let best: { id: string; endSeq: number } | undefined
  const turnActivities = getActivityIndices(state).byTurn.get(
    turnKey(probe.sessionId, probe.turnId),
  )
  if (!turnActivities) return undefined
  for (const a of turnActivities) {
    if (a.toolCallId === probe.excludeId) continue
    if (a.identity.qualified !== probe.qualified) continue
    if ((a.target ?? undefined) !== (probe.target ?? undefined)) continue
    // Delegasi berbeda pada putaran lanjutan sama-sama bertarget undefined:
    // hanya anggap retry jika niat/tugasnya eksplisit sama.
    if (
      probe.qualified === "delegate_task" &&
      (!probe.intent || (a.intent ?? undefined) !== probe.intent)
    )
      continue
    if (a.status !== "failed" && a.status !== "denied") continue
    if (a.endSeq === undefined || a.endSeq >= probe.startSeq) continue
    if (!best || a.endSeq > best.endSeq) best = { id: a.toolCallId, endSeq: a.endSeq }
  }
  return best?.id
}

function normalizedPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\/+/, "")
}

/** [Audit 2026-12-02 / R9] Label alasan denial yang aman untuk recap (tanpa path). */
function normalizeRecapDenial(reason?: string): string {
  if (!reason) return "other"
  const r = reason.trim().toLowerCase()
  if (r.includes("allowlist")) return "allowlist"
  if (r.includes("jail") || r.includes("outside workspace")) return "jail"
  if (r.includes("sensitive")) return "sensitive"
  if (r.includes("invalid")) return "invalid-arguments"
  if (r.includes("bash") || r.includes("guard")) return "bash-guard"
  return "other"
}

export function deriveTurnSummary(
  state: PresentationState,
  sessionId: string,
  turnId: number,
  fallback?: TurnSummary,
): TurnSummary {
  const turn = state.turns.get(turnKey(sessionId, turnId))
  const activities = getActivityIndices(state).byTurn.get(turnKey(sessionId, turnId)) ?? []
  let toolsOk = 0
  let toolsFailed = 0
  let toolsDenied = 0
  let toolsCancelled = 0
  let toolsInterrupted = 0
  const denialReasons: Record<string, number> = {}
  const paths = new Set<string>()
  let passed = 0
  let failed = 0
  const testSummaries: string[] = []
  let checkpointId: string | undefined
  let evidenceComplete = turn?.evidenceComplete ?? true
  for (const activity of activities) {
    if (activity.status === "completed") toolsOk++
    else if (activity.status === "failed") toolsFailed++
    else if (activity.status === "denied") {
      toolsDenied++
      const reason = normalizeRecapDenial(activity.denyReason)
      denialReasons[reason] = (denialReasons[reason] ?? 0) + 1
    } else if (activity.status === "cancelled") toolsCancelled++
    else if (activity.status === "interrupted") toolsInterrupted++
    const receipt = activity.receipt
    if (!receipt) {
      if (MUTATION_TOOLS.has(activity.identity.qualified)) evidenceComplete = false
      continue
    }
    for (const path of receipt.paths ?? []) paths.add(normalizedPath(path))
    if (receipt.checkpointId) checkpointId = receipt.checkpointId
    if (receipt.test) {
      passed += receipt.test.passed
      failed += receipt.test.failed
      if (receipt.test.summary) testSummaries.push(receipt.test.summary)
    }
  }
  if (turn?.checkpointId) checkpointId = turn.checkpointId
  const durationMs =
    turn?.tsEnd !== undefined ? Math.max(0, turn.tsEnd - turn.tsStart) : (fallback?.durationMs ?? 0)
  return {
    toolsOk,
    toolsFailed,
    toolsDenied,
    toolsCancelled,
    toolsInterrupted,
    filesChanged: paths.size,
    ...(Object.keys(denialReasons).length > 0 ? { denialReasons } : {}),
    ...(checkpointId ? { checkpointId } : {}),
    ...(testSummaries.length > 0
      ? { testSummary: { passed, failed, summary: testSummaries.join("; ") } }
      : {}),
    evidenceComplete,
    durationMs,
  }
}

export function refreshTurnSummary(
  state: PresentationState,
  sessionId: string,
  turnId: number,
  fallback?: TurnSummary,
): void {
  const turn = state.turns.get(turnKey(sessionId, turnId))
  if (turn) turn.summary = summarizeAccumulator(state, sessionId, turnId, fallback)
}

function forceCloseTurn(
  state: PresentationState,
  sessionId: string,
  turnId: number,
  seq: number,
  tsEnd: number,
): void {
  for (const ap of state.approvals.values()) {
    if (ap.sessionId !== sessionId || ap.turnId !== turnId || ap.state !== "requested") continue
    ap.state = "settled"
    ap.outcome = { decision: "cancelled", by: "system", reason: "parent-ended" }
    ap.seq = seq
  }
  for (const a of getActivityIndices(state).byTurn.get(turnKey(sessionId, turnId)) ?? []) {
    if (a.status !== "running") continue
    a.status = "cancelled"
    a.endSeq = seq
    a.tsEnd = a.tsEnd ?? tsEnd
    a.durationMs = a.durationMs ?? Math.max(0, a.tsEnd - a.tsStart)
    a.error = undefined
    a.summary = a.summary ?? "cancelled (parent-ended)"
  }
  // Perubahan massal saat turn ditutup: rebuild ringkasan sekali dari byTurn.
  invalidateTurnSummary(state, sessionId, turnId)
}

// F-09 (audit performa 2026-11-22) — sengaja TIDAK diganti ring buffer /
// front-pointer. Alasannya, jujur: array yang dievict (conversation/reasoning/
// system/diagnostics) adalah array biasa yang dikonsumsi LANGSUNG oleh
// proyeksi UI, `cloneState` dan replay — memperkenalkan offset tersembunyi
// menuntut perubahan semua konsumen itu (di luar batas file ini) dan berisiko
// mengubah urutan tampilan. Biaya aktualnya juga kecil: `trimState` jalan
// setelah SETIAP event, jadi `excess` hampir selalu 1; dengan `removable`
// default `() => true`, `findIndex` langsung balik 0 (O(1)) dan satu
// `splice(0,1)` biayanya O(cap) — sama dengan `copyWithin` sekali jalan.
// Ring buffer baru menguntungkan bila cap dinaikkan jauh; saat itu evaluasi
// ulang memakai guard invarian di test/presentation-reducer.test.ts.
function trimState(state: PresentationState): void {
  const trimArray = <T extends { seq: number }>(
    values: T[],
    kind: PresentationState["order"][number]["kind"],
    id: (value: T) => string,
    removable: (value: T) => boolean = () => true,
  ): void => {
    while (values.length > MAX_STATE_ENTRIES) {
      const index = values.findIndex(removable)
      if (index < 0) return
      const [removed] = values.splice(index, 1)
      if (!removed) return
      const key = id(removed)
      state.evicted.push({ kind, id: key, seq: removed.seq, reason: "bounded" })
      removeOrder(state, kind, key)
    }
  }
  trimArray(state.conversation, "message", (v) => v.id)
  trimArray(state.reasoning, "reasoning", (v) => v.id)
  trimArray(state.system, "system", (v) => v.id)
  trimArray(state.diagnostics, "diagnostic", (v) => v.id)
  const trimMap = <T extends { seq: number }>(
    values: Map<string, T>,
    kind: PresentationState["order"][number]["kind"],
    removable: (value: T) => boolean,
  ): void => {
    while (values.size > MAX_STATE_ENTRIES) {
      // P2.2: iterasi langsung, bukan `[...entries()].find()` — versi lama
      // mengalokasikan array berisi ribuan entri untuk SETIAP eviction.
      let removedKey: string | undefined
      let removedValue: T | undefined
      for (const [key, value] of values) {
        if (removable(value)) {
          removedKey = key
          removedValue = value
          break
        }
      }
      if (removedKey === undefined || removedValue === undefined) return
      values.delete(removedKey)
      if (kind === "tool") unindexActivity(state, removedValue as unknown as ActivityEntry)
      if (kind === "turn") dropTurnSummaryKey(state, removedKey)
      state.evicted.push({ kind, id: removedKey, seq: removedValue.seq, reason: "bounded" })
      removeOrder(state, kind, removedKey)
    }
  }
  trimMap(state.turns, "turn", (v) => isTurnTerminal(v.status))
  trimMap(state.activities, "tool", (v) => isToolTerminal(v.status))
  trimMap(state.approvals, "approval", (v) => v.state === "settled")
  trimMap(state.plans, "plan", () => true)
  trimMap(state.findings, "finding", () => true)
  trimMap(state.results, "result", () => true)
  if (state.evicted.length > MAX_STATE_ENTRIES)
    state.evicted.splice(0, state.evicted.length - MAX_STATE_ENTRIES)
  if (state.order.length > MAX_STATE_ENTRIES * 2) {
    const removed = state.order.splice(0, state.order.length - MAX_STATE_ENTRIES * 2)
    const keys = orderKeys(state)
    for (const entry of removed) keys.delete(orderKey(entry.kind, entry.id))
  }
}

export function reduce(
  state: PresentationState,
  event: DomainEvent,
  diag: ReducerDiagnostics = createReducerDiagnostics(),
): PresentationState {
  diag.eventsIn++
  const seq = event.eventSeq
  if (DURABILITY[event.type]?.durable && seq > state.seq) state.seq = seq

  try {
    switch (event.type) {
      case "user.message": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts, event.promptRef)
        const id = conversationKey(event.sessionId, event.turnId, "user")
        const entry: ConversationEntry = {
          kind: "message",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          role: "user",
          text: event.text,
          truncated: false,
          promptRef: event.promptRef,
        }
        const index = state.conversation.findIndex((m) => m.id === id)
        if (index >= 0) state.conversation[index] = entry
        else {
          state.conversation.push(entry)
          addOrder(state, "message", id, seq)
        }
        return state
      }
      case "turn.started":
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts, event.promptRef)
        return state
      case "tool.started": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const key = activityKey(event.sessionId, event.toolCallId)
        const existing = state.activities.get(key)
        if (existing) {
          if (isToolTerminal(existing.status)) diag.duplicateTerminal++
          else diag.lateEvent++
          return state
        }
        const target = event.argsSummary.target
        const entry: ActivityEntry = {
          kind: "tool",
          seq,
          turnId: event.turnId,
          stepId: event.stepId,
          toolCallId: event.toolCallId,
          sessionId: event.sessionId,
          ...(event.parentLink ? { parentToolCallId: event.parentLink.parentToolCallId } : {}),
          ...(event.parentLink?.childSessionId
            ? { childSessionId: event.parentLink.childSessionId }
            : {}),
          ...(event.parentLink?.runId ? { runId: event.parentLink.runId } : {}),
          // Nama sub-agent ikut Activity supaya runMarker() di UI menampilkan
          // `explore-1` alih-alih kode `run_<8>` (placeholder manusiawi).
          ...(event.parentLink?.label ? { label: event.parentLink.label } : {}),
          ...(event.argsSummary.intent ? { intent: event.argsSummary.intent } : {}),
          identity: event.identity,
          ...(target ? { target } : {}),
          status: "running",
          tsStart: event.ts,
          summary: labelTool(event.identity, event.argsSummary).summary,
        }
        const supersedes = deriveSupersedes(state, {
          sessionId: event.sessionId,
          turnId: event.turnId,
          qualified: event.identity.qualified,
          target,
          ...(entry.intent ? { intent: entry.intent } : {}),
          startSeq: seq,
          excludeId: event.toolCallId,
        })
        if (supersedes) entry.supersedes = supersedes
        state.activities.set(key, entry)
        indexActivity(state, entry)
        addOrder(state, "tool", key, seq)
        return state
      }
      case "tool.progress": {
        const a = state.activities.get(activityKey(event.sessionId, event.toolCallId))
        if (!a) {
          diag.orphanTool++
          return state
        }
        if (isToolTerminal(a.status)) diag.lateEvent++
        else a.progress = event.message
        return state
      }
      case "step.started": {
        // Progres langkah murni observasi DURABLE: cukup pastikan turn ada
        // (seq sudah dinaikkan di atas lewat DURABILITY). Sengaja TIDAK
        // membuat entry/baris ledger — baris progres hidup di slot composer UI.
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        return state
      }
      case "tool.completed":
      case "tool.failed":
      case "tool.denied":
      case "tool.cancelled": {
        const { entry: a, created } = evidenceActivity(state, event, diag)
        // Entry yatim baru dimulai dengan placeholder `completed`; jangan
        // salah anggap duplikat terminal — event terminal pertamanya justru
        // yang menentukan status sebenarnya (mis. tool.denied pre-execution).
        if (!created && isToolTerminal(a.status)) {
          diag.duplicateTerminal++
          return state
        }
        a.endSeq = seq
        a.tsEnd = event.ts
        if (event.type === "tool.completed") {
          a.status = "completed"
          a.durationMs = event.durationMs
          a.summary = event.summary
          if (event.outcome) a.outcome = event.outcome
          if (event.outcomeCode) a.outcomeCode = event.outcomeCode
          a.expandRef = { ...event.expandRef }
          if (event.receipt)
            a.receipt = { ...event.receipt, sessionId: event.sessionId, turnId: event.turnId }
        } else if (event.type === "tool.failed") {
          a.status = "failed"
          a.durationMs = event.durationMs
          if (event.outcome) a.outcome = event.outcome
          if (event.outcomeCode) a.outcomeCode = event.outcomeCode
          a.error = {
            cause: event.cause,
            message: event.message,
            ...(event.hint ? { hint: event.hint } : {}),
          }
          a.expandRef = { ...event.expandRef }
        } else if (event.type === "tool.denied") {
          a.status = "denied"
          a.denyReason = event.reason
          a.summary = a.summary ?? `denied: ${event.reason}`
        } else {
          a.status = "cancelled"
          a.outcome = event.outcome ?? "cancelled"
          a.summary = a.summary ?? `cancelled (${event.reason})`
        }
        syncSummaryChange(state, a)
        refreshTurnSummary(state, event.sessionId, event.turnId)
        return state
      }
      case "verification.observed": {
        // Observasi saja: tempelkan verdict ke activity (last-wins agar
        // verifikasi susulan memperbarui tampilan), tanpa mengubah status,
        // summary, atau turn. Ketiadaan entry ini = UNKNOWN (diturunkan di
        // proyeksi, bukan di sini).
        const { entry: a } = evidenceActivity(state, event, diag)
        a.verification = {
          invocationId: event.invocationId,
          verdict: event.verdict,
          method: event.method,
          observedAt: event.observedAt,
        }
        return state
      }
      case "activity.label": {
        // Judul diri sub-agent menimpa LABEL activity yang sudah ada — bukan
        // observasi baru, jadi tak boleh membuat activity (menjaga LIVE ledger
        // tetap berisi baris nyata, bukan phantom).
        // Lookup persis dulu (kontrak event), lalu fallback ke activity tool anak
        // yang menaut ke delegate yang sama: judul biasanya tiba setelah
        // tool.started anak ter-forward, sehingga kuncinya bukan toolCallId induk.
        const a = state.activities.get(activityKey(event.sessionId, event.toolCallId))
        if (a) {
          if (a.label !== event.label) a.label = event.label
          return state
        }
        const indices = getActivityIndices(state)
        let updated = false
        for (const entry of indices.byChildSession.get(event.sessionId) ?? []) {
          if (entry.parentToolCallId === event.toolCallId && entry.label !== event.label) {
            entry.label = event.label
            updated = true
          }
        }
        for (const entry of indices.byRootToolCallId.get(event.toolCallId) ?? []) {
          if (entry.label !== event.label) {
            entry.label = event.label
            updated = true
          }
        }
        if (!updated) diag.lateEvent++
        return state
      }
      case "approval.requested": {
        const key = approvalMapKey(state, event.sessionId, event.approvalId)
        const existing = state.approvals.get(key)
        if (existing) {
          if (existing.state === "settled") diag.duplicateTerminal++
          else diag.lateEvent++
          return state
        }
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const entry: ApprovalEntry = {
          kind: "approval",
          seq,
          turnId: event.turnId,
          sessionId: event.sessionId,
          approvalId: event.approvalId,
          toolCallId: event.toolCallId ?? "",
          identity: event.identity,
          state: "requested",
          // F-APPROVAL-1: tier risiko + pratinjau diff diteruskan utuh ke model
          // (bukan ditelan) agar proyeksi/machine punya bukti yang sama dengan
          // yang user lihat di kartu approval.
          ...(event.riskTier ? { riskTier: event.riskTier } : {}),
          ...(event.diffPreview ? { diffPreview: event.diffPreview } : {}),
        }
        state.approvals.set(key, entry)
        addOrder(state, "approval", key, seq)
        if (event.toolCallId) {
          const activity = state.activities.get(activityKey(event.sessionId, event.toolCallId))
          if (activity && !activity.approvalId) activity.approvalId = event.approvalId
        }
        return state
      }
      case "approval.settled": {
        const key = approvalMapKey(state, event.sessionId, event.approvalId)
        let approval = state.approvals.get(key)
        if (!approval) {
          diag.orphanApproval++
          approval = {
            kind: "approval",
            seq,
            turnId: event.turnId,
            sessionId: event.sessionId,
            approvalId: event.approvalId,
            toolCallId: event.toolCallId ?? "",
            identity: { origin: "builtin", name: event.approvalId, qualified: event.approvalId },
            state: "settled",
            outcome: event.outcome,
          }
          state.approvals.set(key, approval)
          addOrder(state, "approval", key, seq)
          return state
        }
        if (approval.state === "settled") {
          diag.duplicateTerminal++
          return state
        }
        approval.state = "settled"
        approval.outcome = event.outcome
        approval.seq = seq
        return state
      }
      case "file.changed": {
        const { entry: activity } = evidenceActivity(state, event, diag)
        const previous = activity.receipt
        const paths = [...new Set(event.paths.map(normalizedPath))].sort()
        if (
          previous &&
          previous.journalSeq === event.journalSeq &&
          JSON.stringify(previous.paths ?? []) === JSON.stringify(paths)
        )
          return state
        activity.receipt = {
          toolCallId: event.toolCallId,
          sessionId: event.sessionId,
          turnId: event.turnId,
          ...(event.journalSeq !== undefined ? { journalSeq: event.journalSeq } : {}),
          ...(event.checkpointId !== undefined ? { checkpointId: event.checkpointId } : {}),
          paths,
          ...(previous?.stats ? { stats: { ...previous.stats } } : {}),
          ...(previous?.test ? { test: { ...previous.test } } : {}),
          ...(previous?.cmd ? { cmd: { ...previous.cmd } } : {}),
        }
        syncSummaryChange(state, activity)
        const turn = ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        if (event.checkpointId) turn.checkpointId = event.checkpointId
        refreshTurnSummary(state, event.sessionId, event.turnId)
        return state
      }
      case "test.completed": {
        const { entry: activity } = evidenceActivity(state, event, diag)
        const receipt = activity.receipt ?? {
          toolCallId: event.toolCallId,
          sessionId: event.sessionId,
          turnId: event.turnId,
        }
        receipt.test = { passed: event.passed, failed: event.failed, summary: event.summary }
        activity.receipt = receipt
        syncSummaryChange(state, activity)
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        refreshTurnSummary(state, event.sessionId, event.turnId)
        return state
      }
      case "model.completed": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const baseId = conversationKey(event.sessionId, event.turnId, "assistant")
        const isStepNarrative =
          typeof event.stepId === "number" &&
          Number.isSafeInteger(event.stepId) &&
          event.stepId >= 0
        const id = isStepNarrative ? `${baseId}:step:${event.stepId}` : baseId
        const entry: ConversationEntry = {
          kind: "message",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          role: "assistant",
          text: event.text,
          truncated: event.truncated,
          ...(event.expandRef ? { expandRef: { ...event.expandRef } } : {}),
        }
        const index = state.conversation.findIndex((m) => m.id === id)
        if (index >= 0) state.conversation[index] = entry
        else {
          state.conversation.push(entry)
          addOrder(state, "message", id, seq)
        }
        if (!isStepNarrative) {
          const resultId = `${event.sessionId}:${event.turnId}:result`
          const result: ResultEntry = {
            kind: "result",
            resultId,
            seq,
            sessionId: event.sessionId,
            turnId: event.turnId,
            status: "completed",
            summary: event.text,
            ...(event.expandRef ? { expandRef: { ...event.expandRef } } : {}),
          }
          state.results.set(resultId, result)
          addOrder(state, "result", resultId, seq)
        }
        return state
      }
      case "reasoning.completed": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const id = `${event.sessionId}:${event.turnId}:reasoning:${seq}`
        const entry: ReasoningEntry = {
          kind: "reasoning",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          truncated: event.truncated,
          expandRef: { ...event.expandRef, kind: "reasoning" },
        }
        const index = state.reasoning.findIndex((r) => r.id === id)
        if (index >= 0) state.reasoning[index] = entry
        else {
          state.reasoning.push(entry)
          addOrder(state, "reasoning", id, seq)
        }
        return state
      }
      case "context.compacted": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const id = `${event.sessionId}:${event.turnId}:system:${seq}`
        const entry: SystemEntry = {
          kind: "system",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          systemKind: "context_compacted",
          text: event.reason,
          reason: event.reason,
          severity: "info",
        }
        state.system.push(entry)
        addOrder(state, "system", id, seq)
        return state
      }
      case "plan.updated": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const entry: PlanEntry = {
          kind: "plan",
          planId: event.planId,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          status: event.status,
          steps: event.steps.map((step) => ({ ...step })),
          ...(event.expandRef ? { expandRef: { ...event.expandRef } } : {}),
        }
        state.plans.set(event.planId, entry)
        addOrder(state, "plan", event.planId, seq)
        return state
      }
      case "finding.detected": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const entry: FindingEntry = {
          kind: "finding",
          findingId: event.findingId,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          category: event.category,
          severity: event.severity,
          summary: event.summary,
          evidence: [...(event.evidence ?? [])],
        }
        state.findings.set(event.findingId, entry)
        addOrder(state, "finding", event.findingId, seq)
        return state
      }
      case "result.produced": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const entry: ResultEntry = {
          kind: "result",
          resultId: event.resultId,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          status: event.status,
          summary: event.summary,
          ...(event.action ? { action: event.action } : {}),
          ...(event.expandRef ? { expandRef: { ...event.expandRef } } : {}),
        }
        state.results.set(event.resultId, entry)
        addOrder(state, "result", event.resultId, seq)
        return state
      }
      case "diagnostic.raised": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const id = `${event.sessionId}:${event.turnId}:diagnostic:${seq}`
        const entry: DiagnosticEntry = {
          kind: "diagnostic",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          category: event.category,
          severity: event.severity,
          message: event.message,
          ...(event.attemptId !== undefined ? { attemptId: event.attemptId } : {}),
          ...(event.cause ? { cause: event.cause } : {}),
          ...(event.action ? { action: event.action } : {}),
        }
        state.diagnostics.push(entry)
        addOrder(state, "diagnostic", id, seq)
        return state
      }
      case "checkpoint.created": {
        const turn = ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        turn.checkpointId = event.checkpointId
        const id = `${event.sessionId}:${event.turnId}:checkpoint:${seq}`
        const entry: SystemEntry = {
          kind: "system",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          systemKind: "checkpoint",
          text: event.checkpointId,
          reason: event.paths?.join(", "),
          severity: "info",
        }
        state.system.push(entry)
        addOrder(state, "system", id, seq)
        refreshTurnSummary(state, event.sessionId, event.turnId)
        return state
      }
      case "turn.continued": {
        const turn = ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        if (isTurnTerminal(turn.status)) {
          diag.duplicateTurn++
          return state
        }
        turn.tsEnd = event.ts
        turn.status = "continued"
        forceCloseTurn(state, event.sessionId, event.turnId, seq, event.ts)
        refreshTurnSummary(state, event.sessionId, event.turnId)
        const id = `${event.sessionId}:${event.turnId}:system:${seq}`
        const entry: SystemEntry = {
          kind: "system",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          systemKind: "notice",
          text: `segment ${event.segmentIndex} continued (${event.stepsUsed}/${event.stepLimit} steps)`,
          reason: "continuation",
          severity: "info",
        }
        state.system.push(entry)
        addOrder(state, "system", id, seq)
        return state
      }
      case "turn.completed":
      case "turn.failed":
      case "turn.cancelled": {
        const turn = ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        if (isTurnTerminal(turn.status)) {
          diag.duplicateTurn++
          return state
        }
        turn.tsEnd = event.ts
        if (event.type === "turn.completed") turn.status = "completed"
        else if (event.type === "turn.failed") {
          turn.status = "failed"
          turn.error = event.error.message
        } else {
          turn.status = "cancelled"
          turn.error = event.reason
        }
        forceCloseTurn(state, event.sessionId, event.turnId, seq, event.ts)
        refreshTurnSummary(
          state,
          event.sessionId,
          event.turnId,
          event.type === "turn.completed" ? event.summary : undefined,
        )
        return state
      }
      case "model.delta":
      case "reasoning.delta":
        return state
      // F-CTX-1: meter jendela konteks live — NON-durable, murni untuk footer /
      // machine. Tidak menyentuh state (tidak boleh di-replay jadi histori).
      case "context.window":
        return state
      // F-CTRL-1/F-CTRL-2: keputusan consequence terstruktur (ACE). Masuk
      // diagnostics sebagai kategori "ACE" agar terlihat terstruktur, bukan
      // stderr yang hilang.
      case "consequence.decided": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const id = `${event.sessionId}:${event.turnId}:ace:${seq}`
        const entry: DiagnosticEntry = {
          kind: "diagnostic",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          category: "ACE",
          severity: event.verdict === "FAIL" || event.verdict === "BLOCKED" ? "error" : "warning",
          message: event.rationale,
          verdict: event.verdict,
          cause: event.failureClass,
          action: event.nextAction,
          ...(event.newEvidenceSinceLastAttempt !== undefined
            ? { newEvidenceSinceLastAttempt: event.newEvidenceSinceLastAttempt }
            : {}),
        }
        state.diagnostics.push(entry)
        addOrder(state, "diagnostic", id, seq)
        return state
      }
      // F-CTX-2: pemotongan mi-stream yang durable — masuk transkrip.
      case "context.cutoff": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const id = `${event.sessionId}:${event.turnId}:cutoff:${seq}`
        const entry: DiagnosticEntry = {
          kind: "diagnostic",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          category: "CONTEXT_CUTOFF",
          severity: "warning",
          message: event.reason,
        }
        state.diagnostics.push(entry)
        addOrder(state, "diagnostic", id, seq)
        return state
      }
      // F-TASK-1: transisi status task kanonik + DAG (notice system).
      case "task.status": {
        ensureTurn(state, event.sessionId, event.turnId, seq, event.ts)
        const id = `${event.sessionId}:${event.turnId}:task:${event.taskId}:${seq}`
        const deps = event.dependsOn?.length ? `dependsOn=[${event.dependsOn.join(",")}]` : ""
        const entry: SystemEntry = {
          kind: "system",
          id,
          seq,
          sessionId: event.sessionId,
          turnId: event.turnId,
          systemKind: "notice",
          text: `${event.taskId} ${event.status.toLowerCase()}`,
          reason: deps || undefined,
          severity: "info",
          taskId: event.taskId,
          taskStatus: event.status,
          ...(event.parentId ? { parentId: event.parentId } : {}),
          ...(event.dependsOn?.length ? { dependsOn: [...event.dependsOn] } : {}),
          ...(event.revision !== undefined ? { revision: event.revision } : {}),
        }
        state.system.push(entry)
        addOrder(state, "system", id, seq)
        return state
      }
      default: {
        diag.unknownEvent++
        return state
      }
    }
  } finally {
    trimState(state)
  }
}

export function rebuildFromDurable(
  durable: readonly DomainEvent[],
  diag: ReducerDiagnostics = createReducerDiagnostics(),
  fallbackSessionId = "",
): { state: PresentationState; sessionId: string } {
  const ordered = durable
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => DURABILITY[event.type]?.durable)
    .sort(
      (a, b) => a.event.eventSeq - b.event.eventSeq || a.event.ts - b.event.ts || a.index - b.index,
    )
  const first = ordered[0]?.event
  const sessionId = first?.sessionId ?? fallbackSessionId
  const state = createInitialState(sessionId)
  for (const { event } of ordered) reduce(state, event, diag)
  const lastTs = ordered.reduce((max, { event }) => Math.max(max, event.ts), 0)
  const endSeq = state.seq + 1
  for (const activity of state.activities.values()) {
    if (activity.status !== "running") continue
    activity.status = "interrupted"
    activity.endSeq = endSeq
    activity.tsEnd = lastTs || activity.tsStart
    activity.durationMs = Math.max(0, activity.tsEnd - activity.tsStart)
    activity.summary = activity.summary ?? "interrupted — verify before retry"
  }
  resetSummaryCache(state)
  for (const approval of state.approvals.values()) {
    if (approval.state !== "requested") continue
    approval.state = "settled"
    approval.outcome = { decision: "cancelled", by: "system", reason: "parent-ended" }
    approval.seq = endSeq
  }
  for (const turn of state.turns.values()) {
    if (turn.status !== "running") continue
    turn.status = "interrupted"
    turn.tsEnd = lastTs || turn.tsStart
    turn.error = turn.error ?? "process ended before turn settle"
  }
  for (const turn of state.turns.values()) refreshTurnSummary(state, turn.sessionId, turn.turnId)
  return { state, sessionId }
}

export { cloneState, createInitialState } from "./model.ts"
export type {
  ActivityEntry,
  ApprovalEntry,
  DiagnosticEntry,
  FindingEntry,
  PlanEntry,
  PresentationState,
  ReasoningEntry,
  ResultEntry,
  SystemEntry,
  TurnEntry,
}
