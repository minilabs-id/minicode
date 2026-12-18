import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  deriveLiveSidebarItems,
  liveSidebarProjectLabel,
  moveKeyInOrder,
  orderSidebarGroupsByKeys,
  reconcileProjectOrder,
  sessionHasActiveTurn,
  stabilizeSidebarOrder,
  type SidebarSessionGroup,
  type SidebarSessionInput,
} from "../src/mainview/format.ts"

const sess = (over: Partial<SidebarSessionInput> & { sid: string; updatedAt: number }): SidebarSessionInput => ({
  hasContent: true,
  ...over,
})

describe("deriveLiveSidebarItems (section Live sidebar)", () => {
  test("hanya sesi running, arsip excluded, sesi aktif paling atas", () => {
    const items = deriveLiveSidebarItems(
      [
        sess({ sid: "a", updatedAt: 300, running: true, title: "A", cwd: "/p1" }),
        sess({ sid: "cur", updatedAt: 100, running: true, title: "Cur", cwd: "/p2" }),
        sess({ sid: "idle", updatedAt: 900 }),
        sess({ sid: "arch", updatedAt: 800, running: true, archived: true }),
      ],
      { curSid: "cur", lang: "id" },
    )
    // Sesi aktif default dikecualikan: run-nya sudah ditandai banner/timer/baris proyek.
    expect(items.map((i) => i.sid)).toEqual(["a"])
    expect(items[0]!.isCurrent).toBe(false)
    expect(items[0]!.cliOwned).toBe(false)
  })

  test("includeCurrent: sesi aktif ikut tampil paling atas (khusus debug/tes)", () => {
    const items = deriveLiveSidebarItems(
      [
        sess({ sid: "a", updatedAt: 300, running: true, title: "A", cwd: "/p1" }),
        sess({ sid: "cur", updatedAt: 100, running: true, title: "Cur", cwd: "/p2" }),
      ],
      { curSid: "cur", lang: "id", includeCurrent: true },
    )
    expect(items.map((i) => i.sid)).toEqual(["cur", "a"])
    expect(items[0]!.isCurrent).toBe(true)
  })

  test("label proyek Live hanya untuk run dari proyek lain (basename cwd)", () => {
    const items = deriveLiveSidebarItems(
      [
        sess({ sid: "cur", updatedAt: 100, running: true, cwd: "/github/minicode" }),
        sess({ sid: "other", updatedAt: 50, running: true, cwd: "/github/lembur" }),
      ],
      { curSid: "cur", lang: "id", currentCwd: "/GitHub/Minicode/" },
    )
    expect(items.map((i) => i.sid)).toEqual(["other"])
    expect(items[0]!.projectLabel).toBe("Lembur")
    expect(liveSidebarProjectLabel("/github/minicode", "/GitHub/Minicode/")).toBe("")
    expect(liveSidebarProjectLabel("", "/p")).toBe("")
    expect(liveSidebarProjectLabel("C:\\kerja\\api\\", "C:/kerja/web")).toBe("Api")
  })

  test("sesi kosong tanpa judul memakai liveFallbackPrompt sesi aktif (bukan hex sid)", () => {
    const items = deriveLiveSidebarItems([sess({ sid: "cur", updatedAt: 5, running: true, cwd: "/p" })], {
      curSid: "cur",
      lang: "id",
      liveFallbackPrompt: "audit repo minicode",
      includeCurrent: true,
    })
    expect(items).toHaveLength(1)
    expect(items[0]!.title.length).toBeGreaterThan(0)
    expect(items[0]!.title).not.toBe("cur")
  })

  test("badge CLI untuk sesi milik CLI eksternal; judul non-aktif dari preview", () => {
    const items = deriveLiveSidebarItems(
      [
        sess({
          sid: "cli1",
          updatedAt: 10,
          running: true,
          ownerSource: "cli",
          preview: "perbaiki bug login di modul auth",
          cwd: "/p",
        }),
      ],
      { curSid: "x", lang: "id" },
    )
    expect(items).toHaveLength(1)
    expect(items[0]!.cliOwned).toBe(true)
    expect(items[0]!.title.length).toBeGreaterThan(0)
    expect(items[0]!.title).not.toBe("cli1")
  })
})

describe("sessionHasActiveTurn (syarat Live: harus ada turn/run aktif)", () => {
  test("daemon hidup tanpa turn hosted tidak dianggap live", () => {
    expect(
      sessionHasActiveTurn({
        isCurrent: false,
        currentRunning: false,
        hosted: true,
        hostedRunStatus: null,
        owner: { alive: true, source: "daemon", running: true },
      }),
    ).toBe(false)
    expect(
      sessionHasActiveTurn({
        isCurrent: false,
        currentRunning: false,
        owner: { alive: true, source: "daemon", running: true },
      }),
    ).toBe(false)
  })

  test("hanya hosted RUNNING atau CLI hidup yang menjalankan run", () => {
    expect(
      sessionHasActiveTurn({
        isCurrent: false,
        currentRunning: false,
        hosted: true,
        hostedRunStatus: "RUNNING",
      }),
    ).toBe(true)
    expect(
      sessionHasActiveTurn({
        isCurrent: false,
        currentRunning: false,
        owner: { alive: true, source: "cli", running: true },
      }),
    ).toBe(true)
    expect(
      sessionHasActiveTurn({
        isCurrent: false,
        currentRunning: false,
        owner: { alive: true, source: "cli", running: false },
      }),
    ).toBe(false)
  })

  test("sesi aktif pakai status turn live atau watch CLI", () => {
    expect(sessionHasActiveTurn({ isCurrent: true, currentRunning: true })).toBe(true)
    expect(
      sessionHasActiveTurn({ isCurrent: true, currentRunning: false, watchRunning: true }),
    ).toBe(true)
    expect(sessionHasActiveTurn({ isCurrent: true, currentRunning: false })).toBe(false)
  })
})

const grp = (key: string, current: boolean, sids: Array<{ sid: string; pinned?: boolean }>): SidebarSessionGroup => ({
  key,
  label: key,
  path: `/${key}`,
  current,
  items: sids.map((s) => sess({ sid: s.sid, updatedAt: 1, pinned: s.pinned })),
})

describe("stabilizeSidebarOrder (order beku list proyek)", () => {
  test("tanpa prev: urutan input dibekukan apa adanya", () => {
    const out = stabilizeSidebarOrder([grp("b", false, [{ sid: "s1" }]), grp("a", true, [{ sid: "s2" }])], null)
    expect(out.groups.map((x) => x.key)).toEqual(["b", "a"])
    expect(out.state.currentKey).toBe("a")
  })

  test("struktur identik: urutan grup dari input persisten, urutan sesi tetap beku", () => {
    const first = stabilizeSidebarOrder(
      [grp("b", false, [{ sid: "s1" }, { sid: "s2" }]), grp("a", true, [{ sid: "s3" }])],
      null,
    )
    const second = stabilizeSidebarOrder(
      [grp("a", true, [{ sid: "s3" }]), grp("b", false, [{ sid: "s2" }, { sid: "s1" }])],
      first.state,
    )
    // Urutan grup mengikuti input (hasil drag/order persisten) — tidak dibalikkan.
    expect(second.groups.map((x) => x.key)).toEqual(["a", "b"])
    expect(second.groups[1]!.items.map((s) => s.sid)).toEqual(["s1", "s2"])
  })

  test("drag mengubah urutan grup → tidak dibatalkan oleh beku", () => {
    const base = stabilizeSidebarOrder(
      [grp("a", true, [{ sid: "s1" }]), grp("b", false, [{ sid: "s2" }])],
      null,
    )
    const dragged = stabilizeSidebarOrder(
      [grp("b", false, [{ sid: "s2" }]), grp("a", true, [{ sid: "s1" }])],
      base.state,
    )
    expect(dragged.groups.map((g) => g.key)).toEqual(["b", "a"])
    expect(dragged.groups[1]!.items.map((s) => s.sid)).toEqual(["s1"])
  })

  test("sesi tambah/kurang → re-beku dengan urutan terkomputasi", () => {
    const first = stabilizeSidebarOrder([grp("a", true, [{ sid: "s1" }, { sid: "s2" }])], null)
    const added = stabilizeSidebarOrder(
      [grp("a", true, [{ sid: "s3" }, { sid: "s1" }, { sid: "s2" }])],
      first.state,
    )
    expect(added.state).not.toBe(first.state)
    expect(added.groups[0]!.items.map((s) => s.sid)).toEqual(["s3", "s1", "s2"])

    const removed = stabilizeSidebarOrder([grp("a", true, [{ sid: "s1" }])], first.state)
    expect(removed.state).not.toBe(first.state)
  })

  test("pin berubah → re-beku", () => {
    const first = stabilizeSidebarOrder([grp("a", true, [{ sid: "s1" }, { sid: "s2" }])], null)
    const pinned = stabilizeSidebarOrder(
      [grp("a", true, [{ sid: "s1", pinned: true }, { sid: "s2" }])],
      first.state,
    )
    expect(pinned.state).not.toBe(first.state)
    expect(pinned.state.groups[0]!.items.find((i) => i.sid === "s2")!.pinned).toBe(false)
  })

  test("proyek aktif berpindah → re-beku (currentKey berbeda)", () => {
    const first = stabilizeSidebarOrder([grp("a", true, [{ sid: "s1" }])], null)
    const switched = stabilizeSidebarOrder(
      [grp("a", false, [{ sid: "s1" }]), grp("b", true, [{ sid: "s2" }])],
      first.state,
    )
    expect(switched.state.currentKey).toBe("b")
  })
})

describe("urutan proyek persisten (folder tidak bergerak saat pindah sesi)", () => {
  test("proyek baru disisipkan paling atas; proyek lama tidak berpindah", () => {
    const first = reconcileProjectOrder(["a", "b"], null)
    expect(first).toEqual({ keys: ["a", "b"], added: [] })
    const withNew = reconcileProjectOrder(["b", "c", "a"], first.keys)
    expect(withNew.keys).toEqual(["c", "a", "b"])
    expect(withNew.added).toEqual(["c"])
    // Pindah sesi: daftar grup sama → urutan tetap (tanpa "current first").
    expect(reconcileProjectOrder(["a", "b"], withNew.keys).keys).toEqual(["a", "b"])
  })

  test("proyek hilang dibuang; key tak dikenal ditempel di bawah", () => {
    expect(reconcileProjectOrder(["a", "c"], ["a", "b", "c"]).keys).toEqual(["a", "c"])
    expect(
      orderSidebarGroupsByKeys([{ key: "x" }, { key: "a" }], ["a"]).map((g) => g.key),
    ).toEqual(["a", "x"])
  })

  test("drag menggeser indeks dengan clamp", () => {
    expect(moveKeyInOrder(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"])
    expect(moveKeyInOrder(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"])
    expect(moveKeyInOrder(["a"], 0, 0)).toEqual(["a"])
    expect(moveKeyInOrder(["a", "b"], 5, 0)).toEqual(["b", "a"])
  })
})

describe("section Live sidebar (pola integrasi)", () => {
  test("index.html: #sb-live ada dan berada DI ATAS list proyek", () => {
    const html = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.html"), "utf8")
    const liveIdx = html.indexOf('id="sb-live"')
    const listIdx = html.indexOf('id="sb-sessions"')
    expect(liveIdx).toBeGreaterThan(-1)
    expect(listIdx).toBeGreaterThan(-1)
    expect(liveIdx).toBeLessThan(listIdx)
  })

  test("list proyek dirender keyed-diff + order beku; klik Live berbagi handler", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    expect(mainTs).toContain("function renderSidebarGroups(")
    expect(mainTs).toContain("sidebarRowEls")
    expect(mainTs).toContain("stabilizeSidebarOrder(groups, sidebarOrderFrozen)")
    expect(mainTs).toContain("elSidebarLive.addEventListener(\"click\", handleSidebarClick)")
    // Pola innerHTML massal pada hot path harus hilang.
    expect(mainTs).not.toContain("elSidebarSessions.innerHTML = groupsHtml")
    // Live = kerja latar: sesi aktif tidak ikut (banner/timer/baris proyek sudah menandai).
    expect(mainTs).toContain("renderLiveSidebarSection(")
    expect(mainTs).not.toContain("includeCurrent: true")
    // Rekonsiliasi: attach dulu (append) lalu urutkan dari belakang — pola lama
    // (insertBefore dengan reference belum terpasang) = NotFoundError = list kosong.
    expect(mainTs).toContain("for (const node of desired) if (node.parentElement !== container) container.appendChild(node)")
    expect(mainTs).not.toContain("if (node.parentElement !== container || node.nextSibling !== next) container.insertBefore(node, next)")
    // Signature list hanya disimpan setelah render sukses (tidak stuck kosong).
    expect(mainTs).toContain("lastSidebarSig = fullSig")
    // Urutan folder persisten: proyek baru di atas + drag menggeser indeks.
    expect(mainTs).toContain("STORAGE_PROJECT_ORDER")
    // Tanpa ikon tambahan: seluruh baris folder adalah pegangan drag.
    expect(mainTs).not.toContain("data-project-grip")
    expect(mainTs).toContain("PROJECT_DRAG_THRESHOLD_PX = 4")
    expect(mainTs).toContain("project-row-press")
    expect(mainTs).toContain("suppressProjectToggleClick")
    expect(mainTs).toContain("const reduced = order.filter((k) => k !== drag.key)")
  })

  test("styles.css punya stile section live (termasuk status tersembunyi nol-tinggi)", () => {
    const css = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"), "utf8")
    expect(css).toContain(".sb-live.hidden")
    expect(css).not.toContain(".sb-project-grip")
    expect(css).toContain("body.project-row-press")
    expect(css).toContain("cursor: grabbing")
    expect(css).toContain(".sb-group-settle")
    expect(css).toContain(".sb-project-drop-line")
    expect(css).toContain("transform 120ms")
    // Dot berdenyut di Live DIHAPUS atas permintaan pengguna.
    expect(css).not.toContain(".sb-live-dot")
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    expect(mainTs).not.toContain("sb-live-dot")
  })

  test("gate daftar sidebar memakai signature baris (satu sumber kebenaran)", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    // Dulu `nextSig`/`archivedSig` ditulis manual dan tertinggal dari
    // `sessionRowSig` → badge persetujuan tidak pernah memicu render ulang.
    const nextStart = mainTs.indexOf("const nextSig =")
    const archStart = mainTs.indexOf("const archivedSig =")
    expect(nextStart).toBeGreaterThan(-1)
    expect(archStart).toBeGreaterThan(nextStart)
    const nextBlock = mainTs.slice(nextStart, archStart)
    const archEnd = mainTs.indexOf("const fullSig =", archStart)
    const archBlock = mainTs.slice(archStart, archEnd)
    expect(nextBlock).toContain("sessionRowSig(")
    expect(archBlock).toContain("sessionRowSig(")
    // Tidak boleh kembali ke daftar field manual yang gampang melenceng.
    expect(nextBlock).not.toContain("pendingSidebarActionSids.has(s.sid) ? 1 : 0}|${rowStatusMarker")
  })

  test("dialog tertunda dijadwalkan me-render ulang saat kedaluwarsa", () => {
    const mainTs = readFileSync(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"), "utf8")
    expect(mainTs).toContain("function scheduleSidebarPendingExpiry(")
    expect(mainTs).toContain("sidebarPendingExpiryTimer = setTimeout(")
    expect(mainTs).toContain("scheduleSidebarPendingExpiry()")
  })
})