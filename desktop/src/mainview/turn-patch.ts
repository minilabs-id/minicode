/**
 * Rencana patch DOM untuk satu `.turn`.
 *
 * Streaming hanya menambah teks di blok terakhir, jadi mem-parse ulang seluruh
 * innerHTML tiap chunk itu boros dan menghancurkan seleksi teks di blok lama.
 * Helper ini murni (tanpa DOM) supaya keputusan "rebuild atau patch indeks mana"
 * bisa diuji: struktur berubah → rebuild penuh, selain itu hanya blok yang
 * HTML-nya berbeda yang diganti.
 */
export type TurnPatchPlan = { mode: "rebuild" } | { mode: "patch"; indices: number[] }

export function planTurnPatch(
  prev: readonly string[] | undefined,
  next: readonly string[],
  childCount: number,
): TurnPatchPlan {
  if (!prev || prev.length !== next.length || childCount !== next.length) {
    return { mode: "rebuild" }
  }
  const indices: number[] = []
  for (let i = 0; i < next.length; i++) {
    if (prev[i] !== next[i]) indices.push(i)
  }
  return { mode: "patch", indices }
}
