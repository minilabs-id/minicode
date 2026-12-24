import { describe, expect, test } from "bun:test"
import { readText } from "./eol.ts"
import { resolve } from "node:path"
import {
  FALLBACK_MOTION_TOKENS,
  nextLiveRenderMinGapMs,
  parseCssTimeMs,
  resolveMotionTokens,
} from "../src/mainview/motion.ts"

const ROOT = resolve(import.meta.dir, "..")
const css = readText(resolve(ROOT, "src/mainview/styles.css"), "utf8")
const ts = readText(resolve(ROOT, "src/mainview/index.ts"), "utf8")

describe("kontrak token motion CSS <-> JS", () => {
  test("fallback JS sama dengan token :root di styles.css", () => {
    expect(css).toContain(`--dur-instant: ${FALLBACK_MOTION_TOKENS.instantMs}ms;`)
    expect(css).toContain(`--dur-fast: ${FALLBACK_MOTION_TOKENS.fastMs}ms;`)
    expect(css).toContain(`--dur-smooth: ${FALLBACK_MOTION_TOKENS.smoothMs}ms;`)
    expect(css).toContain(`--dur-exit: ${FALLBACK_MOTION_TOKENS.exitMs}ms;`)
    expect(css).toContain(`--dur-splash: ${FALLBACK_MOTION_TOKENS.splashMs}ms;`)
    expect(css).toContain(`--ease-out: ${FALLBACK_MOTION_TOKENS.easeOut};`)
    expect(css).toContain(`--ease-morph: ${FALLBACK_MOTION_TOKENS.easeMorph};`)
  })

  test("parseCssTimeMs menerima ms/s dan fallback aman untuk nilai rusak", () => {
    expect(parseCssTimeMs("90ms", 1)).toBe(90)
    expect(parseCssTimeMs("0.2s", 1)).toBe(200)
    expect(parseCssTimeMs(" 160ms ", 1)).toBe(160)
    expect(parseCssTimeMs("", 77)).toBe(77)
    expect(parseCssTimeMs("bukan-durasi", 77)).toBe(77)
    expect(parseCssTimeMs("-5ms", 77)).toBe(77)
  })

  test("resolveMotionTokens membaca custom property dengan fallback", () => {
    const values = new Map<string, string>([
      ["--dur-fast", "0.12s"],
      ["--ease-morph", "ease-in-out"],
    ])
    const tokens = resolveMotionTokens((name) => values.get(name) ?? "")
    expect(tokens.fastMs).toBe(120)
    expect(tokens.easeMorph).toBe("ease-in-out")
    expect(tokens.smoothMs).toBe(FALLBACK_MOTION_TOKENS.smoothMs)
    expect(tokens.exitMs).toBe(FALLBACK_MOTION_TOKENS.exitMs)
  })

  test("render pump adaptif menaikkan gap saat frame mahal dan meluruh saat ringan", () => {
    expect(nextLiveRenderMinGapMs(3, 0)).toBe(0)
    expect(nextLiveRenderMinGapMs(8, 0)).toBe(0)
    expect(nextLiveRenderMinGapMs(12, 0)).toBe(18)
    expect(nextLiveRenderMinGapMs(40, 0)).toBe(48)
    expect(nextLiveRenderMinGapMs(3, 24)).toBe(16)
    expect(nextLiveRenderMinGapMs(3, 8)).toBe(0)
    expect(nextLiveRenderMinGapMs(Number.NaN, 12)).toBe(12)
  })
})

describe("kontrak stabilitas motion render", () => {
  test("exit menunggu transitionend dengan fallback timer, bukan timer exact", () => {
    expect(ts).toContain('el.addEventListener("transitionend", onEnd)')
    expect(ts).toContain("Math.max(0, ms + 48)")
    expect(ts).toContain("getMotionTokens().exitMs")
    expect(ts).toContain("getMotionTokens().fastMs")
    expect(ts).toContain("getMotionTokens().instantMs")
    expect(ts).toContain("getMotionTokens().splashMs")
  })

  test("closing mematikan animation entrance agar transition keluar terlihat", () => {
    expect(css).toMatch(/\.modal-backdrop\.closing \{\s*animation: none;/)
    expect(css).toMatch(/\.modal-backdrop\.closing \.modal \{\s*animation: none;/)
    expect(css).toMatch(/\.dropdown\.closing \{\s*animation: none;/)
    expect(css).toMatch(/\.ctx-menu\.closing \{\s*animation: none;/)
    expect(css).toMatch(/\.scroll-bottom-btn\.closing \{\s*animation: none;/)
    expect(css).toMatch(/\.outage-banner\.closing,\s*\.watch-banner\.closing,\s*\.failure-banner\.closing \{\s*animation: none;/)
  })

  test("WAAPI memakai token dan membatalkan animasi layout sebelumnya", () => {
    expect(ts).toContain("function playLayoutAnimation(")
    expect(ts).toContain("activeLayoutAnimations.get(el)")
    expect(ts).toContain("prev.cancel()")
    expect(ts).not.toContain("MOTION_DURATION_MORPH")
    expect(ts).not.toContain("MOTION_EASE_MORPH")
  })

  test("render streaming memakai budget adaptif dan flush terminal", () => {
    expect(ts).toContain("nextLiveRenderMinGapMs(endedAt - startedAt, liveRenderMinGapMs)")
    expect(ts).toContain("scheduleLiveRender(isNearBottom(), terminalTurnEvent)")
  })

  test("lompatan scroll sangat jauh memakai auto, jarak dekat tetap smooth", () => {
    expect(ts).toContain("maxSmoothDistance = elTranscript.clientHeight * 2.5")
    expect(ts).toContain('behavior: smooth ? "smooth" : "auto"')
    expect(ts).toContain("syncDocFocusClass")
  })

  test("snap bottom melewati baca layout kedua dan pin tidak nested rAF", () => {
    expect(ts).toContain("updateScrollBottomBtn(0)")
    const start = ts.indexOf("function beginTranscriptBottomPin(")
    const end = ts.indexOf("function animateTranscriptSessionSwitch(", start)
    const block = ts.slice(start, end)
    expect(block.match(/requestAnimationFrame\(/g)?.length).toBe(1)
    expect(block).toContain("snapTranscriptToBottomNow()")
  })

  test("alur kalimat, footer geser, dan morph angka terpasang", () => {
    expect(ts).toContain("streamTailShapesOf")
    expect(ts).toContain("tryFinalizeStreamingAssistant")
    expect(ts).toContain("appendStreamFlowDelta")
    expect(ts).toContain("animateStreamTailBlock")
    expect(ts).toContain("wrapTypewriterTextNodes")
    expect(ts).toContain("unwrapTypewriterUnits")
    expect(ts).toContain("animateTurnFooterChange")
    expect(ts).toContain('elRunningBanner.querySelector<HTMLElement>(".running-banner-text")')
    expect(ts).toContain("morphToolCountHtml")
    expect(ts).toContain("renderMorphNumberHtml")
    expect(ts).toContain("snapshotRecapLayout")
    expect(ts).toContain("recapHtmlChanged")
    expect(ts).toContain("animateRecapTransition")
    expect(ts).toContain("data-recap-key")
    expect(ts).toContain('clipPath: "inset(0 100% 0 0)"')
    expect(ts).toContain("translateX(${job.dx}px)")
    expect(ts).toContain("dataset.runningLabel")
    expect(css).toContain(".num-morph.is-morphing")
    expect(css).toContain(".type-glyph")
    expect(css).toContain("@keyframes type-glyph-reveal")
    expect(css).toMatch(/@keyframes num-morph-in-up/)
    expect(css).toMatch(/@keyframes num-morph-out-down/)
    const morphKeyStart = css.indexOf("@keyframes num-morph-out-up")
    const morphKeyEnd = css.indexOf("@media", morphKeyStart)
    expect(morphKeyStart).toBeGreaterThan(-1)
    expect(css.slice(morphKeyStart, morphKeyEnd)).not.toContain("opacity")
    expect(css).not.toMatch(/\.tool-recap-num\s*\{[^}]*animation:/)
  })

  test("ambient weight dikurangi: blur runtime dihapus, timer/chevron statis", () => {
    expect(css).not.toContain("backdrop-filter")
    expect(css).toContain("body.doc-inactive")
    expect(css).toContain("animation-play-state: paused")
    expect(css).toMatch(/--dur-ambient:\s*3\.6s;/)
    expect(css).not.toContain("footer-timer-shimmer")
    expect(css).not.toMatch(/\.scroll-bottom-btn \.bi-icon::before \{[^}]*animation:\s*sheen-sweep/)
  })
})
