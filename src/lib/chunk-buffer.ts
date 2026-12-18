// Buffer byte berchunk untuk framing streaming: concat hanya saat frame lengkap
// agar stream besar tidak O(n²) akibat concat per chunk.
const EMPTY_BUFFER = Buffer.alloc(0)

export class ChunkBuffer {
  #chunks: Buffer[] = []
  #head = 0
  #length = 0

  get length(): number {
    return this.#length
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return
    this.#chunks.push(chunk)
    this.#length += chunk.length
  }

  /** Baca n byte pertama tanpa mengonsumsi (n ≤ length). */
  peek(n: number): Buffer {
    const first = this.#chunks[this.#head]!
    if (first.length >= n) return first.subarray(0, n)
    const out = Buffer.allocUnsafe(n)
    let off = 0
    for (let i = this.#head; i < this.#chunks.length && off < n; i++) {
      const c = this.#chunks[i]!
      const take = Math.min(c.length, n - off)
      c.copy(out, off, 0, take)
      off += take
    }
    return out
  }

  /** Ambil n byte dari depan dan lepas referensi chunk yang sudah habis. */
  consume(n: number): Buffer {
    const parts: Buffer[] = []
    let remaining = n
    while (remaining > 0) {
      const c = this.#chunks[this.#head]!
      if (c.length <= remaining) {
        parts.push(c)
        this.#chunks[this.#head] = EMPTY_BUFFER
        this.#head++
        remaining -= c.length
      } else {
        parts.push(c.subarray(0, remaining))
        this.#chunks[this.#head] = c.subarray(remaining)
        remaining = 0
      }
    }
    this.#length -= n
    if (this.#head >= this.#chunks.length) {
      this.#chunks.length = 0
      this.#head = 0
    } else if (this.#head > 32 && this.#head * 2 > this.#chunks.length) {
      this.#chunks.splice(0, this.#head)
      this.#head = 0
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts, n)
  }

  reset(): void {
    this.#chunks.length = 0
    this.#head = 0
    this.#length = 0
  }
}
