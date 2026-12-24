// Kontrak perilaku dialog runtime desktop (uji pola sumber):
// keputusan di-commit SETELAH RPC sukses, fokus default aman, input ask
// multi-baris, dan antrean lintas sesi punya badge.

import { describe, expect, test } from "bun:test"
import { readText } from "./eol.ts"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const indexSrc = readText(resolve(root, "src", "mainview", "index.ts"), "utf8")
const css = readText(resolve(root, "src", "mainview", "styles.css"), "utf8")
const protocol = readText(resolve(root, "..", "src", "daemon", "protocol.ts"), "utf8")
const interactive = readText(resolve(root, "..", "src", "daemon", "interactive.ts"), "utf8")
const sharedRpc = readText(resolve(root, "src", "shared", "rpc.ts"), "utf8")
const daemonManager = readText(resolve(root, "src", "bun", "daemon-manager.ts"), "utf8")
const approvalsSrc = readText(resolve(root, "..", "src", "daemon", "approvals.ts"), "utf8")
const bunIndex = readText(resolve(root, "src", "bun", "index.ts"), "utf8")
const attentionSrc = readText(resolve(root, "src", "bun", "attention.ts"), "utf8")
const attentionShared = readText(resolve(root, "src", "shared", "attention.ts"), "utf8")

function sliceBetween(start: string, end: string): string {
  const from = indexSrc.indexOf(start)
  expect(from).toBeGreaterThan(-1)
  const to = indexSrc.indexOf(end, from)
  expect(to).toBeGreaterThan(from)
  return indexSrc.slice(from, to)
}

describe("dialog approval", () => {
  test("fokus awal di Deny dan label shortcut konsisten", () => {
    expect(indexSrc).toContain('restoreDialogFocus("apr-deny")')
    expect(indexSrc).toContain('id="apr-close"')
    expect(indexSrc).toContain("approval-mini")
    expect(indexSrc).toContain('id="apr-always"')
    expect(indexSrc).toContain('id="apr-allow"')
    expect(indexSrc).toContain('id="apr-deny"')
    expect(indexSrc).toContain('role="alertdialog"')
  })

  test("Enter tanpa fokus tombol = tolak (fail-closed)", () => {
    const block = sliceBetween(
      "if (state.pendingApprovals.length > 0) {",
      "if (state.pendingAsks.length > 0) {",
    )
    expect(block).toContain("void sendApprovalDecision(a, \"deny\")")
    const enterIdx = block.indexOf('if (e.key === "Enter") {')
    expect(enterIdx).toBeGreaterThan(-1)
    const enterBlock = block.slice(enterIdx, enterIdx + 500)
    expect(enterBlock).not.toContain('"accept"')
  })

  test("keputusan dihapus hanya setelah RPC sukses", () => {
    const fn = sliceBetween("async function sendApprovalDecision(", "async function sendAskAnswer(")
    const rpcIdx = fn.indexOf("await rpc.request.decideApproval")
    const settleIdx = fn.indexOf("settleRuntimeApproval(state, a.approvalId)")
    expect(rpcIdx).toBeGreaterThan(-1)
    expect(settleIdx).toBeGreaterThan(rpcIdx)
    // Jalur gagal merekonsiliasi ke broker, bukan menghapus diam-diam.
    expect(fn).toContain("await reconcileRuntimePending()")
  })
})

describe("dialog ask", () => {
  test("input multi-baris dengan batas 4000 dan Shift+Enter", () => {
    expect(indexSrc).toContain('<textarea id="ask-input"')
    expect(indexSrc).toContain('maxlength="4000"')
    expect(indexSrc).toContain("!e.shiftKey")
    expect(css).toContain(".dialog-question")
  })

  test("popup konsisten dengan approval: tipografi sama, opsi bertumpuk, hint ringkas", () => {
    expect(css).toMatch(/\.approval-question,\s*\.ask-mini \.dialog-question/)
    expect(css).toContain(".ask-mini .dialog-options")
    expect(indexSrc).toContain('class="dialog-actions approval-actions ask-actions"')
    expect(indexSrc).toContain('id="ask-hint"')
    expect(indexSrc).not.toContain("Ketik jawaban kustom")
  })

  test("jawaban juga commit-after-RPC", () => {
    const fn = sliceBetween("async function sendAskAnswer(", "// ── Event Listener DOM")
    const rpcIdx = fn.indexOf("await rpc.request.answerAsk")
    const settleIdx = fn.indexOf("settleRuntimeAsk(state, a.askId)")
    expect(rpcIdx).toBeGreaterThan(-1)
    expect(settleIdx).toBeGreaterThan(rpcIdx)
    expect(fn).toContain("await reconcileRuntimePending()")
  })
})

describe("antrean lintas sesi dan reconnect", () => {
  test("event sesi lain menyimpan badge, bukan dibuang", () => {
    expect(indexSrc).toContain("addRuntimeApproval(state, a)")
    expect(indexSrc).toContain("addRuntimeAsk(state, a)")
    expect(indexSrc).toContain("pendingRuntimeCount(state, s.sid)")
    expect(indexSrc).toContain("sb-sess-pending")
    expect(css).toContain(".sb-sess-pending")
  })

  test("reconnect memicu rekonsiliasi broker", () => {
    expect(indexSrc).toContain("rpc.request.getPendingRuntime({ sid })")
    expect(indexSrc).toContain("void reconcileRuntimePending()")
    expect(sharedRpc).toContain("getPendingRuntime:")
  })

  test("op daemon runtime.pending terdaftar dan ber-cakupan approve", () => {
    expect(protocol).toContain('"runtime.pending"')
    expect(interactive).toContain('op === "runtime.pending"')
    expect(interactive).toContain("deps.approvals.listOpen(sid)")
    expect(interactive).toContain("deps.asks.listOpen(sid)")
  })
})

describe("Fase 2: ringkasan manusiawi, canAlways, dialog ringan, race", () => {
  test("kartu approval menampilkan detail lengkap, X = tolak", () => {
    expect(indexSrc).toContain("describeApproval(")
    expect(indexSrc).toContain('id="apr-close"')
    expect(indexSrc).toContain('$("apr-close").onclick')
    expect(indexSrc).toContain('sendApprovalDecision(pendingApproval, "deny")')
    expect(indexSrc).not.toContain("Lihat detail")
    expect(indexSrc).toContain('class="approval-detail"')
    expect(indexSrc).toContain("formatApprovalSummaryHtml")
    expect(css).toContain(".approval-detail")
    expect(css).toContain(".modal.approval-mini")
    expect(css).toContain(".approval-close")
    expect(css).toContain(".approval-question")
    expect(css).toContain(".approval-context")
    expect(css).toContain(".approval-ttl")
  })

  test("backdrop dialog runtime flat tanpa blur dan kartu di tengah", () => {
    const start = css.indexOf(".modal-backdrop.runtime")
    // Konfirmasi destruktif kini inline: blok berikutnya adalah .inline-confirm.
    const end = css.indexOf(".inline-confirm {")
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(css).not.toContain(".modal-backdrop.confirm")
    const block = css.slice(start, end)
    expect(block).toContain("rgba(10, 8, 6, 0.42)")
    expect(block).toContain("align-items: center")
    expect(block).not.toContain("backdrop-filter")
  })

  test("canAlways berasal dari policy/broker, bukan tebakan desktop", () => {
    expect(daemonManager).toContain("canAlways: msg.approval.canAlways === true")
    expect(approvalsSrc).toContain("#canAlways")
    expect(approvalsSrc).toContain('typeof call?.canAlways === "boolean"')
    expect(approvalsSrc).toContain('if (typeof input.canAlways === "boolean")')
    expect(protocol).toContain("canAlways?: boolean")
  })

  test("race dua klien ditutup netral setelah rekonsiliasi", () => {
    const fn = sliceBetween("async function sendApprovalDecision(", "async function sendAskAnswer(")
    expect(fn).toContain("const kept =")
    expect(fn).toContain("else if (kept && failure)")
    expect(fn).toContain("Jangan hapus dialog sebelum")
  })
})

describe("overflow render chat", () => {
  test("blok kode dan tabel membungkus teks panjang di dalam frame", () => {
    const preStart = css.indexOf(".md-code-block pre {")
    expect(preStart).toBeGreaterThan(-1)
    const preBlock = css.slice(preStart, css.indexOf("}", preStart) + 1)
    expect(preBlock).toContain("white-space: pre-wrap")
    expect(preBlock).toContain("overflow-wrap: anywhere")
    expect(preBlock).not.toContain("overflow-x: auto")
    expect(css).toMatch(/\.md-table th,\s*\.md-table td\s*\{[^}]*overflow-wrap: anywhere/s)
  })
})

describe("notifikasi attention minimalis", () => {
  test("renderer mengirim ringkasan dan menangani buka-sesi dari tray", () => {
    expect(indexSrc).toContain("deriveAttentionItems(")
    expect(indexSrc).toContain("scheduleAttentionPush()")
    expect(indexSrc).toContain("rpc.request.attentionUpdate({")
    expect(indexSrc).toContain("attentionOpen: ({ sid })")
    expect(sharedRpc).toContain("attentionUpdate:")
    expect(sharedRpc).toContain("attentionOpen: { sid: string }")
  })

  test("main process memakai judul/tray/toast tanpa auto-focus", () => {
    expect(bunIndex).toContain("new DesktopAttention({")
    expect(bunIndex).toContain("desktopAttention?.update(params)")
    expect(bunIndex).toContain("desktopAttention?.setPrefs(params)")
    expect(sharedRpc).toContain("uiPrefsChanged: DesktopUiPrefsDto")
    expect(bunIndex).toContain("rpcRef?.send.uiPrefsChanged(patch)")
    expect(indexSrc).toContain("uiPrefsChanged: (prefs) =>")
    expect(indexSrc).toContain("notice-cards")
    expect(indexSrc).toContain("pushNoticeCard")
    expect(indexSrc).toContain("attentionSessionViewed(")
    expect(indexSrc).toContain("data-set-notify")
    expect(attentionShared).toContain("title: \"minicode\"")
    expect(attentionShared).not.toContain("MiniCode butuh kamu")
    expect(indexSrc).toContain('<span class="notice-card-head">minicode</span>')
    expect(indexSrc).not.toContain('icon: "check-circle"')
    expect(indexSrc).not.toContain("tone-${spec.tone}")
    expect(css).not.toContain(".notice-card-head .bi-icon")
    expect(css).not.toContain(".notice-card.tone-")
    expect(attentionSrc).toContain("Utils.showNotification({")
    expect(attentionSrc).toContain("new Tray({")
    expect(attentionSrc).toContain("formatAttentionTitle(")
    // activate() hanya di jalur aksi pengguna, bukan saat update antrean.
    const updateFn = attentionSrc.slice(attentionSrc.indexOf("  update(payload"), attentionSrc.indexOf("  dispose()"))
    expect(updateFn).not.toContain("activate()")
    expect(attentionSrc).toContain('#onTrayAction')
    expect(sharedRpc).toContain("notificationsEnabled?: boolean")
    expect(attentionShared).toContain("planAttentionToasts(")
  })

  test("prefs notifikasi tersimpan di desktop-state", () => {
    const prefsSrc = readText(resolve(root, "src", "bun", "daemon-manager.ts"), "utf8")
    expect(prefsSrc).toContain("notificationsEnabled?: boolean")
    expect(prefsSrc).toContain("notificationsPausedUntil?: number")
  })
})
