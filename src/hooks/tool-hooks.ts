import type { Tool, ToolContext } from "#minicore"
import { runToolHooks, shouldRunHooks } from "./run.ts"

export interface ToolHookWrapperOptions {
  cwd: string
  /** Hook repo `.minicode/hooks` hanya bila `--allow-local-config`. */
  allowLocal: boolean
  getWorkMode: () => "DISCUSS" | "EXECUTE"
  getPermissionMode: () => string | undefined
  sessionId?: string
  onNotice?: (message: string) => void
  /** Override timeout hook per-tool (default 10 dtk). Untuk test. */
  timeoutMs?: number
}

/** Preview hasil tool untuk hook post: string di-scrub; non-string = bentuk JSON. */
function resultPreview(result: unknown): unknown {
  if (typeof result === "string") return result.slice(0, 4000)
  if (result === null || result === undefined) return result
  try {
    return JSON.parse(JSON.stringify(result).slice(0, 4000))
  } catch {
    return String(result).slice(0, 4000)
  }
}

/**
 * Bungkus satu tool dengan hook `preToolUse`/`postToolUse` (audit harness M4/I6).
 *
 * Urutan: permission (di luar wrapper) → hook tool-pre → execute → hook
 * tool-post. `tool-pre` exit 2 membatalkan eksekusi dan pesannya menjadi tool
 * error yang dibaca model; `tool-post` exit 2 TIDAK membatalkan efek, hanya
 * menambahkan alasan. Wrapper sengaja dipasang hanya saat `MINICODE_HOOKS=1`
 * (lihat tool-layer) supaya sesi tanpa hooks tidak membayar overhead.
 */
export function withToolHooks(tool: Tool, opts: ToolHookWrapperOptions): Tool {
  return {
    ...tool,
    async execute(input: unknown, ctx: ToolContext): Promise<unknown> {
      const permissionMode = opts.getPermissionMode()
      const workMode = opts.getWorkMode()
      // Fail-closed: DISCUSS/PLAN dan plan/readonly tidak menjalankan hook.
      if (!shouldRunHooks(permissionMode ?? "ask", workMode)) return tool.execute(input, ctx)

      const base = {
        toolName: tool.name,
        toolInput: input,
        toolCallId: (ctx as { toolCallId?: string }).toolCallId,
        cwd: opts.cwd,
        sessionId: opts.sessionId,
        permissionMode,
        workMode,
      }
      const pre = await runToolHooks("tool-pre", base, ctx.signal, {
        allowLocal: opts.allowLocal,
        ...(opts.onNotice ? { onNotice: opts.onNotice } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      })
      // Notice kegagalan/timeout hook pre (non-blocking) harus sampai ke
      // operator; sebelumnya hanya ada di `pre.notices` dan dibuang diam-diam.
      for (const line of pre.notices) {
        try {
          if (opts.onNotice) opts.onNotice(line)
          else process.stderr.write(`${line}\n`)
        } catch {}
      }
      if (pre.blocked)
        throw new Error(
          `[hooks] ${tool.name} blocked by tool-pre hook: ${pre.reason ?? "no reason given"}`,
        )

      const result = await tool.execute(input, ctx)

      // Hook post tidak boleh mengubah status sukses/gagal; kegagalannya
      // (spawn error, timeout) hanya notice.
      try {
        const post = await runToolHooks(
          "tool-post",
          { ...base, result: resultPreview(result) },
          ctx.signal,
          {
            allowLocal: opts.allowLocal,
            ...(opts.onNotice ? { onNotice: opts.onNotice } : {}),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          },
        )
        if (post.reason && typeof result === "string") return `${result}\n\n${post.reason}`
      } catch {
        // diam: hook post opsional, efek tool sudah terjadi
      }
      return result
    },
  }
}
