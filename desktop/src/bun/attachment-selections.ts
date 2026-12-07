import { randomUUID } from "node:crypto"
import type { DesktopAttachmentSelectionDto } from "../shared/attachments.ts"

export interface AttachmentSelection extends DesktopAttachmentSelectionDto {
  path: string
  temporary: boolean
  stagedPath?: string
  stagedRoot?: string
  expiresAt: number
}

/** Tiket lampiran host-owned: renderer hanya memegang ID dan metadata tampilan. */
export class AttachmentSelections {
  readonly #pending = new Map<string, AttachmentSelection>()
  readonly #ttlMs: number
  readonly #maxPending: number

  constructor(opts: { ttlMs?: number; maxPending?: number } = {}) {
    this.#ttlMs = Math.max(1_000, opts.ttlMs ?? 60 * 60 * 1000)
    this.#maxPending = Math.max(1, opts.maxPending ?? 128)
  }

  issue(
    params: Omit<AttachmentSelection, "selectionId" | "expiresAt">,
    now = Date.now(),
  ): AttachmentSelection | null {
    this.prune(now)
    if (this.#pending.size >= this.#maxPending) return null
    const selection: AttachmentSelection = {
      ...params,
      selectionId: randomUUID(),
      expiresAt: now + this.#ttlMs,
    }
    this.#pending.set(selection.selectionId, selection)
    return { ...selection }
  }

  resolveMany(sid: string, selectionIds: readonly string[], now = Date.now()): AttachmentSelection[] | null {
    this.prune(now)
    if (new Set(selectionIds).size !== selectionIds.length) return null
    // Jangan konsumsi saat validasi; submit yang ditolak perlu memakai tiket yang sama saat retry.
    const resolved: AttachmentSelection[] = []
    for (const id of selectionIds) {
      const selection = this.#pending.get(id)
      if (!selection || selection.sid !== sid || selection.expiresAt <= now) return null
      resolved.push({ ...selection })
    }
    return resolved
  }

  updateStagedPath(selectionId: string, stagedPath: string, stagedRoot: string): void {
    const selection = this.#pending.get(selectionId)
    if (selection) {
      selection.stagedPath = stagedPath
      selection.stagedRoot = stagedRoot
    }
  }

  promote(selectionId: string, path: string, sizeBytes: number): void {
    const selection = this.#pending.get(selectionId)
    if (!selection) return
    selection.path = path
    selection.sizeBytes = sizeBytes
    selection.temporary = false
    delete selection.stagedPath
    delete selection.stagedRoot
  }

  discard(sid: string, selectionId: string): AttachmentSelection | null {
    const selection = this.#pending.get(selectionId)
    if (!selection || selection.sid !== sid) return null
    this.#pending.delete(selectionId)
    return { ...selection }
  }

  prune(now = Date.now()): AttachmentSelection[] {
    const expired: AttachmentSelection[] = []
    for (const [id, selection] of this.#pending) {
      if (selection.expiresAt > now) continue
      this.#pending.delete(id)
      expired.push({ ...selection })
    }
    return expired
  }
}
