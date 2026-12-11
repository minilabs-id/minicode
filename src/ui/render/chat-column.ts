// Geometri kolom chat ter-centre — murni, tanpa I/O/ANSI/TTY/warna.

export const CHAT_COLUMN_MIN_COLS = 120
export const CHAT_COLUMN_MIN_ROWS = 20
export const CHAT_COLUMN_MAX_RATIO = 0.5
/** Di lebar ini transisi selesai: chat tepat 50%, lalu melebar mengikuti. */
export const CHAT_COLUMN_TRANSITION_END_COLS = 200

export interface ChatColumnGeometry {
  centered: boolean
  cols: number
  rows: number
  chatCols: number
  padLeft: number
  padRight: number
}

/** Centre dengan transisi halus: di 120 kolom chat tetap 120 (bukan 60), lalu
 * menyempit 1 kolom tiap 4 kolom terminal sampai 100 (= 50%) di 200 kolom.
 * Setelah itu batas 50% yang menang sehingga chat melebar lagi. Di bawah
 * ambang tetap lebar penuh agar terminal sempit tidak terpotong. */
export function chatColumnGeometry(rows: number, cols: number): ChatColumnGeometry {
  const r = Math.max(0, Math.floor(rows))
  const c = Math.max(0, Math.floor(cols))
  const centered = c >= CHAT_COLUMN_MIN_COLS && r >= CHAT_COLUMN_MIN_ROWS
  const half = Math.floor(c * CHAT_COLUMN_MAX_RATIO)
  // Endpoint: 120 kolom (lebar penuh) → 100 kolom (50%) pada 200 kolom.
  const startWidth = CHAT_COLUMN_MIN_COLS
  const endWidth = Math.floor(CHAT_COLUMN_TRANSITION_END_COLS * CHAT_COLUMN_MAX_RATIO)
  const interpolated =
    startWidth -
    Math.floor(
      ((c - CHAT_COLUMN_MIN_COLS) * (startWidth - endWidth)) /
        (CHAT_COLUMN_TRANSITION_END_COLS - CHAT_COLUMN_MIN_COLS),
    )
  const chatCols = centered ? Math.min(c, Math.max(half, interpolated)) : c
  const padLeft = Math.floor((c - chatCols) / 2)
  const padRight = c - chatCols - padLeft
  return { centered, cols: c, rows: r, chatCols, padLeft, padRight }
}

/** Lebar transkrip = chatCols; satu sumber untuk scroll/wrap/gema prompt
 * (memakai `cols` layar bikin cache proyeksi miss saat chat ter-centre). */
export function chatWidth(geo: ChatColumnGeometry): number {
  return Math.max(10, geo.chatCols)
}

/** Cap progresif: tiap 4 kolom di atas 100 menambah 1 (200→125, 500→200).
 * Cap baku 100 menyisakan ruang kosong; chat penuh membuat prompt terlalu
 * panjang. Lantai 10 menjaga narrow terminal. */
export function composerWidth(width: number): number {
  const w = Math.max(10, Math.floor(width))
  return Math.max(10, Math.min(w, 100 + Math.floor(Math.max(0, w - 100) / 4)))
}
