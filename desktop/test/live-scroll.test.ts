import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { shouldPinTranscriptBottom } from "../src/mainview/format.ts"

// Guard pola untuk "follow scroll" thinking expand & perbaikan scroll macet.
// Logika DOM tidak bisa di-unit test tanpa webview; test ini menjaga mekanisme
// kunci tidak hilang tanpa sengaja saat refactor.
const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")

describe("follow scroll thinking expand (pola)", () => {
  test("panel thinking baru yang di-expand saat streaming mulai dari bottom (follow)", () => {
    expect(mainTs).toContain("thinkingStreaming")
    expect(mainTs).toContain('turn.segments[turn.segments.length - 1]?.kind === "thinking"')
    // Mode follow: panel baru mulai dari bottom (batch read → tulis sekali).
    expect(mainTs).toContain("scrollTargets.push({ box, top: box.scrollHeight })")
  })

  test("re-render ditunda selagi gestur drag/seleksi di panel expand (anti macet)", () => {
    expect(mainTs).toContain("panelGestureActive")
    expect(mainTs).toContain("deferredPanelRender")
    // Pengaman timeout: penundaan gestur tidak boleh permanen.
    expect(mainTs).toContain("panelGestureStartedAt")
    expect(mainTs).toContain("5_000")
  })

  test("snap-to-bottom tidak bertarung dengan scroll user", () => {
    expect(mainTs).toContain("userScrollTakeoverAt")
    expect(mainTs).toContain("recentlyTookOver")
    // Wheel-up membatalkan snap yang sudah dijadwalkan.
    expect(mainTs).toContain("pendingLiveScroll = false")
  })
})

describe("keputusan pin bottom saat snapshot sesi", () => {
  test("sesi baru / transkrip kosong selalu ikut ke dasar", () => {
    expect(shouldPinTranscriptBottom({ prevSid: undefined, nextSid: "a", hasTurns: true, wasNearBottom: false })).toBe(true)
    expect(shouldPinTranscriptBottom({ prevSid: "a", nextSid: "b", hasTurns: true, wasNearBottom: false })).toBe(true)
    expect(shouldPinTranscriptBottom({ prevSid: "a", nextSid: "a", hasTurns: false, wasNearBottom: false })).toBe(true)
  })

  test("sesi sama: pin hanya bila user memang di dasar", () => {
    expect(shouldPinTranscriptBottom({ prevSid: "a", nextSid: "a", hasTurns: true, wasNearBottom: true })).toBe(true)
    // Membaca riwayat → jangan ditarik ke bawah oleh poll berkala.
    expect(shouldPinTranscriptBottom({ prevSid: "a", nextSid: "a", hasTurns: true, wasNearBottom: false })).toBe(false)
  })

  test("render turn mem-patch blok berubah, dengan fallback rebuild penuh", () => {
    expect(mainTs).toContain("patchTurnArticle(article, buildTurnInnerHtmlParts(turn))")
    expect(mainTs).toContain("article.innerHTML = parts.join(\"\")")
    // Keputusan rebuild-vs-patch diuji terpisah di turn-patch.test.ts.
    expect(mainTs).toContain("planTurnPatch(")
  })

  test("tick 1 detik hanya menambal teks waktu (tanpa renderFooter penuh)", () => {
    const start = mainTs.indexOf("turnTickTimer = setInterval(")
    const end = mainTs.indexOf("}, 1_000)", start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const tick = mainTs.slice(start, end)
    expect(tick).toContain("renderRunningBanner()")
    expect(tick).not.toMatch(/^\s*renderFooter\(\)$/m)
    expect(tick).toContain("[data-running-timer], [data-seg-timer]")
  })

  test("muat turn sebelumnya mematikan anchoring sesaat (kompensasi tunggal)", () => {
    expect(mainTs).toContain("function suspendTranscriptScrollAnchor")
    expect(mainTs).toContain("suspendTranscriptScrollAnchor()")
    expect(mainTs).toContain('classList.add("anchor-off")')
    expect(mainTs).toContain('classList.remove("anchor-off")')
    // Kompensasi tetap satu kali, memakai tinggi sebelum/sesudah render.
    expect(mainTs).toContain(
      "elTranscript.scrollTop = prevTop + (elTranscript.scrollHeight - prevHeight)",
    )
  })

  test("restore scroll panel memakai batch read lalu satu write", () => {
    const start = mainTs.indexOf("const scrollTargets")
    expect(start).toBeGreaterThan(-1)
    const block = mainTs.slice(start, start + 700)
    expect(block).toContain("scrollTargets.push(")
    expect(block).toContain("for (const { box, top } of scrollTargets) box.scrollTop = top")
  })
})