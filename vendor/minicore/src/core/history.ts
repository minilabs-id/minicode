// Context storage: an append-only, transformable message buffer.
// Storage only — token policy and compaction are separate modules.

import type { Message } from "./types.ts";

/**
 * The kernel's context buffer. Append-only in normal operation; `replace` is
 * the single seam for compaction. `messages` exposes the live buffer typed as
 * read-only — mutating it via a cast would corrupt the kernel's history, so
 * treat it as immutable.
 */
export class ContextStore {
  #messages: Message[] = [];

  /** Live view of the buffer. Read-only by type; never cast and mutate. */
  get messages(): readonly Message[] {
    return this.#messages;
  }

  append(message: Message): void {
    this.#messages.push(message);
  }

  appendAll(messages: readonly Message[]): void {
    // Loop, bukan push(...messages): spread argumen gagal untuk history besar.
    for (const m of messages) this.#messages.push(m);
  }

  /** Replace `deleteCount` messages starting at `start` with `replacement`. */
  replace(start: number, deleteCount: number, replacement: readonly Message[]): void {
    // Hindari spread argumen (batas stack) dan alokasi array sementara untuk
    // history besar: potong di tempat lalu sisipkan satu per satu. Salin dulu
    // bila `replacement` menunjuk ke `#messages` sendiri (mis. compaction no-op
    // yang mengembalikan `store.messages`) agar `#messages.length = start`
    // tidak mengosongkan sumber sebelum disisipkan ulang.
    const items = replacement === this.#messages ? replacement.slice() : replacement;
    if (start < 0 || start > this.#messages.length) {
      this.#messages.splice(start, deleteCount, ...items);
      return;
    }
    const tail = this.#messages.slice(start + deleteCount);
    this.#messages.length = start;
    for (const m of items) this.#messages.push(m);
    for (const m of tail) this.#messages.push(m);
  }
}