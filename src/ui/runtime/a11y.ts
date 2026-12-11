// Pengumuman screen reader untuk modal terminal (UCLI-12).
//
// Alt-screen penuh tidak terbaca baik oleh pembaca layar: repaint kursor dan
// ANSI membuat isi modal nyaris bisu. Saat MINICODE_A11Y=1, kirim satu baris
// teks polos ke stderr sebagai live-region; tetap opt-in agar pipe/CI bersih.

import { sanitizeAnsiLine } from "../render/sanitize.ts"
import { stripAnsi } from "../render/theme.ts"

export function announceA11y(message: string): void {
  if (process.env.MINICODE_A11Y !== "1") return
  const clean = stripAnsi(sanitizeAnsiLine(message))
    .replace(/[\r\n]+/g, " ")
    .trim()
  if (!clean) return
  try {
    process.stderr.write(`${clean}\n`)
  } catch {}
}
