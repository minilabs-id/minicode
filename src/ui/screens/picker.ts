// Modal picker - searchable, VS Code palette

import { t } from "../i18n/locale.ts"
import {
  createDecoderState,
  createKeyStreamPump,
  type DecodedKey,
  type DecoderState,
  toGraphemes,
} from "../input/prompt-engine.ts"
import type { HintItem } from "../render/hint.ts"
import { highlightMatch, listRow, tailFilterWindow } from "../render/list.ts"
import { cleanUntrusted, sanitizeAnsiLine } from "../render/sanitize.ts"
import { c, glyphs, stripAnsi } from "../render/theme.ts"
import { tSystem } from "../render/tool-label.ts"
import { displayWidth, truncateToWidth } from "../render/width.ts"
import { announceA11y } from "../runtime/a11y.ts"
import { type AltScreen, openAltScreen } from "../runtime/screen.ts"
import { boxLeftPad, canRenderModal, dialogBox } from "./dialog.ts"
import { IDLE_CANCEL_MS, IDLE_WARN_MS } from "./form.ts"
import { createIdleTimer } from "./lifecycle.ts"
import { windowSpec, windowWidth } from "./window.ts"

export interface PickerItem {
  name: string
  provider: string
  value: string
  /**
   * Penanda kategori — HANYA dipakai untuk memilih ikon 1-kolom. Tanpa ini
   * label tak diubah sama sekali (nama item dari config tetap utuh).
   */
  category?: "session"
}

export interface PickerOptions {
  title: string
  items: PickerItem[]
  onPick: (value: string) => void
  onCancel: () => void
  filterable?: boolean
  /**
   * Kompatibilitas API: tetap diterima, tapi TIDAK lagi menyembunyikan judul.
   * v0.33 — semua jendela wajib punya judul agar hierarki terbaca konsisten.
   */
  showTitle?: boolean
  /** Screen induk (nested popup memakai handle yang sama — anti-tearing). */
  screen?: AltScreen
}

const dim = (s: string): string => c.dim(s)

// Tandai substring query di label agar user tahu KENAPA item cocok.
// Pakai warna foreground saja (bukan bold \x1b[22m) agar atribut bold/dim dari
// pemanggil tidak padam untuk sisa teks setelah bagian yang cocok.
/** Sorotan query di dalam baris daftar: memakai helper aman-grapheme di render/list.ts. */

export async function runPicker(opts: PickerOptions): Promise<void> {
  if (!process.stdin.isTTY) {
    // Pipe/redirect: item dari config (tak-terpercaya) disanitasi agar ANSI
    // mentah tak mencemari output program (kontrak stdout non-TTY).
    for (const it of opts.items) {
      const provider = sanitizeAnsiLine(it.provider)
      const name = sanitizeAnsiLine(it.name)
      console.log(provider ? `${provider}::${name}` : name)
    }
    // Fail-closed: pemanggil nested (mis. pickEffort di /model) menunggu
    // onPick/onCancel — tanpa ini await-nya gantung selamanya (busy=true)
    // saat isTTY flip di tengah. Non-TTY = tak ada pilihan = batal.
    try {
      opts.onCancel()
    } catch {}
    return
  }

  return new Promise<void>((resolve) => {
    let sel = 0
    let scroll = 0
    let filter = ""
    /** Esc pertama hanya mengosongkan filter; beri tahu bahwa Esc kedua batal. */
    let escArmed = false
    const isFilterable = opts.filterable ?? false
    // Judul SELALU ada. `showTitle` tetap diterima untuk kompatibilitas, tapi
    // tak boleh mengosongkan judul: kalau pemanggil lupa mengisinya, pakai
    // kata "select"/"pilih" agar chrome jendela tetap lengkap (fail-closed).
    const title = opts.title.trim() ? opts.title : t("hint.select")
    // Picker juga modal penuh; satu pengumuman awal cukup agar SR tahu judul
    // dan jumlah pilihan tanpa dibanjiri repaint tiap panah (UCLI-12).
    announceA11y(t("a11y.picker", { title, count: opts.items.length }))
    const ownScreen = !opts.screen
    const screen: AltScreen = opts.screen ?? openAltScreen()
    // Footer seragam dari windowFooter (nav/pilih/tutup). Aksi khusus picker
    // filterable cukup jadi extraHints — bukan hint ad-hoc di dalam body.
    const baseExtraHints: readonly HintItem[] = isFilterable
      ? [{ key: t("hint.type"), label: t("hint.filter") }]
      : []
    // Lebar dinamis terhadap terminal saat render/resize (tetap stabil saat filter).
    const boxWidth = () => windowWidth(screen.cols || 80)

    const filteredItems = (): PickerItem[] => {
      if (!isFilterable || !filter) return opts.items
      const q = filter.toLowerCase()
      return opts.items.filter(
        (it) => it.name.toLowerCase().includes(q) || it.provider.toLowerCase().includes(q),
      )
    }

    // Lebar/tinggi mengikuti terminal SUNGGUHAN.
    //
    // Sebelumnya keduanya punya lantai minimum (`Math.max(44, …)` dan
    // `Math.max(4, …)`) yang MENGABAIKAN terminal lebih kecil: pada 40 kolom
    // label 55 kolom tetap digambar, dan pada rows=3 overlay 6 baris tetap
    // dicetak — keduanya membungkus dan merusak tampilan.
    const visibleRows = () => {
      const rows = screen.rows || 24
      // Chrome = 2 border + judul + (baris cari?) + jeda footer + footer.
      const chrome = (isFilterable ? 5 : 4) + 1
      return Math.max(1, Math.min(rows - chrome, 12))
    }
    // Lebar konten = lebar kotak (dibekukan saat mount) dikurangi chrome dialog
    // (border+padding = 4 kolom) agar dialogBox tak memotong ulang label.
    const width = () => Math.max(8, boxWidth() - 4)

    // Isi untuk dialog popup (hint dipasung di `spec.footer` agar tak pernah
    // ikut terpotong clipping dialogBox saat terminal menyusut).
    const bodyLines = (): { lines: string[]; filterShown: string; viewTitle: string } => {
      const items = filteredItems()
      const v = visibleRows()
      if (sel >= items.length) sel = Math.max(0, items.length - 1)
      if (sel < 0) sel = 0
      if (sel < scroll) scroll = sel
      if (sel >= scroll + v) scroll = sel - v + 1
      if (items.length === 0) scroll = 0
      const rows = items.slice(scroll, scroll + v)
      const viewTitle =
        items.length > v
          ? `${title} (${scroll + 1}-${scroll + rows.length}/${items.length})`
          : title
      const w = width()
      const cut = (s: string) => truncateToWidth(s, w)
      const lines: string[] = []
      let filterShown = ""
      if (isFilterable) {
        // Filter = input user tak terpercaya — sanitasi + windowing agar muat.
        // Caret glyph blok statis dihapus: SATU penanda = caret bar terminal
        // (DECSCUSR `6 q`, diparkir lewat screen.moveCursor()). Budget lama
        // `w - 3 - displayWidth(glyphs.caret)` menyisakan 1 kolom untuk glyph;
        // tanpa glyph, `w - 3` mempertahankan lebar baris (w-1) dan ruang caret
        // di ujung filter.
        const budget = Math.max(4, w - 3)
        filterShown = filter ? tailFilterWindow(filter, budget) : ""
        const display = filterShown ? c.brightCyan(filterShown) : ""
        lines.push(cut(`${dim(">")} ${display}`))
      }
      if (items.length === 0) {
        lines.push(cut(dim(`  ${t("pick.noMatch", { q: sanitizeAnsiLine(filter) })}`)))
        return { lines, filterShown, viewTitle }
      }
      for (let i = 0; i < rows.length; i++) {
        const it = rows[i]!
        const picked = i === sel - scroll
        // Label provider::model ringkas; teks tetap disanitasi sebelum truncate.
        const safeProvider = sanitizeAnsiLine(it.provider)
        // Ikon kategori HANYA bila pemanggil menandainya (mis. item /sessions).
        // Glyph 1 kolom + fallback ASCII dari theme, label sudah disanitasi —
        // tanpa penanda ini naming item tak berubah (kontrak test lama).
        const icon = it.category === "session" ? `${glyphs.sessionIcon} ` : ""
        const rawLabel = safeProvider
          ? `${icon}${safeProvider}::${sanitizeAnsiLine(it.name)}`
          : `${icon}${sanitizeAnsiLine(it.name)}`
        // Marker `…` agar pemotongan tidak diam-diam (kontrak OUTPUT_UX §10).
        const truncated = truncateToWidth(rawLabel, Math.max(4, w - 4), glyphs.ellipsis)
        lines.push(filter ? highlightMatch(truncated, filter, picked) : listRow(truncated, picked))
      }
      return { lines, filterShown, viewTitle }
    }

    const render = () => {
      const cols = screen.cols || 80
      const rows = screen.rows || 24
      if (!canRenderModal(cols, rows)) {
        screen.paintRegion(
          [c.warning(truncateToWidth(tSystem("msg.tooSmall"), Math.max(1, cols - 2)))],
          Math.max(1, Math.floor(rows / 2)),
        )
        screen.setCursorVisible(false)
        return
      }
      const { lines, filterShown, viewTitle } = bodyLines()
      const extraHints: readonly HintItem[] = [
        ...(idleWarned
          ? [{ key: "!", label: t("form.idleWarning", { s: Math.ceil(IDLE_CANCEL_MS / 1000) }) }]
          : []),
        ...(escArmed ? [{ key: "Esc", label: t("hint.escAgain") }] : []),
        ...baseExtraHints,
      ]
      // Popup komposit: HANYA region kotak yang dilukis (tanpa clear) di atas
      // konten pemilik layar (transkrip App / alt-buffer wizard).
      // Satu aturan jendela (v0.33): judul+footer+lebar/tinggi dari windowSpec —
      // picker tak lagi menghitung minWidth/maxWidth/maxHeight sendiri.
      const box = dialogBox(
        windowSpec({
          title: viewTitle,
          body: lines,
          cols: screen.cols || 80,
          rows: screen.rows || 24,
          extraHints,
        }),
        screen.cols,
        screen.rows,
      )
      screen.paintRegion(box.lines, box.topRow)
      // Parkir kursor pada input filter; picker tanpa ketikan sembunyikan kursor.
      try {
        if (isFilterable) {
          const li = Math.min(box.lines.length - 1, box.bodyTop)
          const row = box.topRow + li
          const leftPad = boxLeftPad(stripAnsi(box.lines[li] ?? ""))
          const maxCol = leftPad + 2 + width() + 1
          const col = Math.max(
            1,
            Math.min(
              screen.cols || 80,
              maxCol,
              leftPad + 4 + displayWidth(stripAnsi(filterShown)) + 1,
            ),
          )
          screen.moveCursor(row, col)
        } else {
          screen.setCursorVisible(false)
        }
      } catch {}
    }

    let done = false
    let idleWarned = false
    let onData!: (chunk: Buffer) => void
    let onResize!: () => void
    const idle = createIdleTimer({
      warnMs: IDLE_WARN_MS,
      cancelMs: IDLE_CANCEL_MS,
      onWarn: () => {
        idleWarned = true
        render()
      },
      onCancel: () => {
        cleanup()
        opts.onCancel()
        resolve()
      },
    })
    const decoder: DecoderState = createDecoderState()
    // Seperti manager: simpan batas listener warisan (guard: stdin stub test
    // tak punya getMaxListeners), kembalikan di cleanup agar warning Node
    // tetap berguna setelah sesi ini.
    const prevMaxListeners =
      typeof process.stdin.getMaxListeners === "function" ? process.stdin.getMaxListeners() : 10
    // Popup komposit: layar HARUS mampu (alt-screen + cukup tinggi). Tanpa
    // itu tak ada permukaan popup — tolak BERSUARA + batal (fail-closed).
    // Jalur overlay inline dihapus: satu-satunya tampilan interaktif adalah
    // TUI fullscreen (atau alt-buffer wizard first-run).
    const useModal =
      screen.ok && canRenderModal(process.stdout.columns || 80, process.stdout.rows || 24)
    if (!useModal) {
      try {
        console.log(`⚠ ${t("gate.tuiPicker", { title: opts.title })}`)
      } catch {}
      try {
        opts.onCancel()
      } catch {}
      // Tutup layar sebelum batal hanya bila picker membukanya sendiri:
      // screen milik pemanggil tetap menjadi tanggung jawab pemanggil.
      if (ownScreen) {
        try {
          screen.close()
        } catch {}
      }
      resolve()
      return
    }
    const cleanup = () => {
      if (done) return
      done = true
      try {
        pickerPump.dispose()
      } catch {}
      try {
        process.stdin.setMaxListeners(prevMaxListeners)
      } catch {}
      idle.dispose()
      // Hapus region popup sendiri; pemilik layar (App.resume) repaint penuh,
      // standalone membuang alt-buffer + memulihkan kursor via close().
      if (ownScreen || isFilterable) {
        try {
          screen.setBracketedPaste?.(false)
        } catch {}
      }
      try {
        screen.clearRegion()
      } catch {}
      if (ownScreen) {
        try {
          screen.close()
        } catch {}
      }
      // TIDAK menulis \r\n di sini: \r\n membuat baris kosong permanen tiap
      // picker dipakai — terlihat sebagai gap saat picker nested di dalam
      // manager (mis. Enter → Thinking effort di /model).
      try {
        process.stdin.setRawMode(false)
      } catch {}
      // Tanpa pause — stdin mengalir seumur proses (lihat cleanup askLine).
      if (onData) process.stdin.removeListener("data", onData)
      if (onResize) process.stdout.removeListener("resize", onResize)
    }

    // Jalur tunggal key (sinkron + flush lone-ESC 50ms via pump): panah split
    // tak lagi jadi esc (filter terhapus + picker tertutup). True = selesai.
    const handlePickerKeys = (keys: DecodedKey[]): boolean => {
      const usable = canRenderModal(screen.cols || 80, screen.rows || 24)
      for (const d of keys) {
        if (!usable) {
          if (d.key.type === "esc" || d.key.type === "ctrl-c" || d.key.type === "ctrl-d") {
            cleanup()
            opts.onCancel()
            resolve()
            return true
          }
          continue
        }
        if (d.key.type !== "esc" && d.key.type !== "ctrl-c" && d.key.type !== "ctrl-d") {
          escArmed = false
        }
        const items = filteredItems()
        switch (d.key.type) {
          case "up":
          case "wheelup":
            sel = Math.max(0, sel - 1)
            render()
            break
          case "down":
          case "wheeldown":
            // Daftar kosong: jangan biarkan sel=-1 (Enter setelah Down lalu
            // filter menghadirkan 1 item akan menunjuk items[-1]=undefined →
            // onCancel padahal ada hasil ter-highlight).
            sel = items.length ? Math.min(items.length - 1, sel + 1) : 0
            render()
            break
          case "char": {
            if (isFilterable) {
              // Paste multi-baris masuk ke filter sebagai satu baris: newline
              // mentah merusak layout satu-baris input filter.
              filter += d.key.ch.replace(/[\r\n]+/g, " ")
              sel = 0
              scroll = 0
              render()
            }
            break
          }
          case "backspace": {
            if (isFilterable && filter.length > 0) {
              // Hapus satu grapheme (filter bisa berisi emoji/flag).
              const graphemes = toGraphemes(filter)
              graphemes.pop()
              filter = graphemes.join("")
              sel = 0
              scroll = 0
              render()
            }
            break
          }
          case "delete": {
            // Filter satu-baris tanpa kursor: Delete tidak menghapus apa pun
            // (dulu menyamai Backspace = menyesatkan). Hapus di ujung pakai Backspace.
            break
          }
          case "ctrl-u": {
            // Ctrl+U = clear filter (paritas editor).
            if (isFilterable && filter.length > 0) {
              filter = ""
              sel = 0
              scroll = 0
              render()
            }
            break
          }
          case "home": {
            // Home/End = lompat atas/bawah daftar (paritas daftar App).
            sel = 0
            scroll = 0
            render()
            break
          }
          case "end": {
            sel = items.length ? Math.max(0, items.length - 1) : 0
            render()
            break
          }
          case "pageup":
          case "pagedown": {
            // Scroll daftar (… N more) per halaman memakai visibleRows() konsisten.
            const vis = visibleRows()
            if (items.length > vis) {
              const page = Math.max(1, vis - 1)
              const maxScroll = Math.max(0, items.length - vis)
              scroll = Math.max(
                0,
                Math.min(maxScroll, scroll + (d.key.type === "pageup" ? -page : page)),
              )
              sel = Math.max(0, Math.min(items.length - 1, sel))
              if (sel < scroll) sel = scroll
              if (sel >= scroll + vis) sel = scroll + vis - 1
              render()
            }
            break
          }
          case "enter": {
            const item = items[sel]
            // Perilaku dipertahankan: tanpa hasil, Enter = batal (dikunci
            // test). Bug yang diperbaiki adalah sel=-1 setelah Down di
            // daftar kosong — item "phantom" yang batal padahal ada hasil.
            cleanup()
            if (item) opts.onPick(item.value)
            else opts.onCancel()
            resolve()
            return true
          }
          case "esc": {
            // Esc pertama membersihkan filter; Esc kedua (filter kosong) keluar.
            if (isFilterable && filter.length > 0) {
              filter = ""
              sel = 0
              scroll = 0
              escArmed = true
              render()
              break
            }
            cleanup()
            opts.onCancel()
            resolve()
            return true
          }
          case "ctrl-c":
          case "ctrl-d":
            cleanup()
            opts.onCancel()
            resolve()
            return true
          default:
            break
        }
      }
      return false
    }
    const pickerPump = createKeyStreamPump({ state: decoder, onKeys: handlePickerKeys })

    onData = (chunk: Buffer) => {
      idleWarned = false
      idle.reset()
      try {
        pickerPump.push(chunk)
      } catch (e) {
        // Tanpa onCancel+resolve, await runPicker gantung selamanya dan
        // busy=true bocor di pemanggil nested (= manager terkunci, terlihat
        // hang). Batal adalah satu-satunya jawaban jujur saat render rusak.
        // Kegagalan ikut BERSUARA (prinsip Fase D: tak ada jendela bisu).
        // cleanup() menutup alt-screen; cetak pesan SESUDAH cleanup agar
        // benar-benar sampai ke scrollback (dulu dicetak ke buffer yang dibuang).
        let failLine = ""
        try {
          failLine = `⚠ ${t("pick.fail", {
            msg: cleanUntrusted(String((e as Error)?.message ?? e), !!process.stdout.isTTY),
          })}`
        } catch {}
        try {
          cleanup()
        } catch {}
        try {
          if (failLine) console.log(failLine)
        } catch {}
        try {
          opts.onCancel()
        } catch {}
        resolve()
      }
    }

    onResize = () => render()

    screen.setCursorVisible(false)
    try {
      process.stdin.setRawMode(true)
      process.stdin.resume()
      process.stdin.setMaxListeners(0)
      if (ownScreen || isFilterable) screen.setBracketedPaste?.(true)
      process.stdin.on("data", onData)
      process.stdout.on("resize", onResize)
      idle.reset()
      render()
    } catch (e) {
      // Sama seperti di atas: setup gagal (raw-mode ConPTY rusak) harus
      // settle, bukan gantung. Kegagalan BERSUARA (satu baris scrollback),
      // bukan bisu — kelas bug "jendela kosong" hanya bisa diburu bila terlihat.
      // cleanup() menutup alt-screen; cetak pesan SESUDAH cleanup agar sampai ke scrollback.
      let openFailLine = ""
      try {
        openFailLine = `⚠ ${t("pick.failOpen", {
          msg: cleanUntrusted(String((e as Error)?.message ?? e), !!process.stdout.isTTY),
        })}`
      } catch {}
      try {
        cleanup()
      } catch {}
      try {
        if (openFailLine) console.log(openFailLine)
      } catch {}
      try {
        opts.onCancel()
      } catch {}
      resolve()
    }
  })
}
