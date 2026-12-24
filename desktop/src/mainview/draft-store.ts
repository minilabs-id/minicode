// Draft composer per sesi: pindah sesi A → B tidak boleh membawa draft/lampiran
// A ke B (dan kembali ke A memulihkan milik A). Lampiran selalu difilter per sid.

import type { DesktopAttachmentSelectionDto } from "../shared/attachments.ts"

export interface DraftPasteBlock {
  token: string
  raw: string
}

export interface SessionComposerDraft {
  text: string
  attachments: DesktopAttachmentSelectionDto[]
  /** Blok paste panjang yang direferensikan token di text (agar isi asli tidak hilang). */
  pastes?: DraftPasteBlock[]
}

const MAX_DRAFTS = 64
const MAX_DRAFT_CHARS = 1_000_000

export class SessionDraftStore {
  readonly #drafts = new Map<string, SessionComposerDraft>()

  save(sid: string, draft: SessionComposerDraft): void {
    if (!sid) return
    const attachments = draft.attachments.filter((a) => a.sid === sid)
    const pastes =
      draft.pastes?.filter((p) => p.token.length > 0).map((p) => ({ ...p })) ?? []
    if (draft.text.length === 0 && attachments.length === 0 && pastes.length === 0) {
      this.#drafts.delete(sid)
      return
    }
    this.#drafts.delete(sid)
    this.#drafts.set(sid, {
      text: draft.text,
      attachments,
      ...(pastes.length ? { pastes } : {}),
    })
    // Batasi memori draft sesi yang tidak pernah dibuka lagi; entri terlama
    // dikorbankan lebih dulu agar draft aktif tidak menahan memori tanpa batas.
    while (this.#drafts.size > MAX_DRAFTS) {
      const oldest = this.#drafts.keys().next()
      if (oldest.done) break
      this.#drafts.delete(oldest.value)
    }
    let totalChars = 0
    for (const d of this.#drafts.values()) {
      totalChars += d.text.length
      for (const p of d.pastes ?? []) totalChars += p.raw.length
    }
    while (totalChars > MAX_DRAFT_CHARS && this.#drafts.size > 1) {
      const oldest = this.#drafts.keys().next()
      if (oldest.done) break
      const victim = this.#drafts.get(oldest.value)
      if (victim) {
        totalChars -= victim.text.length
        for (const p of victim.pastes ?? []) totalChars -= p.raw.length
      }
      this.#drafts.delete(oldest.value)
    }
  }

  /** Ambil (dan hapus) draft milik sid; lampiran milik sid lain tidak pernah ikut. */
  take(sid: string): SessionComposerDraft | undefined {
    const d = this.#drafts.get(sid)
    if (!d) return undefined
    this.#drafts.delete(sid)
    return {
      text: d.text,
      attachments: d.attachments.filter((a) => a.sid === sid),
      ...(d.pastes?.length ? { pastes: d.pastes.map((p) => ({ ...p })) } : {}),
    }
  }

  delete(sid: string): void {
    this.#drafts.delete(sid)
  }

  clear(): void {
    this.#drafts.clear()
  }
}
