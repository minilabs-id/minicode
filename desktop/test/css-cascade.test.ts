import { describe, expect, test } from "bun:test"
import { readText, readMainviewSource } from "./eol.ts"
import { resolve } from "node:path"

// Test kaskade: memastikan fallback reduced-motion dan "sesi aktif menang atas
// running" benar-benar berlaku, bukan sekadar ada di file. Test gaya `toContain`
// tidak akan menangkap fallback yang tertimpa aturan dasar (spesifisitas sama,
// urutan salah) — itu bug nyata yang pernah lolos.
const css = readText(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
const ts = readMainviewSource()

/** Indeks aturan dasar (selector diikuti blok `{`). */
const ruleIndex = (selector: string): number => css.indexOf(`${selector} {`)
/** Indeks blok media reduced-motion terakhir (tempat fallback harus berada). */
const lastReducedMotion = (): number => css.lastIndexOf("@media (prefers-reduced-motion: reduce)")

const GLOW_SELECTORS = [
  ".f-timer.active .timer-value",
  ".running-banner-text",
  ".sb-sess-item.running:not(.active) .sb-sess-title",
]

describe("stabilitas scroll transkrip (CSS)", () => {
  test("anchor scroll dibiarkan default agar posisi baca tidak bergeser", () => {
    // Hanya blok aturan dasar `.transcript` (bukan `.transcript.anchor-off`).
    const start = css.indexOf(".transcript {")
    const transcriptBlock = css.slice(start, css.indexOf("}", start))
    expect(transcriptBlock).not.toContain("overflow-anchor: none")
    // Panel expand tetap mengelola scroll sendiri.
    const panelBlock = css.slice(css.indexOf(".turn-expand-panel {"), css.indexOf(".turn-expand-panel {") + 400)
    expect(panelBlock).toContain("overflow-anchor: none")
  })

  test("anchoring transkrip default auto, dimatikan hanya saat muat turn sebelumnya", () => {
    expect(css).toContain(".transcript.anchor-off")
    expect(css).toMatch(/\.transcript\.anchor-off\s*\{[^}]*overflow-anchor:\s*none/s)
    // Aturan dasar `.transcript` tidak boleh mematikan anchoring permanen.
    const base = /\.transcript\s*\{([^}]*)\}/s.exec(css)?.[1] ?? ""
    expect(base).not.toContain("overflow-anchor: none")
  })

  test("kilau ikon selesai berhenti setelah penanda tampil (bukan selamanya)", () => {
    const rule = /\.sb-sess-mark--done \.bi-icon::before\s*\{([^}]*)\}/s.exec(css)?.[1] ?? ""
    // Komentar boleh menyebut `infinite`; yang diperiksa hanya deklarasi animasi.
    expect(rule).toMatch(/animation:\s*sheen-sweep[^;]*\b2;/)
    expect(rule).not.toMatch(/animation:\s*[^;]*infinite/)
  })

  test("animasi dijeda saat jendela tersembunyi (tanpa perubahan visual)", () => {
    expect(css).toContain("body.doc-hidden *")
    expect(css).toContain("animation-play-state: paused")
    expect(ts).toContain('document.body.classList.toggle("doc-hidden"')
    expect(ts).toContain("syncDocHiddenClass()")
  })

  test("estimasi tinggi turn realistis (bukan 160px)", () => {
    expect(css).toContain("contain-intrinsic-size: auto 320px")
    expect(css).not.toContain("contain-intrinsic-size: auto 160px")
  })
})

describe("kaskade CSS kilau turn", () => {
  test("ketiga aturan dasar kilau ada", () => {
    for (const selector of GLOW_SELECTORS) expect(ruleIndex(selector)).toBeGreaterThan(-1)
  })

  test("fallback reduced-motion berada SETELAH aturan dasar", () => {
    // Kalau blok media diletakkan sebelum aturan dasar, spesifisitas sama membuat
    // aturan dasar menang → fallback jadi kode mati (bug lama di baris ~259).
    for (const selector of GLOW_SELECTORS) {
      expect(lastReducedMotion()).toBeGreaterThan(ruleIndex(selector))
    }
  })

  test("blok reduced-motion mendeklarasikan tampilan statis", () => {
    const tail = css.slice(lastReducedMotion())
    expect(tail).toContain("background: none;")
    expect(tail).toContain("-webkit-text-fill-color: currentColor;")
    // Status turn tanpa gerakan tetap terbaca: garis bawah warna folder.
    expect(tail).toContain("text-decoration: underline;")
  })

  test("sesi aktif tidak ikut berkilau: running memakai :not(.active)", () => {
    expect(css).toContain(".sb-sess-item.running:not(.active) .sb-sess-title")
    const activeRules = css.match(/\.sb-sess-item\.active \.sb-sess-title\s*\{/g) ?? []
    expect(activeRules).toHaveLength(1)
  })

  test("aturan sesi aktif = putih bold tanpa gradien/animasi", () => {
    const start = css.indexOf(".sb-sess-item.active .sb-sess-title {")
    const body = css.slice(start, css.indexOf("}", start))
    expect(body).toContain("color: var(--text-strong);")
    expect(body).toContain("font-weight: 600;")
    expect(body).toContain("background-image: none;")
    expect(body).toContain("animation: none;")
  })

  test("penanda status sesi lebih kecil dari ikon standar 16px", () => {
    // `.bi-icon` (16px) menang atas font-size container, jadi ukuran harus
    // diatur langsung di ikonnya; kalau tidak, penanda tampil kelewat besar.
    expect(css).toMatch(/\.sb-sess-mark \.bi-icon\s*\{[^}]*font-size:\s*11px/)
  })

  test("pin sesi putih (bukan ungu) dan sesi selesai berkilau putih (bukan hijau)", () => {
    const pin = css.indexOf(".sb-sess-pin {")
    const pinBody = css.slice(pin, css.indexOf("}", pin))
    expect(pinBody).toContain("color: var(--muted);")
    expect(pinBody).not.toContain("--accent")
    // Tanpa frame: latar transparan; hover lebih terang, ditekan lebih gelap.
    expect(pinBody).toContain("background: transparent;")
    expect(css).toMatch(/\.sb-sess-pin:hover,[\s\S]*?\{[^}]*color:\s*var\(--text-strong\)/s)
    expect(css).toMatch(/\.sb-sess-pin:active\s*\{[^}]*color:\s*var\(--faint\)/s)
    expect(css).not.toMatch(/\.sb-sess-pin:hover[^{]*\{[^}]*background:/s)

    // Penanda selesai: gradien pudar→putih di pseudo-element glyph + animasi.
    const done = css.indexOf(".sb-sess-mark--done .bi-icon::before {")
    expect(done).toBeGreaterThan(-1)
    const doneBody = css.slice(done, css.indexOf("}", done))
    expect(doneBody).toContain("background-image: var(--sheen);")
    // Sapuan penanda selesai dibatasi 2 putaran (dulu `infinite` → baris tampak
    // seperti masih berjalan). Durasi lewat token, bukan literal.
    expect(doneBody).toContain("animation: sheen-sweep var(--dur-sheen) linear 2;")
    expect(doneBody).not.toMatch(/animation:\s*[^;]*infinite/)
    expect(doneBody).not.toContain("--ok")
    // Kilaunya harus hidup di ::before (glyph ikon font), bukan di elemen <i>.
    expect(css).not.toMatch(/\.sb-sess-mark--done \.bi-icon \{[^}]*background-clip/s)

    // Ikon memakai resep `--sheen`/`sheen-sweep`; judul running + banner WAJIB
    // memakai resep banner (yang dinilai paling pas) — identik, satu tempo.
    expect(css).toMatch(/--sheen:\s*linear-gradient\(/)
    expect(css).toMatch(/@keyframes sheen-sweep/)
    expect(css).not.toContain("sb-done-shine")
    const titleBlock = css.indexOf(".sb-sess-item.running:not(.active) .sb-sess-title {")
    const bannerBlock = css.indexOf(".running-banner-text {")
    expect(titleBlock).toBeGreaterThan(-1)
    expect(bannerBlock).toBeGreaterThan(-1)
    const grab = (from: number) => css.slice(from, css.indexOf("}", from))
    const gradientOf = (body: string) => body.slice(body.indexOf("background-image"), body.indexOf(";", body.indexOf("background-image")))
    expect(gradientOf(grab(titleBlock))).toBe(gradientOf(grab(bannerBlock)))
    expect(grab(titleBlock)).toContain("animation: running-shimmer-sweep var(--dur-ambient) linear infinite;")
    expect(css).toMatch(/--dur-ambient:\s*3\.6s;/)
    // Ubin ukuran tetap + geseran tepat satu ubin = sapuan mulus (tanpa lompatan).
    expect(grab(titleBlock)).toContain("background-size: 220px 100%;")
    expect(grab(titleBlock)).toContain("background-repeat: repeat-x;")
    expect(css).toMatch(/@keyframes running-shimmer-sweep\s*\{[\s\S]*?background-position:\s*-220px 0/)

    // Kontainer penanda selesai tidak lagi menyimpan warna hijau.
    const container = css.indexOf(".sb-sess-mark--done {")
    if (container !== -1) {
      expect(css.slice(container, css.indexOf("}", container))).not.toContain("--ok")
    }
  })

  test("ikon salin: ikon Bootstrap copy, tanpa animasi khusus", () => {
    expect(ts).toContain('class="user-prompt-action" data-copy-prompt=')
    expect(ts).toContain('${biIcon("copy")}')
    // Glyph kustom / garis ular sudah tidak ada.
    expect(ts).not.toContain("prompt-copy-glyph")
    expect(ts).not.toContain("prompt-snake")
    expect(css).not.toContain(".prompt-copy")
    expect(css).not.toContain(".prompt-snake")
    expect(css).not.toContain("prompt-copy-blink")
    // Sisa animasi lama tidak boleh kembali.
    expect(css).not.toContain(".prompt-rope")
    expect(css).not.toContain(".prompt-copy-icon")
    // Teks prompt putih kekuningan (token khusus, lebih hangat dari teks biasa).
    expect(css).toMatch(/--text-prompt:\s*#[0-9a-f]{6}/i)
    expect(css).toMatch(/\.user-text\s*\{[^}]*color:\s*var\(--text-prompt\)/s)
    expect(css).not.toContain(".prompt-scan")
  })

  test("efisien: penanda running transkrip ditulis hanya saat berubah", () => {
    expect(ts).toContain('const runAttr = state.live?.runState.status === "RUNNING" ? "running" : "idle"')
    expect(ts).toContain("if (elTranscript.dataset.run !== runAttr) elTranscript.dataset.run = runAttr")
    // Scaffolding lama untuk animasi prompt sudah dibuang.
    expect(ts).not.toContain("data-scan")
    expect(css).not.toContain('[data-scan="on"]')
  })

  test("jarak prompt ke pesan atas/bawah lebih lega", () => {
    const start = css.indexOf(".user-row {")
    const body = css.slice(start, css.indexOf("}", start))
    expect(body).toContain("margin-top:")
    expect(body).toContain("margin-bottom:")
    expect(body).toContain("clamp(12px, 2cqi, 20px)")
    expect(body).toContain("clamp(16px, 2.4cqi, 26px)")
  })
})

describe("footer permission mode hanya ASK/AUTO", () => {
  test("tidak ada ikon mode unrestricted; label memakai permissionModeLabel", () => {
    expect(ts).not.toContain('biIcon("unlock")')
    expect(ts).toContain("function permissionModeLabel")
    expect(ts).not.toContain('data-set-pm="unrestricted"')
  })
})
