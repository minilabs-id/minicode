// Perakitan baris `/mcp`: server MCP yang dikonfigurasi digabung dengan status
// koneksi terakhir di proses ini. Murni (tanpa I/O) supaya mudah diuji; daemon
// dan TUI standalone memakai helper yang sama.

import type { McpServerStatus } from "../src/mcp/client.ts"
import { t } from "../src/ui/i18n/locale.ts"
import { sanitizeAnsiLine } from "../src/ui/render/sanitize.ts"

function statusLine(s: McpServerStatus): string {
  const id = sanitizeAnsiLine(s.id)
  if (s.state === "connected") {
    const extra = s.extra ? `, ${sanitizeAnsiLine(s.extra)}` : ""
    return `[mcp] ${id} connected via ${sanitizeAnsiLine(s.kind ?? "?")} (${s.tools} tools${extra})${s.reused ? " [reused]" : ""}`
  }
  return `[mcp] ${id} failed: ${sanitizeAnsiLine(s.error ?? "unknown error")} — ${t("mcp.hint")}`
}

/**
 * Baris untuk `/mcp`. Server yang dikonfigurasi tapi belum punya catatan
 * koneksi ditampilkan jujur sebagai "belum terhubung", bukan dihilangkan.
 */
export function formatMcpCommandLines(
  configuredIds: readonly string[],
  statuses: readonly McpServerStatus[],
): string[] {
  const byId = new Map(statuses.map((s) => [s.id, s]))
  const ids = [...new Set([...configuredIds, ...statuses.map((s) => s.id)])].sort((a, b) =>
    a.localeCompare(b),
  )
  if (ids.length === 0) return [t("mcp.none")]
  const lines: string[] = [t("mcp.head", { n: String(ids.length) })]
  for (const id of ids) {
    const s = byId.get(id)
    lines.push(s ? `  ${statusLine(s)}` : `  ${t("mcp.unrecorded", { id: sanitizeAnsiLine(id) })}`)
  }
  if (statuses.some((s) => s.state === "failed")) lines.push(t("mcp.failedHint"))
  return lines
}
