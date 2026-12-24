// Entrypoint proses utama Bun Electrobun untuk MiniCode Desktop.
//
// Membuka jendela native (WebView2 di Windows), menghubungkan typed RPC ke
// DaemonManager (`minicode daemon`), dan saat jendela ditutup hanya memutus
// koneksi client agar proses daemon tetap jalan di latar belakang.

import Electrobun, { BrowserView, BrowserWindow, Utils } from "electrobun/bun"
import { Updater } from "electrobun/main"
import { basename, resolve } from "node:path"
import desktopPkg from "../../package.json"
import type { DesktopUpdateStatusDto, MinicodeDesktopRPC } from "../shared/rpc.ts"
import {
  DaemonManager,
  formatWindowTitle,
  isAllowedExternalUrl,
  loadLastReportedUpdateTxId,
  loadRecentDesktopWorkspaces,
  loadDesktopUiPrefs,
  loadWindowFrame,
  resolveDefaultDesktopCwd,
  saveDesktopUiPrefs,
  saveLastDesktopCwd,
  saveLastReportedUpdateTxId,
  saveWindowFrame,
  setDesktopProjectHidden,
} from "./daemon-manager.ts"
import { applyWindowsAppIdentity, applyWindowsWindowIcon } from "./win-icon.ts"
import { DesktopAttention } from "./attention.ts"
import { readPendingDesktopUpdateFailure } from "./win-update-locks.ts"
import { isHttpsReleaseBase, verifyUpdateTrust } from "./update-trust.ts"
import { WorkspaceGrantSelections } from "./workspace-grants.ts"

const RPC_MAX_TIME_MS = 120_000
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1_000
// Guard navigasi native: blokir semua, lalu izinkan hanya view utama. RPC tetap
// aktif (sandbox:false) karena renderer tepercaya butuh typed RPC; aturan ini
// lapisan kedua agar location.href/drop/tautan liar tidak mengganti app surface.
const MAINVIEW_NAVIGATION_RULES = JSON.stringify(["^*", "views://mainview/*"])
const pendingWorkspaceSelections = new WorkspaceGrantSelections()

function loadUnreportedDesktopUpdateFailure(): DesktopUpdateStatusDto["lastFailure"] | undefined {
  const failure = readPendingDesktopUpdateFailure()
  if (!failure) return undefined
  if (loadLastReportedUpdateTxId() === failure.transactionId) return undefined
  saveLastReportedUpdateTxId(failure.transactionId)
  return failure
}

let rpcRef: ReturnType<typeof BrowserView.defineRPC<MinicodeDesktopRPC>> | null = null
let desktopAttention: DesktopAttention | null = null
// Fallback dari package.json agar versi selalu tersedia baik di dev maupun bundle terpasang.
let desktopAppVersion = typeof desktopPkg.version === "string" ? desktopPkg.version.trim() : ""
const pendingUpdateFailure = loadUnreportedDesktopUpdateFailure()
let desktopUpdateStatus: DesktopUpdateStatusDto = {
  state: "checking",
  ...(desktopAppVersion ? { currentVersion: desktopAppVersion } : {}),
  ...(pendingUpdateFailure ? { lastFailure: pendingUpdateFailure } : {}),
}
let updateCheckPromise: Promise<DesktopUpdateStatusDto> | null = null
let updateInstallPromise: Promise<{ ok: boolean; reason?: "unavailable" | "failed" }> | null = null

function publishDesktopUpdateStatus(next: DesktopUpdateStatusDto): DesktopUpdateStatusDto {
  const currentVersion = next.currentVersion?.trim() || desktopAppVersion
  const normalized: DesktopUpdateStatusDto = {
    ...next,
    ...(currentVersion ? { currentVersion } : {}),
    ...(pendingUpdateFailure ? { lastFailure: pendingUpdateFailure } : {}),
  }
  desktopUpdateStatus = normalized
  rpcRef?.send.updateStatus(normalized)
  return normalized
}

async function refreshInstalledDesktopVersion(): Promise<void> {
  try {
    const version = (await Updater.localInfo.version()).trim()
    if (version && version !== desktopAppVersion) {
      desktopAppVersion = version
      publishDesktopUpdateStatus({ ...desktopUpdateStatus, currentVersion: version })
    }
  } catch {
    // Abaikan di mode dev tanpa metadata version.json; fallback package.json tetap dipakai.
  }
}

function assertUpdateChannelTrust(): void {
  const override = process.env.MINICODE_RELEASE_BASE_URL
  if (override && !isHttpsReleaseBase(override)) {
    throw new Error("MINICODE_RELEASE_BASE_URL must be https")
  }
}

async function checkForDesktopUpdate(): Promise<DesktopUpdateStatusDto> {
  if (updateInstallPromise) return desktopUpdateStatus
  if (desktopUpdateStatus.state === "updating") return desktopUpdateStatus
  if (updateCheckPromise) return updateCheckPromise

  updateCheckPromise = (async () => {
    publishDesktopUpdateStatus({ ...desktopUpdateStatus, state: "checking" })
    const checkedAt = Date.now()
    try {
      assertUpdateChannelTrust()
      const update = await Updater.checkForUpdate()
      if (update.error) throw new Error(update.error)
      if (update.updateAvailable) {
        const trust = verifyUpdateTrust(update)
        if (!trust.ok) {
          // Penolakan pin adalah peristiwa keamanan: jangan disamakan dengan
          // "tidak ada pembaruan" (audit 2026-12-14 V1/K-1).
          return publishDesktopUpdateStatus({
            state: "error",
            trustRejected: true,
            lastCheckedAt: checkedAt,
            lastCheckError: trust.reason ?? "update trust check failed",
            ...(update.version ? { version: update.version } : {}),
          })
        }
        return publishDesktopUpdateStatus({
          state: "available",
          version: update.version,
          lastCheckedAt: checkedAt,
        })
      }
      return publishDesktopUpdateStatus({ state: "none", lastCheckedAt: checkedAt })
    } catch (error) {
      // Update opsional: kegagalan tidak menghambat startup, TAPI tidak boleh
      // menyamar sebagai "sudah terbaru" (V1) — simpan alasan + waktunya.
      console.warn("[MiniCode Desktop] Update check failed:", error)
      return publishDesktopUpdateStatus({
        state: "error",
        lastCheckedAt: checkedAt,
        lastCheckError: (error as Error)?.message ?? String(error),
      })
    } finally {
      updateCheckPromise = null
    }
  })()
  return updateCheckPromise
}

async function installDesktopUpdate(): Promise<{ ok: boolean; reason?: "unavailable" | "failed" }> {
  if (updateInstallPromise) return updateInstallPromise

  updateInstallPromise = (async () => {
    if (updateCheckPromise) await updateCheckPromise
    const previousVersion = desktopUpdateStatus.version
    publishDesktopUpdateStatus({
      state: "updating",
      phase: "checking",
      ...(previousVersion ? { version: previousVersion } : {}),
    })
    try {
      assertUpdateChannelTrust()
      const update = await Updater.checkForUpdate()
      if (update.error) throw new Error(update.error)
      if (!update.updateAvailable) {
        publishDesktopUpdateStatus({ state: "none" })
        return { ok: false, reason: "unavailable" }
      }
      const trust = verifyUpdateTrust(update)
      if (!trust.ok) throw new Error(trust.reason ?? "update trust check failed")

      publishDesktopUpdateStatus({ state: "updating", phase: "downloading", version: update.version })
      await Updater.downloadUpdate()
      const prepared = Updater.updateInfo()
      if (prepared.error) throw new Error(prepared.error)
      if (!prepared.updateReady) throw new Error("Update package was not prepared")

      publishDesktopUpdateStatus({ state: "updating", phase: "installing", version: update.version })
      // Hentikan daemon latar yang berjalan dari folder instalasi `app/` agar swap tidak terkena AccessDenied di Windows.
      await daemon.prepareForAppUpdate()
      await Updater.applyUpdate()
      return { ok: true }
    } catch (error) {
      daemon.cancelAppUpdatePreparation()
      // applyUpdate() bisa gagal setelah daemon dimatikan; hidupkan lagi workspace
      // aktif agar UI tidak tertinggal tanpa koneksi sampai restart manual.
      await daemon.recoverAfterAppUpdateFailure()
      console.error("[MiniCode Desktop] Update installation failed:", error)
      let latest: ReturnType<typeof Updater.updateInfo> | null = null
      try {
        latest = Updater.updateInfo()
      } catch {}
      const reason = (error as Error)?.message ?? String(error)
      // verifyUpdateTrust selalu memakai awalan "update hash ..." untuk penolakan pin.
      const trustRejected = reason.toLowerCase().startsWith("update hash")
      if (latest?.updateAvailable) {
        publishDesktopUpdateStatus({
          state: "available",
          version: latest.version || previousVersion,
          lastCheckError: reason,
          ...(trustRejected ? { trustRejected } : {}),
        })
      } else if (previousVersion) {
        // Pertahankan tombol agar pengguna dapat mencoba lagi, tetapi bawa
        // alasannya supaya UI tidak menyuruh "coba lagi" tanpa sebab (V6).
        publishDesktopUpdateStatus({
          state: "available",
          version: previousVersion,
          lastCheckError: reason,
          ...(trustRejected ? { trustRejected } : {}),
        })
      } else {
        publishDesktopUpdateStatus({ state: "error", lastCheckError: reason })
      }
      return { ok: false, reason: "failed" }
    } finally {
      updateInstallPromise = null
    }
  })()
  return updateInstallPromise
}

// Throttle progres unduh: updater bisa memancarkan ratusan event `download-progress`.
// Kirim paling sering tiap 100 ms atau saat bergerak >= 1%, supaya bridge tidak banjir
// dan bar tidak bergetar (lihat plan motion update A2).
const PROGRESS_MIN_INTERVAL_MS = 100
const PROGRESS_MIN_DELTA = 0.01
let lastProgressPublishedAt = 0
let lastProgressPublishedValue = -1

function updateProgressFromEntry(entry: {
  details?: { progress?: number; bytesDownloaded?: number; totalBytes?: number }
}): number | undefined {
  const details = entry.details
  if (!details) return undefined
  const total = typeof details.totalBytes === "number" && details.totalBytes > 0 ? details.totalBytes : undefined
  const done = typeof details.bytesDownloaded === "number" ? details.bytesDownloaded : undefined
  const raw =
    typeof details.progress === "number"
      ? details.progress
      : total !== undefined && done !== undefined
        ? done / total
        : undefined
  if (raw === undefined || !Number.isFinite(raw)) return undefined
  const clamped = Math.min(1, Math.max(0, raw))
  const now = Date.now()
  const moved = lastProgressPublishedValue < 0 || clamped - lastProgressPublishedValue >= PROGRESS_MIN_DELTA
  const due = now - lastProgressPublishedAt >= PROGRESS_MIN_INTERVAL_MS
  if (!due && !moved && clamped < 1) return undefined
  lastProgressPublishedAt = now
  lastProgressPublishedValue = clamped
  return clamped
}

Updater.onStatusChange((entry) => {
  if (desktopUpdateStatus.state !== "updating") return
  const installingStatuses = [
    "applying",
    "extracting",
    "replacing-app",
    "launching-new-version",
    "complete",
  ]
  const downloadingStatuses = [
    "downloading",
    "download-starting",
    "checking-local-tar",
    "local-tar-found",
    "local-tar-missing",
    "fetching-patch",
    "patch-found",
    "patch-not-found",
    "downloading-patch",
    "applying-patch",
    "patch-applied",
    "patch-failed",
    "extracting-version",
    "patch-chain-complete",
    "downloading-full-bundle",
    "download-progress",
    "decompressing",
    "download-complete",
  ]
  if (installingStatuses.includes(entry.status)) {
    if (desktopUpdateStatus.phase !== "installing") {
      const next: DesktopUpdateStatusDto = { ...desktopUpdateStatus, phase: "installing" }
      // Fase pasang buram (updater tidak melaporkan progres apply): buang angka lama
      // supaya bar tidak menampilkan persen unduhan yang sudah selesai.
      delete next.progress
      publishDesktopUpdateStatus(next)
    }
  } else if (downloadingStatuses.includes(entry.status)) {
    const progress = entry.status === "download-progress" ? updateProgressFromEntry(entry) : undefined
    const done = entry.details?.bytesDownloaded
    const total = entry.details?.totalBytes
    if (desktopUpdateStatus.phase !== "downloading" || progress !== undefined) {
      publishDesktopUpdateStatus({
        ...desktopUpdateStatus,
        phase: "downloading",
        ...(progress !== undefined ? { progress } : {}),
        ...(typeof done === "number" ? { bytesDownloaded: done } : {}),
        ...(typeof total === "number" ? { totalBytes: total } : {}),
      })
    }
  }
})

const daemon = new DaemonManager(
  {
    daemonStatus: (info) => rpcRef?.send.daemonStatus(info),
    streamReset: (p) => rpcRef?.send.streamReset(p),
    domainEvent: (p) => rpcRef?.send.domainEvent(p),
    replayBatch: (p) => rpcRef?.send.replayBatch(p),
    streamPhase: (p) => rpcRef?.send.streamPhase(p),
    liveDelta: (p) => rpcRef?.send.liveDelta(p),
    approvalRequested: (a) => rpcRef?.send.approvalRequested(a),
    approvalSettled: (p) => rpcRef?.send.approvalSettled(p),
    askRequested: (a) => rpcRef?.send.askRequested(a),
    askSettled: (p) => rpcRef?.send.askSettled(p),
    stateChanged: (p) => rpcRef?.send.stateChanged(p),
  },
  resolveDefaultDesktopCwd(),
)

const rpc: ReturnType<typeof BrowserView.defineRPC<MinicodeDesktopRPC>> =
  BrowserView.defineRPC<MinicodeDesktopRPC>({
  maxRequestTime: RPC_MAX_TIME_MS,
  handlers: {
    requests: {
      getUpdateStatus: async () => desktopUpdateStatus,
      // Cek manual: timer hanya berjalan tiap 6 jam (K-1). Tanpa ini tombol
      // "Periksa sekarang" di Pengaturan hanya membaca status basi.
      checkUpdate: async () => checkForDesktopUpdate(),
      installUpdate: async () => installDesktopUpdate(),
      bootstrap: async (params) => {
        // Renderer tidak boleh menentukan cwd sembarang: hanya workspace yang
        // pernah dipilih lewat dialog native / terdaftar di state host.
        const requested = typeof params?.cwd === "string" ? resolve(params.cwd) : ""
        const known =
          !!requested &&
          loadRecentDesktopWorkspaces().some(
            (w) => resolve(w.cwd).toLowerCase() === requested.toLowerCase(),
          )
        const state = await daemon.openWorkspaceAndSession({
          cwd: known ? requested : resolveDefaultDesktopCwd(),
        })
        try {
          mainWindow.setTitle(formatWindowTitle(state.live.cwd))
        } catch {}
        return desktopAppVersion ? { ...state, appVersion: desktopAppVersion } : state
      },
      pickAdditionalWorkspaceFolder: async (params) => {
        const chosen = await Utils.openFileDialog({
          startingFolder: daemon.cwd,
          canChooseFiles: false,
          canChooseDirectory: true,
          allowsMultipleSelection: false,
        })
        const path = chosen[0]
        if (!path) return { cancelled: true }
        const selection = pendingWorkspaceSelections.issue(params.sid, path)
        return { cancelled: false, path, selectionId: selection.selectionId }
      },
      grantAdditionalWorkspaceFolder: async (params) => {
        const selection = pendingWorkspaceSelections.consume(params.sid, params.selectionId)
        if (!selection) {
          return { ok: false, error: "Pemilihan folder tidak berlaku atau sudah kedaluwarsa." }
        }
        const id = basename(selection.path).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64) || "workspace"
        return daemon.setWorkspaceRoots({ sid: params.sid, roots: [{ id, path: selection.path }] })
      },
      pickWorkspaceFolder: async () => {
        const chosen = await Utils.openFileDialog({
          startingFolder: daemon.cwd,
          canChooseFiles: false,
          canChooseDirectory: true,
          allowsMultipleSelection: false,
        })
        const nextCwd = chosen[0]
        if (!nextCwd) return { cancelled: true }
        saveLastDesktopCwd(nextCwd)
        const state = await daemon.openWorkspaceAndSession({ cwd: nextCwd })
        try {
          mainWindow.setTitle(formatWindowTitle(state.live.cwd))
        } catch {}
        return { cancelled: false, state }
      },
      pickFiles: async (params) => {
        const chosen = await Utils.openFileDialog({
          startingFolder: daemon.cwd,
          canChooseFiles: true,
          canChooseDirectory: true,
          allowsMultipleSelection: true,
        })
        return await daemon.pickAttachmentFiles(params.sid, chosen, { mode: "linked" })
      },
      pickAttachmentFolder: async (params) => {
        const chosen = await Utils.openFileDialog({
          startingFolder: daemon.cwd,
          canChooseFiles: false,
          canChooseDirectory: true,
          allowsMultipleSelection: false,
        })
        return await daemon.pickAttachmentFiles(params.sid, chosen, { mode: "linked" })
      },
      stageClipboardImage: async (params) => daemon.stageClipboardAttachment(params),
      stageDroppedFiles: async (params) => daemon.stageDroppedFiles(params),
      stageDroppedFolder: async (params) => daemon.stageDroppedFolder(params),
      beginDroppedFolder: async (params) => daemon.beginDroppedFolder(params),
      appendDroppedFolderChunk: async (params) => daemon.appendDroppedFolderChunk(params),
      finishDroppedFolder: async (params) => daemon.finishDroppedFolder(params),
      cancelDroppedFolder: async (params) => daemon.cancelDroppedFolder(params),
      discardAttachment: async (params) => daemon.discardAttachmentSelection(params.sid, params.selectionId),
      openWorkspace: async (params) => {
        const requested = resolve(params.cwd)
        const known = loadRecentDesktopWorkspaces().some(
          (w) => resolve(w.cwd).toLowerCase() === requested.toLowerCase(),
        )
        if (!known) {
          throw new Error("workspace tidak dikenal — pilih lewat dialog native")
        }
        const state = await daemon.openWorkspaceAndSession({
          cwd: requested,
          ...(params.resumeId ? { resumeId: params.resumeId } : {}),
          ...(params.createNew ? { createNew: params.createNew } : {}),
        })
        if (!state.superseded) {
          try {
            mainWindow.setTitle(formatWindowTitle(state.live.cwd))
          } catch {}
        }
        return state
      },
      openSession: async (params) => {
        const state = await daemon.openWorkspaceAndSession({
          cwd: daemon.cwd,
          ...(params.sid ? { sid: params.sid } : {}),
          ...(params.resumeId ? { resumeId: params.resumeId } : {}),
          ...(params.createNew ? { createNew: params.createNew } : {}),
        })
        if (!state.superseded) {
          try {
            mainWindow.setTitle(formatWindowTitle(state.live.cwd))
          } catch {}
        }
        return state
      },
      listSessions: async () => daemon.listSessions(),
      loadEarlierHistory: async (params) => daemon.loadEarlierHistory(params),
      setProjectHidden: async (params) => setDesktopProjectHidden(params.cwd, params.hidden),
      manageSession: async (params) => daemon.manageSession(params),
      submitPrompt: async (params) => daemon.submitPrompt(params),
      steerTurn: async (params) => daemon.steerTurn(params),
      interruptRun: async (params) => daemon.interruptRun(params),
      terminateExternalCli: async (params) => daemon.terminateExternalCli(params),
      setMode: async (params) => daemon.setMode(params),
      setModel: async (params) => daemon.setModel(params),
      decideApproval: async (params) => daemon.decideApproval(params),
      answerAsk: async (params) => daemon.answerAsk(params),
      getPendingRuntime: async (params) => daemon.getPendingRuntime(params),
      rewindTurn: async (params) => daemon.rewindTurn(params),
      getWorkspaceMeta: async (params) => daemon.getWorkspaceMeta(Boolean(params?.refresh)),
      saveConfig: async (params) => daemon.saveConfig(params),
      daemonAction: async (params) => daemon.daemonAction(params.action),
      openExternalUrl: async (params) => {
        if (!isAllowedExternalUrl(params.url)) return { ok: false }
        return { ok: Utils.openExternal(params.url) }
      },
      windowAction: async (params): Promise<{ maximized: boolean }> => {
        try {
          if (params.action === "minimize") {
            mainWindow.minimize()
          } else if (params.action === "toggleMaximize") {
            if (mainWindow.isMaximized()) mainWindow.unmaximize()
            else mainWindow.maximize()
          } else if (params.action === "close") {
            mainWindow.close()
          }
          const maximized = mainWindow.isMaximized()
          lastSentMaximized = maximized
          return { maximized }
        } catch {
          return { maximized: false }
        }
      },
      saveUiPrefs: async (params) => {
        saveDesktopUiPrefs(params)
        desktopAttention?.setPrefs(params)
        return { ok: true }
      },
      attentionUpdate: async (params) => {
        desktopAttention?.update(params)
        return { ok: true }
      },
    },
    messages: {},
  },
})

rpcRef = rpc

const initialFrame = loadWindowFrame()
await applyWindowsAppIdentity()

const mainWindow = new BrowserWindow({
  title: formatWindowTitle(daemon.cwd),
  url: "views://mainview/index.html",
  frame: {
    width: initialFrame.width,
    height: initialFrame.height,
    ...(initialFrame.x !== undefined && initialFrame.y !== undefined
      ? { x: initialFrame.x, y: initialFrame.y }
      : {}),
  },
  // hiddenInset menghilangkan bar + ikon Windows bawaan sekaligus menjaga handle resize tepi jendela tetap aktif.
  titleBarStyle: "hiddenInset",
  renderer: "native",
  sandbox: false,
  navigationRules: MAINVIEW_NAVIGATION_RULES,
  rpc,
})

// Terapkan ulang setelah view dibuat: sebagian versi Electrobun tidak meneruskan
// opsi constructor ke native, sedangkan method ini langsung memanggil core.
try {
  mainWindow.webview.setNavigationRules(["^*", "views://mainview/*"])
} catch {}

// Aturan native sudah menolak navigasi keluar; handler ini hanya memberi sinyal
// diagnostik saat ada upaya (mis. location.href dari konten yang dirender).
mainWindow.webview.on("will-navigate", (event) => {
  const detail = (event as { data?: { detail?: unknown } }).data?.detail
  if (typeof detail === "string" && !detail.startsWith("views://mainview/")) {
    console.warn("[MiniCode Desktop] Navigasi diblokir:", detail)
  }
})

const refreshWindowIcon = () => {
  void applyWindowsWindowIcon({ windowPtr: mainWindow.ptr })
}
refreshWindowIcon()
setTimeout(refreshWindowIcon, 250)
setTimeout(refreshWindowIcon, 1_000)

// Notifikasi minimalis: judul jendela, tray saat unfokus, dan toast singkat.
// Preferensi notifikasi ikut tersimpan di desktop-state.json.
desktopAttention = new DesktopAttention({
  window: mainWindow,
  baseTitle: formatWindowTitle(daemon.cwd),
  prefs: loadDesktopUiPrefs(),
  onOpenSession: (sid) => {
    rpcRef?.send.attentionOpen({ sid })
  },
  onPrefsChange: (patch) => {
    saveDesktopUiPrefs(patch)
    rpcRef?.send.uiPrefsChanged(patch)
  },
})

if (initialFrame.maximized) {
  try {
    mainWindow.maximize()
  } catch {}
}

let frameSaveTimer: ReturnType<typeof setTimeout> | null = null
let lastSentMaximized: boolean | null = null
const persistCurrentFrame = () => {
  if (frameSaveTimer) {
    clearTimeout(frameSaveTimer)
    frameSaveTimer = null
  }
  try {
    const f = mainWindow.getFrame()
    const maximized = mainWindow.isMaximized()
    saveWindowFrame({
      x: f.x,
      y: f.y,
      width: f.width,
      height: f.height,
      ...(maximized ? { maximized: true } : {}),
    })
  } catch {}
}

const scheduleFrameSave = () => {
  if (frameSaveTimer) clearTimeout(frameSaveTimer)
  frameSaveTimer = setTimeout(persistCurrentFrame, 250)
  try {
    const maximized = mainWindow.isMaximized()
    // Kirim IPC hanya saat status maximized berubah agar drag/resize halus tanpa banjir RPC.
    if (maximized !== lastSentMaximized) {
      lastSentMaximized = maximized
      rpcRef?.send.windowState({ maximized })
    }
  } catch {}
}

mainWindow.on("resize", scheduleFrameSave)
mainWindow.on("move", scheduleFrameSave)

// Penting: saat window/app ditutup, cukup putus koneksi RPC client saja —
// biarkan `minicode daemon` tetap hidup menyelesaikan kerja di latar belakang.
mainWindow.on("close", () => {
  persistCurrentFrame()
  daemon.disconnect()
})

Electrobun.events.on("before-quit", () => {
  persistCurrentFrame()
  daemon.disconnect()
})

void refreshInstalledDesktopVersion()
void checkForDesktopUpdate()
setInterval(() => void checkForDesktopUpdate(), UPDATE_CHECK_INTERVAL_MS)
