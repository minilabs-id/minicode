import { randomUUID } from "node:crypto"

export interface WorkspaceGrantSelection {
  selectionId: string
  sid: string
  path: string
  expiresAt: number
}

/** One-use, short-lived native folder-picker selection bound to one session. */
export class WorkspaceGrantSelections {
  readonly #pending = new Map<string, WorkspaceGrantSelection>()
  readonly #ttlMs: number
  readonly #maxPending: number

  constructor(opts: { ttlMs?: number; maxPending?: number } = {}) {
    this.#ttlMs = Math.max(1_000, opts.ttlMs ?? 60_000)
    this.#maxPending = Math.max(1, opts.maxPending ?? 64)
  }

  issue(sid: string, path: string, now = Date.now()): WorkspaceGrantSelection {
    this.#prune(now)
    while (this.#pending.size >= this.#maxPending) {
      const oldest = this.#pending.keys().next().value
      if (!oldest) break
      this.#pending.delete(oldest)
    }
    const selection: WorkspaceGrantSelection = {
      selectionId: randomUUID(),
      sid,
      path,
      expiresAt: now + this.#ttlMs,
    }
    this.#pending.set(selection.selectionId, selection)
    return { ...selection }
  }

  consume(sid: string, selectionId: string, now = Date.now()): WorkspaceGrantSelection | null {
    const selection = this.#pending.get(selectionId)
    if (!selection || selection.sid !== sid) return null
    this.#pending.delete(selectionId)
    if (selection.expiresAt <= now) return null
    return { ...selection }
  }

  #prune(now: number): void {
    for (const [id, selection] of this.#pending) {
      if (selection.expiresAt <= now) this.#pending.delete(id)
    }
  }
}
