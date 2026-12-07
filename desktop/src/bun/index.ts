// Entrypoint proses utama Bun Electrobun untuk MiniCode Desktop.
//
// Membuka jendela native (WebView2 di Windows), menghubungkan typed RPC ke
// DaemonManager (`minicode daemon`), dan saat jendela ditutup hanya memutus
// koneksi client agar proses daemon tetap jalan di latar belakang.

import Electrobun, { BrowserView, BrowserWindow, Utils } from "electrobun/bun"
import { basename } from "node:path"
import type { MinicodeDesktopRPC } from "../shared/rpc.ts"
import {
  DaemonManager,
  formatWindowTitle,
  isAllowedExternalUrl,
  loadWindowFrame,
  removeRecentDesktopCwd,
  resolveDefaultDesktopCwd,
  saveLastDesktopCwd,
  saveWindowFrame,
} from "./daemon-manager.ts"
import { WorkspaceGrantSelections } from "./workspace-grants.ts"

const RPC_MAX_TIME_MS = 120_000
const pendingWorkspaceSelections = new WorkspaceGrantSelections()

let rpcRef: ReturnType<typeof BrowserView.defineRPC<MinicodeDesktopRPC>> | null = null

const daemon = new DaemonManager(
  {
    daemonStatus: (info) => rpcRef?.send.daemonStatus(info),
    streamReset: (p) => rpcRef?.send.streamReset(p),
    domainEvent: (p) => rpcRef?.send.domainEvent(p),
    streamPhase: (p) => rpcRef?.send.streamPhase(p),
    liveDelta: (p) => rpcRef?.send.liveDelta(p),
    approvalRequested: (a) => rpcRef?.send.approvalRequested(a),
    approvalSettled: (p) => rpcRef?.send.approvalSettled(p),
    askRequested: (a) => rpcRef?.send.askRequested(a),
    askSettled: (p) => rpcRef?.send.askSettled(p),
  },
  resolveDefaultDesktopCwd(),
)

const rpc: ReturnType<typeof BrowserView.defineRPC<MinicodeDesktopRPC>> =
  BrowserView.defineRPC<MinicodeDesktopRPC>({
  maxRequestTime: RPC_MAX_TIME_MS,
  handlers: {
    requests: {
      bootstrap: async (params) => {
        const state = await daemon.openWorkspaceAndSession({ cwd: params?.cwd ?? daemon.cwd })
        try {
          mainWindow.setTitle(formatWindowTitle(state.live.cwd))
        } catch {}
        return state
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
          canChooseDirectory: false,
          allowsMultipleSelection: true,
        })
        return daemon.pickAttachmentFiles(params.sid, chosen)
      },
      stageClipboardImage: async (params) => daemon.stageClipboardAttachment(params),
      stageDroppedFiles: async (params) => daemon.stageDroppedFiles(params),
      discardAttachment: async (params) => daemon.discardAttachmentSelection(params.sid, params.selectionId),
      openWorkspace: async (params) => {
        const state = await daemon.openWorkspaceAndSession({
          cwd: params.cwd,
          ...(params.resumeId ? { resumeId: params.resumeId } : {}),
          ...(params.createNew ? { createNew: params.createNew } : {}),
        })
        try {
          mainWindow.setTitle(formatWindowTitle(state.live.cwd))
        } catch {}
        return state
      },
      openSession: async (params) => {
        return daemon.openWorkspaceAndSession({
          cwd: daemon.cwd,
          ...(params.sid ? { sid: params.sid } : {}),
          ...(params.resumeId ? { resumeId: params.resumeId } : {}),
          ...(params.createNew ? { createNew: params.createNew } : {}),
        })
      },
      listSessions: async () => daemon.listSessions(),
      removeRecentWorkspace: async (params) => ({
        recentWorkspaces: removeRecentDesktopCwd(params.cwd),
      }),
      manageSession: async (params) => daemon.manageSession(params),
      submitPrompt: async (params) => daemon.submitPrompt(params),
      steerTurn: async (params) => daemon.steerTurn(params),
      interruptRun: async (params) => daemon.interruptRun(params),
      setMode: async (params) => daemon.setMode(params),
      setModel: async (params) => daemon.setModel(params),
      decideApproval: async (params) => daemon.decideApproval(params),
      answerAsk: async (params) => daemon.answerAsk(params),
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
    },
    messages: {},
  },
})

rpcRef = rpc

const initialFrame = loadWindowFrame()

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
  rpc,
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
