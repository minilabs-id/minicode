import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { inflateSync } from "node:zlib"
import { isAllowedExternalUrl, stageClipboardImage } from "../src/bun/daemon-manager.ts"
import {
  buildSessionTitlePrompt,
  deriveFallbackSessionTitle,
  normalizeSessionTitle,
} from "../../src/session/title.ts"
import {
  formatCompactErrorDetail,
  formatDenyReason,
  formatDiagnosticLogLine,
  formatFriendlyError,
  formatRetryBanner,
  formatToolFailureTag,
} from "../src/shared/errors.ts"
import {
  renderDeviconImgHtml,
  resolveDeviconForLang,
  resolveDeviconForPath,
  resolveDeviconForTool,
} from "../src/mainview/devicons.ts"
import {
  clampContextMenuPosition,
  clampSidebarWidth,
  computeDraggedSidebarWidth,
  computeKeyboardSidebarWidth,
  countArchivedSessions,
  deriveProviderIdFromBaseUrl,
  extractProviderSiteName,
  FOOTER_HIDE_ORDER,
  formatCompactCategoryLabel,
  formatDesktopAppVersion,
  formatToolDuration,
  formatTranscriptTurnAnnouncement,
  formatTurnDuration,
  formatModelDisplay,
  formatProviderDisplayName,
  groupSidebarSessions,
  groupSubagentHierarchy,
  hasSidebarSessionContent,
  listArchivedSidebarSessions,
  shouldShowHostedSidebarSession,
  summarizeTurnFooter,
  buildTurnDisplayBlocks,
  resolveRunningBannerView,
  resolveSidebarSessionTitle,
  resolveStatusUsage,
  resolveSidebarAutoOpen,
  selectHiddenFooterIds,
  sidebarAutoThresholds,
  sidebarAutoZone,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "../src/mainview/format.ts"
import {
  formatApprovalSummaryHtml,
  renderMarkdownHtml,
  renderMarkdownHtmlCached,
} from "../src/mainview/markdown.ts"
import {
  applyApprovalSettledToStore,
  applyAskSettledToStore,
  applyDomainEventToStore,
  applyLiveDeltaToStore,
  applyReplayBatchToStore,
  collectPromptHistory,
  compactDesktopCategory,
  createInitialDesktopStore,
  dropOptimisticUserTurn,
  findLatestRunningTurn,
  findTurnActivity,
  parseLogLine,
  hydrateFromSessionState,
  logTextOf,
  markDaemonDisconnectedInStore,
  pruneEmptyFailedTurnsAfterReplay,
  pushOptimisticUserTurn,
  reconcileLiveRunState,
  reconcileReplayedRunningTurns,
  removeTurnById,
  resetForReplay,
  resolveActiveRunStartedAt,
  setStreamPhase,
  summarizeToolGroup,
  turnHasVisibleWork,
  type DesktopActivityItem,
} from "../src/mainview/store.ts"

describe("Webview markdown renderer (XSS-safe)", () => {
  test("meng-escape HTML mentah dan menolak URL non-http(s)", () => {
    const md = `<script>alert(1)</script>\n\n[klik](javascript:alert(1)) [aman](https://minilabs.id)`
    const html = renderMarkdownHtml(md)
    expect(html).not.toContain("<script>")
    expect(html).toContain("&lt;script&gt;")
    expect(html).not.toMatch(/<a[^>]+javascript:/i)
    expect(html).not.toContain('data-external-url="javascript:')
    expect(html).toContain('data-external-url="https://minilabs.id"')
    expect(isAllowedExternalUrl("https://minilabs.id")).toBe(true)
    // Link eksternal tidak boleh membuka admin lokal / plaintext.
    expect(isAllowedExternalUrl("http://localhost:3000")).toBe(false)
    expect(isAllowedExternalUrl("https://127.0.0.1:8443")).toBe(false)
    expect(isAllowedExternalUrl("http://example.com")).toBe(false)
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false)
    expect(isAllowedExternalUrl("file:///C:/Windows/System32")).toBe(false)
  })

  test("merender blok kode, tabel pipe, dan heading", () => {
    const md = [
      "## Ringkasan",
      "",
      "| A | B |",
      "| --- | --- |",
      "| x | y |",
      "",
      "```ts",
      "const a = 1 < 2",
      "```",
    ].join("\n")
    const html = renderMarkdownHtml(md)
    expect(html).toContain("<h2")
    expect(html).toContain("<table class=\"md-table\">")
    expect(html).toContain("md-copy-btn")
    expect(html).toContain('data-copy-text="const a = 1 &lt; 2"')
    expect(html).toContain("tok-kw")
    expect(html).toContain("tok-num")
  })

  test("mendukung fence 4-backtick, list bersarang, URL kurung seimbang, autolink, dan _italic_", () => {
    const md = [
      "````md",
      "```ts",
      "const inside = true",
      "```",
      "````",
      "",
      "- induk",
      "  - anak",
      "- lanjut dengan _miring_ dan snake_case_var",
      "",
      "Lihat [wiki](https://en.wikipedia.org/wiki/Foo_(bar)) serta https://example.com/a_(b).",
    ].join("\n")
    const html = renderMarkdownHtml(md)
    expect(html).toContain("const inside = true")
    expect(html).toContain("<ul>" .replace("<ul>", '<ul class="md-list">'))
    expect(html).toContain("<li>anak</li>")
    expect(html).toContain("<em>miring</em>")
    expect(html).toContain("snake_case_var")
    expect(html).toContain('data-external-url="https://en.wikipedia.org/wiki/Foo_(bar)"')
    expect(html).toContain('data-external-url="https://example.com/a_(b)"')
  })

  test("item bernomor yang dipisah paragraf/bullet tetap memakai nomor aslinya", () => {
    const md = [
      "Temuan:",
      "",
      "1. Kritis — pertama",
      "Penjelasan paragraf.",
      "- bullet a",
      "- bullet b",
      "",
      "2. Kritis — kedua",
      "Penjelasan dua.",
      "",
      "3. Kritis — ketiga",
    ].join("\n")
    const html = renderMarkdownHtml(md)
    expect(html).toContain('<ol class="md-list"><li>Kritis — pertama</li></ol>')
    expect(html).toContain('<ol class="md-list" start="2"><li>Kritis — kedua</li></ol>')
    expect(html).toContain('<ol class="md-list" start="3"><li>Kritis — ketiga</li></ol>')
  })

  test("menjaga daftar bernomor yang dipisah baris kosong tetap satu urutan", () => {
    const html = renderMarkdownHtml(["1. Langkah satu", "", "1. Langkah dua", "", "1. Langkah tiga"].join("\n"))
    expect(html.match(/<ol class="md-list">/g)).toHaveLength(1)
    expect(html).toContain(
      '<ol class="md-list"><li>Langkah satu</li><li>Langkah dua</li><li>Langkah tiga</li></ol>',
    )
  })
})

describe("Pengumuman aksesibel transkrip Desktop", () => {
  test("memetakan status awal dan akhir turn sesuai bahasa UI", () => {
    expect(formatTranscriptTurnAnnouncement("running", "id")).toContain("sedang dibuat")
    expect(formatTranscriptTurnAnnouncement("completed", "id")).toContain("Jawaban selesai")
    expect(formatTranscriptTurnAnnouncement("failed", "en")).toContain("Response failed")
    expect(formatTranscriptTurnAnnouncement("cancelled", "id")).toContain("dihentikan")
  })
})

describe("Webview store reducer", () => {
  test("deduplikasi eventSeq, delta live, status tool, dan rekap", () => {
    const st = createInitialDesktopStore()
    resetForReplay(st, "live")
    // Delta live hanya diterima untuk sesi yang sudah dipilih (audit H5).
    st.pendingSid = "x"
    applyDomainEventToStore(st, 1, "LIVE", {
      type: "user.message",
      turnId: 1,
      ts: 1000,
      text: "halo",
    })
    applyDomainEventToStore(st, 2, "LIVE", {
      type: "turn.started",
      turnId: 1,
      ts: 1001,
    })
    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, textDelta: "hai " })
    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, textDelta: "dunia" })
    applyDomainEventToStore(st, 3, "LIVE", {
      type: "tool.started",
      turnId: 1,
      ts: 1002,
      toolCallId: "t1",
      identity: { origin: "builtin", name: "read_file", qualified: "read_file" },
      argsSummary: { target: "README.md" },
    })
    applyDomainEventToStore(st, 4, "LIVE", {
      type: "tool.completed",
      turnId: 1,
      ts: 2002,
      toolCallId: "t1",
      durationMs: 1000,
      summary: "ok",
    })
    // Duplikat seq harus diabaikan.
    applyDomainEventToStore(st, 4, "LIVE", {
      type: "tool.failed",
      turnId: 1,
      ts: 2500,
      toolCallId: "t1",
      message: "duplikat",
    })
    applyDomainEventToStore(st, 5, "LIVE", {
      type: "turn.completed",
      turnId: 1,
      ts: 3001,
      summary: { durationMs: 2000 },
    })

    expect(st.turns).toHaveLength(1)
    expect(st.turns[0]!.assistantText).toBe("hai dunia")
    expect(st.turns[0]!.activities[0]!.status).toBe("completed")
    expect(st.turns[0]!.recapText).toBe("1 read · 2s")
  })

  test("menjaga urutan segmen kronologis narasi -> tool -> narasi -> tool -> jawaban akhir", () => {
    const st = createInitialDesktopStore()
    resetForReplay(st, "live")
    st.pendingSid = "x"
    applyDomainEventToStore(st, 1, "LIVE", { type: "user.message", turnId: 1, ts: 1000, text: "cek file" })
    applyDomainEventToStore(st, 2, "LIVE", { type: "turn.started", turnId: 1, ts: 1001 })

    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, textDelta: "Langkah 1: baca A." })
    applyDomainEventToStore(st, 3, "LIVE", {
      type: "tool.started",
      turnId: 1,
      ts: 1010,
      toolCallId: "t1",
      identity: { origin: "builtin", name: "read_file", qualified: "read_file" },
      argsSummary: { target: "a.ts" },
    })
    applyDomainEventToStore(st, 4, "LIVE", {
      type: "tool.completed",
      turnId: 1,
      ts: 1020,
      toolCallId: "t1",
      durationMs: 10,
      summary: "ok",
    })

    // Step 2: narasi baru setelah tool t1, lalu tool t2
    applyDomainEventToStore(st, 5, "LIVE", { type: "step.started", turnId: 1, step: 1, ts: 1030 })
    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, textDelta: "Langkah 2: baca B." })
    applyDomainEventToStore(st, 6, "LIVE", {
      type: "tool.started",
      turnId: 1,
      ts: 1040,
      toolCallId: "t2",
      identity: { origin: "builtin", name: "grep", qualified: "grep" },
      argsSummary: { target: "foo" },
    })
    // Tool anak dari subagent tidak boleh mengotori daftar root segmen
    applyDomainEventToStore(st, 7, "LIVE", {
      type: "tool.started",
      turnId: 1,
      ts: 1045,
      toolCallId: "t_child",
      identity: { origin: "builtin", name: "glob", qualified: "glob" },
      argsSummary: { target: "*.ts" },
      parentLink: { parentToolCallId: "t2", label: "Explore" },
    })
    applyDomainEventToStore(st, 8, "LIVE", {
      type: "tool.completed",
      turnId: 1,
      ts: 1050,
      toolCallId: "t2",
      durationMs: 10,
      summary: "ok",
    })

    // Step 3: jawaban akhir & model.completed tidak boleh menghapus narasi Step 1 & Step 2
    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, textDelta: "Semua selesai." })
    applyDomainEventToStore(st, 9, "LIVE", {
      type: "model.completed",
      turnId: 1,
      ts: 1060,
      text: "Semua selesai.",
    })
    applyDomainEventToStore(st, 10, "LIVE", {
      type: "turn.completed",
      turnId: 1,
      ts: 1070,
      summary: { durationMs: 70 },
    })

    const segs = st.turns[0]!.segments
    expect(segs.map((s) => s.kind)).toEqual(["text", "tools", "text", "tools", "text"])
    expect((segs[0] as { text: string }).text).toBe("Langkah 1: baca A.")
    expect((segs[2] as { text: string }).text).toBe("Langkah 2: baca B.")
    expect((segs[4] as { text: string }).text).toBe("Semua selesai.")
    expect(st.turns[0]!.childActivities).toHaveLength(1)
    expect(st.turns[0]!.activities).toHaveLength(2)
  })

  test("mempertahankan narasi antar-step setelah hydrate + subscribe replay", () => {
    const st = createInitialDesktopStore()
    hydrateFromSessionState(st, {
      daemon: { alive: true, cwd: "/tmp", port: 1234, incarnation: "inc", pid: 1, connected: true },
      live: {
        sid: "s1",
        cwd: "/tmp",
        workMode: "DISCUSS",
        permissionMode: "auto",
        model: "m1",
        contextTokens: 0,
        contextWindow: 1000,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        runState: { runId: null, status: "COMPLETED" },
        toolsCount: 1,
        openApprovals: [],
        openAsks: [],
        startupNotices: [],
      },
      messages: [
        { role: "user", content: "analisa" },
        {
          role: "assistant",
          content: "Baca berkas X dulu.",
          toolCalls: [{ id: "tc1", name: "read_file", arguments: { path: "x.ts" } }],
        },
        { role: "tool", toolCallId: "tc1", name: "read_file", content: "ok" },
        { role: "assistant", content: "Analisa X selesai." },
      ],
      turns: [],
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
      lang: "id",
    })

    resetForReplay(st, "replay")
    applyDomainEventToStore(st, 1, "REPLAY", { type: "user.message", turnId: 1, ts: 10, text: "analisa" })
    applyDomainEventToStore(st, 2, "REPLAY", { type: "turn.started", turnId: 1, ts: 11 })
    applyDomainEventToStore(st, 3, "REPLAY", {
      type: "tool.started",
      turnId: 1,
      ts: 12,
      toolCallId: "tc1",
      identity: { origin: "builtin", name: "read_file", qualified: "read_file" },
      argsSummary: { target: "x.ts" },
    })
    applyDomainEventToStore(st, 4, "REPLAY", {
      type: "tool.completed",
      turnId: 1,
      ts: 50,
      toolCallId: "tc1",
      durationMs: 38,
      summary: "ok",
    })
    applyDomainEventToStore(st, 5, "REPLAY", {
      type: "model.completed",
      turnId: 1,
      ts: 60,
      text: "Analisa X selesai.",
    })
    applyDomainEventToStore(st, 6, "REPLAY", {
      type: "turn.completed",
      turnId: 1,
      ts: 70,
      summary: { durationMs: 60 },
    })
    setStreamPhase(st, "live")

    const segs = st.turns[0]!.segments
    expect(segs.map((s) => s.kind)).toEqual(["text", "tools", "text"])
    expect((segs[0] as { text: string }).text).toBe("Baca berkas X dulu.")
    expect((segs[2] as { text: string }).text).toBe("Analisa X selesai.")
  })

  test("chunk thinking berselang-seling tidak membelah narasi dalam satu step", () => {
    const st = createInitialDesktopStore()
    resetForReplay(st, "live")
    st.pendingSid = "x"
    applyDomainEventToStore(st, 1, "LIVE", { type: "user.message", turnId: 1, ts: 100, text: "tes" })
    applyDomainEventToStore(st, 2, "LIVE", { type: "turn.started", turnId: 1, ts: 101 })
    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, thinkingDelta: "pikir A " })
    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, textDelta: "Saya mel" })
    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, thinkingDelta: "pikir B" })
    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, textDelta: "anjutkan." })

    const segs = st.turns[0]!.segments
    expect(segs.map((s) => s.kind)).toEqual(["thinking", "text"])
    expect((segs[0] as { text: string }).text).toBe("pikir A pikir B")
    expect((segs[1] as { text: string }).text).toBe("Saya melanjutkan.")
  })

  test("hydrate yang datang setelah replay tetap menjaga durationMs dan narasi antar-step", () => {
    const st = createInitialDesktopStore()
    resetForReplay(st, "replay")
    applyDomainEventToStore(st, 1, "REPLAY", { type: "user.message", turnId: 1, ts: 10, text: "analisa" })
    applyDomainEventToStore(st, 2, "REPLAY", { type: "turn.started", turnId: 1, ts: 11 })
    applyDomainEventToStore(st, 3, "REPLAY", {
      type: "tool.started",
      turnId: 1,
      ts: 12,
      toolCallId: "tc1",
      identity: { origin: "builtin", name: "read_file", qualified: "read_file" },
      argsSummary: { target: "x.ts" },
    })
    applyDomainEventToStore(st, 4, "REPLAY", {
      type: "tool.completed",
      turnId: 1,
      ts: 50,
      toolCallId: "tc1",
      durationMs: 38,
      summary: "ok",
    })
    applyDomainEventToStore(st, 5, "REPLAY", {
      type: "model.completed",
      turnId: 1,
      ts: 60,
      text: "Analisa selesai.",
    })
    applyDomainEventToStore(st, 6, "REPLAY", {
      type: "turn.completed",
      turnId: 1,
      ts: 70,
      summary: { durationMs: 60 },
    })
    setStreamPhase(st, "live")

    hydrateFromSessionState(st, {
      daemon: { alive: true, cwd: "/tmp", port: 1234, incarnation: "inc", pid: 1, connected: true },
      live: {
        sid: "s1",
        cwd: "/tmp",
        workMode: "DISCUSS",
        permissionMode: "auto",
        model: "m1",
        contextTokens: 0,
        contextWindow: 1000,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        runState: { runId: null, status: "COMPLETED" },
        toolsCount: 1,
        openApprovals: [],
        openAsks: [],
        startupNotices: [],
      },
      messages: [
        { role: "user", content: "analisa" },
        {
          role: "assistant",
          content: "Baca X dulu.",
          toolCalls: [{ id: "tc1", name: "read_file", arguments: '{"path":"x.ts"}' }],
        },
        { role: "tool", toolCallId: "tc1", name: "read_file", content: "ok" },
        { role: "assistant", content: "Analisa selesai." },
      ],
      turns: [],
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
      lang: "id",
    })

    const segs = st.turns[0]!.segments
    expect(segs.map((s) => s.kind)).toEqual(["text", "tools", "text"])
    expect((segs[0] as { text: string }).text).toBe("Baca X dulu.")
    expect(st.turns[0]!.activities[0]!.durationMs).toBe(38)
    expect(st.turns[0]!.activities[0]!.target).toBe("x.ts")
  })

  test("stageClipboardImage memvalidasi MIME dan menulis gambar temporer", () => {
    const bad = stageClipboardImage({ mimeType: "image/svg+xml", base64: "PHN2Zz4=" })
    expect(bad.ok).toBe(false)

    const tinyPngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64")
    const ok = stageClipboardImage({ mimeType: "image/png", base64: tinyPngB64, name: "shot" })
    expect(ok.ok).toBe(true)
    expect(ok.path?.endsWith(".png")).toBe(true)
    if (ok.path) rmSync(ok.path, { force: true })
  })

  test("collectPromptHistory dan formatApprovalSummaryHtml bekerja aman", () => {
    const st = createInitialDesktopStore()
    st.durableTurns = [
      { ordinal: 1, turnId: 1, prompt: "pertama", ts: 1, eventSeq: 1 },
      { ordinal: 2, turnId: 2, prompt: "kedua", ts: 2, eventSeq: 2 },
    ]
    resetForReplay(st, "live")
    applyDomainEventToStore(st, 3, "LIVE", { type: "user.message", turnId: 3, ts: 3, text: "ketiga" })
    const hist = collectPromptHistory(st, ["kedua", "keempat"])
    expect(hist).toEqual(["pertama", "kedua", "ketiga", "kedua", "keempat"])

    const diffHtml = formatApprovalSummaryHtml("$ echo <ok>\n- old\n+ new")
    expect(diffHtml).toContain("diff-line cmd")
    expect(diffHtml).toContain("&lt;ok&gt;")
    expect(diffHtml).toContain("diff-line del")
    expect(diffHtml).toContain("diff-line add")
  })

  test("styles.css memakai scrollbar area cengkeram 6px bergaris visual 2px tanpa override scrollbar-width", () => {
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    expect(css).toContain("*::-webkit-scrollbar")
    expect(css).toContain("width: 6px;")
    expect(css).toContain("height: 6px;")
    // Garis visual tetap 2px: border transparan 2px + background-clip content-box.
    expect(css).toMatch(/\*::-webkit-scrollbar-thumb\s*\{[^}]*border:\s*2px solid transparent;[^}]*background-clip:\s*content-box;/s)
    expect(css).toContain("*::-webkit-scrollbar-button")
    expect(css).toContain(".transcript > *")
    expect(css).not.toMatch(/\bscrollbar-width\s*:/)
    expect(css).not.toMatch(/\bscrollbar-color\s*:/)
  })

  test("UI desktop tetap flat untuk pointer, tetapi fokus keyboard dan tombol ikon dapat diakses", () => {
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    const ts = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    const cfg = readFileSync(resolve(import.meta.dir, "..", "electrobun.config.ts"), "utf8")

    expect(html).toContain("./bootstrap-icons.min.css")
    expect(cfg).toContain("bootstrap-icons.min.css")
    expect(cfg).toContain("bootstrap-icons.woff2")
    const fontSrc = resolve(
      import.meta.dir,
      "..",
      "node_modules/bootstrap-icons/font/fonts/bootstrap-icons.woff2",
    )
    expect(readFileSync(fontSrc).byteLength).toBeGreaterThan(100_000)

    // Fokus keyboard tetap terlihat lewat warna, tanpa ring/frame yang bertentangan dengan gaya flat.
    const cssClean = css.replace(/\/\*[\s\S]*?\*\//g, "")
    expect(cssClean).toMatch(/button,\s*input,\s*textarea,\s*select,\s*\[tabindex\]\s*\{\s*outline:\s*none;/s)
    expect(cssClean).toMatch(/:focus-visible\s*\{[^}]*outline:\s*none;/s)
    expect(cssClean).toMatch(/button:focus-visible,[\s\S]*?\{[^}]*color:\s*var\(--text-strong\);/)
    expect(cssClean).not.toContain("box-shadow")
    expect(cssClean).toMatch(/\.composer-input:focus-visible\s*\{[^}]*outline:\s*none;/s)
    expect(cssClean).toMatch(/\.user-prompt-actions\s*\{[^}]*display:\s*flex;/s)
    expect(cssClean).not.toMatch(/\.user-row:hover \.user-prompt-actions/)
    expect(cssClean).toMatch(/\.user-prompt-action:focus-visible\s*\{[^}]*color:\s*var\(--text-strong\);/s)
    expect(cssClean).toMatch(/\.user-text\s*\{[^}]*color:\s*var\(--text-prompt\);/s)
    expect(cssClean).not.toMatch(/\.user-line\s*\{[^}]*background:/s)
    expect(cssClean).toMatch(/\.user-row\s*\{[^}]*justify-content:\s*flex-start;/s)
    expect(cssClean).toMatch(/\.composer-box:focus-within\s*\{[^}]*outline:\s*none;/s)
    expect(ts).toContain('data-copy-prompt="${turn.turnId}"')
    expect(ts).not.toContain("data-reuse-prompt")
    expect(ts).toContain('data-undo-prompt="${turnOrdinal}"')
    expect(ts).toContain('doRewind("undo", ordinal)')
    expect(ts).not.toMatch(/outline\s*:/)
    expect(ts).not.toMatch(/border-top\s*:/)
    expect(ts).toContain('attachBtn.setAttribute("aria-label"')
    expect(ts).toContain('btn.setAttribute("aria-label", tr("Hentikan run", "Stop run"))')
    expect(ts).toContain('btn.setAttribute("aria-label", tr("Arahkan langkah berikutnya", "Steer next step"))')
    expect(ts).toContain('btn.setAttribute("aria-label", tr("Kirim pesan", "Send message"))')

    // Ikon dibundel dari Bootstrap Icons; nama aksesibel tetap di kontrolnya.
    expect(html).toContain('class="bi bi-layout-sidebar bi-icon"')
    expect(ts).toContain("function biIcon(")
    for (const oldSym of ["⚙", "✦", "●", "○", "■", "↳"]) {
      expect(html).not.toContain(oldSym)
      expect(ts).not.toContain(oldSym)
    }
  })

  test("kontrak Settings: empat tab, pencarian model, konteks/reasoning, dan provider", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")

    const tabBuilder = mainTs.slice(mainTs.indexOf("function getSettingsTabs"), mainTs.indexOf("function restoreFocusAfterModal"))
    const tabs = tabBuilder.match(/id: "(workspace|models|providers|help)"/g) ?? []
    expect(tabs).toHaveLength(4)
    const orderedTabs = [...tabBuilder.matchAll(/id: "(workspace|models|providers|sessions|status|help)"/g)].map(
      (m) => m[1],
    )
    expect(orderedTabs).toEqual(["workspace", "models", "providers", "help"])
    expect(tabBuilder).not.toContain('id: "sessions"')
    expect(tabBuilder).not.toContain('id: "status"')
    expect(tabBuilder).toContain('group: "workspace"')
    expect(tabBuilder).not.toContain('group: "system"')
    expect(tabBuilder).toContain('group: "help"')
    expect(tabBuilder).toContain('key: "4"')
    expect(tabBuilder).not.toContain('key: "5"')
    expect(tabBuilder).not.toContain('key: "6"')
    expect(mainTs).not.toContain("Alt+1..6")
    expect(mainTs).toContain("Alt+1..4")
    expect(mainTs).toContain('class="settings-side-group"')
    expect(mainTs).toContain('class="settings-side-label"')
    expect(mainTs).toContain('isEn ? "Permission mode" : "Mode izin"')
    expect(mainTs).toContain('isEn ? "Version" : "Versi"')
    const workspaceStart = mainTs.indexOf(
      'if (tab === "workspace") {',
      mainTs.indexOf("function renderSettingsPane("),
    )
    const workspacePane = mainTs.slice(
      workspaceStart,
      mainTs.indexOf('} else if (tab === "models" || tab === "providers") {', workspaceStart),
    )
    expect(workspacePane).not.toContain("Active repository")
    expect(workspacePane).not.toContain("Repositori aktif")
    expect(workspacePane).not.toContain("Background service")
    expect(workspacePane).not.toContain("Layanan latar")
    expect(workspacePane).not.toContain("Tool access")
    expect(mainTs).toContain('isEn ? "Keyboard shortcuts" : "Pintasan keyboard"')
    expect(css).toContain(".settings-side-group")
    expect(css).toContain(".settings-side-label")
    expect(mainTs).toContain('<span class="settings-title">')
    expect(mainTs).not.toContain('settings-title">${biIcon("gear")}')
    expect(css).toMatch(/\.settings-pane \.input-box \{[^}]*background: var\(--surface-inset\)/)
    expect(css).toMatch(/\.model-search-control \{[^}]*background: var\(--surface-inset\)/)
    expect(css).toMatch(/\.provider-form \{[^}]*max-width: 560px/)
    expect(css).toMatch(/\.modal\.settings-modal \{[^}]*width: min\(640px, 100%\)[^}]*height: min\(480px, 100%\)/)
    expect(css).toContain(".settings-card .pane-section-title,")
    expect(css).toMatch(/\.settings-pane \.f-meta \{[^}]*font-size: var\(--font-xs\)/)
    expect(css).toMatch(/\.settings-pane \.field-row strong \{[^}]*font-weight: 500/)
    expect(css).toMatch(/\.provider-info strong \{[^}]*font-size: var\(--font-sm\)/)
    expect(css).toMatch(/\.model-option-text strong \{[^}]*font-size: var\(--font-sm\)/)
    expect(mainTs).toContain("model-list-title")
    expect(mainTs).not.toContain("kbd-group-title")
    expect(mainTs).not.toContain('class="settings-card kbd-group"')
    expect(mainTs).toContain('<section class="settings-card"><div class="kbd-grid">')
    expect(css).toMatch(/\.settings-pane kbd \{[^}]*background: transparent/)
    expect(mainTs).toContain('isEn ? "All models" : "Semua model"')
    expect(mainTs).toContain('role="tablist" aria-orientation="${settingsNavOrientation}"')
    expect(mainTs).toContain('role="tabpanel" aria-labelledby="settings-tab-${tab}"')
    expect(mainTs).toContain('window.matchMedia("(max-width: 680px)").matches ? "horizontal" : "vertical"')

    expect(mainTs).toContain("data-toggle-model-search")
    // Search kini tombol di kanan judul; klik membuka field tanpa tombol X,
    // keluar lewat blur/klik area lain/Esc tanpa re-render pane.
    expect(mainTs).toContain("modelSearchOpen = true")
    expect(mainTs).toContain("modelSearchOpen = false")
    expect(mainTs).toContain("modelFilterQuery = \"\"")
    expect(mainTs).toContain('renderSettingsPane("models", true)')
    expect(mainTs).toContain('id="model-recent"')
    expect(mainTs).toContain("a.provider.localeCompare(b.provider)")
    expect(mainTs).toContain("contextWindowTokens")
    expect(mainTs).toContain("reasoningOptions")
    expect(mainTs).toContain('action: "model.reasoning"')
    expect(mainTs).toContain('id="model-panel-providers"')
    expect(mainTs).toContain('id="p-add"')
    expect(mainTs).toContain('id="p-cancel-edit"')
    expect(mainTs).toContain('id="p-save"')
    expect(mainTs).toContain('id="p-url"')
    expect(mainTs).toContain('id="p-key"')
    expect(mainTs).toContain('for="p-url">Base URL</label>')
    expect(mainTs).toContain('for="p-key">API Key</label>')
    expect(mainTs).toContain('id="p-key-eye"')
    expect(mainTs).toContain('biIcon(providerSaving ? "arrow-repeat spin" : "floppy2-fill")')
    expect(mainTs).toContain('providerSaving ? (isEn ? "Saving…" : "Menyimpan…") : "Save"')
    expect(mainTs).not.toContain("Save provider")
    expect(mainTs).not.toContain("Simpan provider")
    expect(mainTs).not.toContain("Save changes")
    expect(mainTs).not.toContain("Simpan perubahan")
    expect(css).toMatch(/\.provider-form-actions \{[^}]*justify-content: flex-end/)
    expect(css).toMatch(/\.provider-key-eye \{[^}]*color: #fff/)
    expect(mainTs).not.toContain("gsap")
    expect(mainTs).not.toContain("Flip.getState")
    expect(mainTs).toContain("providerFormMorph")
    expect(mainTs).toContain('providerFormMorph = "enter"')
    expect(mainTs).toContain('providerFormMorph = "leave"')
    expect(mainTs).toContain("providerDrillClass")
    expect(css).toContain(".provider-drill-enter")
    expect(css).toContain(".provider-drill-leave")
    expect(css).toContain("@keyframes provider-drill-enter")
    expect(css).toContain("@keyframes provider-drill-leave")
    // DTO provider tidak lagi membawa `auth` (dihapus di shared/rpc.ts); payload
    // simpan cukup id/baseUrl/apiKey/models.
    expect(mainTs).toContain('action: "provider.save"')
    expect(mainTs).not.toContain('auth: "apikey"')
    expect(mainTs).toContain("const isProviderFormVisible = providerFormOpen || Boolean(editingProviderId)")
    expect(mainTs).not.toContain("data-p-auth")
    expect(mainTs).not.toContain('id="p-id"')
    expect(mainTs).not.toContain('id="p-models"')
    expect(mainTs).toContain("pendingDeleteProviderId")
    expect(mainTs).not.toContain("isProviderDeleteVisible")
    expect(mainTs).not.toContain("provider-delete-card")
    expect(mainTs).toContain("provider-row-confirming")
    expect(mainTs).toContain("data-delete-cancel")
    expect(mainTs).toContain("data-delete-confirm")
    expect(mainTs).not.toContain('id="p-delete-cancel"')
    expect(mainTs).not.toContain('id="p-delete-confirm"')
    expect(mainTs).toContain("Menghapus…")
    expect(mainTs).toMatch(/data-edit-prov=.*biIcon\("pen"\)/)
    expect(mainTs).toContain("findSidebarSessionButtons")
    expect(mainTs).toContain("provider-state provider-state-normal")
    expect(mainTs).toContain("provider-state provider-state-confirm")
    expect(mainTs).toContain("fillProviderRow")
    expect(mainTs).not.toContain("morphProviderRow")
    expect(mainTs).not.toContain("initialConfirmRow")
    expect(mainTs).toContain('row.classList.toggle("provider-row-confirming", confirming)')
    expect(mainTs).toContain('normalLayer.toggleAttribute("inert", confirming)')
    expect(mainTs).toContain('confirmLayer.toggleAttribute("inert", !confirming)')
    expect(mainTs).toContain("row.onkeydown = (e) =>")
    expect(mainTs).not.toContain("opacity: 0.78")
    expect(css).not.toContain(".provider-delete-card")
    expect(css).not.toContain(".is-surface-morphing")
    expect(css).toContain(".provider-state")
    expect(css).toMatch(/\.provider-state \{[^}]*transition: transform var\(--dur-smooth\) var\(--ease-morph\)/)
    expect(css).toMatch(/\.provider-row-confirming \.provider-state-normal \{[^}]*transform: translateY\(-100%\)/)
    expect(css).toMatch(/\.provider-row-confirming \.provider-state-confirm \{[^}]*transform: translateY\(0\)/)
    expect(css).toMatch(/\.provider-state-confirm \{[^}]*transform: translateY\(100%\)/)
    expect(css).toContain("prefers-reduced-motion: reduce")
    expect(css).toMatch(/\.provider-state \{\s*transition-duration: 0\.01ms/)
    expect(css).toContain("--ease-morph: cubic-bezier(0.4, 0, 0.2, 1)")
    expect(mainTs).toContain("MOTION_EASE_MORPH = \"cubic-bezier(0.4, 0, 0.2, 1)\"")
    expect(mainTs).toContain("MOTION_DURATION_MORPH = 200")
    expect(mainTs).toContain("sessionRowContentSig")
    expect(mainTs).toContain("row.dataset.contentSig")
    expect(mainTs).toContain("animateTranscriptSessionSwitch")
    expect(mainTs).toContain("const sessionChanged = Boolean(")
    expect(mainTs).toContain('[{ transform: "translateY(4px)" }, { transform: "translateY(0)" }]')
    expect(mainTs).toContain("row.className = `sb-sess-item sb-live-item running")
    expect(mainTs).toContain('if (it.isCurrent) openBtn.setAttribute("aria-current", "page")')
    expect(css).toContain(".sb-live:not(.hidden)")
    expect(css).toContain("@keyframes sb-live-enter")
    expect(css).toContain("@keyframes sb-live-row-enter")
    expect(css).toContain("position: absolute;\n  left: 8px;\n  right: 8px;\n  bottom: 1px;")
    expect(css).not.toContain("filter: blur(1.5px)")
    expect(css).toMatch(/\.settings-pane\[data-enter="1"\] \.settings-page-body > \* \{[^}]*var\(--ease-morph\)/)
    expect(css).not.toContain("settings-pane-rise var(--dur-smooth) var(--ease-out) both")
    expect(css).toMatch(/\.model-search-slot \{[^}]*transition: width[^;]*--ease-morph/)
    expect(css).toMatch(/\.app-sidebar \{[\s\S]*?width var\(--dur-smooth\) var\(--ease-morph\)/)
    expect(css).toContain("@keyframes toast-rise")
    expect(css).toMatch(/\.ctx-bar-fill \{[^}]*transition: transform var\(--dur-smooth\) var\(--ease-morph\)/)
    expect(mainTs).toContain("`Remove ${provLabel}?")
    expect(mainTs).toContain('data-rm-prov=')
    // Meta baris provider menyertakan jumlah model (dihitung dari daftar models).
    expect(mainTs).toContain("modelCountLabel")
    expect(mainTs).toContain(
      `<span class="provider-meta">\${escapeHtml(p.baseUrl)} · \${modelCountLabel}</span>`,
    )
    expect(mainTs).not.toContain("key ready")
    expect(mainTs).toContain("let providerSyncing = false")
    expect(mainTs).toContain('id="p-sync"')
    expect(mainTs).toContain("providerSyncing ? \"spin\" : \"\"")
    expect(mainTs).toContain("Menyinkronkan…")
    expect(mainTs).toContain("aria-busy=")
    expect(mainTs).toContain('data-model-count="${modelCount}"')
    expect(css).toContain(".model-search-control")
    expect(css).toContain(".model-search-toggle")
    expect(css).toContain(".model-search-slot")
    expect(css).not.toContain(".model-search-clear")
    expect(mainTs).not.toContain("model-search-clear")
    expect(css).toContain(".settings-version-value")
    expect(css).toContain(".provider-form")
    expect(css).toContain(".provider-field")
    expect(css).toContain(".provider-form-error")
    expect(css).not.toContain(".provider-auth")
    expect(mainTs).toContain('class="provider-form-error" role="alert"')
    // PermissionMode tidak boleh menyentuh WorkMode: BUILD tetap aktif saat
    // unrestricted dimatikan/diubah. Tak ada lagi backup WorkMode lama.
    expect(mainTs).not.toContain("workModeBeforeUnrestricted")
    const togglePermissionSource = mainTs.slice(
      mainTs.indexOf("async function togglePermissionMode"),
      mainTs.indexOf("type SettingsTab"),
    )
    expect(togglePermissionSource).toContain("permissionMode: next")
    expect(togglePermissionSource).not.toContain("workMode")

    // ID provider diturunkan otomatis dari Base URL termasuk localhost/IP.
    expect(deriveProviderIdFromBaseUrl("https://api.openai.com/v1")).toBe("openai")
    expect(deriveProviderIdFromBaseUrl("https://openrouter.ai/api/v1")).toBe("openrouter")
    expect(deriveProviderIdFromBaseUrl("http://localhost:11434/v1")).toBe("localhost-11434")
    expect(deriveProviderIdFromBaseUrl("http://127.0.0.1:8000/v1")).toBe("127-0-0-1-8000")
    expect(deriveProviderIdFromBaseUrl("   ")).toBe("")

    // Tab Umum (workspace) menampilkan versi aplikasi Desktop dalam bahasa id/en.
    expect(formatDesktopAppVersion("0.70.4")).toBe("v0.70.4")
    expect(formatDesktopAppVersion("V0.70.4")).toBe("v0.70.4")
    expect(formatDesktopAppVersion("  ")).toBe("—")
    expect(formatDesktopAppVersion(undefined)).toBe("—")
    expect(mainTs).toContain('isEn ? "Version" : "Versi"')
    expect(mainTs).toContain('id="settings-app-version"')
    expect(mainTs).not.toContain('id="settings-app-version-meta"')
    expect(mainTs).not.toContain("update-progress")
    expect(mainTs).toContain("Memeriksa…")
    expect(mainTs).toContain("Sudah versi terbaru")
    expect(mainTs).toContain("Pembaruan${next} tersedia")
    expect(mainTs).toContain("Update rejected: security pin mismatch")
    // Permukaan izin modern hanya AUTO/ASK: toggle footer bergantian auto↔ask
    // (mode legacy unrestricted diarahkan ke ask), tanpa wizard Mode Bebas.
    expect(mainTs).toContain("async function togglePermissionMode()")
    expect(mainTs).toContain('if (current === "auto") next = "ask"')
    expect(mainTs).toContain('else if (current === "ask") next = "auto"')
    expect(mainTs).toContain('else if (current === "unrestricted") next = "ask"')
    expect(mainTs).not.toContain("applyUnrestrictedMode")
    expect(mainTs).toContain("normalizeDesktopPermissionMode(pm) === \"ask\"")
    expect(mainTs).toContain('tr("Tanya", "Ask") : tr("Otomatis", "Auto")')
    expect(mainTs).not.toContain("data-activate-unrestricted")
    expect(mainTs).not.toContain("data-continue-unrestricted")
    expect(mainTs).not.toContain("data-grant-access")
    const bunTs = readFileSync(resolve(import.meta.dir, "..", "src", "bun", "index.ts"), "utf8")
    expect(bunTs).toContain("appVersion: desktopAppVersion")
    expect(bunTs).toContain("currentVersion")

    // Fallback tipe Electrobun untuk checkout CI bersih tetap mencakup Updater & release.
    const bunTypes = readFileSync(resolve(import.meta.dir, "..", "types", "electrobun", "bun.d.ts"), "utf8")
    const idxTypes = readFileSync(resolve(import.meta.dir, "..", "types", "electrobun", "index.d.ts"), "utf8")
    expect(bunTypes).toContain("export const Updater:")
    expect(bunTypes).toContain("version(): Promise<string>")
    expect(idxTypes).toContain("release?: Record<string, unknown>")

    // Klik kanan native custom: cegah menu browser, dukung posisi aman viewport & menu kontekstual.
    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    expect(html).toContain('id="app-context-menu" class="ctx-menu hidden" role="menu" tabindex="-1"')
    expect(mainTs).toContain('document.addEventListener("contextmenu"')
    expect(mainTs).toContain('elContextMenu.addEventListener("mousedown"')
    expect(mainTs).toContain("buildContextMenuItems")
    expect(mainTs).toContain("attachClipboardImageBlob")
    expect(mainTs).toContain("insertComposerPastedText")
    expect(mainTs).toContain("findPasteHitAtCaret")
    expect(mainTs).toContain("findPasteHitForSelection")
    expect(mainTs).toContain("expandComposerPasteHit")
    expect(css).toContain(".ctx-menu")
    expect(css).toMatch(/\.ctx-menu\s*\{[^}]*z-index:\s*80;/s)
    expect(css).toContain(".ctx-menu-item")
    expect(mainTs).toContain("animateContextMenuMorph")
    expect(mainTs).toContain('elContextMenu.style.width = `${beforeRect.width}px`')
    expect(mainTs).toContain("Delete this session?")
    expect(mainTs).not.toContain("History is gone for good.")
    expect(mainTs).not.toContain("Riwayatnya hilang permanen.")
    expect(css).toContain(".inline-confirm-actions")
    expect(css).toMatch(/#app-context-menu \.inline-confirm \{[^}]*flex-direction: column/)
    expect(css).toContain(".ctx-menu.is-morphing")
    expect(css).toContain("@keyframes ctx-confirm-soft")
    expect(clampContextMenuPosition(100, 120, 180, 140, 1280, 720)).toEqual({ left: 100, top: 120 })
    expect(clampContextMenuPosition(1250, 700, 180, 140, 1280, 720)).toEqual({ left: 1070, top: 560 })
    expect(clampContextMenuPosition(4, 4, 180, 140, 200, 160)).toEqual({ left: 8, top: 8 })
  })

  test("kontrak composer: semua berkas, copy/undo prompt, pemulihan turn gagal bersih, & bebas [replay]", () => {
    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    const recovery = mainTs.slice(
      mainTs.indexOf("function recoverPromptAfterTerminalTurn"),
      mainTs.indexOf("async function submitComposer"),
    )

    expect(html).toContain('id="failure-banner"')
    expect(mainTs).toContain("rpc.request.pickFiles({ sid })")
    expect(mainTs).toContain("rpc.request.discardAttachment({ sid: file.sid, selectionId: file.selectionId })")
    expect(mainTs).toContain("attachmentSelectionIds: files.map((file) => file.selectionId)")
    expect(mainTs).toContain("rpc.request.stageDroppedFiles({ sid, files: payload })")
    expect(mainTs).not.toContain("filePaths: files")
    expect(mainTs).toContain('data-copy-prompt="${turn.turnId}"')
    expect(mainTs).toContain('data-undo-prompt="${turnOrdinal}"')
    expect(mainTs).toContain('data-continue-turn="${turn.turnId}"')
    expect(mainTs).toContain("data-outage-stop")
    expect(mainTs).toContain("data-failure-retry")
    expect(mainTs).toContain("data-failure-dismiss")
    expect(mainTs).toContain("dropOptimisticUserTurn(state)")
    expect(mainTs).not.toContain("markOptimisticPromptFailed")
    expect(mainTs).not.toContain("data-reuse-prompt")
    expect(mainTs).not.toContain('class="badge-prov"')
    expect(mainTs).toContain('restorePromptToComposer(res.prompt, [], true)')
    expect(mainTs).toContain("recovery.restored = true")
    expect(mainTs).toContain("turn.promptRestored = true")
    expect(recovery).toContain('type === "turn.completed" || recovery.restored')
    expect(recovery).toContain("turnHasVisibleWork(turn)")
    expect(recovery).toContain("removeTurnById(state, turnId)")
    expect(recovery).toContain("restorePromptToComposer(prompt, recovery.attachments)")
    expect(css).toContain(".failure-banner")
    expect(css).toContain(".turn-continue-btn")
    expect(css).toMatch(/\.user-prompt-actions\s*\{[^}]*display:\s*flex;/s)
    expect(css).toMatch(/\.user-prompt-action\s*\{[^}]*background:\s*transparent;/s)

    // Uji unit store: turn gagal kosong (429/cancel) dibuang saat replay, kerja partial tetap utuh,
    // dan kegagalan kosong paling akhir dipindahkan ke 1 failureBanner.
    const st = createInitialDesktopStore()
    st.lang = "en"
    applyDomainEventToStore(st, 1, "REPLAY", { type: "user.message", turnId: 0, text: "lanjut" })
    applyDomainEventToStore(st, 2, "REPLAY", { type: "turn.started", turnId: 0 })
    applyDomainEventToStore(st, 3, "REPLAY", {
      type: "turn.failed",
      turnId: 0,
      error: { cause: "provider", message: "HTTP 429 Too Many Requests" },
    })
    applyDomainEventToStore(st, 4, "REPLAY", { type: "user.message", turnId: 1, text: "kerjakan semua" })
    applyDomainEventToStore(st, 5, "REPLAY", { type: "turn.started", turnId: 1 })
    applyDomainEventToStore(st, 6, "REPLAY", {
      type: "tool.started",
      turnId: 1,
      toolCallId: "tc-1",
      identity: { name: "read_file", qualified: "read_file" },
    })
    applyDomainEventToStore(st, 7, "REPLAY", {
      type: "tool.completed",
      turnId: 1,
      toolCallId: "tc-1",
      summary: "ok",
    })
    applyDomainEventToStore(st, 8, "REPLAY", {
      type: "turn.failed",
      turnId: 1,
      error: { cause: "provider", message: "HTTP 502 Bad Gateway" },
    })
    applyDomainEventToStore(st, 9, "REPLAY", { type: "user.message", turnId: 2, text: "lanjut" })
    applyDomainEventToStore(st, 10, "REPLAY", { type: "turn.started", turnId: 2 })
    applyDomainEventToStore(st, 11, "REPLAY", {
      type: "turn.failed",
      turnId: 2,
      error: { cause: "provider", message: "HTTP 429 Too Many Requests" },
    })

    expect(st.turns).toHaveLength(3)
    expect(turnHasVisibleWork(st.turns[0]!)).toBe(false)
    expect(turnHasVisibleWork(st.turns[1]!)).toBe(true)
    expect(turnHasVisibleWork(st.turns[2]!)).toBe(false)

    setStreamPhase(st, "live")
    // Dua turn 429 kosong terbuang; turn yang sempat jalan read_file tetap dipertahankan; error terakhir pindah ke banner.
    expect(st.turns).toHaveLength(1)
    expect(st.turns[0]!.turnId).toBe(1)
    expect(st.failureBanner?.prompt).toBe("lanjut")
    expect(st.failureBanner?.canRetry).toBe(true)

    // dropOptimisticUserTurn & removeTurnById menjaga daftar bersih.
    const opt = pushOptimisticUserTurn(st, "gagal kirim")
    expect(st.turns).toHaveLength(2)
    dropOptimisticUserTurn(st)
    expect(st.turns).toHaveLength(1)
    expect(removeTurnById(st, opt.turnId)).toBe(false)

    // pruneEmptyFailedTurnsAfterReplay pada cancel kosong tanpa error tidak memunculkan banner merah.
    const stCancel = createInitialDesktopStore()
    applyDomainEventToStore(stCancel, 1, "REPLAY", { type: "user.message", turnId: 0, text: "batal" })
    applyDomainEventToStore(stCancel, 2, "REPLAY", { type: "turn.started", turnId: 0 })
    applyDomainEventToStore(stCancel, 3, "REPLAY", { type: "turn.cancelled", turnId: 0, reason: "user" })
    pruneEmptyFailedTurnsAfterReplay(stCancel)
    expect(stCancel.turns).toHaveLength(0)
    expect(stCancel.failureBanner).toBeNull()
  })

  test("Devicon resolver, aset SVG lokal, dan ikon aplikasi terpasang lengkap", async () => {
    expect(resolveDeviconForLang("ts")?.key).toBe("typescript")
    expect(resolveDeviconForLang("tsx")?.key).toBe("react")
    expect(resolveDeviconForLang("py")?.key).toBe("python")
    expect(resolveDeviconForLang("rs")).toEqual({ key: "rust", monoLight: true })
    expect(resolveDeviconForPath("src/daemon/server.ts:42")?.key).toBe("typescript")
    expect(resolveDeviconForPath("desktop/package.json")?.key).toBe("nodejs")
    expect(resolveDeviconForPath("bun.lock")?.key).toBe("bun")
    expect(resolveDeviconForTool("bash", "bun test")?.key).toBe("bun")
    expect(resolveDeviconForTool("git_status")?.key).toBe("git")

    const mdHtml = renderMarkdownHtml("```py\nprint(1)\n```\n\n```text\nplain\n```")
    expect(mdHtml).toContain('./icons/devicon/python.svg')
    expect(mdHtml).toContain('<i class="bi bi-code bi-icon" aria-hidden="true"></i>')
    expect(renderDeviconImgHtml({ key: "rust", monoLight: true }, 14)).toContain("mono-light")

    // Pastikan setiap key ikon di devicons.ts memiliki berkas SVG fisik & ikon app tersedia.
    const devSrc = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "devicons.ts"), "utf8")
    const iconDir = resolve(import.meta.dir, "..", "src", "mainview", "icons", "devicon")
    for (const m of devSrc.matchAll(/:\s*"([a-z0-9]+)"/g)) {
      const key = m[1]!
      expect(existsSync(resolve(iconDir, `${key}.svg`))).toBe(true)
    }
    expect(existsSync(resolve(import.meta.dir, "..", "src", "mainview", "icons", "app-icon.svg"))).toBe(true)
    expect(existsSync(resolve(import.meta.dir, "..", "assets", "icon.png"))).toBe(true)
    expect(existsSync(resolve(import.meta.dir, "..", "assets", "icon.ico"))).toBe(true)
    const appSvg = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "icons", "app-icon.svg"), "utf8")
    expect(appSvg.match(/<rect\b/g)?.length).toBe(62)
    expect(appSvg).toContain('viewBox="0 0 14 14"')
    expect(appSvg).toContain("#52c8ff")
    expect(appSvg).toContain("#ff6eb8")

    // Verifikasi ikon Windows: ICO multi-resolusi 7 ukuran & PNG 512x512 frameless transparan maksimal.
    const icoBuf = readFileSync(resolve(import.meta.dir, "..", "assets", "icon.ico"))
    expect(icoBuf.readUInt16LE(0)).toBe(0)
    expect(icoBuf.readUInt16LE(2)).toBe(1)
    const icoCount = icoBuf.readUInt16LE(4)
    expect(icoCount).toBe(7)
    const icoSizes: number[] = []
    for (let i = 0; i < icoCount; i++) {
      const w = icoBuf[6 + i * 16]!
      icoSizes.push(w === 0 ? 256 : w)
    }
    expect(icoSizes).toEqual([16, 24, 32, 48, 64, 128, 256])

    const pngBuf = readFileSync(resolve(import.meta.dir, "..", "assets", "icon.png"))
    expect(pngBuf.readUInt32BE(16)).toBe(512)
    expect(pngBuf.readUInt32BE(20)).toBe(512)
    expect(pngBuf[25]).toBe(6) // RGBA
    let off = 8
    const idat: Buffer[] = []
    while (off < pngBuf.length) {
      const len = pngBuf.readUInt32BE(off)
      const type = pngBuf.subarray(off + 4, off + 8).toString("ascii")
      if (type === "IDAT") idat.push(pngBuf.subarray(off + 8, off + 8 + len))
      off += 12 + len
    }
    const rawPng = inflateSync(Buffer.concat(idat))
    // Sudut kiri-atas (0,0) dan kanan-bawah (511,511) wajib 100% transparan (tanpa bingkai gelap).
    expect(rawPng[1 + 3]).toBe(0)
    const lastRowOff = 511 * (512 * 4 + 1)
    expect(rawPng[lastRowOff + 1 + 511 * 4 + 3]).toBe(0)
    // Lebar glif PNG 512x512 wajib maksimal (>= 95% lebar kanvas).
    let minPngX = 512
    let maxPngX = -1
    for (let y = 0; y < 512; y++) {
      const rowStart = y * (512 * 4 + 1) + 1
      for (let x = 0; x < 512; x++) {
        if ((rawPng[rowStart + x * 4 + 3] ?? 0) > 128) {
          if (x < minPngX) minPngX = x
          if (x > maxPngX) maxPngX = x
        }
      }
    }
    expect(maxPngX - minPngX + 1).toBeGreaterThanOrEqual(490)

    const electrobunCfg = readFileSync(resolve(import.meta.dir, "..", "electrobun.config.ts"), "utf8")
    expect(electrobunCfg).toContain('icon: "assets/icon.ico"')

    // Verifikasi boot splash floating logo 62 kotak grid tertata & live HWND icon wiring.
    const indexHtml = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    expect(indexHtml).toContain('id="boot-splash"')
    expect(indexHtml.match(/class="boot-cell"/g)?.length).toBe(62)
    expect(indexHtml).toContain('href="./icons/app-icon.svg"')
    expect(indexHtml).toContain('stop-color="#52c8ff"')
    expect(indexHtml).toContain('stop-color="#ff6eb8"')
    expect(indexHtml).toContain('class="boot-splash-wordmark"')
    const cssText = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    expect(cssText).toContain("@keyframes boot-cell-assemble")
    // Boot tidak lagi memakai animasi loop: 62 anak SVG dianimasikan sebagai paint,
    // bukan compositor (audit motion R3). Ganti wave/levitate dengan kontrak reveal.
    expect(cssText).not.toContain("@keyframes boot-cell-wave")
    expect(cssText).not.toContain("@keyframes boot-logo-levitate")
    expect(cssText).toContain(".boot-splash.is-revealed")
    expect(cssText).toContain(".boot-splash-copy")
    expect(cssText).toContain("@keyframes scroll-bottom-pop")
    expect(cssText).toContain(".modal-backdrop.closing")
    expect(cssText).toContain(".ctx-menu.closing")
    expect(cssText).toContain(".dropdown.closing")
    expect(cssText).toContain(".sb-project-sessions.just-expanded")
    const mainTsText = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    expect(mainTsText).toContain("dismissBootSplash()")
    expect(mainTsText).toContain("Menyiapkan workspace…")
    expect(mainTsText).toContain("function setSmoothVisible(")
    expect(mainTsText).toContain("function scrollTranscriptTo(")
    const bunIndexText = readFileSync(resolve(import.meta.dir, "..", "src", "bun", "index.ts"), "utf8")
    expect(bunIndexText).toContain("applyWindowsAppIdentity")
    expect(bunIndexText).toContain("applyWindowsWindowIcon")
    const { resolveWindowsAppIconPath } = await import("../src/bun/win-icon.ts")
    const bundledPick = resolveWindowsAppIconPath({
      execPath: "C:/app/bin/bun.exe",
      moduleDir: "C:/app/Resources/app/bun",
      existsFn: (p) => p.replace(/\\/g, "/").endsWith("/app/Resources/app.ico"),
    })
    expect(bundledPick?.replace(/\\/g, "/")).toContain("/app/Resources/app.ico")
  })

  test("DSK-5: navigasi WebView utama dibatasi ke views://mainview/*", () => {
    const bunTs = readFileSync(resolve(import.meta.dir, "..", "src", "bun", "index.ts"), "utf8")
    expect(bunTs).toContain('const MAINVIEW_NAVIGATION_RULES = JSON.stringify(["^*", "views://mainview/*"])')
    expect(bunTs).toContain("navigationRules: MAINVIEW_NAVIGATION_RULES")
    expect(bunTs).toContain('mainWindow.webview.setNavigationRules(["^*", "views://mainview/*"])')
    expect(bunTs).toContain('mainWindow.webview.on("will-navigate"')
  })

  test("UDSK-5/6/7/9/10/11/15: state kirim, fallback footer, tab nyata, dan focus trap", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    expect(mainTs).toContain("submitPending = true")
    expect(mainTs).toContain("btn.disabled = disabled")
    expect(mainTs).toContain('biIcon("hourglass-split")')
    expect(mainTs).toContain("karakter ditempel sebagai")
    expect(mainTs).toContain('{ id: "workspace"')
    expect(mainTs).toContain('{ id: "models"')
    expect(mainTs).toContain('{ id: "providers"')
    expect(mainTs).toContain('{ id: "help"')
    expect(mainTs).not.toContain('{ id: "sessions"')
    expect(mainTs).not.toContain('{ id: "status"')
    expect(mainTs).toContain("/^[1-9]$/.test(e.key)")
    expect(mainTs).toContain('select:not([disabled])')
    expect(css).toContain(".send-btn:disabled")
    expect(css).toContain(".footer.f-overflow")
    expect(css).toMatch(/\.attachments\s*\{[^}]*max-height:\s*78px;/s)
  })

  test("formatProviderDisplayName mengambil nama web ringkas dan footer bersembunyi bertahap tanpa wrap", () => {
    expect(extractProviderSiteName("https://providerkita.com/v1")).toBe("providerkita")
    expect(extractProviderSiteName("https://api.providerkita.com/v1")).toBe("providerkita")
    expect(extractProviderSiteName("https://sub.providerkita.co.id/api")).toBe("providerkita")
    expect(extractProviderSiteName("https://developer.amd.com.cn/rad/v1")).toBe("amd")
    expect(extractProviderSiteName("http://localhost:11434/v1")).toBeNull()

    expect(formatProviderDisplayName("custom-local", "http://localhost:11434/v1")).toBe("custom-local")
    expect(formatProviderDisplayName("providerkita-com")).toBe("providerkita")
    expect(formatProviderDisplayName("developer-amd-com-cn-rad")).toBe("amd")

    const fmt = formatModelDisplay("developer-amd-com-cn-rad::Hy4-flash", [
      { id: "developer-amd-com-cn-rad", baseUrl: "https://developer.amd.com.cn/rad/v1" },
    ])
    expect(fmt).toEqual({
      providerLabel: "amd",
      modelLabel: "Hy4-flash",
      displayText: "amd · Hy4-flash",
    })

    const footerItems = [
      { id: "f-timer", width: 80 },
      { id: "f-workmode", width: 75 },
      { id: "f-model", width: 140 },
      { id: "f-bg", width: 110 },
      { id: "f-context", width: 85 },
      { id: "f-permmode", width: 65 },
    ]
    // Muat penuh saat lebar lega, lalu sembunyikan satu per satu sesuai urutan prioritas.
    expect(selectHiddenFooterIds(800, footerItems, 6)).toEqual(new Set())
    const h1 = selectHiddenFooterIds(520, footerItems, 6)
    expect(h1).toEqual(new Set(["f-model"]))
    const h2 = selectHiddenFooterIds(370, footerItems, 6)
    expect(h2).toEqual(new Set(["f-model", "f-context"]))
    const hMin = selectHiddenFooterIds(50, footerItems, 6)
    expect([...hMin]).toEqual([...FOOTER_HIDE_ORDER])
    // Tombol aksi komposer tidak pernah ikut disembunyikan.
    expect([...FOOTER_HIDE_ORDER]).not.toContain("composer-actions")

    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    expect(css).toMatch(/\.footer\s*\{[^}]*flex-wrap:\s*nowrap;/s)
    expect(css).toContain(".f-hidden-item")
    // Responsif bertahap lewat container query: model → konteks → mode kerja,
    // dan tombol aksi tidak pernah ikut disembunyikan.
    expect(css).toMatch(/@container \(max-width: 520px\)[\s\S]*?\.f-model\s*\{\s*display:\s*none;/)
    expect(css).toMatch(/@container \(max-width: 430px\)[\s\S]*?\.f-ctx\s*\{\s*display:\s*none;/)
    expect(css).toMatch(/@container \(max-width: 300px\)[\s\S]*?\.f-workmode\s*\{\s*display:\s*none;/)
    expect(css).not.toMatch(/@container[^{]*\{[^}]*composer-actions[^}]*display:\s*none/s)
    // Indikator sesi latar responsif: angka dulu lalu ikon (N + ikon), label lengkap di aria/title.
    const fBgStart = html.indexOf('id="f-bg"')
    const fBgHtml = html.slice(fBgStart, html.indexOf("</button>", fBgStart))
    expect(fBgHtml).toContain('id="f-bg-count"')
    expect(fBgHtml.indexOf('id="f-bg-count"')).toBeLessThan(fBgHtml.indexOf("bi-arrow-repeat"))
    expect(mainTs).toContain('id="f-bg-count"')
    expect(mainTs).not.toContain("f-bg-label")
    expect(mainTs).toContain('const projectLabels = new Set(items.map((it) => it.projectLabel).filter(Boolean))')
    expect(mainTs).toContain("const showProject = projectLabels.size > 1")
    expect(mainTs).toContain("backgroundWorkMenuLabel(it, showProject)")
    expect(mainTs).toContain("function backgroundWorkMenuLabel(it: BackgroundWorkItem, showProject: boolean): string")
    expect(mainTs).not.toContain("extraKinds")
    expect(mainTs).not.toContain('? tr("turn", "turn")')
    expect(mainTs).toContain("providerBackBtn")
    expect(mainTs).not.toContain("Buang perubahan yang belum disimpan?")
    expect(css).toMatch(/\.inline-confirm \{[^}]*max-width: 100%/)
    expect(css).toMatch(/\.inline-confirm-q \{[^}]*overflow-wrap: anywhere/)

    // Top bar berisi kontrol jendela; daftar proyek/sesi dan pencarian berada di sidebar.
    expect(html).toContain('id="sidebar"')
    expect(html).toContain('id="sb-head"')
    expect(html).toContain('id="sb-head-label"')
    expect(html).toContain('id="sb-add-project"')
    expect(html).toContain('id="sb-search-toggle"')
    expect(html).toContain('id="sb-search"')
    expect(html).toContain('aria-label="Proyek"')
    expect(html).toContain('id="tb-new-session"')
    expect(html).not.toContain('id="tb-repo"')
    expect(html).toContain('id="f-bg"')
    expect(html).toContain('id="sb-sessions"')
    expect(html).not.toContain('id="sb-daemon"')
    expect(html).not.toContain('id="f-cwd"')
    expect(html).not.toContain('id="f-daemon"')
    expect(html).toContain('id="sb-settings"')
    expect(html).not.toContain('id="f-settings"')

    const now = new Date(2026, 11, 4, 14, 0, 0).getTime()
    const grouped = groupSidebarSessions(
      [
        { sid: "s1", updatedAt: now - 60_000, cwd: "C:/work/project-a", preview: "audit sidebar baru" },
        { sid: "s2", updatedAt: now - 30 * 3_600_000, cwd: "C:/work/project-a", preview: "kemarin kerja" },
        { sid: "s3", updatedAt: now - 10 * 86_400_000, cwd: "C:/work/project-b", preview: "minggu lalu" },
      ],
      "",
      now,
    )
    expect(grouped.map((g) => g.label)).toEqual(["Project A", "Project B"])
    expect(grouped.map((g) => g.items.map((item) => item.sid))).toEqual([["s1", "s2"], ["s3"]])
    const filtered = groupSidebarSessions(
      [
        { sid: "s1", updatedAt: now, cwd: "C:/work/project-a", preview: "audit sidebar" },
        { sid: "s2", updatedAt: now, cwd: "C:/work/project-b", preview: "bug provider" },
      ],
      "sidebar",
      now,
    )
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.label).toBe("Project A")
    expect(filtered[0]!.items.map((i) => i.sid)).toEqual(["s1"])
  })

  test("sidebar otomatis memakai ambang separuh layar dengan hysteresis dan override per zona", () => {
    expect(sidebarAutoThresholds(1920)).toEqual({ expandAt: 922, collapseAt: 806 })
    expect(sidebarAutoThresholds(1366)).toEqual({ expandAt: 720, collapseAt: 640 })
    expect(sidebarAutoThresholds(2560)).toEqual({ expandAt: 1229, collapseAt: 1075 })
    expect(sidebarAutoThresholds(0)).toEqual({ expandAt: 720, collapseAt: 640 })
    expect(sidebarAutoThresholds(Number.NaN)).toEqual({ expandAt: 720, collapseAt: 640 })

    expect(sidebarAutoZone(922, 1920)).toBe("wide")
    expect(sidebarAutoZone(921, 1920)).toBe("mid")
    expect(sidebarAutoZone(806, 1920)).toBe("mid")
    expect(sidebarAutoZone(805, 1920)).toBe("narrow")

    const base = { screenWidth: 1920, currentOpen: true, manualZone: null, lastAutoOpen: true }
    expect(resolveSidebarAutoOpen({ ...base, windowWidth: 1280 })).toMatchObject({ open: true })
    expect(resolveSidebarAutoOpen({ ...base, windowWidth: 700 })).toMatchObject({ open: false })
    // Zona hysteresis mempertahankan state auto terakhir, bukan memilih ulang.
    expect(resolveSidebarAutoOpen({ ...base, windowWidth: 850 })).toMatchObject({ open: true })
    expect(
      resolveSidebarAutoOpen({
        ...base,
        windowWidth: 850,
        currentOpen: false,
        lastAutoOpen: false,
      }),
    ).toMatchObject({ open: false })

    // Manual menang di zona saat toggle, lalu auto mengambil alih saat zona berganti.
    expect(
      resolveSidebarAutoOpen({ ...base, windowWidth: 1000, currentOpen: false, manualZone: "wide" }),
    ).toMatchObject({ open: false, manualZone: "wide" })
    expect(
      resolveSidebarAutoOpen({ ...base, windowWidth: 700, currentOpen: false, manualZone: "wide" }),
    ).toMatchObject({ open: false, manualZone: null })
    expect(
      resolveSidebarAutoOpen({ ...base, windowWidth: 700, manualZone: "narrow" }),
    ).toMatchObject({ open: true, manualZone: "narrow" })
    expect(
      resolveSidebarAutoOpen({ ...base, windowWidth: 930, manualZone: "narrow" }),
    ).toMatchObject({ open: true, manualZone: null })
  })

  test("custom top bar, window controls, dan sidebar resizable mematuhi batas ukuran serta flat style", () => {
    expect(SIDEBAR_DEFAULT_WIDTH).toBe(312)
    expect(clampSidebarWidth(100, 1280)).toBe(SIDEBAR_MIN_WIDTH)
    expect(clampSidebarWidth(600, 1280)).toBe(SIDEBAR_MAX_WIDTH)
    expect(clampSidebarWidth(420, 800)).toBe(384)
    expect(clampSidebarWidth(340, 0)).toBe(340)
    expect(clampSidebarWidth(Number.NaN, 1280)).toBe(SIDEBAR_DEFAULT_WIDTH)

    expect(computeDraggedSidebarWidth(110, 1280, 290)).toEqual({
      collapsed: true,
      width: 290,
    })
    expect(computeDraggedSidebarWidth(320, 1280, 248)).toEqual({
      collapsed: false,
      width: 320,
    })
    expect(computeKeyboardSidebarWidth("ArrowLeft", 248, 1280)).toBe(232)
    expect(computeKeyboardSidebarWidth("ArrowRight", 248, 1280)).toBe(264)
    expect(computeKeyboardSidebarWidth("Home", 248, 1280)).toBe(SIDEBAR_MIN_WIDTH)
    expect(computeKeyboardSidebarWidth("End", 248, 1280)).toBe(SIDEBAR_MAX_WIDTH)
    expect(computeKeyboardSidebarWidth("ArrowLeft", SIDEBAR_MIN_WIDTH, 1280)).toBe(SIDEBAR_MIN_WIDTH)
    expect(computeKeyboardSidebarWidth("ArrowRight", SIDEBAR_MAX_WIDTH, 1280)).toBe(SIDEBAR_MAX_WIDTH)
    expect(computeKeyboardSidebarWidth("Escape", 248, 1280)).toBeUndefined()

    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    const bunTs = readFileSync(resolve(import.meta.dir, "..", "src", "bun", "index.ts"), "utf8")

    expect(html).toContain('id="titlebar"')
    expect(html).toContain('id="sb-toggle"')
    expect(html).not.toContain("left_panel_")
    expect(mainTs).toContain('bi bi-icon bi-layout-sidebar')
    expect(html).toContain('id="tb-new-session"')
    expect(html).toContain('id="tb-drag"')
    // Settings ikut pindah ke titlebar (ikon saja) saat sidebar collapsed.
    const tbSettingsStart = html.indexOf('id="tb-settings"')
    expect(tbSettingsStart).toBeGreaterThan(-1)
    const tbSettingsBtn = html.slice(tbSettingsStart, html.indexOf("</button>", tbSettingsStart))
    expect(tbSettingsBtn).toContain("bi bi-gear bi-icon")
    expect(tbSettingsBtn).not.toContain("<span")
    expect(tbSettingsBtn).toContain("tb-btn hidden")
    expect(tbSettingsStart).toBeGreaterThan(html.indexOf('id="sb-toggle"'))
    expect(tbSettingsStart).toBeLessThan(html.indexOf('id="tb-new-session"'))
    expect(mainTs).toContain('const elTbSettings = $<HTMLButtonElement>("tb-settings")')
    expect(mainTs).toContain('elTbSettings.classList.toggle("hidden", expanded)')
    expect(mainTs).toContain('elTbSettings.onclick = () => void openSettings("workspace")')
    expect(mainTs).toContain('const tbSettings = document.getElementById("tb-settings")')
    expect(html).toContain('id="win-min"')
    expect(html).toContain('id="win-max"')
    expect(html).toContain('id="win-close"')
    expect(html).toContain('id="layout"')
    expect(html).toContain('id="sb-resizer"')
    expect(html).toContain('role="separator"')
    expect(html).toContain('aria-valuemin="180"')
    expect(html).toContain('aria-valuemax="440"')
    expect(html).toContain('aria-valuenow="312"')
    expect(html).toContain('tabindex="0"')
    expect(mainTs).toContain('addEventListener("keydown"')
    expect(mainTs).toContain('setAttribute("aria-valuenow"')
    expect(html).not.toContain('id="sb-expand"')
    expect(html).not.toContain('id="sb-collapse"')
    expect(html).not.toContain('class="sidebar-head"')

    expect(css).toContain(".app-titlebar")
    expect(css).toContain(".tb-win-btn")
    expect(css).toContain(".sidebar-resizer")
    // Sidebar selalu docked satu layer: default terbuka dan mengecil ke lebar 0,
    // tanpa mode overlay maupun backdrop.
    expect(css).toContain(".app-sidebar.collapsed")
    // Sidebar dan konten fluid: lebar dibatasi 48vw dan resize dikoales per frame.
    expect(css).toMatch(
      /\.app-sidebar\s*\{[^}]*width:\s*clamp\(180px,\s*var\(--sidebar-width,\s*312px\),\s*min\(440px,\s*48vw\)\)/s,
    )
    expect(mainTs).toContain("scheduleWindowResizeLayout")
    expect(mainTs).toContain('window.addEventListener("resize", scheduleWindowResizeLayout)')
    expect(css).not.toContain(".sidebar-narrow")
    expect(css).not.toContain(".sidebar-backdrop")
    expect(html).not.toContain('id="sidebar-backdrop"')
    expect(css).toContain("@media (max-width: 680px)")
    expect(css).toContain("@container (max-width: 560px)")
    expect(css).toContain("@container (max-width: 420px)")
    // Garis indikator resizer dihapus (keputusan "tanpa garis"); area seret tetap.
    expect(css).toContain(".sidebar-resizer {")
    expect(css).not.toMatch(/\.sidebar-resizer::after\s*\{/)
    expect(css).toMatch(/\.modal-backdrop\s*\{[^}]*top:\s*36px;/s)

    expect(mainTs).toContain("STORAGE_SIDEBAR_WIDTH")
    expect(mainTs).toContain("STORAGE_SIDEBAR_OPEN")
    expect(mainTs).toContain("STORAGE_SIDEBAR_AUTO")
    expect(mainTs).toContain("syncSidebarAutoLayout")
    expect(mainTs).toContain("resolveSidebarAutoOpen")
    expect(mainTs).toContain("saveUiPrefs")
    expect(mainTs).toContain("windowAction")
    expect(mainTs).toContain("windowState")

    expect(bunTs).toContain('titleBarStyle: "hiddenInset"')
    expect(bunTs).toContain("windowAction")
    expect(bunTs).toContain("saveUiPrefs")
  })

  test("Inter Variable lokal, palet anti-halation, micro-physics, dan container elasticity terpasang", () => {
    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    const cfg = readFileSync(resolve(import.meta.dir, "..", "electrobun.config.ts"), "utf8")

    const interDir = resolve(import.meta.dir, "..", "node_modules", "@fontsource-variable", "inter", "files")
    for (const file of [
      "inter-latin-standard-normal.woff2",
      "inter-latin-ext-standard-normal.woff2",
      "inter-latin-standard-italic.woff2",
      "inter-latin-ext-standard-italic.woff2",
    ]) {
      expect(existsSync(resolve(interDir, file))).toBe(true)
      expect(cfg).toContain(file)
      expect(css).toContain(`./fonts/${file}`)
    }

    expect(css).toContain('"Inter Variable"')
    expect(css).toContain('format("woff2")')
    expect(css).not.toContain("woff2-variations")
    expect(css).toContain("font-optical-sizing: auto;")
    expect(css).toContain('"cv02" 1, "cv03" 1, "cv04" 1, "cv11" 1')
    expect(css).toContain("text-wrap: pretty;")
    expect(css).toContain("--ease-out:")
    expect(css).toContain("@container (max-width: 560px)")
    expect(css).toContain("@media (prefers-reduced-motion: reduce)")
    // Putih murni hanya dipakai sebagai highlight shimmer, bukan warna permukaan.
    expect(css).toMatch(/--bg:\s*#171613;/)
    expect(css).toMatch(/--surface:\s*#25231f;/)
    expect(css).toMatch(/background-image:\s*linear-gradient\([^;]*#fff 48%/)

    expect(html).toContain('id="btn-scroll-bottom"')
    expect(mainTs).toContain("updateScrollBottomBtn")
    expect(mainTs).toContain('class="input-box mono"')

    // Tombol scroll-to-latest mengambang di atas kolom composer (.dock), di tengah:
    // ikut naik saat banner/lampiran tumbuh; tetap sebelum composer di urutan DOM
    // supaya urutan fokus keyboard tidak berubah.
    const appMainIdx = html.indexOf('<div class="app-main shell">')
    const dockIdx = html.indexOf('<section class="dock">')
    const dockCloseIdx = html.indexOf("</section>", dockIdx)
    const scrollBtnIdx = html.indexOf('id="btn-scroll-bottom"')
    const composerBoxIdx = html.indexOf('id="composer-box"')
    expect(appMainIdx).toBeGreaterThan(-1)
    expect(dockIdx).toBeGreaterThan(appMainIdx)
    expect(scrollBtnIdx).toBeGreaterThan(dockIdx)
    expect(scrollBtnIdx).toBeLessThan(composerBoxIdx)
    expect(composerBoxIdx).toBeLessThan(dockCloseIdx)
    expect(html).toContain("bi bi-chevron-down bi-icon")
    const scrollClosingIdx = css.indexOf(".scroll-bottom-btn.closing")
    const scrollRuleStart = css.lastIndexOf(".scroll-bottom-btn {", scrollClosingIdx)
    const scrollRule = css.slice(scrollRuleStart, scrollClosingIdx)
    expect(scrollRule).toContain("position: absolute;")
    expect(scrollRule).toContain("bottom: calc(100% + var(--space-2));")
    expect(scrollRule).toContain("left: 50%;")
    expect(scrollRule).toContain("translate: -50% 0;")
    expect(scrollRule).not.toContain("top:")
    expect(css).toMatch(/\.scroll-bottom-btn \.bi-icon::before \{[^}]*animation:\s*sheen-sweep[^;]*infinite/)
    expect(css).toMatch(/\.scroll-bottom-btn \.bi-icon::before \{\s*animation:\s*none/)
  })

  test("ikon tool polos tanpa lingkaran serta summarizeToolGroup melipat tool sukses bergaya CLI", () => {
    expect(compactDesktopCategory("read_file")).toBe("read")
    expect(compactDesktopCategory("lsp_diagnostics")).toBe("read")
    expect(compactDesktopCategory("lsp_rename")).toBe("edit")
    expect(compactDesktopCategory("git_status")).toBe("command")
    expect(compactDesktopCategory("delegate_task")).toBe("subagent")
    expect(compactDesktopCategory("web_fetch")).toBe("web")
    expect(compactDesktopCategory("mcp_call")).toBe("mcp")

    const mk = (
      id: string,
      name: string,
      status: DesktopActivityItem["status"],
      tsStart: number,
      tsEnd?: number,
    ): DesktopActivityItem => ({
      toolCallId: id,
      name,
      qualified: name,
      status,
      tsStart,
      ...(tsEnd !== undefined ? { tsEnd, durationMs: tsEnd - tsStart } : {}),
      receiptPaths: [],
      childCount: 0,
    })

    const allDone = summarizeToolGroup([
      mk("t1", "read_file", "completed", 1_000, 1_500),
      mk("t2", "grep", "completed", 1_200, 1_800),
      mk("t3", "edit", "completed", 1_900, 2_400),
      mk("t4", "bash", "completed", 2_500, 3_500),
    ])
    expect(allDone.status).toBe("completed")
    expect(allDone.categoryParts).toEqual([
      { category: "command", count: 1 },
      { category: "edit", count: 1 },
      { category: "read", count: 2 },
    ])
    expect(allDone.durationMs).toBe(2_500)
    expect(allDone.pinnedItems).toHaveLength(0)

    const mixedLive = summarizeToolGroup(
      [
        mk("t1", "read_file", "completed", 1_000, 1_200),
        mk("t2", "read_file", "completed", 1_100, 1_300),
        mk("t3", "bash", "failed", 1_400, 1_700),
        mk("t4", "grep", "running", 1_800),
        mk("t5", "glob", "running", 1_900),
        mk("t6", "read_file", "running", 2_000),
      ],
      3_400,
    )
    expect(mixedLive.status).toBe("running")
    expect(mixedLive.failedCount).toBe(1)
    expect(mixedLive.runningCount).toBe(3)
    expect(mixedLive.durationMs).toBe(2_400)
    expect(mixedLive.pinnedItems.map((i) => i.toolCallId)).toEqual(["t3", "t4", "t5"])
    expect(mixedLive.extraPinnedCount).toBe(1)

    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    const transcriptMain = html.match(/<main id="transcript"[^>]*>/)?.[0] ?? ""
    expect(transcriptMain).not.toContain("aria-live")
    expect(html).toContain('id="transcript-live-status"')
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-live="polite"')
    expect(html).toContain('aria-atomic="true"')
    expect(css).toContain(".sr-only")
    expect(mainTs).toContain("updateTranscriptLiveAnnouncement")
    const liveDeltaHandler = mainTs.slice(
      mainTs.indexOf("liveDelta: (d) =>"),
      mainTs.indexOf("approvalRequested: (a) =>"),
    )
    expect(liveDeltaHandler).not.toContain("updateTranscriptLiveAnnouncement")
    expect(mainTs).not.toContain("function toolStatusGlyph")
    expect(mainTs).not.toContain("check_circle")
    expect(mainTs).toContain("data-toggle-cluster")
    expect(mainTs).toContain('biIcon("play-fill")')
    expect(mainTs).toContain('biIcon("stop-fill")')
    expect(html).not.toContain("attach_file")
    expect(html).not.toContain("arrow_upward")
    expect(mainTs).toContain('class="user-row"')
    expect(mainTs).not.toContain('class="user-brand"')
    expect(mainTs).not.toContain('class="user-chev"')
    expect(css).toContain(".turn-act-strip")
    expect(css).toContain(".turn-expand-panel")
    expect(css).toMatch(/\.act-chip\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;[^}]*white-space:\s*normal;/s)
    expect(css).toContain(".act-chip:not(:disabled):hover")
    expect(css).toMatch(/\.turn-expand-panel\s*\{[^}]*scrollbar-gutter:\s*stable;[^}]*overflow-anchor:\s*none;/s)
    expect(css).toMatch(/\.send-btn\s*\{[^}]*background:\s*transparent;[^}]*border:\s*none;[^}]*color:\s*var\(--text\);/s)
    expect(css).toMatch(/\.composer-input\s*\{[^}]*min-height:\s*40px;[^}]*line-height:\s*20px;/s)
    // Composer melebar otomatis maksimal 5 baris (5 × 20px + padding 4px = 104px).
    expect(css).toMatch(/\.composer-input\s*\{[^}]*max-height:\s*104px;/s)
    expect(mainTs).toContain("const COMPOSER_MAX_LINES = 5")
    expect(mainTs).toContain("const COMPOSER_MAX_HEIGHT = COMPOSER_MAX_LINES * COMPOSER_LINE_HEIGHT + 4")
    // Token skala tipe & radius tunggal.
    expect(css).toContain("--font-xs: 13px;")
    expect(css).toContain("--font-sm: 14px;")
    expect(css).toContain("--font-md: 16px;")
    expect(css).toContain("--font-lg: 18px;")
    expect(css).toContain("--radius-sm: 6px;")
    expect(css).toContain("--radius-md: 8px;")
    expect(css).toContain("--radius-lg: 12px;")
    expect(css).toContain("--radius-pill: 999px;")
    expect(mainTs).not.toContain("tool-recap-pinned")
    expect(css).toMatch(/\.user-row\s*\{[^}]*justify-content:\s*flex-start;/s)

    const clustered = buildTurnDisplayBlocks({
      segments: [
        { kind: "thinking", id: "s1", text: "analisis awal", expanded: false },
        { kind: "tools", id: "s2", items: [mk("t1", "read_file", "completed", 10, 20)] },
        { kind: "thinking", id: "s3", text: "analisis lanjut", expanded: false },
        {
          kind: "tools",
          id: "s4",
          items: [
            mk("t2", "read_file", "completed", 25, 35),
            mk("sub1", "delegate_task", "completed", 40, 90),
          ],
        },
        { kind: "text", id: "s5", text: "Narasi tengah" },
        { kind: "tools", id: "s6", items: [mk("t3", "edit", "completed", 95, 110)] },
      ],
      childActivities: [
        { ...mk("c1", "grep", "completed", 50, 60), parentToolCallId: "sub1" },
        { ...mk("c2", "read_file", "completed", 65, 80), parentToolCallId: "sub1" },
      ],
    })
    expect(clustered.map((b) => b.kind)).toEqual(["cluster", "text", "cluster"])
    const c0 = clustered[0]!
    if (c0.kind === "cluster") {
      expect(c0.cluster.thinkingTexts).toEqual(["analisis awal", "analisis lanjut"])
      expect(c0.cluster.rootTools.map((a) => a.toolCallId)).toEqual(["t1", "t2"])
      expect(c0.cluster.subagents.map((a) => a.toolCallId)).toEqual(["sub1"])
      expect(c0.cluster.childTools.map((a) => a.toolCallId)).toEqual(["c1", "c2"])
    }
    const c2 = clustered[2]!
    if (c2.kind === "cluster") {
      expect(c2.cluster.rootTools.map((a) => a.toolCallId)).toEqual(["t3"])
      expect(c2.cluster.childTools).toHaveLength(0)
    }
  })

  test("indeks WeakMap turn/activity konsisten saat promosi optimistik, anak subagent, dan reset replay", () => {
    const store = createInitialDesktopStore()
    const opt = pushOptimisticUserTurn(store, "cek performa")
    expect(opt.optimistic).toBe(true)

    // Promosi optimistik ke turnId=5 harus memperbarui indeks turnId agar event tool langsung menempel ke turn 5.
    applyDomainEventToStore(store, 1, "LIVE", { type: "user.message", turnId: 5, text: "cek performa", ts: 1000 })
    expect(store.turns).toHaveLength(1)
    expect(store.turns[0]!.turnId).toBe(5)
    expect(store.turns[0]!.optimistic).toBe(false)

    applyDomainEventToStore(store, 2, "LIVE", {
      type: "tool.started",
      turnId: 5,
      toolCallId: "root-1",
      identity: { name: "delegate_task", qualified: "delegate_task" },
      ts: 1010,
    })
    applyDomainEventToStore(store, 3, "LIVE", {
      type: "tool.started",
      turnId: 5,
      toolCallId: "child-1",
      identity: { name: "read_file", qualified: "read_file" },
      parentLink: { parentToolCallId: "root-1", label: "reader" },
      ts: 1020,
    })
    applyDomainEventToStore(store, 4, "LIVE", {
      type: "tool.completed",
      turnId: 5,
      toolCallId: "child-1",
      durationMs: 12,
      summary: "done",
      ts: 1032,
    })

    const turn5 = store.turns[0]!
    expect(findTurnActivity(turn5, "root-1")?.childCount).toBe(1)
    expect(findTurnActivity(turn5, "child-1")?.status).toBe("completed")

    resetForReplay(store, "replay")
    expect(store.turns).toHaveLength(0)
    applyDomainEventToStore(store, 10, "REPLAY", { type: "user.message", turnId: 7, text: "sesi baru", ts: 2000 })
    expect(store.turns).toHaveLength(1)
    expect(store.turns[0]!.turnId).toBe(7)
  })

  test("renderMarkdownHtmlCached identik dengan renderMarkdownHtml untuk input markdown + fence", () => {
    const md = "Ringkasan:\n\n```ts\nconst x: number = 42\n```\n\nSelesai."
    const direct = renderMarkdownHtml(md)
    const cached1 = renderMarkdownHtmlCached(md)
    const cached2 = renderMarkdownHtmlCached(md)
    expect(cached1).toBe(direct)
    expect(cached2).toBe(direct)
  })

  test("error HTML Cloudflare 502, JSON 429, network, token rahasia, dan tag tool diringkas ke bahasa sederhana", () => {
    const cf502 =
      'server error (502): <!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n<head> <title>ciprouter.com | 502: Bad gateway</title> <meta charset="UTF-8" />'
    const f502 = formatFriendlyError(cf502, { cause: "provider", lang: "id" })
    expect(f502.summary).not.toContain("<")
    expect(f502.summary).not.toContain("DOCTYPE")
    expect(f502.summary).toContain("502")
    expect(f502.summary).toContain("ciprouter.com")
    expect(f502.summary).toContain("bermasalah")

    // HTML terpotong sebelum <title> juga tidak boleh meloloskan tag mentah.
    const cutHtml = 'server error (503): <!DOCTYPE html><!--[if lt IE 7]> <html class="no-js'
    const fCut = formatFriendlyError(cutHtml)
    expect(fCut.summary).not.toContain("<")
    expect(fCut.summary).toContain("503")

    // Rahasia Bearer / sk- wajib disamarkan baik di pesan maupun detail tool.
    const leaked = formatFriendlyError("auth failed (401): Bearer secret-tok-999 sk-ant-abcdefghijklmnopqrstuv")
    expect(leaked.summary).not.toContain("secret-tok-999")
    expect(leaked.summary).not.toContain("sk-ant-abcdef")
    expect(leaked.summary).toContain("Settings")

    const detailSecret = formatCompactErrorDetail("error Authorization: Bearer supersecret123")
    expect(detailSecret).not.toContain("supersecret123")

    // Tag kegagalan tool & penolakan izin tetap ringkas 1-3 kata.
    expect(formatToolFailureTag("Command failed with exit code 1:\nstderr noise", undefined, "id")).toBe("keluar 1")
    expect(formatToolFailureTag(cf502, undefined, "id")).toBe("server bermasalah")
    expect(formatToolFailureTag("ETIMEDOUT connecting", undefined, "id")).toBe("waktu habis")
    expect(formatDenyReason("readonly")).toBe("mode baca-saja")
    expect(formatDenyReason("policy")).toBe("kebijakan izin")

    // Banner retry & outage memakai bahasa sederhana.
    const bannerOutage = formatRetryBanner(
      { attempt: 2, quota: 6, phase: "outage", nextRetryAtMs: 25_000 },
      17_000,
      "id",
    )
    expect(bannerOutage.main).toContain("Menyambung ulang")
    expect(bannerOutage.main).toContain("8 dtk")
    expect(bannerOutage.hint).toBe("Esc hentikan")

    const bannerRate = formatRetryBanner({ attempt: 1, quota: 3, category: "rate_limit" }, 1000, "id")
    expect(bannerRate.main).toContain("Batas permintaan")

    // Diagnostic log & turn.failed di store juga tersanitasi otomatis.
    const st = createInitialDesktopStore()
    resetForReplay(st, "live")
    applyDomainEventToStore(st, 1, "LIVE", { type: "user.message", turnId: 1, ts: 1000, text: "audit" })
    applyDomainEventToStore(st, 2, "LIVE", {
      type: "diagnostic.raised",
      turnId: 1,
      ts: 1010,
      message: cf502,
    })
    applyDomainEventToStore(st, 3, "LIVE", {
      type: "turn.failed",
      turnId: 1,
      ts: 1020,
      error: { cause: "provider", message: cf502 },
    })
    expect(st.turns[0]!.errorText).not.toContain("<")
    expect(st.turns[0]!.errorText).toContain("502")
    expect(st.logs[0]).not.toContain("<")
    expect(formatDiagnosticLogLine("context.compacted", "auto")).toContain("Riwayat diringkas")
  })

  test("alasan stop autonomy dipetakan ke pesan spesifik, bukan 'kirim pesan lanjutan'", () => {
    const cases: Array<[string, string]> = [
      ["task stopped: no progress for 2 consecutive segments", "no visible progress"],
      ["task stopped: step limit ceiling (6400) reached", "step ceiling"],
      ["task stopped: context rollover failed: boom", "rollover failed"],
      ["task stopped: context still above rollover target (200 > 100)", "still too large"],
      ["task step budget reached (6400/6400)", "step budget"],
      ["task token budget reached (1000/1000)", "token budget"],
      ["task hourly cost budget reached ($9/h limit $8/h)", "hourly cost limit"],
      ["task wall-clock budget reached (43200s/43200s)", "wall-clock limit"],
      ["task cost budget reached ($25.00/$25.00)", "cost budget"],
    ]
    for (const [raw, needle] of cases) {
      const out = formatFriendlyError(raw, { lang: "en" })
      expect(out.summary.toLowerCase()).toContain(needle)
      expect(out.summary).not.toContain("Send a follow-up message")
    }
  })

  test("judul sesi, grup per proyek, aksi pin/arsip/hapus, hover dan status layanan latar", () => {
    // Fallback judul membersihkan basa-basi, path attachment, dan mention panjang.
    expect(deriveFallbackSessionTitle("bro tolong audit performa desktop dong")).toBe(
      "Audit performa desktop",
    )
    expect(
      deriveFallbackSessionTitle("[Attached image: C:\\tmp\\shot.png — inspect via read_image if needed]"),
    ).toBe("Analisis gambar lampiran")
    expect(
      deriveFallbackSessionTitle("tolong cek error 502 di @desktop/src/mainview/index.ts"),
    ).toBe("Cek error 502 di index.ts")

    // Normalisasi judul model menolak HTML error / markdown / tanda kutip.
    expect(normalizeSessionTitle('## "Audit Performa Desktop."')).toBe("Audit Performa Desktop")
    expect(normalizeSessionTitle("<!DOCTYPE html><html><title>502</title>", "Fallback")).toBe(
      "Fallback",
    )
    expect(buildSessionTitlePrompt("lakukan audit dong", "Sudah saya audit bagian UI.")).toContain(
      "lakukan audit dong",
    )

    expect(
      resolveSidebarSessionTitle({
        title: "Optimasi Performa SQLite",
        preview: "bro tolong audit sql",
      }),
    ).toBe("Optimasi Performa SQLite")
    expect(
      resolveSidebarSessionTitle({
        preview: "tolong perbaiki @src/app/session.ts",
      }),
    ).toBe("Perbaiki session.ts")
    // Tanpa judul/preview: label netral, bukan hex sid ("nama sesi kode").
    expect(resolveSidebarSessionTitle({})).toBe("Sesi baru")
    expect(resolveSidebarSessionTitle({ lang: "en" })).toBe("New session")

    const now = new Date(2026, 11, 4, 16, 0, 0).getTime()
    const list = [
      { sid: "a", updatedAt: now - 10_000, cwd: "C:/work/project", preview: "lama", archived: true },
      { sid: "p", updatedAt: now - 5 * 86_400_000, cwd: "C:/work/project", title: "Tugas Utama", pinned: true },
      { sid: "n", updatedAt: now - 1_000, cwd: "C:/work/project", preview: "chat baru", running: true },
    ]
    expect(countArchivedSessions(list)).toBe(1)

    // Default menyembunyikan arsip; pin hanya mengubah urutan dalam proyek.
    const defaultGroups = groupSidebarSessions(list, "", now)
    expect(defaultGroups.map((g) => g.label)).toEqual(["Project"])
    expect(defaultGroups[0]!.items.map((item) => item.sid)).toEqual(["p", "n"])

    // Dengan includeArchived atau pencarian query, arsip muncul bersih di bawah.
    const withArchived = groupSidebarSessions(list, "", now, { includeArchived: true })
    expect(withArchived.map((g) => g.label)).toEqual(["Project"])
    expect(withArchived[0]!.items.map((item) => item.sid)).toEqual(["p", "n", "a"])
    const searched = groupSidebarSessions(list, "lama", now)
    expect(searched.map((g) => g.label)).toEqual(["Project"])
    expect(searched[0]!.items.map((item) => item.sid)).toEqual(["a"])
    const englishGroup = groupSidebarSessions(
      [{ sid: "en-1", updatedAt: now, cwd: "C:/work/english", title: "Today" }],
      "",
      now,
      { lang: "en" },
    )
    expect(englishGroup.map((g) => g.label)).toEqual(["English"])

    // knownWorkspaces memastikan proyek baru/aktif yang belum bersesi tetap muncul di sidebar.
    const withEmptyProjects = groupSidebarSessions(list, "", now, {
      currentCwd: "C:/work/baru",
      knownWorkspaces: ["C:/work/baru", "C:/work/project", "C:/work/kosong-lain"],
    })
    expect(withEmptyProjects.map((g) => [g.label, g.current, g.items.length])).toEqual([
      ["Project", false, 2],
      ["Baru", true, 0],
      ["Kosong Lain", false, 0],
    ])
    // Saat ada query pencarian, proyek kosong tidak ikut mengotori hasil cari.
    const searchWithKnown = groupSidebarSessions(list, "baru", now, {
      currentCwd: "C:/work/baru",
      knownWorkspaces: ["C:/work/baru", "C:/work/kosong-lain"],
    })
    expect(searchWithKnown.map((g) => g.label)).toEqual(["Project"])

    // Hidden menyaring tampilan default, tetapi pencarian & proyek aktif menembusnya.
    const hiddenDefault = groupSidebarSessions(list, "", now, {
      hiddenWorkspaces: ["C:/work/project"],
    })
    expect(hiddenDefault).toEqual([])
    const hiddenSearched = groupSidebarSessions(list, "Tugas", now, {
      hiddenWorkspaces: ["C:/work/project"],
    })
    expect(hiddenSearched.map((g) => g.label)).toEqual(["Project"])
    const hiddenCurrent = groupSidebarSessions(list, "", now, {
      currentCwd: "C:/work/project",
      hiddenWorkspaces: ["C:/work/project"],
    })
    expect(hiddenCurrent.map((g) => g.label)).toEqual(["Project"])
    const hiddenKnown = groupSidebarSessions(list, "", now, {
      currentCwd: "C:/work/baru",
      knownWorkspaces: ["C:/work/baru", "C:/work/kosong-lain"],
      hiddenWorkspaces: ["C:/work/kosong-lain"],
    })
    expect(hiddenKnown.map((g) => g.label)).toEqual(["Project", "Baru"])

    // Sesi tanpa isi tidak pernah muncul sebagai baris sidebar (hex sid),
    // baik lewat daftar stored maupun proyek yang baru dikenali.
    expect(hasSidebarSessionContent({})).toBe(false)
    expect(hasSidebarSessionContent({ hasContent: true })).toBe(true)
    expect(hasSidebarSessionContent({ hasContent: false, title: "Legacy" })).toBe(true)
    expect(hasSidebarSessionContent({ running: true })).toBe(true)
    const emptyItems = groupSidebarSessions(
      [
        { sid: "kosong-1", updatedAt: now, cwd: "C:/work/project" },
        { sid: "berisi-1", updatedAt: now, cwd: "C:/work/project", preview: "isi" },
        { sid: "legacy-1", updatedAt: now, cwd: "C:/work/project", hasContent: true },
      ],
      "",
      now,
    )
    expect(emptyItems.map((g) => g.items.map((i) => i.sid))).toEqual([
      ["berisi-1", "legacy-1"],
    ])
    const emptyOnlyProject = groupSidebarSessions(
      [{ sid: "kosong-2", updatedAt: now, cwd: "C:/work/baru" }],
      "",
      now,
      { currentCwd: "C:/work/baru", knownWorkspaces: ["C:/work/baru"] },
    )
    expect(emptyOnlyProject.map((g) => [g.label, g.items.length])).toEqual([["Baru", 0]])
    expect(
      listArchivedSidebarSessions([
        { sid: "arsip-kosong", updatedAt: now, archived: true },
        { sid: "arsip-isi", updatedAt: now, archived: true, preview: "isi" },
      ]).map((s) => s.sid),
    ).toEqual(["arsip-isi"])

    // Hosted hanya tampil saat run aktif atau sesi aktif sudah punya prompt.
    expect(
      shouldShowHostedSidebarSession({ sid: "h1", currentSid: "h1", currentHasPrompt: false }),
    ).toBe(false)
    expect(
      shouldShowHostedSidebarSession({ sid: "h1", currentSid: "h1", currentHasPrompt: true }),
    ).toBe(true)
    expect(
      shouldShowHostedSidebarSession({ sid: "h2", currentSid: "h1", currentHasPrompt: true }),
    ).toBe(false)
    expect(shouldShowHostedSidebarSession({ sid: "h2", currentHasPrompt: false })).toBe(false)
    expect(
      shouldShowHostedSidebarSession({ sid: "h2", currentHasPrompt: false, runStatus: "RUNNING" }),
    ).toBe(true)
    const archivedHidden = listArchivedSidebarSessions(list, {
      lang: "id",
      hiddenWorkspaces: ["C:/work/project"],
    })
    expect(archivedHidden).toEqual([])

    // Sesi arsip dipisahkan tersendiri dengan nama proyeknya.
    const archivedOnly = listArchivedSidebarSessions(list, { lang: "id" })
    expect(archivedOnly.map((s) => [s.sid, s.projectLabel])).toEqual([["a", "Project"]])

    // Proyek non-aktif yang semua sesinya diarsipkan tidak tampil sebagai proyek kosong "0" di atas.
    const archivedOnlyProject = groupSidebarSessions(
      [{ sid: "arch-1", updatedAt: now, cwd: "C:/work/arsip-saja", archived: true, preview: "lama" }],
      "",
      now,
      { currentCwd: "C:/work/aktif", knownWorkspaces: ["C:/work/aktif", "C:/work/arsip-saja"] },
    )
    expect(archivedOnlyProject.map((g) => g.label)).toEqual(["Aktif"])

    // Durasi sub-detik tidak tampil `0s`.
    expect(formatToolDuration(42)).toBe("42ms")
    expect(formatToolDuration(2_500)).toBe("2s")
    expect(formatTurnDuration(450)).toBe("<1s")
    expect(formatTurnDuration(12_000)).toBe("12s")

    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    expect(html).toContain('id="sb-add-project"')
    expect(html).toContain("bi-folder-plus")
    expect(html).toContain('id="sb-search-toggle"')
    expect(mainTs).toContain('"chevron-down"')
    expect(html).not.toContain('class="sb-menu repo-menu')
    expect(html).not.toContain('id="tb-repo"')
    expect(mainTs).not.toContain("sb-sess-actions")
    expect(mainTs).toContain('class="sb-sess-pin" data-sb-unpin-sid=')
    expect(mainTs).toContain("runSessionManageAction(unpinBtn.dataset.sbUnpinSid, \"unpin\"")
    expect(mainTs).toContain("sb-archived-section")
    expect(mainTs).toContain("sb-archived-list")
    expect(mainTs).toContain("setProjectHidden")
    expect(mainTs).not.toContain("removeRecentWorkspace")
    expect(mainTs).toContain("minicode.desktop.collapsedProjects")
    expect(mainTs).toContain("inlineConfirm(")
    expect(mainTs).not.toContain("openConfirmModal")
    expect(mainTs).not.toContain("window.confirm(")
    expect(mainTs).toContain("rpc.request.openWorkspace({ cwd: sessionCwd, resumeId: sid })")
    expect(mainTs).toContain('label: isEn ? "Open this project" : "Buka proyek ini"')
    expect(mainTs).toContain("applyReplayBatchToStore")
    expect(mainTs).toContain("activeSwitchEpoch")
    expect(mainTs).toContain("setSidebarLoadingTarget")
    expect(mainTs).toContain("schedulePostSnapshotTranscriptRender")
    expect(mainTs).toContain("beginSidebarSessionLoad(sid)")
    expect(mainTs).toContain("markSidebarSessionLoadSnapshotApplied(dto.live.sid)")
    expect(mainTs).toContain("notifyTranscriptRenderedForSidebarLoad(transcriptRenderedSid)")
    expect(mainTs).toContain("finishSidebarSessionLoad")
    expect(mainTs).toContain("if (!switchApplied) abortSidebarSessionLoad(sid)")
    expect(mainTs).toContain("const lightSwitch = switched && state.turns.length <= LIGHT_SWITCH_RENDER_TURNS")
    expect(mainTs).toContain("sb-sess-loading")
    expect(mainTs).toContain("aria-valuenow")
    expect(html).not.toContain('id="confirm-backdrop"')
    // Kilau turn = gradien warna folder (bukan halo teks), nama folder putih +
    // tint 5%, dan sesi terpilih selalu putih bold tanpa kilau.
    expect(css).toContain("background-image: linear-gradient(")
    expect(css).toContain("var(--proj-accent, var(--accent))")
    expect(css).toContain("color: var(--proj-label, var(--text-strong));")
    expect(css).toContain(".sb-sess-item.active .sb-sess-title")
    expect(css).not.toContain("--proj-glow")
    expect(css).toContain(".sb-sess-item.loading")
    expect(css).toContain(".sb-sess-loading-fill")
    expect(css).toContain("--sess-load-progress")
    expect(css).toContain(".sb-sess-item.loading .sb-sess-loading")
    expect(css).not.toContain(".sb-sess-item.loading .sb-sess-open > :not(.sb-sess-loading)")
    expect(mainTs).toContain('data-project-toggle="${escapeHtml(g.key)}"')
    expect(mainTs).toContain('data-project-add="${escapeHtml(g.path)}"')
    expect(mainTs).toContain("setProjectSessionsCollapsed(sessions, collapsed, true)")
    expect(mainTs).toContain('projectBtn.setAttribute("aria-expanded", String(!collapsed))')
    expect(mainTs).toContain("const currentHasPrompt =")
    expect(mainTs).toContain("if (!hasPrompt && !(isCur && currentHasPrompt)) continue")
    expect(mainTs).toContain("shouldShowHostedSidebarSession({")
    expect(mainTs).not.toContain("Proses berjalan")
    expect(mainTs).not.toContain("Berjalan di latar")
    expect(css).toMatch(/\.sb-settings-btn\s*\{[^}]*background:\s*transparent;/s)
    expect(css).toMatch(/\.sb-settings-btn:hover \.bi-icon\s*\{[^}]*color:\s*var\(--text-strong\);/s)
    // Seleksi sesi tanpa latar (keputusan 2026-12-12): hanya warna teks + judul tebal.
    expect(css).toMatch(/\.sb-sess-item\.active\s*\{[^}]*color:\s*var\(--text-strong\);/s)
    expect(css).not.toMatch(/\.sb-sess-item\.active\s*\{[^}]*background:/s)
    expect(css).toMatch(/\.sb-project-sessions\s*\{[^}]*padding-left:\s*16px;/s)
    expect(css).toContain(".sb-sess-item.running:not(.active) .sb-sess-title")
    expect(css).not.toContain("#sb-add-project {")
    expect(css).not.toContain(".sb-sess-actions")
    expect(mainTs).toContain('s.running ? "running" : ""')
    expect(mainTs).toContain('biIcon("stars", "act-chip-status subagent-sparkle"')
    expect(mainTs).toContain('"act-chip-status subagent-sparkle"')
    expect(css).toContain(".act-chip-status.subagent-sparkle")
    expect(css).toContain("prefers-reduced-motion: reduce")
    expect(mainTs).not.toContain("positionRepoMenu")
    expect(mainTs).toContain('elSidebarAddProject.onclick = () => void pickAndOpenWorkspaceFolder()')
    expect(css).toMatch(/\.turn-copy-btn\s*\{[^}]*background:\s*transparent;/s)
    expect(css).toMatch(/\.icon-btn:hover\s*\{[^}]*color:\s*var\(--text-strong\);/s)
    expect(css).toMatch(/\.f-workmode\.build:hover[\s\S]*?color:\s*var\(--text-strong\);/)
    expect(css).toMatch(/\.act-chip:not\(:disabled\):hover,[\s\S]*?\{[^}]*color:\s*var\(--text-strong\);/s)
    expect(css).toMatch(/\.turn-footer\s*\{[^}]*justify-content:\s*flex-start;[^}]*flex-wrap:\s*nowrap;/s)
    expect(css).toMatch(/\.turn-act-block\s*\+\s*\.assistant-md\s*\{[^}]*margin-top:\s*var\(--space-3\);/s)
    expect(css).not.toContain(".narrative-footer")
    expect(css).not.toContain(".act-strip-dur")
    expect(mainTs).not.toContain("renderNarrativeDurationHtml")
    expect(mainTs).toContain("summarizeToolGroup(cluster.rootTools)")
    expect(mainTs).toContain("expandedClusterFilters.clear()")
    expect(mainTs).toContain("expandedActivityDetails.clear()")
    expect(mainTs).toContain('biIcon(wm === "BUILD" ? "code" : "chat-right")')
    expect(html).toContain("bi-chat-right")
    expect(mainTs).toContain("renderRunningBanner")
    expect(mainTs).not.toContain("act-chip-live-dot")
    expect(mainTs).not.toContain("turn-live-dot")
    expect(html).toContain('id="running-banner" class="running-banner hidden"')
    expect(css).toContain(".running-banner-text")
    expect(css).toContain("running-shimmer-sweep")
    expect(css).not.toContain("live-dot-pulse")
    expect(css).toMatch(/prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.running-banner-text\s*\{[^}]*animation:\s*none;/)
    expect(mainTs).toContain('isEn ? "Copy" : "Salin"')
    expect(css).toMatch(/\.md-p,\s*\.md-list,\s*\.md-quote\s*\{[^}]*text-align:\s*left;[^}]*text-wrap:\s*pretty;/s)
    expect(html).toContain('class="bi bi-play-fill bi-icon"')
    expect(mainTs).toContain('turn.status !== "running" && turn.assistantText.trim().length > 0')
    expect(mainTs).not.toContain('"/workspace"')
    expect(mainTs).not.toContain("s-pick-cwd")
    expect(mainTs).toContain("Sematkan sesi")
    expect(mainTs).toContain("Arsipkan sesi")
    expect(mainTs).toContain("Hapus sesi")
    // Status layanan latar sudah dihapus dari tab Umum (hanya 4 baris inti).
    const workspaceStart = mainTs.indexOf(
      'if (tab === "workspace") {',
      mainTs.indexOf("function renderSettingsPane("),
    )
    const workspacePane = mainTs.slice(
      workspaceStart,
      mainTs.indexOf('} else if (tab === "models" || tab === "providers") {', workspaceStart),
    )
    expect(workspacePane).not.toContain("data-daemon-action")
    expect(workspacePane).not.toContain("Background service")
    expect(workspacePane).not.toContain("Layanan latar")
    expect(workspacePane).not.toContain("Hentikan daemon?")
    expect(workspacePane).not.toContain("Stop the daemon?")
    expect(mainTs).not.toContain("side-daemon")
    expect(css).toContain(".sb-archived-section")
    expect(css).toContain(".sb-archived-list")
    expect(css).toMatch(/\.sb-project-head:hover \.sb-project-add,[\s\S]*?\.sb-project-head:focus-within \.sb-project-add/)
    expect(css).toContain(".sb-sessions-head")
    expect(css).toContain(".sb-head-icon-btn")
    expect(css).not.toContain(".sb-primary-btn")
    expect(css).not.toContain(".tb-repo-btn")
    expect(css).toContain(".f-bg")
    expect(css).not.toContain(".sb-sess-dot")
    expect(css).not.toContain(".f-daemon")
    const cleanCss = css.replace(/\/\*[\s\S]*?\*\//g, "")
    // Thumb scrollbar memakai border transparan 2px + background-clip content-box
    // untuk area cengkeram 6px dengan garis visual 2px — border ini tidak terlihat,
    // bukan bingkai UI, jadi tidak ikut dipindai aturan flat-border.
    const cleanCssUiBorders = cleanCss.replace(/\*::-webkit-scrollbar-thumb\s*\{[^}]*\}/gs, "")
    const borderDecls = [...cleanCssUiBorders.matchAll(/\b(border(?:-(?:top|right|bottom|left|width|style|color))?)\s*:\s*([^;\}]+)/gi)]
    expect(
      borderDecls.every((m) => {
        const property = m[1]!
        const value = m[2]!.trim()
        return value === "none" || value === "0" ||
          ((property === "border-top" || property === "border-bottom") && value === "1px solid var(--surface-2)")
      }),
    ).toBe(true)
    expect(cleanCss).not.toMatch(/\bborder-(?:left|right)\s*:\s*1px solid/)
    expect(cleanCss).not.toMatch(/\bbox-shadow\s*:\s*(?!none\b)/i)
  })

  test("markdown autolink dan daftar campuran", () => {
    const md = [
      'Cek "https://example.com/a_(b)" dan <https://minilabs.id>.',
      "",
      "- poin satu",
      "1. urutan satu",
      "2. urutan dua",
    ].join("\n")
    const html = renderMarkdownHtml(md)
    expect(html).toContain('data-external-url="https://example.com/a_(b)"')
    expect(html).toContain('data-external-url="https://minilabs.id"')
    expect(html).toContain("<ul class=\"md-list\">")
    expect(html).toContain("<ol class=\"md-list\">")
    expect(html).toContain("urutan dua")
  })

  test("store race saat ganti sesi, settled dialog, dan pemulihan koneksi", () => {
    // Store switch race: streamReset + replay sid B datang sebelum DTO openSession resolves.
    const st = createInitialDesktopStore()
    const baseLive = {
      sid: "sid-A",
      cwd: "/tmp/a",
      workMode: "DISCUSS" as const,
      permissionMode: "auto",
      model: "fake::m1",
      contextTokens: 0,
      contextWindow: 1000,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      runState: { runId: "r1", status: "RUNNING" as const },
      toolsCount: 1,
      openApprovals: [
        {
          approvalId: "ap-old",
          sid: "sid-A",
          tool: "bash",
          summary: "ls",
          canAlways: false,
          state: "pending" as const,
          createdAt: 100,
          expiresAt: 10_000,
          decidedAt: null,
        },
      ],
      openAsks: [{ askId: "ask-old", sid: "sid-A", question: "old?", createdAt: 100, expiresAt: 10_000 }],
      startupNotices: [],
    }
    st.live = baseLive
    st.pendingApprovals = [...baseLive.openApprovals]
    st.pendingAsks = [...baseLive.openAsks]
    st.logs = ["log lama"]

    resetForReplay(st, "replay", "sid-B")
    expect(st.pendingApprovals).toHaveLength(0)
    expect(st.pendingAsks).toHaveLength(0)
    expect(st.logs).toHaveLength(0)

    applyDomainEventToStore(st, 0, "REPLAY", { type: "user.message", turnId: 1, text: "halo B", ts: 100 })
    applyDomainEventToStore(st, 1, "REPLAY", {
      type: "tool.started",
      turnId: 1,
      toolCallId: "tc-b",
      identity: { name: "read_file", qualified: "read_file" },
      ts: 110,
    })
    applyDomainEventToStore(st, 2, "REPLAY", { type: "tool.completed", turnId: 1, toolCallId: "tc-b", ts: 210 })
    applyDomainEventToStore(st, 3, "REPLAY", { type: "turn.completed", turnId: 1, summary: { durationMs: 320 }, ts: 420 })

    hydrateFromSessionState(st, {
      daemon: { alive: true, cwd: "/tmp/a", port: 1234, incarnation: "i1", pid: 1, connected: true },
      live: { ...baseLive, sid: "sid-B", runState: { runId: null, status: "RUNNING" }, openApprovals: [], openAsks: [] },
      messages: [
        { role: "user", content: "halo B" },
        { role: "assistant", content: "Cek dulu", toolCalls: [{ id: "tc-b", name: "read_file", args: { path: "a.ts" } }] },
        { role: "tool", toolCallId: "tc-b", name: "read_file", content: "ok" },
        { role: "assistant", content: "Selesai B" },
      ],
      turns: [],
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
      lang: "en",
    })
    setStreamPhase(st, "live")
    // Replay durationMs preserved & pre-tool narrative present without duplication.
    expect(st.turns[0]!.durationMs).toBe(320)
    const cekCount = st.turns[0]!.segments.filter((s) => s.kind === "text" && s.text.includes("Cek dulu")).length
    expect(cekCount).toBe(1)

    // Settled helpers & disconnect reset RUNNING turn.
    st.pendingApprovals = [
      {
        approvalId: "ap-1",
        sid: "sid-B",
        tool: "edit",
        summary: "x",
        canAlways: true,
        state: "pending",
        createdAt: 100,
        expiresAt: 10_000,
        decidedAt: null,
      },
    ]
    st.pendingAsks = [{ askId: "ask-1", sid: "sid-B", question: "q", createdAt: 100, expiresAt: 10_000 }]
    applyApprovalSettledToStore(st, "ap-1")
    applyAskSettledToStore(st, "ask-1")
    expect(st.pendingApprovals).toHaveLength(0)
    expect(st.pendingAsks).toHaveLength(0)

    applyDomainEventToStore(st, 4, "LIVE", { type: "turn.started", turnId: 2, ts: 500 })
    markDaemonDisconnectedInStore(st, {
      alive: false,
      cwd: "/tmp/a",
      port: null,
      incarnation: null,
      pid: null,
      connected: false,
      reason: "SHUTTING_DOWN",
    })
    expect(st.live?.runState.status).toBe("INTERRUPTED")
    expect(st.turns.find((t) => t.turnId === 2)?.status).toBe("cancelled")

    // Array AssistantMessage.content, finding.detected.summary, context.cutoff, dan fallback usageSummary.
    const stPhase1 = createInitialDesktopStore()
    hydrateFromSessionState(stPhase1, {
      daemon: { alive: true, cwd: "/tmp/p1", port: 1234, incarnation: "i1", pid: 1, connected: true },
      live: {
        sid: "sid-p1",
        cwd: "/tmp/p1",
        workMode: "DISCUSS",
        permissionMode: "auto",
        model: "m1",
        contextTokens: 0,
        contextWindow: 128_000,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        runState: { runId: null, status: null },
        toolsCount: 0,
        openApprovals: [],
        openAsks: [],
        startupNotices: [],
      },
      messages: [
        { role: "user", content: "lihat hasil ini" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Hasil dari part teks" },
            { type: "image", mime: "image/png" },
          ],
        },
      ],
      turns: [],
      usageSummary: {
        inputTokens: 120,
        outputTokens: 30,
        totalTokens: 150,
        cost: 0.0125,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
      },
      lang: "en",
    })
    expect(stPhase1.turns[0]?.assistantText).toContain("Hasil dari part teks")
    expect(stPhase1.turns[0]?.assistantText).toContain("[image]")
    expect(stPhase1.live?.usage.totalTokens).toBe(150)
    expect(stPhase1.live?.usage.cost).toBe(0.0125)
    expect(stPhase1.live?.usage.cacheReadTokens).toBe(40)

    applyDomainEventToStore(stPhase1, 1, "LIVE", {
      type: "finding.detected",
      turnId: 1,
      ts: 100,
      findingId: "f1",
      category: "bug",
      severity: "warn",
      summary: "Temuan summary kanonik",
    })
    applyDomainEventToStore(stPhase1, 2, "LIVE", {
      type: "context.cutoff",
      turnId: 1,
      ts: 101,
      reason: "context-window-limit",
    })
    expect(stPhase1.logs.some((l) => l.includes("Temuan summary kanonik"))).toBe(true)
    expect(stPhase1.logs.some((l) => l.includes("context-window-limit"))).toBe(true)

    applyLiveDeltaToStore(stPhase1, {
      sid: "sid-p1",
      metrics: {
        contextTokens: 2048,
        contextWindow: 200_000,
        inputTokens: 200,
        outputTokens: 50,
        totalTokens: 250,
        cacheReadTokens: 80,
        cacheWriteTokens: 20,
        costUsd: 0.045,
      },
    })
    expect(stPhase1.live?.contextTokens).toBe(2048)
    expect(stPhase1.live?.contextWindow).toBe(200_000)
    expect(stPhase1.live?.usage.cost).toBe(0.045)
    expect(stPhase1.live?.usage.cacheReadTokens).toBe(80)
  })
})


describe("Rekap tool & footer turn tunggal", () => {
  const mkItem = (
    id: string,
    name: string,
    status: DesktopActivityItem["status"],
    tsStart: number,
    extra: Partial<DesktopActivityItem> = {},
  ): DesktopActivityItem => ({
    toolCallId: id,
    name,
    qualified: name,
    status,
    tsStart,
    receiptPaths: [],
    childCount: 0,
    ...extra,
  })

  test("tool.started mengunci waktu narasi sebelumnya", () => {
    const st = createInitialDesktopStore()
    resetForReplay(st, "live")
    st.pendingSid = "x"
    applyDomainEventToStore(st, 1, "LIVE", { type: "turn.started", turnId: 1, ts: 1000 })
    applyLiveDeltaToStore(st, { sid: "x", turnId: 1, textDelta: "langkah satu" })
    applyDomainEventToStore(st, 2, "LIVE", {
      type: "tool.started",
      turnId: 1,
      ts: 1500,
      toolCallId: "t1",
      identity: { origin: "builtin", name: "bash", qualified: "bash" },
      argsSummary: {},
    })
    const seg = st.turns[0]!.segments.find((s) => s.kind === "text")
    expect(seg && seg.kind === "text" ? seg.completedAt : undefined).toBe(1500)
  })

  test("label kategori mengikuti bahasa UI", () => {
    expect(formatCompactCategoryLabel("read", "id")).toBe("baca")
    expect(formatCompactCategoryLabel("command", "id")).toBe("perintah")
    expect(formatCompactCategoryLabel("read", "en")).toBe("read")
    expect(formatCompactCategoryLabel("other", "id")).toBe("lainnya")
  })

  test("groupSubagentHierarchy menaruh anak di bawah induknya dan yatim di grup akhir", () => {
    const groups = groupSubagentHierarchy(
      [mkItem("s2", "delegate_task", "completed", 50), mkItem("s1", "delegate_task", "completed", 10)],
      [
        mkItem("c1", "grep", "completed", 20, { parentToolCallId: "s1" }),
        mkItem("c2", "read_file", "completed", 60, { parentToolCallId: "s2" }),
        mkItem("c3", "bash", "completed", 70, { parentToolCallId: "hilang" }),
      ],
    )
    expect(groups.map((g) => g.parent?.toolCallId ?? null)).toEqual(["s1", "s2", null])
    expect(groups[0]!.children.map((c) => c.toolCallId)).toEqual(["c1"])
    expect(groups[1]!.children.map((c) => c.toolCallId)).toEqual(["c2"])
    expect(groups[2]!.children.map((c) => c.toolCallId)).toEqual(["c3"])
  })

  test("summarizeTurnFooter: durasi, berkas unik diubah, dan label live", () => {
    const st = createInitialDesktopStore()
    resetForReplay(st, "live")
    applyDomainEventToStore(st, 1, "LIVE", { type: "turn.started", turnId: 1, ts: 1000 })
    const turn = st.turns[0]!
    turn.activities.push(
      mkItem("e1", "edit", "completed", 1100, { receiptPaths: ["a.ts"] }),
      mkItem("e2", "write_file", "completed", 1200, { target: "a.ts" }),
      mkItem("e3", "edit", "failed", 1300, { target: "b.ts" }),
      mkItem("e4", "todo_write", "completed", 1400, { target: "todo" }),
      mkItem("r1", "bash", "running", 1500, { target: "bun test" }),
    )
    const live = summarizeTurnFooter(turn, "en")
    expect(live.editedFileCount).toBe(1)
    expect(live.liveLabel).toBe("Running bash · bun test")
    expect(summarizeTurnFooter(turn, "id").liveLabel).toBe("Menjalankan bash · bun test")

    turn.activities.pop()
    turn.segments.push({ kind: "thinking", id: "th", text: "x", expanded: false })
    expect(summarizeTurnFooter(turn, "id").liveLabel).toBe("Berpikir…")
    turn.segments.push({ kind: "text", id: "tx", text: "y" })
    expect(summarizeTurnFooter(turn, "en").liveLabel).toBe("Writing response…")

    turn.status = "completed"
    turn.endedAt = 4000
    expect(summarizeTurnFooter(turn, "en").durationMs).toBe(3000)
  })

  test("applyReplayBatchToStore memproses batch replay identik dengan event individual", () => {
    const batchStore = createInitialDesktopStore()
    const singleStore = createInitialDesktopStore()
    resetForReplay(batchStore, "replay", "sid-b")
    resetForReplay(singleStore, "replay", "sid-b")
    const events = [
      { seq: 1, provenance: "REPLAY", event: { type: "user.message", turnId: 1, ts: 1000, text: "halo" } },
      { seq: 2, provenance: "REPLAY", event: { type: "turn.started", turnId: 1, ts: 1001 } },
      { seq: 3, provenance: "REPLAY", event: { type: "model.completed", turnId: 1, ts: 1500, text: "jawaban" } },
      { seq: 4, provenance: "REPLAY", event: { type: "turn.completed", turnId: 1, ts: 1501, summary: { durationMs: 500 } } },
    ]
    applyReplayBatchToStore(batchStore, events)
    for (const e of events) applyDomainEventToStore(singleStore, e.seq, e.provenance, e.event)
    setStreamPhase(batchStore, "live")
    setStreamPhase(singleStore, "live")
    expect(batchStore.turns).toHaveLength(1)
    expect(batchStore.turns[0]!.userPrompt).toBe(singleStore.turns[0]!.userPrompt)
    expect(batchStore.turns[0]!.assistantText).toBe("jawaban")
    expect(batchStore.lastSeq).toBe(4)
  })

  test("replay turn.started yatim (CLI tutup paksa) tidak memalsukan RUNNING & rekonsiliasi aman terhadap race hydrate", () => {
    const makeIdleDto = (sid: string): Parameters<typeof hydrateFromSessionState>[1] => ({
      daemon: { alive: true, cwd: "/tmp/p", port: 9999, incarnation: "inc", pid: 100, connected: true },
      live: {
        sid,
        cwd: "/tmp/p",
        workMode: "DISCUSS",
        permissionMode: "auto",
        model: "fake::m",
        contextTokens: 0,
        contextWindow: 128_000,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        runState: { runId: null, status: null },
        toolsCount: 0,
        openApprovals: [],
        openAsks: [],
        startupNotices: [],
      },
      messages: [],
      turns: [],
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null },
      lang: "id",
    })

    // Jalur 1: hydrate dulu → replay turn.started + tool.started tanpa terminal event → streamPhase("live").
    const st1 = createInitialDesktopStore()
    hydrateFromSessionState(st1, makeIdleDto("sid-cli-dead"))
    resetForReplay(st1, "replay", "sid-cli-dead")
    applyReplayBatchToStore(st1, [
      { seq: 1, provenance: "REPLAY", event: { type: "user.message", turnId: 1, ts: 1000, text: "halo" } },
      { seq: 2, provenance: "REPLAY", event: { type: "turn.started", turnId: 1, ts: 1001 } },
      {
        seq: 3,
        provenance: "REPLAY",
        event: { type: "tool.started", turnId: 1, ts: 1005, toolCallId: "tc-1", identity: { name: "bash" } },
      },
    ])
    // Replay tidak boleh menimpa runState otoritatif daemon menjadi RUNNING.
    expect(st1.live?.runState.status).toBeNull()
    setStreamPhase(st1, "live")
    expect(st1.live?.runState.status).toBeNull()
    expect(st1.turns).toHaveLength(1)
    expect(st1.turns[0]!.status).toBe("interrupted")
    expect(st1.turns[0]!.activities[0]!.status).toBe("interrupted")

    // Jalur 2 (race condition loopback TCP): replay + streamPhase("live") tiba SEBELUM hydrateFromSessionState!
    const st2 = createInitialDesktopStore()
    resetForReplay(st2, "replay", "sid-cli-race")
    applyReplayBatchToStore(st2, [
      { seq: 1, provenance: "REPLAY", event: { type: "user.message", turnId: 1, ts: 2000, text: "cek" } },
      { seq: 2, provenance: "REPLAY", event: { type: "turn.started", turnId: 1, ts: 2001 } },
    ])
    setStreamPhase(st2, "live")
    hydrateFromSessionState(st2, makeIdleDto("sid-cli-race"))
    expect(st2.live?.runState.status).toBeNull()
    expect(st2.turns[0]!.status).toBe("interrupted")

    // Jalur 3: bila daemon memang RUNNING sungguhan, replay mempertahankan turn tetap running.
    const st3 = createInitialDesktopStore()
    const runningDto = makeIdleDto("sid-live-running")
    runningDto.live.runState = { runId: "run_1", status: "RUNNING" }
    hydrateFromSessionState(st3, runningDto)
    resetForReplay(st3, "replay", "sid-live-running")
    applyReplayBatchToStore(st3, [
      { seq: 1, provenance: "REPLAY", event: { type: "user.message", turnId: 1, ts: 3000, text: "jalan" } },
      { seq: 2, provenance: "REPLAY", event: { type: "turn.started", turnId: 1, ts: 3001 } },
    ])
    setStreamPhase(st3, "live")
    expect(st3.live?.runState.status).toBe("RUNNING")
    expect(st3.turns[0]!.status).toBe("running")
    expect(reconcileReplayedRunningTurns(st3)).toBe(false)

    // Jalur 4: reconcileLiveRunState membersihkan state RUNNING hantu setelah refusal RUN_TERMINAL.
    st3.retryToast = { attempt: 1, quota: 3, expiresAt: Date.now() + 5_000 }
    expect(reconcileLiveRunState(st3, { runId: null, status: null })).toBe(true)
    expect(st3.live?.runState.status).toBeNull()
    expect(st3.retryToast).toBeNull()
    expect(st3.turns[0]!.status).toBe("interrupted")
  })

  test("kontrak sinkronisasi CLI-Desktop: watch-banner flat, Stop terpusat, focus auto-sync, dan lintas proyek", () => {
    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")

    expect(html).toContain('id="watch-banner"')
    expect(css).toContain(".watch-banner")
    expect(css).toContain(".sb-sess-cli")
    expect(mainTs).toContain("async function requestStopActiveRun()")
    expect(mainTs).toContain("reconcileLiveRunState")
    expect(mainTs).toContain("renderWatchBanner")
    expect(mainTs).toContain("syncExternalSessionUpdates")
    expect(mainTs).toContain('window.addEventListener("focus", triggerFocusSync)')
    expect(mainTs).toContain("rpc.request.terminateExternalCli")
    // Pagar anti-dialog native JS/OS & penyeragaman konfirmasi + slot tunggal #running-banner.
    expect(mainTs).not.toMatch(/\bwindow\.(alert|confirm|prompt)\s*\(/)
    expect(mainTs).not.toMatch(/(?<!\.)\b(alert|confirm|prompt)\(/)
    expect(mainTs).not.toContain("showMessageBox(")
    expect(mainTs).not.toContain("confirmActionKey")
    expect(html).not.toContain('id="toast"')
    expect(html).toContain('id="running-banner"')
    expect(css).not.toMatch(/^\.toast\s*\{/m)
    expect(css).toContain(".running-banner--notice")
    // Pagar anti-duplikasi: notifikasi sekilas hanya boleh tampil di 1 tempat (#running-banner).
    expect(css).not.toContain(".modal-status-notice")
    expect(mainTs).not.toContain("modal-status-notice")
    expect(mainTs).not.toContain("syncModalStatusNotice")
  })

  test("slot tunggal #running-banner: notifikasi sekilas menggantikan sementara status running lalu kembali otomatis", () => {
    const runningInput = {
      running: true,
      runningLabel: "Memproses…",
      startedAt: 1_700_000_000_000,
    }
    // 1. Sedang running tanpa notifikasi → tampil status running + timer.
    expect(resolveRunningBannerView({ notice: null, ...runningInput })).toEqual({
      kind: "running",
      label: "Memproses…",
      startedAt: 1_700_000_000_000,
    })
    // 2. Saat running, user ganti model → notifikasi menggantikan sementara slot running.
    expect(
      resolveRunningBannerView({
        notice: { id: 1, msg: "Model aktif: openai · gpt-5", tone: "info" },
        ...runningInput,
      }),
    ).toEqual({
      kind: "notice",
      id: 1,
      msg: "Model aktif: openai · gpt-5",
      tone: "info",
    })
    // 3. Notifikasi baru menimpa notifikasi sebelumnya (mis. error).
    expect(
      resolveRunningBannerView({
        notice: { id: 2, msg: "Gagal menyimpan konfigurasi", tone: "error" },
        ...runningInput,
      }),
    ).toEqual({
      kind: "notice",
      id: 2,
      msg: "Gagal menyimpan konfigurasi",
      tone: "error",
    })
    // 4. TTL notifikasi selesai sementara turn masih running → otomatis kembali ke running + startedAt utuh.
    expect(resolveRunningBannerView({ notice: null, ...runningInput })).toEqual({
      kind: "running",
      label: "Memproses…",
      startedAt: 1_700_000_000_000,
    })
    // 5. Saat idle, notifikasi tampil lalu menghilang setelah selesai.
    expect(
      resolveRunningBannerView({
        notice: { id: 3, msg: "Disalin ke clipboard", tone: "info" },
        running: false,
        runningLabel: "Memproses…",
        startedAt: 0,
      }),
    ).toEqual({
      kind: "notice",
      id: 3,
      msg: "Disalin ke clipboard",
      tone: "info",
    })
    expect(
      resolveRunningBannerView({
        notice: null,
        running: false,
        runningLabel: "Memproses…",
        startedAt: 0,
      }),
    ).toEqual({ kind: "hidden" })
  })

  test("reconnect saat turn berjalan: orphan running turn lama ditutup & timer mengambil startedAt turn terbaru (bukan umur sesi)", () => {
    const yesterdayTs = 1_796_700_000_000
    const todayRunStartedAt = yesterdayTs + 25 * 3_600_000 // +25 jam kemudian
    const todayTurnTs = todayRunStartedAt + 40

    const st = createInitialDesktopStore()
    hydrateFromSessionState(st, {
      daemon: { alive: true, cwd: "/repo", port: 9999, incarnation: "inc-1", pid: 1234, connected: true },
      live: {
        sid: "sid-timer-reopen",
        cwd: "/repo",
        workMode: "BUILD",
        permissionMode: "auto",
        model: "m",
        contextTokens: 0,
        contextWindow: 128_000,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        runState: { runId: "run-33", status: "RUNNING", startedAt: todayRunStartedAt },
        toolsCount: 0,
        openApprovals: [],
        openAsks: [],
        startupNotices: [],
      },
      messages: [],
      turns: [],
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turnCount: 2, cost: null },
      lang: "id",
    })

    resetForReplay(st, "replay", "sid-timer-reopen")
    applyReplayBatchToStore(st, [
      // Turn lama kemarin yang tertinggal tanpa turn.completed / turn.cancelled!
      { seq: 10, provenance: "REPLAY", event: { type: "user.message", turnId: 3, ts: yesterdayTs, text: "turn kemarin" } },
      { seq: 11, provenance: "REPLAY", event: { type: "turn.started", turnId: 3, ts: yesterdayTs + 2 } },
      {
        seq: 12,
        provenance: "REPLAY",
        event: { type: "tool.started", turnId: 3, ts: yesterdayTs + 50, toolCallId: "tc_old", identity: { name: "read_file", qualified: "read_file" } },
      },
      // Turn terbaru hari ini yang sedang aktif berjalan saat user close X lalu buka ulang Desktop!
      { seq: 90, provenance: "REPLAY", event: { type: "user.message", turnId: 33, ts: todayTurnTs - 5, text: "turn sekarang" } },
      { seq: 91, provenance: "REPLAY", event: { type: "turn.started", turnId: 33, ts: todayTurnTs } },
    ])
    setStreamPhase(st, "live")

    // Turn yatim lama wajib otomatis ditutup sebagai "interrupted" beserta tool-nya.
    expect(st.turns).toHaveLength(2)
    expect(st.turns[0]!.turnId).toBe(3)
    expect(st.turns[0]!.status).toBe("interrupted")
    expect(st.turns[0]!.activities[0]!.status).toBe("interrupted")
    expect(st.turns[1]!.turnId).toBe(33)
    expect(st.turns[1]!.status).toBe("running")

    // Banner menemukan turn TERBARU & memakai runState.startedAt otoritatif (bukan yesterdayTs!).
    const latest = findLatestRunningTurn(st)
    expect(latest?.turnId).toBe(33)
    expect(resolveActiveRunStartedAt(st, latest)).toBe(todayRunStartedAt)

    // Skenario tambahan: bila orphan lama tidak sempat tersapu oleh turn.started (mis. turn baru baru user.message)
    // reconcileReplayedRunningTurns tetap menutup semua turn < length - 1 meski authoritativelyRunning === true.
    st.turns[0]!.status = "running"
    expect(reconcileReplayedRunningTurns(st)).toBe(true)
    expect(String(st.turns[0]!.status)).toBe("interrupted")
    expect(st.turns[1]!.status).toBe("running")

    // Mode watch CLI (tanpa runState.startedAt): tetap fallback ke turn running paling baru (todayTurnTs).
    st.live!.runState = { runId: null, status: null }
    st.readOnlyWatch = { mode: "cli-active", pid: 4321, running: true }
    expect(resolveActiveRunStartedAt(st)).toBe(todayTurnTs)
  })

  test("turn tanpa user.message dipulihkan dari durableTurns & UI tidak merender prompt kosong + tombol salin menggantung", () => {
    const st = createInitialDesktopStore()
    hydrateFromSessionState(st, {
      daemon: { alive: true, cwd: "/repo", port: 9999, incarnation: "inc-1", pid: 1234, connected: true },
      live: {
        sid: "sid-backfill-prompt",
        cwd: "/repo",
        workMode: "BUILD",
        permissionMode: "auto",
        model: "m",
        contextTokens: 0,
        contextWindow: 128_000,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        runState: { runId: "run-5", status: "RUNNING", startedAt: 5_000 },
        toolsCount: 0,
        openApprovals: [],
        openAsks: [],
        startupNotices: [],
      },
      messages: [],
      turns: [{ ordinal: 6, turnId: 5, prompt: "lanjut perbaiki build", ts: 4_995, eventSeq: 100 }],
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turnCount: 1, cost: null },
      lang: "id",
    })
    resetForReplay(st, "replay", "sid-backfill-prompt")
    // Simulasi replay parsial di mana tool.started tiba tanpa user.message sebelumnya.
    applyReplayBatchToStore(st, [
      {
        seq: 120,
        provenance: "REPLAY",
        event: { type: "tool.started", turnId: 5, ts: 5_020, toolCallId: "tc_5", identity: { name: "read_file", qualified: "read_file" } },
      },
    ])
    setStreamPhase(st, "live")
    expect(st.turns).toHaveLength(1)
    expect(st.turns[0]!.userPrompt).toBe("lanjut perbaiki build")

    // Guard UI: buildTurnInnerHtml tidak merender `.user-row` bila `userPrompt` tetap kosong.
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    expect(mainTs).toContain("const hasUserPrompt = turn.userPrompt.trim().length > 0")
    expect(mainTs).toContain("const userHtml = hasUserPrompt")
  })

  test("narasi antar-step tetap utuh pada multi-turn, kompaksi, tool paralel acak, dan semua 3 urutan IPC hydrate/replay", () => {
    const messages = [
      // Simulasi kompaksi yang menggeser indeks turn hydrated terhadap event 0-based.
      { role: "user", content: "Previous context (LLM summary)" },
      { role: "user", content: "audit repo" },
      {
        role: "assistant",
        content: "Langkah 1: cek status git dan baca berkas.",
        toolCalls: [
          { id: "tc_1a", name: "todo_write", arguments: {} },
          { id: "tc_1b", name: "glob", arguments: { pattern: "*.ts" } },
        ],
      },
      { role: "tool", toolCallId: "tc_1a", content: "ok" },
      { role: "tool", toolCallId: "tc_1b", content: "a.ts" },
      { role: "assistant", content: "Jawaban akhir turn 1." },
      { role: "user", content: "lanjut cek bug" },
      {
        role: "assistant",
        content: "Narasi awal turn 2 sebelum grep.",
        toolCalls: [{ id: "tc_2a", name: "grep", arguments: { pattern: "foo" } }],
      },
      { role: "tool", toolCallId: "tc_2a", content: "hit" },
      {
        role: "assistant",
        content: "Narasi tengah turn 2 sebelum read_file.",
        toolCalls: [{ id: "tc_2b", name: "read_file", arguments: { path: "a.ts" } }],
      },
      { role: "tool", toolCallId: "tc_2b", content: "isi" },
      { role: "assistant", content: "Jawaban akhir turn 2." },
    ]

    const replayEvents = [
      { seq: 1, provenance: "REPLAY", event: { type: "user.message", turnId: 0, ts: 1000, text: "audit repo" } },
      { seq: 2, provenance: "REPLAY", event: { type: "turn.started", turnId: 0, ts: 1001 } },
      // Tool paralel mulai terbalik: tc_1b lebih dulu daripada tc_1a!
      { seq: 3, provenance: "REPLAY", event: { type: "tool.started", turnId: 0, ts: 1002, toolCallId: "tc_1b", identity: { name: "glob", qualified: "glob" } } },
      { seq: 4, provenance: "REPLAY", event: { type: "tool.started", turnId: 0, ts: 1003, toolCallId: "tc_1a", identity: { name: "todo_write", qualified: "todo_write" } } },
      { seq: 5, provenance: "REPLAY", event: { type: "tool.completed", turnId: 0, ts: 1004, toolCallId: "tc_1b", durationMs: 10 } },
      { seq: 6, provenance: "REPLAY", event: { type: "tool.completed", turnId: 0, ts: 1005, toolCallId: "tc_1a", durationMs: 12 } },
      { seq: 7, provenance: "REPLAY", event: { type: "model.completed", turnId: 0, ts: 1006, text: "Jawaban akhir turn 1." } },
      { seq: 8, provenance: "REPLAY", event: { type: "turn.completed", turnId: 0, ts: 1007 } },
      { seq: 9, provenance: "REPLAY", event: { type: "user.message", turnId: 1, ts: 2000, text: "lanjut cek bug" } },
      { seq: 10, provenance: "REPLAY", event: { type: "turn.started", turnId: 1, ts: 2001 } },
      { seq: 11, provenance: "REPLAY", event: { type: "tool.started", turnId: 1, ts: 2002, toolCallId: "tc_2a", identity: { name: "grep", qualified: "grep" } } },
      { seq: 12, provenance: "REPLAY", event: { type: "tool.completed", turnId: 1, ts: 2003, toolCallId: "tc_2a", durationMs: 20 } },
      { seq: 13, provenance: "REPLAY", event: { type: "tool.started", turnId: 1, ts: 2004, toolCallId: "tc_2b", identity: { name: "read_file", qualified: "read_file" } } },
      { seq: 14, provenance: "REPLAY", event: { type: "tool.completed", turnId: 1, ts: 2005, toolCallId: "tc_2b", durationMs: 15 } },
      { seq: 15, provenance: "REPLAY", event: { type: "model.completed", turnId: 1, ts: 2006, text: "Jawaban akhir turn 2." } },
      { seq: 16, provenance: "REPLAY", event: { type: "turn.completed", turnId: 1, ts: 2007 } },
    ]

    const makeDto = (): Parameters<typeof hydrateFromSessionState>[1] => ({
      daemon: { alive: true, cwd: "/repo", port: 9999, incarnation: "inc-1", pid: 1234, connected: true },
      live: {
        sid: "sid-narasi-multi",
        cwd: "/repo",
        workMode: "DISCUSS",
        permissionMode: "auto",
        model: "m",
        contextTokens: 0,
        contextWindow: 128_000,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        runState: { runId: null, status: null },
        toolsCount: 0,
        openApprovals: [],
        openAsks: [],
        startupNotices: [],
      },
      messages,
      turns: [],
      usageSummary: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turnCount: 2, cost: null },
      lang: "id",
    })

    const assertExpected = (st: ReturnType<typeof createInitialDesktopStore>) => {
      expect(st.turns).toHaveLength(2)
      // Turn 0: narasi Step 1 muncul SEBELUM kedua tool paralel (bukan menyelip di tengah).
      expect(st.turns[0]!.segments.map((s) => s.kind)).toEqual(["text", "tools", "text"])
      expect((st.turns[0]!.segments[0] as { text: string }).text).toContain("Langkah 1")
      expect((st.turns[0]!.segments[1] as { items: unknown[] }).items).toHaveLength(2)
      // Turn 1: KEDUA narasi antar-step tetap utuh meski turnId 0-based vs 1-based & ada kompaksi!
      expect(st.turns[1]!.segments.map((s) => s.kind)).toEqual(["text", "tools", "text", "tools", "text"])
      expect((st.turns[1]!.segments[0] as { text: string }).text).toContain("Narasi awal turn 2")
      expect((st.turns[1]!.segments[2] as { text: string }).text).toContain("Narasi tengah turn 2")
      expect((st.turns[1]!.segments[4] as { text: string }).text).toContain("Jawaban akhir turn 2")
    }

    // Urutan 1: hydrate -> streamReset -> replayBatch -> live
    const s1 = createInitialDesktopStore()
    hydrateFromSessionState(s1, makeDto())
    resetForReplay(s1, "replay", "sid-narasi-multi")
    applyReplayBatchToStore(s1, replayEvents)
    setStreamPhase(s1, "live")
    assertExpected(s1)

    // Urutan 2: streamReset -> hydrate -> replayBatch -> live (race mid-replay!)
    const s2 = createInitialDesktopStore()
    resetForReplay(s2, "replay", "sid-narasi-multi")
    hydrateFromSessionState(s2, makeDto())
    applyReplayBatchToStore(s2, replayEvents)
    setStreamPhase(s2, "live")
    assertExpected(s2)

    // Urutan 3: streamReset -> replayBatch -> live -> hydrate (replay selesai lebih dulu)
    const s3 = createInitialDesktopStore()
    resetForReplay(s3, "replay", "sid-narasi-multi")
    applyReplayBatchToStore(s3, replayEvents)
    setStreamPhase(s3, "live")
    hydrateFromSessionState(s3, makeDto())
    assertExpected(s3)
  })

  test("replay event model.completed per-step menjaga narasi antar-step meski dto.messages kosong (terkompaksi)", () => {
    const st = createInitialDesktopStore()
    resetForReplay(st, "replay", "sid-compacted")
    applyReplayBatchToStore(st, [
      { seq: 1, provenance: "REPLAY", event: { type: "user.message", turnId: 0, ts: 1000, text: "audit kode" } },
      { seq: 2, provenance: "REPLAY", event: { type: "turn.started", turnId: 0, ts: 1001 } },
      { seq: 3, provenance: "REPLAY", event: { type: "model.completed", turnId: 0, stepId: 0, ts: 1005, text: "Saya cek berkas utama dulu.", truncated: false } },
      { seq: 4, provenance: "REPLAY", event: { type: "step.started", turnId: 0, step: 0, ts: 1006 } },
      { seq: 5, provenance: "REPLAY", event: { type: "tool.started", turnId: 0, ts: 1007, toolCallId: "tc-1", identity: { origin: "builtin", name: "read_file", qualified: "read_file" }, argsSummary: { target: "src/app.ts" } } },
      { seq: 6, provenance: "REPLAY", event: { type: "tool.completed", turnId: 0, ts: 1010, toolCallId: "tc-1", durationMs: 3, summary: "ok" } },
      { seq: 7, provenance: "REPLAY", event: { type: "model.completed", turnId: 0, ts: 1020, text: "Selesai diaudit.", truncated: false } },
      { seq: 8, provenance: "REPLAY", event: { type: "turn.completed", turnId: 0, ts: 1021, summary: { durationMs: 20 } } },
    ])
    setStreamPhase(st, "live")

    expect(st.turns).toHaveLength(1)
    expect(st.turns[0]!.segments.map((s) => s.kind)).toEqual(["text", "tools", "text"])
    expect((st.turns[0]!.segments[0] as { text: string }).text).toBe("Saya cek berkas utama dulu.")
    expect((st.turns[0]!.segments[2] as { text: string }).text).toBe("Selesai diaudit.")
  })

  test("pushOptimisticUserTurn menyalakan runState RUNNING optimistik & dropOptimisticUserTurn mengembalikannya", () => {
    const st = createInitialDesktopStore()
    st.live = {
      sid: "s-opt",
      cwd: "/repo",
      workMode: "DISCUSS",
      permissionMode: "auto",
      model: "fake::m",
      contextTokens: 0,
      contextWindow: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      runState: { runId: null, status: null },
      toolsCount: 0,
      openApprovals: [],
      openAsks: [],
      startupNotices: [],
    }
    pushOptimisticUserTurn(st, "halo cepat")
    expect(st.live.runState.status).toBe("RUNNING")
    expect(st.live.runState.runId).toBeNull()

    dropOptimisticUserTurn(st)
    expect(st.turns).toHaveLength(0)
    expect(st.live.runState.status).toBeNull()
  })

  test("pemilih model: model aktif terselect di list, 5 terakhir dipakai di atas, tanpa kartu pinned, heading menetap", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    expect(mainTs).not.toContain('id="model-active-pinned"')
    expect(mainTs).not.toContain("model-pinned-card")
    expect(mainTs).toContain('id="model-recent"')
    expect(mainTs).toContain("MAX_RECENT_MODELS")
    expect(mainTs).toContain("pushRecentModel")
    expect(mainTs).not.toContain("!entry.active")
    expect(mainTs).toContain("a.provider.localeCompare(b.provider)")
    expect(mainTs).toContain("paintModels(false)")
    // Model aktif tidak lagi dipisah ke slot pinned: ia tetap di list dengan
    // centang + aria-pressed, dan slot atas menampilkan 5 model terakhir dipakai.
    expect(mainTs).not.toContain("model-pinned-badge")
    expect(css).toContain(".model-recent")
    expect(css).not.toContain(".model-pinned-card")
    expect(css).not.toContain(".model-entry.active")
    // Header halaman menetap (2026-12): judul + search tidak ikut ter-scroll
    // karena berada di .settings-page-head, sedangkan daftar ada di
    // .settings-page-body yang scroll sendiri (bukan sticky di dalam scroll).
    expect(mainTs).toContain("settingsPageShell")
    expect(mainTs).toContain("settingsPageHead")
    expect(css).toContain(".settings-page-head")
    expect(css).toMatch(/\.settings-page-body \{[^}]*overflow-y: auto/)
    expect(css).not.toMatch(/\.model-picker-heading \{[^}]*position: sticky/)
    expect(css).toContain(".model-option.active .model-option-text strong")
    expect(css).toMatch(/\.model-option\.active \.model-option-text strong \{[^}]*color: var\(--accent\)/)
    expect(mainTs).not.toContain('<span>${isEn ? "Active" : "Aktif"}</span>')
    // List model satu baris: provider → model → badge aktif; reasoning & konteks di kanan;
    // hover/fokus hanya teks (tanpa latar), dropdown reasoning transparan tanpa frame.
    expect(mainTs).toContain('class="model-active-flag"')
    expect(mainTs).toContain('class="model-reasoning-select"')
    expect(mainTs).toContain('data-model-row=')
    expect(mainTs).toContain("const renderRecentRowHtml = (item: ModelOptionItem): string => renderModelRowHtml(item)")
    expect(css).toMatch(/\.model-reasoning-select \{[^}]*background: transparent/)
    expect(css).not.toContain(".model-entry.is-active {")
    expect(css).toMatch(/\.model-entry:hover \.model-option-text strong/)
  })

  test("search model: tombol di kanan judul membuka field dengan transisi halus, tanpa tombol X, dan semua subjudul halaman Pengaturan dihapus", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    // Tombol search sejajar judul di kanan; klik membuka field (tanpa X),
    // keluar lewat blur/klik area lain/Esc, dan tutup setelah model dipilih.
    expect(mainTs).toContain('class="model-search-slot')
    expect(mainTs).toContain("const syncModelSearchUi = ")
    expect(mainTs).toContain("const openModelSearch = ")
    expect(mainTs).toContain("const closeModelSearch = ")
    expect(mainTs).toContain("pane.onpointerdown = (e) =>")
    expect(mainTs).toContain("is-search-open")
    expect(mainTs).toContain("focusModelSearchInput")
    expect(mainTs).toContain("searchToggle.onpointerdown = (e) =>")
    expect(mainTs).toContain("if (e.button !== 0 || modelSearchOpen) return")
    expect(mainTs).toContain("if (!modelSearchOpen) openModelSearch()")
    expect(mainTs).not.toContain("scheduleModelSearchClose")
    expect(mainTs).not.toContain("onblur = (e) =>")
    expect(css).toMatch(/\.model-picker-heading\.is-search-open \.settings-page-head-text \{[^}]*display: none/)
    expect(mainTs).not.toContain("model-search-clear")
    expect(mainTs).not.toContain("Close model search")
    expect(css).toMatch(/\.model-picker-heading \{[^}]*flex-direction: row/)
    expect(css).toMatch(/\.model-search-slot \{[^}]*transition: width/)
    expect(css).toMatch(/\.model-search-slot\.is-open \{[^}]*width: min\(280px, 100%\)/)
    expect(css).toMatch(/\.model-search-bar \{[^}]*opacity: 0/)
    expect(css).not.toContain(".model-search-clear")
    // Header settings tanpa baris keterangan di bawah judul.
    const headFn = mainTs.slice(mainTs.indexOf("function settingsPageHead("), mainTs.indexOf("function settingsPageShell("))
    expect(headFn).not.toContain("f-meta")
    for (const desc of [
      "Models reported by each connected provider.",
      "Model yang dilaporkan tiap provider terhubung.",
      "Connect API endpoints with a Base URL and API key.",
      "Hubungkan endpoint API dengan Base URL dan API key.",
      "Name and models are detected automatically from the endpoint.",
      "Nama dan daftar model terdeteksi otomatis dari endpoint.",
      "Active repository, work mode, and interface preferences.",
      "Repositori aktif, mode kerja, dan preferensi antarmuka.",
      "Session health, context, cost, and logs.",
      "Kesehatan sesi, konteks, biaya, dan log.",
      "Default shortcuts available in this window.",
      "Pintasan bawaan di jendela ini.",
    ]) {
      expect(mainTs).not.toContain(desc)
    }
  })

  test("peringatan di Pengaturan tampil di atas modal (#toast-layer di atas backdrop)", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    const html = readFileSync(resolve(import.meta.dir, "../src/mainview/index.html"), "utf8")
    expect(html).toContain('id="toast-layer"')
    expect(mainTs).toContain("function syncToastLayer()")
    const showToastFn = mainTs.slice(mainTs.indexOf("function showToast("), mainTs.indexOf("function toastError("))
    expect(showToastFn).toContain("syncToastLayer()")
    const block = (sel: string) => {
      const i = css.indexOf(`${sel} {`)
      return i >= 0 ? css.slice(i, css.indexOf("}", i)) : ""
    }
    const z = (sel: string) => Number(/z-index:\s*(\d+)/.exec(block(sel))?.[1] ?? 0)
    expect(z(".toast-layer")).toBeGreaterThan(z(".modal-backdrop"))
    expect(z(".toast-layer")).toBeGreaterThan(z(".modal-backdrop.runtime"))
    expect(css).toMatch(/\.toast-layer \{[^}]*position: fixed/)
    expect(css).toContain(".toast-layer.is-modal-anchored")
    expect(css).toMatch(/\.toast-layer\.is-modal-anchored \{[^}]*bottom: var\(--toast-bottom/)
    expect(mainTs).toContain("function positionToastLayer(")
    expect(mainTs).toContain("--toast-max-w")
    expect(mainTs).toContain("if (overlayChanged) renderRunningBanner()")
    const runningBannerFn = mainTs.slice(
      mainTs.indexOf("function renderRunningBanner("),
      mainTs.indexOf("function syncTurnTimer("),
    )
    expect(runningBannerFn).toContain("if (isModalOverlayOpen())")
    expect(runningBannerFn).toContain('elRunningBanner.classList.add("hidden")')
  })

  test("semua status/peringatan di atas composer memakai satu pola datar yang seragam", () => {
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const base = /\.running-banner,\s*\.outage-banner,\s*\.watch-banner,\s*\.failure-banner\s*\{([^}]*)\}/s.exec(css)?.[1] ?? ""
    expect(base).toContain("justify-content: space-between;")
    expect(base).toContain("margin-bottom: var(--space-2);")
    expect(base).toContain("padding: 2px 4px;")
    expect(base).not.toContain("background")
    expect(base).not.toContain("border")
    const block = (sel: string) => {
      const i = css.indexOf(`${sel} {`)
      return i >= 0 ? css.slice(i, css.indexOf("}", i)) : ""
    }
    for (const sel of [".outage-banner", ".watch-banner", ".failure-banner"]) {
      expect(block(sel)).not.toContain("background")
      expect(block(sel)).not.toContain("border")
    }
    expect(css).toMatch(/\.running-banner-notice \.bi-icon\s*\{[^}]*font-size:\s*14px;/s)
    expect(css).toMatch(/\.watch-banner-main \.bi-icon,\s*\.failure-banner-main \.bi-icon,\s*\.outage-banner-main \.bi-icon\s*\{[^}]*font-size:\s*14px;/s)
    expect(css).toMatch(/\.banner-action-btn \.bi-icon,\s*\.banner-dismiss-btn \.bi-icon\s*\{[^}]*font-size:\s*14px;/s)
    expect(mainTs).toContain("outage-banner-main")
    expect(mainTs).not.toContain('<span class="inline-flex-row">${biIcon("exclamation-triangle")}')
  })

  test("peringatan turn gagal & banner kegagalan tanpa frame — cukup teks berwarna", () => {
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    const block = (sel: string) => {
      const i = css.indexOf(`${sel} {`)
      return i >= 0 ? css.slice(i, css.indexOf("}", i)) : ""
    }
    expect(block(".turn-error")).not.toContain("background")
    expect(block(".turn-error")).not.toContain("border")
    expect(block(".failure-banner")).not.toContain("background")
    expect(block(".failure-banner")).not.toContain("border")
  })

  test("standar header halaman settings: setiap tab memakai header menetap + body scroll sendiri", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    // 5 cabang tab (workspace, models/providers, sessions, status, help) + 1 definisi helper.
    const shells = mainTs.match(/settingsPageShell\(/g)?.length ?? 0
    expect(shells).toBeGreaterThanOrEqual(6)
    expect(mainTs).toContain("function settingsPageHead(")
    expect(css).toMatch(/\.settings-pane \{[^}]*overflow: hidden/)
    expect(css).toMatch(/\.settings-page-head \{[^}]*flex: 0 0 auto/)
    expect(css).toMatch(/\.settings-page-body \{[^}]*flex: 1 1 auto/)
    expect(css).toMatch(/\.settings-page-body \{[^}]*overflow-y: auto/)
  })

  test("halaman Status: kartu per topik, baris label-nilai, aksi kontekstual, dan log scrollable", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    const html = readFileSync(resolve(import.meta.dir, "../src/mainview/index.html"), "utf8")
    expect(mainTs).toContain("const statusRow")
    expect(mainTs).toContain('id="s-copy-diag"')
    expect(mainTs).toContain('id="s-copy-logs"')
    // Fase 2: aksi transkrip pindah ke area transkrip, bukan tab Status.
    expect(mainTs).not.toContain('id="s-copy-last"')
    expect(mainTs).not.toContain('id="s-clear-view"')
    // Tidak ada tombol aksi transkrip melayang: salin sudah per-turn (data-copy-turn),
    // membersihkan tampilan cukup lewat Ctrl+L. Dua duplikat itu pernah ditambahkan
    // lalu dibuang atas keputusan pemilik.
    expect(mainTs).not.toContain('id="btn-copy-answer"')
    expect(mainTs).not.toContain('id="btn-clear-view"')
    expect(html).not.toContain('id="transcript-actions"')
    expect(mainTs).toContain("data-copy-turn")
    // Dum teks mentah lama dihapus; nilai per baris + log scrollable menggantikannya.
    expect(mainTs).not.toContain("Copy Diagnostics")
    expect(mainTs).not.toContain("Clear View")
    expect(mainTs).toContain('class="ctx-bar"')
    expect(mainTs).toContain("settings-version-value")
    // Log scrollable kini class (bukan inline style) dan dibangun per baris bergaya mono.
    expect(css).toMatch(/\.log-view \{[^}]*max-height: 200px/)
    expect(css).toMatch(/\.log-line \{[^}]*font-family: var\(--mono\)/)
    expect(mainTs).toContain("renderLogLines(")
    expect(mainTs).toContain('class="act-detail log-view"')
  })

  test("halaman Sesi settings: baris flat tanpa preview, aksi ikon hover, hapus terkonfirmasi, dan empty-state pencarian model jujur", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    // Baris sesi: judul + meta repo · turn · jam · tanggal; baris preview dihapus.
    expect(mainTs).toContain("fmtClock")
    expect(mainTs).toContain("fmtDay")
    expect(mainTs).not.toContain("hist-preview f-meta")
    // Aksi ikon-saja: buka + hapus, muncul saat hover baris; selalu tampil di layar sentuh.
    expect(mainTs).toContain('class="sess-open-btn')
    expect(mainTs).toContain("data-del-sid")
    expect(mainTs).toContain('runSessionManageAction(sid, "delete", storedSession?.cwd)')
    expect(css).toContain(".sess-open-btn")
    expect(css).toContain(".sess-del-btn")
    // Seluruh baris/judul sesi clickable (bukan cuma ikon), dan tombol ikon
    // tanpa frame saat hover — cukup ikonnya yang menyala (pola semua tombol ikon).
    expect(mainTs).toContain("data-open-row")
    expect(css).toMatch(/\.sess-row \{[^}]*cursor: pointer/)
    expect(css).not.toMatch(/\.sess-(?:open|del)-btn:hover[^{]*\{[^}]*background:/)
    // Hover baris: judul & meta menyala lebih terang, tanpa frame.
    expect(css).toContain(".sess-row:hover .sess-row-title strong")
    expect(css).toMatch(/\.sess-row:hover \.sess-row-title strong \{\s*color: var\(--text-strong\)/)
    // Tanpa kartu pinned: model aktif ada di list; pesan kosong tidak menyesatkan.
    expect(mainTs).not.toContain("pinned above")
    expect(mainTs).not.toContain("Model aktif ditampilkan di atas")
    expect(mainTs).toContain("No matching models")
  })
})

describe("halaman Status Settings: angka jujur & hidup", () => {
  const live = (over: Record<string, unknown> = {}) =>
    ({
      sid: "s1",
      cwd: "D:/kerja",
      workMode: "DISCUSS",
      permissionMode: "auto",
      model: "prov::m",
      contextTokens: 1_200,
      contextWindow: 128_000,
      usage: { inputTokens: 4_000, outputTokens: 800, totalTokens: 4_800, cost: 0.0123 },
      runState: { runId: null, status: null },
      toolsCount: 12,
      openApprovals: [],
      openAsks: [],
      startupNotices: [],
      ...over,
    }) as never

  test("peek/meta parsial: angka 'tidak diketahui', bukan 0", () => {
    const v = resolveStatusUsage({ live: live(), kernelKnown: false, lang: "id" })
    expect(v.unknown).toBe(true)
    expect(v.contextPct).toBeNull()
    expect(v.input.text).toBe("—")
    expect(v.output.text).toBe("—")
    expect(v.total.text).toBe("—")
    expect(v.cost.text).toBe("—")
    expect(v.cacheVisible).toBe(false)
    // Sesi yang sedang berjalan tidak boleh tampil sebagai "0 token".
    expect(v.contextLine).not.toContain("0 /")
  })

  test("jendela konteks tak diketahui → pct null, bukan 0%", () => {
    const v = resolveStatusUsage({
      live: live({ contextWindow: 0, contextTokens: 0 }),
      kernelKnown: true,
      lang: "en",
    })
    expect(v.unknown).toBe(false)
    expect(v.contextPct).toBeNull()
    expect(v.contextLine).not.toContain("0%")
  })

  test("ambang bar: 70% = warn, 90% = err, dan pct di atas jendela tidak dipotong diam-diam", () => {
    const warn = resolveStatusUsage({
      live: live({ contextTokens: 70, contextWindow: 100 }),
      kernelKnown: true,
      lang: "id",
    })
    expect(warn.contextPct).toBe(70)
    expect(warn.contextLevel).toBe("warn")
    const err = resolveStatusUsage({
      live: live({ contextTokens: 90, contextWindow: 100 }),
      kernelKnown: true,
      lang: "id",
    })
    expect(err.contextLevel).toBe("err")
    // Resolver melaporkan apa adanya; clamp 0-100 adalah tanggung jawab render (aria).
    const over = resolveStatusUsage({
      live: live({ contextTokens: 150, contextWindow: 100 }),
      kernelKnown: true,
      lang: "id",
    })
    expect(over.contextPct).toBe(150)
  })

  test("baris cache disembunyikan saat provider tidak melaporkan aktivitas cache", () => {
    const off = resolveStatusUsage({ live: live(), kernelKnown: true, lang: "id" })
    expect(off.cacheVisible).toBe(false)
    const on = resolveStatusUsage({
      live: live({
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          cost: 0,
          cacheReadTokens: 900,
          cacheWriteTokens: 0,
        },
      }),
      kernelKnown: true,
      lang: "id",
    })
    expect(on.cacheVisible).toBe(true)
    expect(on.cacheRead.text).not.toBe("—")
  })

  test("render & sinkronisasi live memakai hook yang sama (tanpa bangun ulang DOM)", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    // Nilai punya pegangan stabil untuk pembaruan di tempat.
    expect(mainTs).toContain("function syncStatusPaneLive(")
    expect(mainTs).toContain('data-status-value="sid"')
    expect(mainTs).toContain('data-status-value="ctx-text"')
    expect(mainTs).toContain("data-status-bar")
    expect(mainTs).toContain('data-status-row="cache"')
    expect(mainTs).toContain("data-status-logs")
    // Progressbar aksesibel, dan lebar bar dibatasi 0-100.
    expect(mainTs).toContain('role="progressbar"')
    expect(mainTs).toContain("aria-valuenow")
    expect(mainTs).toMatch(/Math\.min\(100, Math\.max\(0, view\.contextPct \?\? 0\)\)/)
    // Tab Status ikut disegarkan dari delta live, state sesi, dan status daemon.
    const calls = mainTs.match(/syncStatusPaneLive\(\)/g)?.length ?? 0
    expect(calls).toBeGreaterThanOrEqual(4)
    // Pola lama yang menampilkan 0 sebagai "tidak diketahui" sudah hilang.
    expect(mainTs).not.toContain("(u?.inputTokens ?? 0)")
    expect(mainTs).not.toContain("const costStr")
    // Ambang warna bar tersedia untuk kedua kosakata level.
    expect(css).toContain('.ctx-bar[data-level="warn"]')
    expect(css).toContain('.ctx-bar[data-level="err"]')
  })

  test("Fase 1: kartu Kesehatan, Alat vs Server, dan Tugas berbasis keadaan nyata", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const css = readFileSync(resolve(import.meta.dir, "../src/mainview/styles.css"), "utf8")
    const healthTs = readFileSync(resolve(import.meta.dir, "../src/mainview/status-health.ts"), "utf8")
    // Kartu Kesehatan memakai resolver murni yang sama dengan sinkronisasi live.
    expect(mainTs).toContain("resolveStatusHealth(")
    expect(mainTs).toContain('data-status-value="health-')
    expect(healthTs).toContain("reconnect menyerah")
    expect(healthTs).toContain("CLI memegang sesi")
    // Provider, mode kerja, dan akses alat tampil di kartu Sesi.
    expect(mainTs).toContain('data-status-value="workmode"')
    expect(mainTs).toContain('data-status-value="permission"')
    expect(mainTs).toContain("providerLabel")
    // Jumlah alat dan jumlah server tidak lagi digabung jadi satu angka.
    expect(mainTs).not.toContain('"Alat & server"} (${mcp.length + lsp.length})')
    expect(mainTs).toContain('"Alat aktif"')
    expect(mainTs).toContain(', "tools")')
    expect(mainTs).toContain('data-status-value="servers"')
    // Tugas: batas tampil, label bahasa UI, alasan terblokir, judul jujur.
    expect(mainTs).toContain("STATUS_TASK_LIMIT")
    expect(mainTs).toContain("taskStatusLabel(t.status, state.lang)")
    expect(mainTs).toContain("blockedReason")
    expect(mainTs).toContain('data-status-value="task-title"')
    // Baris tugas memakai list rapat (bukan .field-row + <strong> yang terbaca
    // seperti heading dengan jarak antar-baris lebar).
    expect(mainTs).toContain("status-task-list")
    expect(mainTs).toContain("status-task-row")
    expect(mainTs).toContain("status-task-title")
    expect(css).toContain(".status-task-row")
    expect(css).toContain(".status-task-title")
    expect(css).toContain("font-weight: 400")
    // Level warna ikut diperbarui saat nilai disegarkan di tempat.
    expect(mainTs).toContain("el.dataset.level = row.level")
  })

  test("Fase 2: log berstempel jam lokal, bersihkan terkonfirmasi, salin log sendiri", () => {
    const storeTs = readFileSync(resolve(import.meta.dir, "../src/mainview/store.ts"), "utf8")
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")

    // Jam disematkan saat kejadian masuk, bukan saat render.
    expect(storeTs).toContain("formatLogClock(Date.now())")
    expect(parseLogLine("[13:07:09] halo")).toEqual({ time: "13:07:09", text: "halo" })
    expect(parseLogLine("baris lama tanpa jam")).toEqual({ time: "", text: "baris lama tanpa jam" })

    const st = createInitialDesktopStore()
    st.pendingSid = "x"
    applyLiveDeltaToStore(st, { sid: "x", notice: "daemon siap" })
    expect(st.logs).toHaveLength(1)
    expect(st.logs[0]).toMatch(/^\[\d{2}:\d{2}:\d{2}\] /)
    expect(parseLogLine(st.logs[0]!).time).toMatch(/^\d{2}:\d{2}:\d{2}$/)

    // Menghapus log harus lewat konfirmasi; menyalin log punya jalur sendiri.
    const clearAt = mainTs.indexOf('const clearLogsBtn = $("s-clear-logs")')
    const confirmAt = mainTs.indexOf("inlineConfirm(clearLogsBtn", clearAt)
    const wipeAt = mainTs.indexOf("state.logs = []", clearAt)
    expect(clearAt).toBeGreaterThan(-1)
    expect(confirmAt).toBeGreaterThan(clearAt)
    expect(wipeAt).toBeGreaterThan(confirmAt)
    expect(mainTs).toContain('$("s-copy-logs").onclick')
    expect(mainTs).toContain('state.logs.join("\\n")')

    // Pesan identik berurutan dilipat dengan penghitung, bukan memenuhi panel.
    applyLiveDeltaToStore(st, { sid: "x", notice: "daemon siap" })
    expect(st.logs).toHaveLength(1)
    expect(st.logs[0]).toContain("(\u00D72)")
    applyLiveDeltaToStore(st, { sid: "x", notice: "daemon siap" })
    expect(st.logs).toHaveLength(1)
    expect(st.logs[0]).toContain("(\u00D73)")
    expect(logTextOf(st.logs[0]!)).toBe("daemon siap")
    // Pesan berbeda tetap jadi baris baru.
    applyLiveDeltaToStore(st, { sid: "x", notice: "sesi dipulihkan" })
    expect(st.logs).toHaveLength(2)
  })

  test("Fase 3: penjaga render mencegah kedip (Settings, dialog runtime, banner, log)", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    // Settings: sidik isi pane + lewati render saat datanya sama.
    expect(mainTs).toContain("function settingsPaneSig(tab: SettingsTab): string")
    expect(mainTs).toContain("skipIfSame && sig === lastSettingsPaneSig")
    // Pemicu event memakai skipIfSame; aksi pengguna tetap repaint paksa.
    expect(mainTs).toContain("renderSettingsPane(tab, true, true)")
    expect(mainTs).toContain('renderSettingsPane("workspace", true, true)')
    // Cache kosong: data dimuat dulu, baru satu paint.
    expect(mainTs).toContain("async function loadSettingsData(): Promise<void>")
    expect(mainTs).toContain("if (!wasSameSettings && (!cachedMeta || !cachedSessions))")
    // Dialog runtime: guard signature supaya bar TTL & caret tidak restart.
    expect(mainTs).toContain("dialogSig === lastRuntimeDialogSig")
    // Banner gangguan: shell sekali, teks per tick.
    expect(mainTs).toContain("dataset.outageShell")
    expect(mainTs).toContain("data-outage-main")
    // Log Status: baris baru disisipkan, bukan 60 baris ditulis ulang.
    expect(mainTs).toContain('logBody.insertAdjacentHTML("beforeend"')
  })

  test("Tab WorkMode Desktop tetap bekerja saat composer berisi dan klik footer tetap terpasang", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "../src/mainview/index.ts"), "utf8")
    const html = readFileSync(resolve(import.meta.dir, "../src/mainview/index.html"), "utf8")
    // Guard lama yang menolak Tab saat draft berisi sudah dilepas.
    expect(mainTs).not.toContain('if (elComposer.value === "") void toggleWorkMode()')
    expect(mainTs).not.toContain("Tab memutar WorkMode saat composer kosong")
    expect(mainTs).toContain("if (!e.isComposing) void toggleWorkMode()")
    expect(mainTs).toContain("if (e.ctrlKey || e.metaKey || e.altKey) return")
    // Tooltip/aria tidak lagi menjanjikan syarat composer kosong.
    expect(mainTs).not.toContain("Tab saat composer kosong")
    expect(mainTs).not.toContain("Tab when composer is empty")
    // Klik kiri tombol footer WorkMode tetap terpasang dan memakai toggle yang sama.
    expect(html).toContain('id="f-workmode"')
    expect(mainTs).toContain('$("f-workmode").onclick = () => void toggleWorkMode()')
  })
})