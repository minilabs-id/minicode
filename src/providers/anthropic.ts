import { Buffer } from "node:buffer"
import { ProviderError } from "#minicore/core/errors.ts"
import type { ModelProvider, ProviderEvent, StreamRequest } from "#minicore/core/provider.ts"
import type { ToolSchema } from "#minicore/core/tool.ts"
import type { Content, Message } from "#minicore/core/types.ts"
import { thinkingFamily } from "./effort.ts"
import {
  appendToolArgument,
  boundedSseBody,
  parseProviderToolArguments,
  parseRetryAfterMs,
  readProviderErrorBody,
} from "./sse-bounds.ts"

export interface AnthropicConfig {
  id?: string
  apiKey: string
  /** Optional dynamic token resolver untuk sesi OAuth jangka panjang. */
  getApiKey?: () => Promise<string | undefined>
  /** Optional paksa refresh token saat server mengembalikan HTTP 401. */
  refreshApiKey?: () => Promise<string | undefined>
  baseUrl?: string // default https://api.anthropic.com
  models: readonly string[]
  defaultModel?: string
  maxTokens?: number
  enablePromptCaching?: boolean
  /** Budget tokens for extended thinking — yields reasoning via extension event. */
  thinking?: number
  /**
   * Knob generik — dipetakan per MODEL per request: Claude ≤4.5 → budget
   * legacy; Claude ≥4.6/5 (adaptive) → thinking adaptive + output effort;
   * lainnya → diabaikan (default vendor). Menang atas `thinking` numerik.
   */
  reasoningEffort?: string
  /** Per-model reasoning overrides; provider-wide effort remains the fallback. */
  reasoningEfforts?: Readonly<Record<string, string>>
}

/** low/medium/high → budget token thinking legacy. Diekspor untuk test. */
export function mapReasoningToThinking(effort?: string): number | undefined {
  return effort === "high" ? 4096 : effort === "medium" ? 2048 : effort === "low" ? 1024 : undefined
}

interface AnthropicRaw {
  type?: string
  delta?: {
    type?: string
    text?: string
    partial_json?: string
    thinking?: string
    signature?: string
    stop_reason?: string
  }
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
  }
  message?: {
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
    }
  }
  index?: number
  content_block?: {
    type?: string
    id?: string
    name?: string
    thinking?: string
    signature?: string
    data?: string
  }
  error?: { type?: string; message?: string }
}

export function createAnthropicProvider(config: AnthropicConfig): ModelProvider {
  // Normalisasi baseUrl: bila sudah berakhir /v1, jangan dobel (/v1/v1/messages).
  const baseUrl = (config.baseUrl ?? "https://api.anthropic.com")
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "")
  const endpoint = `${baseUrl}/v1/messages`
  // Presedensi: env > metadata `/models` > default aktif (undefined = aktif).

  const enableCache =
    process.env.MINICODE_PROMPT_CACHE !== "0" && config.enablePromptCaching !== false

  // brand `kind` dipakai router agar tahu konten Uint8Array ditangani native
  const provider: ModelProvider & { kind: "anthropic" } = {
    id: config.id ?? "anthropic",
    models: config.models,
    kind: "anthropic",
    async *stream(request: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
      // System prompt with optional ephemeral cache control for 90% cost savings on long runs
      const systemPayload = request.system?.trim()
        ? enableCache
          ? [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }]
          : request.system
        : undefined

      const toolsPayload = request.tools?.length
        ? toAnthropicTools(request.tools, enableCache)
        : undefined

      // Thinking per model: legacy budget (≤4.5), adaptive (≥4.6/5), atau
      // omit (lainnya + default). `thinking` numerik = back-compat eksplisit.
      // Panggilan sampingan (`disableThinking`) selalu melewati mode thinking
      // supaya jatah max_tokens dipakai penuh untuk ringkasan, bukan berpikir.
      const model = request.model ?? config.defaultModel ?? config.models[0]
      const family = thinkingFamily(model ?? "")
      const suppressThinking = request.disableThinking === true
      const qualifiedPrefix = `${config.id ?? "anthropic"}::`
      const modelKey = model?.startsWith(qualifiedPrefix)
        ? model.slice(qualifiedPrefix.length)
        : model
      const reasoningEffort =
        config.reasoningEfforts?.[modelKey ?? ""] ??
        config.reasoningEfforts?.[model ?? ""] ??
        config.reasoningEffort
      const effortBudget =
        !suppressThinking && reasoningEffort && family === "claude-legacy"
          ? mapReasoningToThinking(reasoningEffort)
          : undefined
      const adaptiveEffort =
        !suppressThinking && reasoningEffort && family === "claude-adaptive"
          ? reasoningEffort
          : undefined
      const legacyBudget = suppressThinking ? undefined : (effortBudget ?? config.thinking)
      // `request.maxTokens` (seam aditif) menang atas budget global: panggilan
      // sampingan seperti summarizer kompaksi butuh output pendek walau
      // provider default-nya 8192. Budget thinking tetap harus dipenuhi.
      const configuredMax = request.maxTokens ?? config.maxTokens
      const effectiveMaxTokens = legacyBudget
        ? Math.max(configuredMax ?? 8192, legacyBudget + 1024)
        : (configuredMax ?? 8192)
      // Fase 7: sematkan cache_control pada blok konten stabil terakhir.
      const messagesPayload = toAnthropicMessages(request.messages)
      if (enableCache && messagesPayload.length >= 2) {
        const lastStable = messagesPayload[messagesPayload.length - 2] as {
          role: string
          content: unknown
        }
        if (Array.isArray(lastStable.content) && lastStable.content.length > 0) {
          const lastBlock = lastStable.content[lastStable.content.length - 1] as Record<
            string,
            unknown
          >
          lastBlock.cache_control = { type: "ephemeral" }
        } else if (typeof lastStable.content === "string" && lastStable.content.length > 0) {
          lastStable.content = [
            { type: "text", text: lastStable.content, cache_control: { type: "ephemeral" } },
          ]
        }
      }
      const body = JSON.stringify({
        model: request.model ?? config.defaultModel ?? config.models[0],
        max_tokens: effectiveMaxTokens,
        system: systemPayload,
        messages: messagesPayload,
        tools: toolsPayload,
        ...(legacyBudget ? { thinking: { type: "enabled", budget_tokens: legacyBudget } } : {}),
        // Adaptive: tanpa budget & tanpa beta thinking (dikelola model);
        // depth dikendalikan output_config.effort (low/medium/high).
        ...(adaptiveEffort
          ? { thinking: { type: "adaptive" }, output_config: { effort: adaptiveEffort } }
          : {}),
        stream: true,
      })

      // Beta thinking hanya untuk mode legacy (adaptive tak butuh header).
      const betaThinking = legacyBudget ? ", thinking-2024-12-16" : ""
      const resolveKey = async (forceRefresh = false): Promise<string> => {
        if (forceRefresh && config.refreshApiKey) {
          const fresh = await config.refreshApiKey().catch(() => undefined)
          if (fresh) return fresh
        }
        if (config.getApiKey) {
          const dynamic = await config.getApiKey().catch(() => undefined)
          if (dynamic) return dynamic
        }
        return config.apiKey
      }
      const makeHeaders = (key: string): Record<string, string> => ({
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": `prompt-caching-2024-07-31${betaThinking}`,
        accept: "text/event-stream",
      })

      let response: Response
      try {
        const key = await resolveKey(false)
        response = await fetch(endpoint, {
          method: "POST",
          headers: makeHeaders(key),
          body,
          signal,
          redirect: "manual",
        })
        if (response.status === 401 && config.refreshApiKey) {
          await response.body?.cancel().catch(() => {})
          const freshKey = await resolveKey(true)
          response = await fetch(endpoint, {
            method: "POST",
            headers: makeHeaders(freshKey),
            body,
            signal,
            redirect: "manual",
          })
        }
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") throw e
        throw new ProviderError("network", e instanceof Error ? e.message : String(e))
      }
      if (!response.ok) {
        const txt = await readProviderErrorBody(response, signal).catch(() => "")
        throw toAnthropicError(response.status, txt, response.headers)
      }
      if (!response.body) throw new ProviderError("network", "empty response body")

      // buffer for tool inputs across deltas — per-stream (was global, now isolated)
      const pendingTools = new Map<
        number,
        { id: string; name: string; args: string; argsBytes: number }
      >()
      const pendingThinking = new Map<
        number,
        | { type: "thinking"; thinking: string; signature: string }
        | { type: "redacted_thinking"; data: string }
      >()
      let pendingToolArgBytes = 0
      // Pertahankan input/cache tokens dari message_start agar message_delta
      // (yang sering hanya mengirim output_tokens) tidak menimpa snapshot jadi 0.
      let startInputTokens: number | undefined
      let startCacheReadTokens: number | undefined
      let startCacheWriteTokens: number | undefined

      // Anthropic SSE: event: ...\ndata: {...}
      let currentEvent = ""
      for await (const chunk of sseAnthropic(response.body, signal)) {
        if (chunk.event) currentEvent = chunk.event
        const data = chunk.data
        if (!data) continue
        // handle different event types
        const raw = data as AnthropicRaw
        // [ST-4] Bila proxy/gateway menghapus header baris `event:`, pakai
        // `raw.type` dari body sebagai fallback jenis event.
        const evType = raw.type ?? currentEvent
        if (evType === "content_block_delta") {
          const delta = raw.delta
          if (delta?.type === "text_delta" && typeof delta.text === "string") {
            yield { type: "text", text: delta.text }
          }
        } else if (evType === "message_delta") {
          const d = raw.delta
          const stop = d?.stop_reason
          if (stop) {
            if (stop === "tool_use") yield { type: "finish", reason: "tool_calls" }
            else if (stop === "max_tokens") {
              yield {
                type: "extension",
                kind: "warning",
                data: { text: "⚠ response truncated: hit max_tokens — raise via config maxTokens" },
              }
              yield { type: "finish", reason: "length" }
            } else yield { type: "finish", reason: "stop" }
          }
          // Anthropic also sends usage in message_delta
          const usage = raw.usage ?? (d as unknown as { usage?: AnthropicRaw["usage"] })?.usage
          if (usage && (usage.input_tokens != null || usage.output_tokens != null)) {
            yield {
              type: "extension",
              kind: "usage",
              data: {
                inputTokens: usage.input_tokens ?? startInputTokens,
                outputTokens: usage.output_tokens,
                cacheReadTokens: usage.cache_read_input_tokens ?? startCacheReadTokens,
                cacheWriteTokens: usage.cache_creation_input_tokens ?? startCacheWriteTokens,
                cacheIncluded: true,
              },
            }
          }
        } else if (evType === "message_start") {
          const usage = raw.message?.usage
          if (usage) {
            if (typeof usage.input_tokens === "number") startInputTokens = usage.input_tokens
            if (typeof usage.cache_read_input_tokens === "number")
              startCacheReadTokens = usage.cache_read_input_tokens
            if (typeof usage.cache_creation_input_tokens === "number")
              startCacheWriteTokens = usage.cache_creation_input_tokens
            yield {
              type: "extension",
              kind: "usage",
              data: {
                inputTokens: usage.input_tokens,
                outputTokens: usage.output_tokens,
                cacheReadTokens: usage.cache_read_input_tokens,
                cacheWriteTokens: usage.cache_creation_input_tokens,
                cacheIncluded: true,
              },
            }
          }
        } else if (evType === "error") {
          const err = raw.error
          const msg = String(err?.message ?? raw.type ?? "Anthropic stream error")
          const etype = String(err?.type ?? "")
          const cat = /auth|permission/i.test(etype)
            ? "auth"
            : /rate_limit/i.test(etype)
              ? "rate_limit"
              : /overloaded|api_error|server/i.test(etype)
                ? "server"
                : "unknown"
          throw new ProviderError(cat, `${cat === "server" ? "server error" : cat}: ${msg}`)
        }
        // content_block_start for tool_use & thinking/redacted_thinking
        if (evType === "content_block_start") {
          const block = raw.content_block
          const idx = raw.index ?? 0
          if (block?.type === "tool_use") {
            // [ST-5] Non-null guard: blok malformed tanpa id/name dikunci, bukan
            // dipaksa `block.id!`/`block.name!` yang bisa menyimpan undefined.
            if (typeof block.id !== "string" || typeof block.name !== "string") continue
            pendingTools.set(idx, {
              id: block.id,
              name: block.name,
              args: "",
              argsBytes: 0,
            })
          } else if (block?.type === "thinking") {
            pendingThinking.set(idx, {
              type: "thinking",
              thinking: typeof block.thinking === "string" ? block.thinking : "",
              signature: typeof block.signature === "string" ? block.signature : "",
            })
          } else if (
            block?.type === "redacted_thinking" &&
            typeof block.data === "string" &&
            block.data.length > 0
          ) {
            pendingThinking.set(idx, { type: "redacted_thinking", data: block.data })
          }
        }
        if (evType === "content_block_delta") {
          const d = raw.delta
          const idx = raw.index ?? 0
          if (d?.type === "input_json_delta") {
            const p = pendingTools.get(idx)
            if (p) {
              const next = appendToolArgument(
                p.args,
                p.argsBytes,
                d.partial_json ?? "",
                pendingToolArgBytes,
                "Anthropic",
              )
              p.args = next.value
              p.argsBytes = next.bytes
              pendingToolArgBytes = next.pendingBytes
            }
          }
          if (d?.type === "thinking_delta" && typeof d.thinking === "string") {
            const tb = pendingThinking.get(idx)
            if (tb?.type === "thinking") tb.thinking += d.thinking
            yield { type: "extension", kind: "reasoning", data: { text: d.thinking } }
          }
          if (d?.type === "signature_delta" && typeof d.signature === "string") {
            const tb = pendingThinking.get(idx)
            if (tb?.type === "thinking") tb.signature += d.signature
          }
        }
        if (evType === "content_block_stop") {
          const idx = raw.index ?? 0
          const tb = pendingThinking.get(idx)
          if (tb) {
            pendingThinking.delete(idx)
            // Hanya teruskan blok thinking yang membawa signature utuh atau redacted_thinking;
            // blok thinking tanpa signature akan ditolak HTTP 400 saat re-play.
            if (
              (tb.type === "thinking" && tb.signature.length > 0) ||
              (tb.type === "redacted_thinking" && tb.data.length > 0)
            ) {
              yield { type: "extension", kind: "reasoning_blocks", data: { block: tb } }
            }
          }
          const p = pendingTools.get(idx)
          if (p) {
            const args = parseProviderToolArguments(p.args, "Anthropic")
            pendingToolArgBytes -= p.argsBytes
            yield { type: "tool_call", id: p.id, name: p.name, args }
            pendingTools.delete(idx)
          }
        }
      }
      if (pendingTools.size > 0)
        throw new ProviderError(
          "invalid_request",
          "Anthropic stream ended with incomplete tool arguments",
        )
    },
  }
  return provider
}

// Deteksi tipe gambar dari magic bytes — tool result biner yang jelas gambar
// dikirim sebagai blok image (media_type benar), selain itu fallback base64.
function sniffImageMime(b: Uint8Array): string | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return "image/png"
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg"
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif"
  if (b.length >= 12 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
    return "image/webp"
  return null
}

export function toAnthropicMessages(messages: readonly Message[]): unknown[] {
  const out: { role: string; content: unknown }[] = []
  let toolGroup:
    | { type: "tool_result"; tool_use_id: string; content: unknown; is_error?: boolean }[]
    | null = null

  const pushUser = (content: unknown) => {
    const last = out.length > 0 ? out[out.length - 1] : undefined
    if (last && last.role === "user") {
      // Invarian peran Anthropic: peran user↔assistant wajib bergantian.
      // Bila turn sebelumnya sudah user (mis. prompt steering atau tool-result),
      // satukan blok kontennya alih-alih melempar dua entri user berturut-turut.
      const toBlocks = (val: unknown): unknown[] => {
        if (Array.isArray(val)) return val
        if (typeof val === "string") return [{ type: "text", text: val || " " }]
        return [{ type: "text", text: String(val) || " " }]
      }
      last.content = [...toBlocks(last.content), ...toBlocks(content)]
    } else {
      out.push({ role: "user", content })
    }
  }

  const flushToolGroup = () => {
    if (toolGroup) {
      pushUser(toolGroup)
      toolGroup = null
    }
  }

  for (const m of messages) {
    if (m.role === "user") {
      flushToolGroup()
      pushUser(toContent(m.content))
    } else if (m.role === "assistant") {
      flushToolGroup()
      const content: unknown[] = []
      const blocks = (m as { reasoningBlocks?: readonly Record<string, unknown>[] }).reasoningBlocks
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (
            b?.type === "thinking" &&
            typeof b.thinking === "string" &&
            typeof b.signature === "string" &&
            b.signature.length > 0
          ) {
            content.push({ type: "thinking", thinking: b.thinking, signature: b.signature })
          } else if (
            b?.type === "redacted_thinking" &&
            typeof b.data === "string" &&
            b.data.length > 0
          ) {
            content.push({ type: "redacted_thinking", data: b.data })
          }
        }
      }
      if (typeof m.content === "string" && m.content)
        content.push({ type: "text", text: m.content })
      else if (Array.isArray(m.content))
        for (const p of m.content)
          if (p.type === "text" && p.text.length > 0) content.push({ type: "text", text: p.text })
      for (const tc of m.toolCalls ?? []) {
        content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args })
      }
      out.push({
        role: "assistant",
        // [ST-1] Blok text KOSONG `""` memicu HTTP 400 Anthropic; pakai placeholder
        // non-kosong `" "` untuk pesan assistant tanpa konten & tanpa tool_use.
        content: content.length ? content : [{ type: "text", text: " " }],
      })
    } else {
      const c = m as unknown as { toolCallId: string; content: unknown; isError?: boolean }
      let entryContent: unknown
      if (typeof c.content === "string") {
        entryContent = c.content
      } else if (c.content instanceof Uint8Array) {
        // biner dari tool: bila jelas gambar → blok image base64 (spec Anthropic);
        // selain itu kirim base64 string seperti sebelumnya.
        const mime = sniffImageMime(c.content)
        const b64 = Buffer.from(c.content).toString("base64")
        entryContent = mime
          ? [{ type: "image", source: { type: "base64", media_type: mime, data: b64 } }]
          : b64
      } else if (Array.isArray(c.content)) {
        // [Audit 2026-12-02 / R10b] Content part (image MCP) → blok Anthropic.
        const blocks: unknown[] = []
        for (const part of c.content) {
          const p = part as { type?: string; text?: string; mime?: string; data?: Uint8Array }
          if (p?.type === "text" && typeof p.text === "string") {
            blocks.push({ type: "text", text: p.text || " " })
          } else if (p?.type === "image" && p.data instanceof Uint8Array) {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: p.mime ?? sniffImageMime(p.data) ?? "image/png",
                data: Buffer.from(p.data).toString("base64"),
              },
            })
          }
        }
        entryContent = blocks.length > 0 ? blocks : JSON.stringify(c.content)
      } else {
        entryContent = JSON.stringify(c.content)
      }
      toolGroup ??= []
      const entry: {
        type: "tool_result"
        tool_use_id: string
        content: unknown
        is_error?: boolean
      } = { type: "tool_result", tool_use_id: c.toolCallId, content: entryContent }
      if (c.isError) entry.is_error = true
      toolGroup.push(entry)
    }
  }
  flushToolGroup()
  capAnthropicImages(out, 20)
  return out
}

/**
 * [Audit 2026-12-02] Anthropic memperketat batas dimensi (>3000px) bila satu
 * request memuat >20 gambar; sebagian besar turn tidak membawa dimensi, jadi
 * cara paling stabil adalah membatasi JUMLAH gambar. Ganti gambar tertua
 * dengan teks; sisakan 20 gambar terbaru.
 */
function capAnthropicImages(messages: unknown[], max: number): void {
  const images: { container: Record<string, unknown>[]; index: number }[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i] as unknown
        if (item && typeof item === "object") {
          const block = item as Record<string, unknown>
          if (block.type === "image")
            images.push({ container: value as Record<string, unknown>[], index: i })
          else visit(item)
        }
      }
      return
    }
    if (value && typeof value === "object") {
      for (const nested of Object.values(value as Record<string, unknown>)) visit(nested)
    }
  }
  visit(messages)
  const excess = images.length - max
  for (let i = 0; i < excess; i++) {
    const target = images[i]!
    target.container[target.index] = {
      type: "text",
      text: "[image omitted: request has more than 20 images; send fewer or resize older images]",
    }
  }
}

function toContent(content: Content): unknown {
  if (typeof content === "string") return content || " "
  if (!Array.isArray(content)) return " "
  const blocks: unknown[] = []
  for (const p of content as readonly {
    type?: string
    text?: string
    data?: Uint8Array
    mime?: string
  }[]) {
    if (p?.type === "text") {
      blocks.push({ type: "text", text: p.text || " " })
    } else if (p?.type === "image" && p.data instanceof Uint8Array) {
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: p.mime ?? sniffImageMime(p.data) ?? "image/png",
          data: Buffer.from(p.data).toString("base64"),
        },
      })
    }
  }
  return blocks.length > 0 ? blocks : " "
}

export function toAnthropicTools(
  tools: readonly ToolSchema[],
  enableCache: boolean = true,
): unknown[] {
  return tools.map((t, idx) => {
    const isLast = idx === tools.length - 1
    return {
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(enableCache && isLast ? { cache_control: { type: "ephemeral" } } : {}),
    }
  })
}

function toAnthropicError(status: number, body: string, headers: Headers): ProviderError {
  const detail = body.slice(0, 500)
  if (status === 429) {
    return new ProviderError(
      "rate_limit",
      `rate limited (${status}): ${detail}`,
      parseRetryAfterMs(headers.get("retry-after")),
    )
  }
  if (status === 401 || status === 403)
    return new ProviderError("auth", `auth failed (${status}): ${detail}`)
  if (status === 400 || status === 422) {
    // Samakan frasa deteksi overflow dengan adapter lain (openai-compat /
    // responses): gateway kompatibel-Anthropic bisa memfrasakan jendela konteks
    // sebagai "context window"/"input is too long" — tanpa frasa itu, kasus
    // compact-and-retry jatuh jadi invalid_request terminal.
    const lower = body.toLowerCase()
    const isCtx = [
      "context_length",
      "context length",
      "maximum context",
      "prompt is too long",
      "input is too long",
      "context window",
    ].some((phrase) => lower.includes(phrase))
    return new ProviderError(
      isCtx ? "context_length_exceeded" : "invalid_request",
      `${status}: ${detail}`,
    )
  }
  if (status >= 500) return new ProviderError("server", `server error (${status}): ${detail}`)
  return new ProviderError("unknown", `${status}: ${detail}`)
}

async function* sseAnthropic(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<{ event: string; data: unknown }> {
  const boundedBody = boundedSseBody(body, signal, "Anthropic")
  const reader = boundedBody.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let evt = ""
  let reachedEof = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        reachedEof = true
        break
      }
      buffer += decoder.decode(value, { stream: true })
      let idx = buffer.indexOf("\n")
      while (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "")
        buffer = buffer.slice(idx + 1)
        if (line.startsWith("event:")) evt = line.slice(6).trim()
        else if (line.startsWith("data:")) {
          const payload = line.slice(5).trim()
          if (payload) {
            let data: unknown
            try {
              data = JSON.parse(payload)
            } catch {
              throw new ProviderError("invalid_request", "Anthropic returned malformed SSE JSON")
            }
            yield { event: evt, data }
          }
        } else if (line === "") evt = ""
        idx = buffer.indexOf("\n")
      }
    }
  } finally {
    if (!reachedEof) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
