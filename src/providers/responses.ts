import { ProviderError } from "#minicore/core/errors.ts"
import type { ModelProvider, ProviderEvent, StreamRequest } from "#minicore/core/provider.ts"
import { allowedEfforts, thinkingFamily } from "./effort.ts"
import {
  boundedSseBody,
  parseProviderToolArguments,
  parseRetryAfterMs,
  pushToolArgumentChunk,
  readProviderErrorBody,
} from "./sse-bounds.ts"

export interface ResponsesConfig {
  id?: string
  baseUrl: string
  apiKey?: string
  /** Optional dynamic token resolver untuk sesi berjangka panjang. */
  getApiKey?: () => Promise<string | undefined>
  /** Optional paksa refresh token saat server mengembalikan HTTP 401. */
  refreshApiKey?: () => Promise<string | undefined>
  models: readonly string[]
  defaultModel?: string
  reasoningEffort?: string
  /** Per-model reasoning overrides; provider-wide effort remains the fallback. */
  reasoningEfforts?: Readonly<Record<string, string>>
}

// Minimal Responses API adapter — /v1/responses, delta chaining via previous_response_id.
// ADR (Wave 4 / F1b): ketika `previous_response_id` dikirim dan prefix `messages`
// + system + tools cocok persis dengan langkah sebelumnya (`msgs[sentCount].role === "assistant"`),
// hanya delta klien pasca-output assistant (`msgs.slice(sentCount + 1)`) yang dikirim ke server
// agar konteks tidak terduplikasi di API maupun membebani biaya input. Bila histori menyusut
// (kompaksi/rewind), cabang berubah, fallback router, atau 4xx chain gagal, rantai di-reset
// otomatis dan riwayat penuh dikirim ulang tanpa `previous_response_id`.
interface ResponsesChainEntry {
  readonly responseId: string
  readonly sentCount: number
  readonly prefix: readonly unknown[]
  readonly systemHash: string
  readonly toolsHash: string
}
const allChains = new Set<Map<string, ResponsesChainEntry>>()
export function clearResponsesChain(): void {
  // Global clear untuk compat — bersihkan semua instance yang pernah dibuat
  for (const m of allChains) m.clear()
}

/**
 * Petakan riwayat kernel ke Responses input items TANPA menghancurkan linkage.
 * Versi lama me-JSON-kan seluruh pesan (tool_calls, tool_call_id, reasoning,
 * multimodal hilang) sehingga turn lanjutan buta terhadap tool-nya sendiri.
 */
function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png"
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg"
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)
    return "image/gif"
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[8] === 0x57 && bytes[9] === 0x45)
    return "image/webp"
  return undefined
}

function contentPartsToResponses(
  content: readonly unknown[],
): { type: string; text?: string; image_url?: string }[] {
  const parts: { type: string; text?: string; image_url?: string }[] = []
  for (const part of content) {
    const p = part as { type?: string; text?: string; mime?: string; data?: Uint8Array }
    if (p?.type === "text" && typeof p.text === "string") {
      parts.push({ type: "input_text", text: p.text })
    } else if (p?.type === "image" && p.data instanceof Uint8Array) {
      const mime = p.mime ?? sniffImageMime(p.data) ?? "image/png"
      parts.push({
        type: "input_image",
        image_url: `data:${mime};base64,${Buffer.from(p.data).toString("base64")}`,
      })
    }
  }
  return parts
}

function toolOutput(
  content: unknown,
  isError: boolean,
): string | { type: string; text?: string; image_url?: string }[] {
  if (content instanceof Uint8Array) {
    const mime = sniffImageMime(content)
    if (mime) {
      return [
        {
          type: "input_image",
          image_url: `data:${mime};base64,${Buffer.from(content).toString("base64")}`,
        },
      ]
    }
    return `[binary: ${content.byteLength} bytes]`
  }
  if (Array.isArray(content)) {
    const parts = contentPartsToResponses(content)
    if (parts.length > 0) {
      return isError
        ? parts.map((p) => (p.type === "input_text" ? { ...p, text: `ERROR: ${p.text}` } : p))
        : parts
    }
  }
  const text = typeof content === "string" ? content : JSON.stringify(content ?? null)
  return isError ? `ERROR: ${text}` : text
}

function toResponsesContent(
  content: unknown,
): string | { type: string; text?: string; image_url?: string }[] {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const parts = contentPartsToResponses(content)
    return parts.length > 0 ? parts : ""
  }
  if (content === null || content === undefined) return ""
  return JSON.stringify(content)
}

export function toResponsesInput(
  messages: readonly {
    role: string
    content?: unknown
    toolCalls?: unknown
    toolCallId?: string
    isError?: boolean
  }[],
): unknown[] {
  const out: unknown[] = []
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray((m as { toolCalls?: unknown }).toolCalls)) {
      const text = toResponsesContent(m.content)
      if (
        (typeof text === "string" && text.length > 0) ||
        (Array.isArray(text) && text.length > 0)
      ) {
        out.push({ role: "assistant", content: text })
      }
      for (const c of (m as unknown as { toolCalls: { id: string; name: string; args: unknown }[] })
        .toolCalls) {
        out.push({
          type: "function_call",
          call_id: c.id,
          name: c.name,
          arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args ?? {}),
        })
      }
      continue
    }
    if (m.role === "tool") {
      const t = m as unknown as { toolCallId?: string; content?: unknown; isError?: boolean }
      // [Audit 2026-12-02 / R10b] Binary/content-part jangan di-JSON-stringify
      // menjadi index map; Responses API memakai input_image berdata-URL.
      const output = toolOutput(t.content, Boolean(t.isError))
      out.push({
        type: "function_call_output",
        call_id: t.toolCallId ?? "",
        output,
      })
      continue
    }
    out.push({ role: m.role, content: toResponsesContent(m.content) })
  }
  return out
}

export function createResponsesProvider(config: ResponsesConfig): ModelProvider {
  const baseUrl = config.baseUrl.replace(/\/+$/, "")
  const endpoint = `${baseUrl}/responses`
  const lastResponseByModel = new Map<string, ResponsesChainEntry>()
  allChains.add(lastResponseByModel)
  const provider: ModelProvider & { kind: "responses"; clearResponsesChain?: () => void } = {
    id: config.id ?? "responses",
    models: config.models,
    // brand kind: router memakai ini untuk (a) skip binary-fix gaya Anthropic,
    // (b) skip penyelipan system-message (diurus via `instructions` di bawah).
    kind: "responses",
    clearResponsesChain: () => lastResponseByModel.clear(),
    async *stream(request: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
      const modelKey = request.model ?? config.defaultModel ?? config.models[0] ?? "default"
      const systemHash = request.system?.trim() ?? ""
      const toolsHash = request.tools?.length
        ? JSON.stringify(
            request.tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
          )
        : ""
      const msgs = request.messages
      // Panggilan sampingan (kompaksi/judul) terisolasi: jangan membaca, menghapus,
      // atau menimpa state rantai delta `lastResponseByModel` milik sesi utama.
      const isSideCall = request.purpose !== undefined
      const prevEntry = isSideCall ? undefined : lastResponseByModel.get(modelKey)
      let prev: string | undefined
      let inputMessages: readonly {
        role: string
        content?: unknown
        toolCalls?: unknown
        toolCallId?: string
        isError?: boolean
      }[] = msgs
      if (
        prevEntry &&
        prevEntry.systemHash === systemHash &&
        prevEntry.toolsHash === toolsHash &&
        msgs.length > prevEntry.sentCount + 1 &&
        prevEntry.prefix.every((m, idx) => msgs[idx] === m) &&
        msgs[prevEntry.sentCount]?.role === "assistant"
      ) {
        // Lanjutan rantai: kirim HANYA pesan klien baru pasca output assistant `prevEntry.responseId`.
        prev = prevEntry.responseId
        inputMessages = msgs.slice(prevEntry.sentCount + 1)
      } else if (!isSideCall && prevEntry) {
        lastResponseByModel.delete(modelKey)
      }
      // Effort hanya untuk keluarga OpenAI reasoning dengan level yang
      // didukung model itu (mis. pro = high saja); sisanya omit — default
      // bawaan model yang berlaku. Tanpa ini model non-reasoning 400.
      // Saat `disableThinking` aktif (kompaksi), paksa level terendah keluarga
      // OpenAI reasoning agar token reasoning tidak menghabiskan max_output_tokens.
      const supportedEfforts =
        thinkingFamily(modelKey) === "openai-reasoning" ? allowedEfforts(modelKey) : []
      const qualifiedPrefix = `${config.id ?? "responses"}::`
      const effortModelKey = modelKey.startsWith(qualifiedPrefix)
        ? modelKey.slice(qualifiedPrefix.length)
        : modelKey
      const wantEffort =
        request.disableThinking === true
          ? supportedEfforts[0]
          : (config.reasoningEfforts?.[effortModelKey] ??
            config.reasoningEfforts?.[modelKey] ??
            config.reasoningEfforts?.[request.model ?? ""] ??
            config.reasoningEffort)
      const sendEffort =
        wantEffort && supportedEfforts.includes(wantEffort as "low" | "medium" | "high")
          ? wantEffort
          : undefined
      const body = JSON.stringify({
        model: request.model ?? config.defaultModel ?? config.models[0],
        input: toResponsesInput(inputMessages),
        tools: request.tools?.length
          ? request.tools.map((t) => ({
              type: "function",
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            }))
          : undefined,
        // System prompt KERNEL (MEMORY, repomap, instruksi) — versi lama
        // membuangnya total (body tanpa field ini). Responses API punya
        // field khusus; jangan selipkan sebagai user message.
        ...(request.system?.trim() ? { instructions: request.system } : {}),
        // Pagu output opsional (seam `StreamRequest.maxTokens`): summarizer
        // kompaksi memakainya agar provider tidak mengalir tanpa batas.
        ...(request.maxTokens !== undefined && request.maxTokens > 0
          ? { max_output_tokens: request.maxTokens }
          : {}),
        stream: true,
        // v7.31: SELALU store:true. Kita menyimpan `response.id` untuk chaining
        // (lihat `response.completed` handler). Bila store:false pada turn pertama,
        // id itu tak tersimpan di server namun tetap dipakai sebagai
        // previous_response_id di turn berikutnya → endpoint ketat menolak 400.
        store: true,
        ...(sendEffort ? { reasoning: { effort: sendEffort } } : {}),
        // Rantai konteks delta antar turn saat prefix cocok; tanpa duplikasi riwayat.
        ...(prev ? { previous_response_id: prev } : {}),
      })
      const resolveKey = async (forceRefresh = false): Promise<string | undefined> => {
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
      const makeHeaders = (key?: string): Record<string, string> => ({
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      })
      let res: Response
      try {
        const key = await resolveKey(false)
        res = await fetch(endpoint, {
          method: "POST",
          headers: makeHeaders(key),
          body,
          signal,
          redirect: "manual",
        })
        if (res.status === 401 && config.refreshApiKey) {
          await res.body?.cancel().catch(() => {})
          const freshKey = await resolveKey(true)
          res = await fetch(endpoint, {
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
      if (!res.ok) {
        // Bila request gagal saat membawa previous_response_id, hapus ID tersebut
        // agar turn berikutnya tidak macet permanen pada ID yang kedaluwarsa/ditolak.
        if (prev) lastResponseByModel.delete(modelKey)
        const txt = await readProviderErrorBody(res, signal).catch(() => "")
        if (res.status === 429) {
          const ms = parseRetryAfterMs(res.headers.get("retry-after"))
          throw new ProviderError(
            "rate_limit",
            `rate limited (${res.status}): ${txt.slice(0, 500)}`,
            ms,
          )
        }
        // Samakan dengan adapter lain: 401/403 = auth (fail-fast, tanpa
        // retry buta). Sebelumnya jatuh ke "unknown" lalu di-retry 3x.
        if (res.status === 401 || res.status === 403) {
          throw new ProviderError("auth", `auth rejected (${res.status}): ${txt.slice(0, 500)}`)
        }
        // Samakan dengan adapter lain: konteks kepanjangan = compact-and-retry
        // di loop, bukan retry-buta 3x lalu throw. Frasa diselaraskan dengan
        // openai-compat/anthropic (`context_length`, `maximum context`,
        // `prompt is too long`, `input is too long`) + `context window`.
        if (
          (res.status === 400 || res.status === 422) &&
          /context_length|maximum context|prompt is too long|input is too long|context window/i.test(
            txt,
          )
        ) {
          throw new ProviderError(
            "context_length_exceeded",
            `context too long (${res.status}): ${txt.slice(0, 500)}`,
          )
        }
        throw new ProviderError(
          res.status >= 500 ? "server" : "unknown",
          `${res.status}: ${txt.slice(0, 500)}`,
        )
      }
      if (!res.body) throw new ProviderError("network", "empty response body")
      // Simplified SSE: forward text deltas
      const boundedBody = boundedSseBody(res.body, signal, "Responses")
      const reader = boundedBody.getReader()
      const decoder = new TextDecoder()
      let buf = ""
      // F-01: akumulasi function_call per item (Responses tidak punya delta
      // gaya chat completions; argumen mengalir via
      // response.function_call_arguments.delta lalu item final via
      // response.output_item.done). Tanpa ini tool yang dideklarasikan di
      // request tidak pernah dieksekusi — agen tampak selesai padahal buta.
      const pendingCalls = new Map<
        string,
        { id: string; name: string; chunks: string[]; argsBytes: number }
      >()
      let pendingToolArgBytes = 0
      let finished = false
      const yieldCall = function* (
        id: string,
        name: string,
        argsRaw: string,
      ): Generator<ProviderEvent> {
        if (finished) {
          // Cermin openai-compat: tool setelah finish = stream rusak, jangan
          // eksekusi ganda diam-diam — gagal keras sebagai network retryable.
          throw new ProviderError("network", "tool call after finish")
        }
        yield {
          type: "tool_call",
          id: id || name,
          name,
          args: parseProviderToolArguments(argsRaw, "Responses"),
        }
      }
      let reachedEof = false
      let sawCompletion = false
      try {
        while (true) {
          if (signal.aborted) throw new DOMException("Aborted", "AbortError")
          const { done, value } = await reader.read()
          if (done) {
            reachedEof = true
            break
          }
          buf += decoder.decode(value, { stream: true })
          let idx = buf.indexOf("\n")
          while (idx >= 0) {
            const line = buf.slice(0, idx).replace(/\r$/, "")
            buf = buf.slice(idx + 1)
            if (line.startsWith("data:")) {
              const payload = line.slice(5).trim()
              // F-02: [DONE] = akhir stream yang sukses. Versi lama `return`
              // tanpa finish sehingga kernel melempar "stream ended without a
              // finish reason" + 3 retry sia-sia atas respons yang valid.
              if (payload === "[DONE]") {
                for (const [, acc] of pendingCalls) {
                  yield* yieldCall(acc.id, acc.name, acc.chunks.join(""))
                }
                pendingCalls.clear()
                pendingToolArgBytes = 0
                if (!finished) {
                  finished = true
                  yield { type: "finish", reason: "stop" }
                }
                return
              }
              if (!payload) {
                idx = buf.indexOf("\n")
                continue
              }
              let data: Record<string, unknown>
              try {
                data = JSON.parse(payload) as Record<string, unknown>
              } catch {
                throw new ProviderError("invalid_request", "Responses returned malformed SSE JSON")
              }
              // response.completed → simpan id untuk chaining turn berikut.
              // Format nyata: {type:"response.completed", response:{id:"resp_…"}}.
              const dtype = data.type as string | undefined
              if (dtype === "error" || dtype === "response.failed" || data.error) {
                if (prev) lastResponseByModel.delete(modelKey)
                const errRec =
                  (data.error as Record<string, unknown> | undefined) ??
                  (data.response as { error?: Record<string, unknown> } | undefined)?.error ??
                  data
                const msg = String(errRec.message ?? errRec.msg ?? JSON.stringify(errRec))
                const code = String(errRec.code ?? errRec.type ?? "")
                const combined = `${msg} ${code}`
                const cat = /auth|401|403|unauthorized/i.test(combined)
                  ? "auth"
                  : /quota_exceeded|insufficient_quota|balance/i.test(combined)
                    ? "unknown"
                    : /rate|429/i.test(combined)
                      ? "rate_limit"
                      : /context_length|context[ _-]?(length|window)|maximum context|too many tokens|prompt is too long|input is too long/i.test(
                            combined,
                          )
                        ? "context_length_exceeded"
                        : "server"
                throw new ProviderError(cat, cat === "unknown" ? `402: ${msg}` : `${cat}: ${msg}`)
              }
              if (
                dtype === "response.completed" ||
                dtype === "completed" ||
                dtype === "response.incomplete"
              ) {
                sawCompletion = true
                const resp = data.response as
                  | { id?: unknown; usage?: unknown; incomplete_details?: { reason?: unknown } }
                  | undefined
                const rid = resp?.id ?? data.id
                if (!isSideCall) {
                  if (dtype === "response.incomplete") {
                    // Respons terpotong/terfilter tidak boleh menjadi jangkar delta turn berikutnya.
                    lastResponseByModel.delete(modelKey)
                  } else if (typeof rid === "string" && rid) {
                    lastResponseByModel.set(modelKey, {
                      responseId: rid,
                      sentCount: msgs.length,
                      prefix: [...msgs],
                      systemHash,
                      toolsHash,
                    })
                  }
                }
                const u = resp?.usage as
                  | {
                      input_tokens?: unknown
                      output_tokens?: unknown
                      total_tokens?: unknown
                      cached_tokens?: unknown
                      input_tokens_details?: { cached_tokens?: unknown }
                    }
                  | undefined
                if (
                  u &&
                  (u.input_tokens != null || u.output_tokens != null || u.total_tokens != null)
                ) {
                  const cached =
                    (u.input_tokens_details?.cached_tokens !== undefined
                      ? u.input_tokens_details.cached_tokens
                      : u.cached_tokens) ?? undefined
                  yield {
                    type: "extension",
                    kind: "usage",
                    data: {
                      inputTokens: typeof u.input_tokens === "number" ? u.input_tokens : undefined,
                      outputTokens:
                        typeof u.output_tokens === "number" ? u.output_tokens : undefined,
                      totalTokens: typeof u.total_tokens === "number" ? u.total_tokens : undefined,
                      cacheIncluded: true,
                      ...(typeof cached === "number" ? { cacheReadTokens: cached } : {}),
                    },
                  }
                }
                if (dtype === "response.incomplete") {
                  const incReason = String(resp?.incomplete_details?.reason ?? "")
                  for (const [, acc] of pendingCalls) {
                    yield* yieldCall(acc.id, acc.name, acc.chunks.join(""))
                  }
                  pendingCalls.clear()
                  pendingToolArgBytes = 0
                  if (incReason === "content_filter") {
                    yield { type: "extension", kind: "content_filter", data: {} }
                    if (!finished) {
                      finished = true
                      yield { type: "finish", reason: "stop" }
                    }
                  } else {
                    if (incReason === "max_output_tokens") {
                      yield {
                        type: "extension",
                        kind: "warning",
                        data: { text: "⚠ response truncated: hit max_output_tokens" },
                      }
                    }
                    if (!finished) {
                      finished = true
                      yield { type: "finish", reason: "length" }
                    }
                  }
                }
              }
              const reasoningText =
                (dtype === "response.reasoning_summary_text.delta" ||
                  dtype === "response.reasoning_text.delta") &&
                typeof data.delta === "string"
                  ? data.delta
                  : ""
              if (reasoningText) {
                yield { type: "extension", kind: "reasoning", data: { text: reasoningText } }
              }
              const rawDelta: unknown = (data.delta as unknown) ?? data
              const drec = (
                typeof rawDelta === "object" && rawDelta !== null
                  ? (rawDelta as Record<string, unknown>)
                  : {}
              ) as Record<string, unknown> & { output_text?: string }
              // Bentuk function_call Responses: item diumumkan via
              // output_item.added, argumen mengalir via
              // function_call_arguments.delta, item final via output_item.done.
              //Juga tangani bentuk ringkas satu-event {type:"function_call",...}
              // yang dipakai sebagian gateway.
              const item = data.item as
                | {
                    id?: unknown
                    type?: unknown
                    call_id?: unknown
                    name?: unknown
                    arguments?: unknown
                  }
                | undefined
              if (dtype === "response.output_item.added" && item?.type === "function_call") {
                const key =
                  typeof item.id === "string" && item.id
                    ? item.id
                    : typeof item.call_id === "string"
                      ? item.call_id
                      : `item_${pendingCalls.size}`
                const cid = typeof item.call_id === "string" && item.call_id ? item.call_id : key
                const prior = pendingCalls.get(key)
                if (prior) pendingToolArgBytes -= prior.argsBytes
                const initialArgs = typeof item.arguments === "string" ? item.arguments : ""
                const chunks: string[] = []
                const boundedArgs = pushToolArgumentChunk(
                  chunks,
                  0,
                  initialArgs,
                  pendingToolArgBytes,
                  "Responses",
                )
                pendingToolArgBytes = boundedArgs.pendingBytes
                pendingCalls.set(key, {
                  id: cid,
                  name: typeof item.name === "string" ? item.name : "",
                  chunks,
                  argsBytes: boundedArgs.bytes,
                })
              } else if (dtype === "response.function_call_arguments.delta") {
                const key =
                  typeof data.item_id === "string" && data.item_id
                    ? data.item_id
                    : pendingCalls.size === 1
                      ? [...pendingCalls.keys()][0]!
                      : ""
                const acc = pendingCalls.get(key)
                if (acc && typeof data.delta === "string") {
                  const boundedArgs = pushToolArgumentChunk(
                    acc.chunks,
                    acc.argsBytes,
                    data.delta,
                    pendingToolArgBytes,
                    "Responses",
                  )
                  acc.argsBytes = boundedArgs.bytes
                  pendingToolArgBytes = boundedArgs.pendingBytes
                }
              } else if (dtype === "response.output_item.done" && item?.type === "function_call") {
                const key =
                  typeof item.id === "string" && pendingCalls.has(item.id)
                    ? item.id
                    : pendingCalls.size === 1
                      ? [...pendingCalls.keys()][0]!
                      : ""
                const acc = pendingCalls.get(key)
                const id = (typeof item.call_id === "string" && item.call_id) || acc?.id || key
                const name = (typeof item.name === "string" && item.name) || acc?.name || ""
                const argsRaw =
                  (typeof item.arguments === "string" && item.arguments) ||
                  acc?.chunks.join("") ||
                  ""
                pendingCalls.delete(key)
                if (acc) pendingToolArgBytes -= acc.argsBytes
                if (name) yield* yieldCall(id, name, argsRaw)
              } else if (data.type === "function_call" && typeof data.name === "string") {
                const id =
                  typeof data.call_id === "string"
                    ? data.call_id
                    : typeof data.id === "string"
                      ? data.id
                      : data.name
                yield* yieldCall(
                  id,
                  data.name,
                  typeof data.arguments === "string" ? data.arguments : "",
                )
              }
              // Abaikan event lifecycle/summary `.done`/`.added` agar teks utuh di
              // `response.output_text.done` tidak digandakan setelah `.delta`.
              const isNonDeltaEvent =
                typeof dtype === "string" &&
                (dtype.endsWith(".done") ||
                  dtype.endsWith(".added") ||
                  dtype === "response.created" ||
                  dtype === "response.in_progress" ||
                  dtype === "response.completed" ||
                  dtype === "completed" ||
                  dtype === "response.incomplete" ||
                  dtype.startsWith("response.function_call") ||
                  dtype.startsWith("response.reasoning") ||
                  dtype === "function_call")
              const text =
                reasoningText || isNonDeltaEvent
                  ? undefined
                  : ((typeof rawDelta === "string" ? rawDelta : undefined) ??
                    drec.text ??
                    drec.content ??
                    drec.output_text)
              if (typeof text === "string" && text) yield { type: "text", text }
              const finish =
                (data as { finish_reason?: string }).finish_reason ??
                (drec as { finish_reason?: string }).finish_reason
              if (finish) {
                finished = true
                yield {
                  type: "finish",
                  reason:
                    finish === "length"
                      ? "length"
                      : finish === "tool_calls"
                        ? "tool_calls"
                        : "stop",
                }
              }
            }
            idx = buf.indexOf("\n")
          }
        }
      } finally {
        if (!reachedEof) await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
      if (!finished && !sawCompletion) {
        throw new ProviderError(
          "network",
          "Responses stream ended without completion or finish_reason",
        )
      }
      for (const [, acc] of pendingCalls) {
        yield* yieldCall(acc.id, acc.name, acc.chunks.join(""))
      }
      pendingCalls.clear()
      pendingToolArgBytes = 0
      if (!finished) yield { type: "finish", reason: "stop" }
    },
  }
  return provider
}
