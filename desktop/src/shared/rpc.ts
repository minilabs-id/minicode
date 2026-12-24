// Kontrak RPC bertipe antara proses Bun Main dan Webview Electrobun.
// Menjaga batas keamanan: Webview tidak mengakses filesystem, shell, maupun
// token bootstrap daemon secara langsung.

import type { RPCSchema } from "electrobun/bun"
import type { DesktopAttachmentSelectionDto } from "./attachments.ts"
import type { AttentionPayload } from "./attention.ts"
export type { DesktopAttachmentSelectionDto } from "./attachments.ts"

export type DesktopWorkMode = "DISCUSS" | "BUILD"
export type DesktopPermissionMode = "auto" | "ask"
export type DesktopLang = "id" | "en"

export interface DesktopUpdateStatusDto {
  state: "checking" | "available" | "updating" | "none" | "error"
  currentVersion?: string
  version?: string
  phase?: "checking" | "downloading" | "installing"
  /** Progres unduh 0..1 bila updater melaporkannya (bar determinate, bukan animasi). */
  progress?: number
  /** Byte terunduh & total, untuk label "42% · 12,4/38 MB". */
  bytesDownloaded?: number
  totalBytes?: number
  /** Epoch ms pemeriksaan terakhir (sukses maupun gagal). */
  lastCheckedAt?: number
  /** Alasan kegagalan cek/pemasangan; ditampilkan di Pengaturan. */
  lastCheckError?: string
  /** true = paket ditolak pin SHA-256 (peristiwa keamanan, bukan "tidak ada update"). */
  trustRejected?: boolean
  lastFailure?: {
    transactionId: string
    version?: string
    phase?: string
    message?: string
  }
}

export interface DesktopApprovalDto {
  approvalId: string
  sid: string
  state: string
  tool: string
  summary: string
  createdAt: number
  expiresAt: number | null
  decidedAt: number | null
  canAlways?: boolean
}

export interface DesktopAskDto {
  askId: string
  sid: string
  question: string
  options?: string[]
  createdAt: number
  expiresAt: number
}

export interface DesktopLiveSummary {
  sid: string
  title?: string
  cwd: string
  workMode: DesktopWorkMode
  permissionMode: string
  workspaceRoots?: Array<{ id: string; path: string }>
  model: string
  contextTokens: number
  contextWindow: number
  usage: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cost?: number | null
    cacheReadTokens?: number
    cacheWriteTokens?: number
  }
  runState: {
    runId: string | null
    status: "RUNNING" | "COMPLETED" | "FAILED" | "INTERRUPTED" | null
    startedAt?: number
  }
  toolsCount: number
  openApprovals: DesktopApprovalDto[]
  openAsks: DesktopAskDto[]
  startupNotices: string[]
}

export interface DesktopDaemonInfo {
  alive: boolean
  cwd: string
  port: number | null
  incarnation: string | null
  pid: number | null
  connected: boolean
  reason?: string
  /** Percobaan reconnect otomatis daemon sudah menyerah; user perlu aksi manual. */
  reconnectExhausted?: boolean
}

export interface DesktopTurnRecord {
  ordinal: number
  turnId: number
  prompt: string
  ts: number
  eventSeq: number
  checkpointId?: string | null
  status?: string
}

/** Metadata window histori yang dikirim daemon saat `session.history` dipaginasi. */
export interface DesktopHistoryWindowDto {
  fromSeq: number
  fromEventSeq: number
  fromOrdinal: number | null
  hasMore: boolean
  nextBeforeOrdinal: number | null
  turnLimit: number
  totalTurns: number
}

export interface DesktopHistoryPageDto {
  ok: boolean
  messages: unknown[]
  turns: DesktopTurnRecord[]
  historyWindow?: DesktopHistoryWindowDto
  error?: string
}

export interface DesktopSessionOwnerDto {
  source: "daemon" | "cli"
  pid: number
  alive: boolean
  running: boolean
  runId?: string | null
  staleDeadLease?: boolean
}

export interface DesktopReadOnlyWatchDto {
  mode: "cli-active" | "daemon-busy"
  pid?: number
  running?: boolean
  busySid?: string
}

export interface DesktopSessionListDto {
  hosted: Array<{
    sid: string
    hosted: boolean
    cwd?: string
    runId: string | null
    runStatus: string | null
    workMode?: string
    recoveryStatus?: string | null
    /** Job bash latar yang belum selesai (sinyal daemon untuk indikator kerja). */
    backgroundJobs?: number
    /** Scheduler produksi sesi aktif (sinyal daemon untuk indikator kerja). */
    schedulerActive?: boolean
  }>
  stored: Array<{
    sid: string
    createdAt: number
    updatedAt: number
    cwd: string
    title?: string
    preview?: string
    pinned?: boolean
    archived?: boolean
    turnCount?: number
    /** Ada pesan/turn durable; sesi tanpa isi tidak ditampilkan di sidebar. */
    hasContent?: boolean
    activeOwner?: DesktopSessionOwnerDto
  }>
}
export interface DesktopWorkspaceMetaDto {
  cwd: string
  lang: DesktopLang
  providers: Array<{
    id: string
    baseUrl: string
    models: string[]
    modelDetails?: Record<string, {
      contextWindowTokens?: number
      contextWindowSource?: string
      reasoningOptions: Array<"default" | "low" | "medium" | "high">
      reasoningEffort: "default" | "low" | "medium" | "high"
      providerReasoningEffort?: "low" | "medium" | "high"
    }>
    hasApiKey: boolean
  }>
  mcpServers: Array<{ id: string; command: string }>
  /** Status koneksi terakhir per server di proses daemon (aditif; absen di peek lokal). */
  mcpStatus?: Array<{
    id: string
    state: "connected" | "failed"
    tools: number
    kind?: string
    reused?: boolean
    extra?: string
    error?: string
    at: number
  }>
  lspServers: Array<{ ext: string; command: string }>
  skills: Array<{ name: string; description: string }>
  files: string[]
  tasks: Array<{
    taskId: string
    title: string
    status: string
    blockedReason?: string
  }>
  turns?: DesktopTurnRecord[]
  live: DesktopLiveSummary | null
  /** true = skills/tasks/live belum tersedia karena kernel belum mount. */
  metaPartial?: boolean
}

export interface DesktopUiPrefsDto {
  sidebarWidth?: number
  sidebarOpen?: boolean
  /** Notifikasi OS saat ada dialog tertunda (default aktif saat unfokus). */
  notificationsEnabled?: boolean
  /** Epoch ms; notifikasi dijeda sampai waktu ini (menu tray). */
  notificationsPausedUntil?: number
}

export interface DesktopRecentWorkspaceDto {
  cwd: string
  name: string
  parentPath: string
}

export interface DesktopSessionStateDto {
  daemon: DesktopDaemonInfo
  live: DesktopLiveSummary
  messages: unknown[]
  turns: DesktopTurnRecord[]
  usageSummary: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cost: number | null
    cacheReadTokens?: number
    cacheWriteTokens?: number
    turnCount?: number
  }
  lang: DesktopLang
  /** Opsional: dibundel dari pembukaan sesi agar UI hemat round-trip awal/pindah sesi. */
  sessions?: DesktopSessionListDto
  meta?: DesktopWorkspaceMetaDto
  recentWorkspaces?: DesktopRecentWorkspaceDto[]
  /** Path proyek yang disembunyikan dari sidebar; sesi & berkas tetap utuh. */
  hiddenProjects?: string[]
  /** Versi aplikasi Desktop terpasang untuk ditampilkan di Settings → Umum. */
  appVersion?: string
  /** True bila daemon sehat tetapi belum ada provider AI terkonfigurasi. */
  noProvider?: boolean
  /** True bila permintaan pindah sesi/proyek disalip permintaan lebih baru (latest-wins). */
  superseded?: boolean
  /**
   * "peek" = state dibaca lokal tanpa daemon/kernel (daemon belum tentu hidup).
   * Default "live" agar klien lama tetap menghidrasi seperti biasa.
   */
  phase?: "peek" | "live"
  /** True bila meta tidak memuat state kernel (skills/tasks/live). */
  metaPartial?: boolean
  /** True bila sesi ini draft lokal yang belum punya baris DB. */
  draft?: boolean
  /** Mode pantau baca-saja bila sesi sedang dipegang CLI hidup atau daemon proyek sibuk menjalankan sesi lain. */
  readOnlyWatch?: DesktopReadOnlyWatchDto
  /** Riwayat prompt bersama (`~/.minicode/history`) agar sinkron dengan CLI. */
  promptHistory?: string[]
  /** Preferensi tata letak UI Desktop yang tersimpan persisten di `~/.minicode/desktop-state.json`. */
  uiPrefs?: DesktopUiPrefsDto
  /** Metadata window histori paginasi (additive; absen = histori penuh/legacy). */
  historyWindow?: DesktopHistoryWindowDto
}

export type MinicodeDesktopRPC = {
  bun: RPCSchema<{
    requests: {
      getUpdateStatus: {
        params: undefined
        response: DesktopUpdateStatusDto
      }
      installUpdate: {
        params: undefined
        response: { ok: boolean; reason?: "unavailable" | "failed" }
      }
      /** Paksa cek pembaruan sekarang (timer hanya tiap 6 jam). */
      checkUpdate: {
        params: undefined
        response: DesktopUpdateStatusDto
      }
      bootstrap: {
        params: { cwd?: string } | undefined
        response: DesktopSessionStateDto
      }
      pickWorkspaceFolder: {
        params: undefined
        response: { cancelled: boolean; state?: DesktopSessionStateDto }
      }
      pickAdditionalWorkspaceFolder: {
        params: { sid: string }
        response: { cancelled: boolean; path?: string; selectionId?: string }
      }
      pickFiles: {
        params: { sid: string }
        response: { selections: DesktopAttachmentSelectionDto[]; error?: string }
      }
      pickAttachmentFolder: {
        params: { sid: string }
        response: { selections: DesktopAttachmentSelectionDto[]; error?: string }
      }
      stageClipboardImage: {
        params: { sid: string; mimeType: string; base64: string; name?: string }
        response: { ok: boolean; selection?: DesktopAttachmentSelectionDto; error?: string }
      }
      stageDroppedFiles: {
        params: { sid: string; files: Array<{ name: string; sizeBytes: number; base64: string }> }
        response: { selections: DesktopAttachmentSelectionDto[]; error?: string }
      }
      stageDroppedFolder: {
        params: {
          sid: string
          name: string
          files: Array<{ relativePath: string; sizeBytes: number; base64: string }>
        }
        response: { selections: DesktopAttachmentSelectionDto[]; error?: string }
      }
      beginDroppedFolder: {
        params: { sid: string; name: string; fileCount: number; totalBytes: number }
        response: { uploadId?: string; error?: string }
      }
      appendDroppedFolderChunk: {
        params: {
          sid: string
          uploadId: string
          relativePath: string
          offset: number
          base64: string
        }
        response: { ok: boolean; error?: string }
      }
      finishDroppedFolder: {
        params: { sid: string; uploadId: string }
        response: { selections: DesktopAttachmentSelectionDto[]; error?: string }
      }
      cancelDroppedFolder: {
        params: { sid: string; uploadId: string }
        response: { ok: boolean }
      }
      discardAttachment: {
        params: { sid: string; selectionId: string }
        response: { ok: boolean }
      }
      openWorkspace: {
        params: { cwd: string; resumeId?: string; createNew?: boolean }
        response: DesktopSessionStateDto
      }
      openSession: {
        params: { sid?: string; resumeId?: string; createNew?: boolean }
        response: DesktopSessionStateDto
      }
      manageSession: {
        params: {
          sid: string
          cwd?: string
          action: "pin" | "unpin" | "archive" | "unarchive" | "delete" | "rename"
          /** Wajib untuk `rename`: nama sesi baru (dinormalisasi di host). */
          title?: string
        }
        response: {
          ok: boolean
          error?: string
          sessions?: DesktopSessionListDto
          replacement?: DesktopSessionStateDto
        }
      }
      listSessions: {
        params: undefined
        response: DesktopSessionListDto
      }
      /** Muat halaman histori lebih lama untuk sesi aktif (paginasi window). */
      loadEarlierHistory: {
        params: { sid: string; beforeOrdinal: number; turnLimit?: number }
        response: DesktopHistoryPageDto
      }
      setProjectHidden: {
        params: { cwd: string; hidden: boolean }
        response: { recentWorkspaces: DesktopRecentWorkspaceDto[]; hiddenProjects: string[] }
      }
      submitPrompt: {
        params: {
          sid: string
          prompt: string
          attachmentSelectionIds?: string[]
          /** Kunci idempotency retry ambigu; daemon menolak duplikat turn. */
          idempotencyKey?: string
        }
        response: { ok: boolean; error?: string; mentionNotes?: string[]; deduplicated?: boolean }
      }
      steerTurn: {
        params: { sid: string; text: string; attachmentSelectionIds?: string[] }
        response: { steered: boolean; refusal?: string }
      }
      interruptRun: {
        params: { sid: string; runId?: string | null; force?: boolean }
        response: {
          ok: boolean
          code?: string
          message?: string
          runState?: DesktopLiveSummary["runState"]
          forced?: boolean
          recovered?: boolean
        }
      }
      terminateExternalCli: {
        params: { sid: string; cwd?: string; pid: number }
        response: { ok: boolean; state?: DesktopSessionStateDto; error?: string }
      }
      setMode: {
        params: {
          sid: string
          workMode?: DesktopWorkMode
          permissionMode?: DesktopPermissionMode
        }
        response: { ok: boolean; live?: DesktopLiveSummary; error?: string }
      }
      grantAdditionalWorkspaceFolder: {
        params: { sid: string; selectionId: string }
        response: { ok: boolean; roots?: Array<{ id: string; path: string }>; error?: string }
      }
      setModel: {
        params: { sid: string; model: string }
        response: { ok: boolean; live?: DesktopLiveSummary; error?: string }
      }
      decideApproval: {
        params: {
          sid: string
          approvalId: string
          decision: "accept" | "deny" | "always"
        }
        response: { ok: boolean; error?: string }
      }
      answerAsk: {
        params: { sid: string; askId: string; answer: string | null }
        response: { ok: boolean; error?: string }
      }
      getPendingRuntime: {
        params: { sid: string }
        response: { approvals: DesktopApprovalDto[]; asks: DesktopAskDto[]; error?: string }
      }
      rewindTurn: {
        params: { sid: string; action: "undo" | "redo"; turnOrdinal?: number }
        response: {
          ok: boolean
          state?: DesktopSessionStateDto
          restoredFiles?: string[]
          prompt?: string
          error?: string
        }
      }
      getWorkspaceMeta: {
        params: { refresh?: boolean } | undefined
        response: DesktopWorkspaceMetaDto
      }
      saveConfig: {
        params: {
          action: "lang" | "provider.save" | "provider.remove" | "provider.clearKey" | "provider.test" | "provider.sync" | "model.reasoning"
          lang?: DesktopLang
          id?: string
          providerId?: string
          model?: string
          effort?: "default" | "low" | "medium" | "high"
          keepExistingKey?: boolean
          provider?: {
            id: string
            baseUrl: string
            apiKey?: string
             models?: string[]
           }
        }
        response: {
          ok: boolean
          error?: string
          models?: string[]
          secretDeleted?: boolean
          updated?: Array<{ id: string; from: number; to: number }>
          failed?: Array<{ id: string; reason: string }>
        }
      }
      daemonAction: {
        params: { action: "status" | "stop" | "restart" }
        response: { ok: boolean; daemon: DesktopDaemonInfo; state?: DesktopSessionStateDto; error?: string }
      }
      openExternalUrl: {
        params: { url: string }
        response: { ok: boolean }
      }
      windowAction: {
        params: { action: "state" | "minimize" | "toggleMaximize" | "close" }
        response: { maximized: boolean }
      }
      saveUiPrefs: {
        params: DesktopUiPrefsDto
        response: { ok: boolean }
      }
      attentionUpdate: {
        params: AttentionPayload
        response: { ok: boolean }
      }
    }
    messages: {}
  }>
  webview: RPCSchema<{
    requests: {}
    messages: {
      daemonStatus: DesktopDaemonInfo
      updateStatus: DesktopUpdateStatusDto
      windowState: { maximized: boolean }
      /** Minta renderer membuka sesi yang menunggu jawaban (klik tray). */
      attentionOpen: { sid: string }
      /** Preferensi notifikasi berubah dari menu tray/main process. */
      uiPrefsChanged: DesktopUiPrefsDto
      streamReset: { sid: string; phase: "replay" | "live" }
      domainEvent: { sid: string; seq: number; provenance: string; event: unknown }
      /** Pengiriman batch event replay agar sesi panjang tidak membanjiri bridge WebView2 satu per satu. */
      replayBatch: {
        sid: string
        events: Array<{ seq: number; provenance: string; event: unknown }>
      }
      streamPhase: { sid: string; phase: "replay" | "live"; atSeq?: number }
      liveDelta: {
        sid: string
        ts?: number
        textDelta?: string
        thinkingDelta?: string
        turnId?: number
        progress?: { toolCallId: string; message: string }
        retry?: unknown
        metrics?: unknown
        notice?: string
        sessionTitle?: string
        sessionReleased?: { sid: string; reason?: string }
        attempt?: {
          phase?: string
          attemptId?: number
          hadVisibleOutput?: boolean
          reason?: string
        }
      }
      approvalRequested: DesktopApprovalDto
      approvalSettled: { approvalId: string; sid: string; state: string }
      askRequested: DesktopAskDto
      askSettled: {
        askId: string
        sid: string
        reason: "answered" | "declined" | "expired" | "cancelled"
      }
      stateChanged: {
        kind: "session_state" | "sessions_changed" | "config_changed"
        sid?: string
        live?: DesktopLiveSummary
        activeSid?: string | null
        lang?: DesktopLang
        providersChanged?: boolean
      }
    }
  }>
}
