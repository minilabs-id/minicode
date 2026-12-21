// OpenAI-compatible provider adapter. Covers OpenAI, OpenRouter, Ollama,
// DeepSeek, vLLM, and any other /chat/completions endpoint. Lives OUTSIDE the
// kernel; implements the ModelProvider contract.

import { ProviderError } from "../core/errors.ts";
import type { ModelProvider, ProviderEvent, StreamRequest } from "../core/provider.ts";
import type { ToolSchema } from "../core/tool.ts";
import type { Content, Message } from "../core/types.ts";

// HOST seam (F2): byte bounds SSE — sejajar LIMITS.PROVIDER_SSE_FRAME_MAX_BYTES
// (16MB) dan LIMITS.PROVIDER_SSE_TOTAL_MAX_BYTES (64MB) di sisi host. Vendor
// self-contained, tak impor src/; nilai diduplikasi sengaja (single source di
// host tetap src/constants.ts — ini salinan wire-level).
const MAX_FRAME_BYTES = 16_777_216;
const MAX_TOTAL_BYTES = 67_108_864;

// Provider-metadata side-map: toolCallId -> extra provider payload (e.g.
// Gemini thought_signature / extra_content). It must NOT travel inside
// `args` — the executor rejects unknown properties (all schemas are
// additionalProperties:false), so smuggling it there fails validation.
// Side-map keeps args clean; consume-once + cap so long sessions can't leak.
// The map lives per provider INSTANCE (inside createOpenAICompatProvider):
// a module-level map would be shared across concurrent sessions, and
// index-based fallback ids (`call_0`) could then echo one session's metadata
// into another session's history replay.

/** Sniff a well-known image format from magic bytes; undefined when unknown. */
function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  return undefined;
}

/** Configuration for an OpenAI-compatible chat completions endpoint. */
export interface OpenAICompatConfig {
  /** Adapter id reported on the ModelProvider. Defaults to "openai-compat". */
  id?: string;
  /** Base URL of the API, e.g. "https://api.openai.com/v1". Trailing slashes are trimmed. */
  baseUrl: string;
  /** Models this endpoint serves (used by the runtime for routing). */
  models: readonly string[];
  /** Model used when a request carries none. */
  defaultModel?: string;
  /** Bearer token; omitted entirely when absent (e.g. local endpoints). */
  apiKey?: string;
  /** Optional dynamic token resolver (mis. OAuth refresh pada sesi berhari-hari). */
  getApiKey?: () => Promise<string | undefined>;
  /** Optional forced token refresh callback saat HTTP 401 sebelum retry 1x. */
  refreshApiKey?: () => Promise<string | undefined>;
  /** Extra headers; these override the default content-type/authorization. */
  headers?: Readonly<Record<string, string>>;
  /**
   * Send stream_options.include_usage (P4). Some strict OpenAI-compat
   * endpoints reject the unknown field with 400; when enabled the adapter
   * retries once without it. Defaults to true.
   */
  includeUsage?: boolean;
  /** Generic reasoning effort knob — mapped per-wire (openai reasoning_effort, anthropic thinking). */
  reasoningEffort?: string;
  /** Per-model reasoning overrides; provider-wide effort remains the fallback. */
  reasoningEfforts?: Readonly<Record<string, string>>;
  /**
   * Seberapa jauh `reasoning_content` assistant dipantulkan ulang ke history.
   * Default `current-turn`: hanya setelah user terakhir (tool-loop turn aktif),
   * sehingga reasoning turn lama tidak membengkakkan prompt atau memicu model
   * reasoning-only yang berakhir kosong. `all` = perilaku lama (provider seperti
   * b.ai yang mewajibkan echo seluruh history); `none` = jangan pernah echo.
   * Override env: MINICORE_REASONING_HISTORY (fallback MINICODE_REASONING_HISTORY).
   */
  reasoningHistory?: "current-turn" | "all" | "none";
}

/**
 * Build a ModelProvider for any OpenAI-compatible /chat/completions endpoint.
 * Wire errors are normalized to ProviderError categories; network-level
 * failures (DNS, connection refused) surface as `ProviderError("network")`;
 * user aborts propagate as-is so the kernel can map them to `aborted`.
 */
export function createOpenAICompatProvider(config: OpenAICompatConfig): ModelProvider {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const endpoint = `${baseUrl}/chat/completions`;
  const reasoningHistory = resolveReasoningHistory(config.reasoningHistory);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "accept": "text/event-stream",
    ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    ...config.headers,
  };

  // Per-instance provider-metadata side-map (see comment at top of file).
  const providerMetaByCallId = new Map<string, unknown>();
  function stashProviderMeta(id: string, meta: unknown): void {
    if (!id || meta == null) return;
    providerMetaByCallId.set(id, meta);
    // Cap: drop the oldest entry when a very long session piles up.
    if (providerMetaByCallId.size > 500) {
      const first = providerMetaByCallId.keys().next();
      if (!first.done) providerMetaByCallId.delete(first.value);
    }
  }
  function peekProviderMeta(id: string): unknown {
    return providerMetaByCallId.get(id);
  }

  const provider: ModelProvider & { readonly kind: "openai-compat" } = {
    id: config.id ?? "openai-compat",
    kind: "openai-compat",
    models: config.models,
    async *stream(request: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
      const includeUsage = config.includeUsage ?? true;
      const consumedMetaIds: string[] = [];
      const buildBody = (withUsage: boolean): string => {
        consumedMetaIds.length = 0;
        const wireMessages = toMessages(
          request.messages,
          (id) => {
            const meta = peekProviderMeta(id);
            if (meta != null) consumedMetaIds.push(id);
            return meta;
          },
          // Panggilan sampingan (kompaksi/judul) tidak butuh reasoning history.
          request.disableThinking ? "none" : reasoningHistory,
        );
        // Kirim system prompt secara native dengan role "system" (OpenAI Chat Completions),
        // bukan diselipkan sebagai pesan user di router. Hindari duplikasi bila pesan awal
        // sudah membawa role "system".
        const hasLeadingSystem =
          request.messages.length > 0 &&
          (request.messages[0] as { role?: string }).role === "system";
        const messages =
          request.system?.trim() && !hasLeadingSystem
            ? [{ role: "system", content: request.system }, ...wireMessages]
            : wireMessages;
        const requestedModel = request.model ?? config.defaultModel ?? config.models[0] ?? "";
        const qualifiedPrefix = `${config.id ?? "openai-compat"}::`;
        const modelKey = requestedModel.startsWith(qualifiedPrefix)
          ? requestedModel.slice(qualifiedPrefix.length)
          : requestedModel;
        const reasoningEffort =
          config.reasoningEfforts?.[modelKey] ??
          config.reasoningEfforts?.[requestedModel] ??
          config.reasoningEffort;
        return JSON.stringify({
          model: request.model ?? config.defaultModel ?? config.models[0],
          // Pagu output opsional (seam aditif `StreamRequest.maxTokens`).
          // Tanpa ini panggilan sampingan seperti summarizer kompaksi boleh
          // mengalir tanpa batas dan menabrak setiap watchdog waktu.
          ...(request.maxTokens !== undefined && request.maxTokens > 0
            ? { max_tokens: request.maxTokens }
            : {}),
          messages,
          tools: request.tools?.length ? toTools(request.tools) : undefined,
          stream: true,
          // JSON.stringify drops undefined keys, so the field is omitted entirely.
          stream_options: withUsage ? { include_usage: true } : undefined,
          // DeepSeek-style thinking: provider seperti b.ai butuh reasoning_content
          // di history saat thinking aktif. OFF via env agar multi-turn aman.
          // MINICORE_THINKING adalah nama resmi; MINICODE_THINKING (brand lama)
          // dipertahankan sebagai fallback kompatibilitas.
          ...((process.env.MINICORE_THINKING ?? process.env.MINICODE_THINKING) === "off" ? { enable_thinking: false } : {}),
          ...(reasoningEffort && !request.disableThinking ? { reasoning_effort: reasoningEffort } : {}),
        });
      };
      const resolveHeaders = async (forceRefresh = false): Promise<Record<string, string>> => {
        let token: string | undefined;
        if (forceRefresh && config.refreshApiKey) {
          token = (await config.refreshApiKey().catch(() => undefined)) ?? undefined;
        }
        if (!token && config.getApiKey) {
          token = (await config.getApiKey().catch(() => undefined)) ?? undefined;
        }
        token ??= config.apiKey;
        return {
          "content-type": "application/json",
          "accept": "text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...config.headers,
        };
      };
      let reqHeaders = config.getApiKey || config.refreshApiKey ? await resolveHeaders(false) : headers;
      let body = buildBody(includeUsage);
      let response = await fetchOrThrow(endpoint, reqHeaders, body, signal);
      if (!response.ok && response.status === 401 && config.refreshApiKey) {
        await response.body?.cancel().catch(() => {});
        reqHeaders = await resolveHeaders(true);
        response = await fetchOrThrow(endpoint, reqHeaders, body, signal);
      }
      // P4: strict OpenAI-compat endpoints reject the unknown stream_options
      // field with 400. Retry once without it; a second 400 is a real error.
      if (!response.ok && includeUsage && response.status === 400) {
        await response.body?.cancel().catch(() => {});
        body = buildBody(false);
        response = await fetchOrThrow(endpoint, reqHeaders, body, signal);
      }
      if (!response.ok) {
        const text = await readCappedErrorBody(response, 64 * 1024);
        throw toProviderError(response.status, text, response.headers);
      }
      if (!response.body) throw new ProviderError("network", "empty response body");
      // Konsumsi side-map metadata hanya setelah endpoint menerima payload.
      for (const id of consumedMetaIds) providerMetaByCallId.delete(id);

      const calls = new Map<number, { id: string; name: string; args: string }>();
      const order: number[] = [];
      // A non-conforming provider may repeat finish_reason across chunks; emit
      // the accumulated tool calls and the finish event only once, otherwise
      // the kernel would see (and execute) the same tool call twice.
      let finished = false;
      let emittedText = false;
      let emittedToolCalls = false;
      const flushCalls = function* (): Generator<ProviderEvent> {
        for (const index of order) {
          const acc = calls.get(index) as unknown as { id: string; name: string; args: string; _extra?: unknown };
          if (!acc || !acc.name) continue;
          // Argumen kosong ("") pada tool tanpa parameter harus menjadi {}, bukan ""
          // (sejajar sse-bounds.ts), supaya validateArgs tidak menolak "expected an object".
          let args: unknown = {};
          if (acc.args.trim()) {
            try {
              args = JSON.parse(acc.args);
            } catch {
              args = { raw: acc.args };
            }
          }
          // Args stay clean (the executor rejects unknown properties);
          // provider metadata is filed in the side-map by call id.
          const callId = acc.id || `call_${index}`;
          if (acc._extra != null) stashProviderMeta(callId, acc._extra);
          emittedToolCalls = true;
          yield { type: "tool_call", id: callId, name: acc.name, args };
        }
      };
      const sseState: { sawDone: boolean; sawMalformed: boolean } = { sawDone: false, sawMalformed: false };
      for await (const chunk of sse(response.body, signal, sseState)) {
        if (chunk.error && (typeof chunk.error === "object" || typeof chunk.error === "string")) {
          const e = typeof chunk.error === "object" ? (chunk.error as Record<string, unknown>) : { message: String(chunk.error) };
          const msg = String(e.message ?? e.msg ?? JSON.stringify(chunk.error));
          const c = String(e.code ?? e.type ?? "");
          const combined = `${msg} ${c}`;
          const cat = /auth|401|403/i.test(combined)
            ? "auth"
            : /quota_exceeded|insufficient_quota|balance/i.test(combined)
              ? "unknown"
              : /rate|429/i.test(combined)
                ? "rate_limit"
                : /context/i.test(msg)
                  ? "context_length_exceeded"
                  : "server";
          throw new ProviderError(cat, cat === "unknown" ? `402: ${msg}` : `${cat === "server" ? "server error" : cat}: ${msg}`);
        }
        const usage = chunk.usage as {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          // Fase 7: cache-hit alias (prompt_tokens_details.cached_tokens / cached_tokens).
          prompt_tokens_details?: { cached_tokens?: number };
          cached_tokens?: number;
        } | undefined;
        // P8 + race: beberapa provider (b.ai dll) mengirim `usage` pada chunk
        // TERAKHIR setelah finish_reason. Jangan di-drop karena `finished`.
        if (usage && (usage.prompt_tokens != null || usage.completion_tokens != null || usage.total_tokens != null)) {
          const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens;
          yield {
            type: "extension",
            kind: "usage",
            data: {
              inputTokens: usage.prompt_tokens,
              outputTokens: usage.completion_tokens,
              totalTokens: usage.total_tokens,
              cacheIncluded: true,
              ...(typeof cached === "number" ? { cacheReadTokens: cached } : {}),
            },
          };
        }
        if (finished) {
          const postTool = (chunk as { choices?: Array<{ delta?: Record<string, unknown> }> }).choices?.[0]?.delta?.tool_calls;
          if (Array.isArray(postTool)) throw new ProviderError("network", "tool deltas after finish_reason");
          continue;
        }
        const choices = chunk.choices as
          | Array<{ delta?: Record<string, unknown>; finish_reason?: string | null }>
          | undefined;
        const first = choices?.[0];
        if (!first) continue;
        const delta = first.delta ?? {};
        // Beberapa provider (mis. b.ai/Gemini) mengirim chunk berisi content
        // SETELAH finish_reason — jangan di-forward (kernel tolak event setelah finish).
        const content = delta.content;
        if (!finished && typeof content === "string" && content.length > 0) {
          emittedText = true;
          yield { type: "text", text: content };
        }
        // Reasoning is surfaced as an extension event, never a kernel
        // primitive. Handles DeepSeek-style delta.reasoning_content (string or
        // content-part array) and OpenAI o-series delta.reasoning (string).
        const rawReasoning = (delta as { reasoning_content?: unknown; reasoning?: unknown }).reasoning_content ??
          (delta as { reasoning?: unknown }).reasoning;
        let reasoningText: string | undefined;
        if (typeof rawReasoning === "string") reasoningText = rawReasoning;
        else if (Array.isArray(rawReasoning)) {
          reasoningText = (rawReasoning as Array<{ type?: string; text?: unknown }>)
            .filter((part) => part?.type === "text" && typeof part.text === "string")
            .map((part) => part.text as string)
            .join("");
        }
        if (!finished && reasoningText && reasoningText.length > 0) {
          yield { type: "extension", kind: "reasoning", data: { text: reasoningText } };
        }
        const toolDeltas = delta.tool_calls;
        if (Array.isArray(toolDeltas)) {
          // A conforming provider sends every tool delta before finish_reason.
          // Deltas that arrive after `finished` would be accumulated but never
          // emitted, silently turning a broken stream into an empty success;
          // fail loud as a retryable network error instead.
          if (finished) {
            throw new ProviderError("network", "tool deltas after finish_reason");
          }
          for (const td of toolDeltas as Array<Record<string, unknown>>) {
            const index = Number(td.index ?? 0);
            const acc = calls.get(index) ?? { id: "", name: "", args: "" };
            calls.set(index, acc);
            if (order.indexOf(index) < 0) order.push(index);
            if (typeof td.id === "string" && td.id) acc.id = td.id;
            // Preserve provider metadata (thought_signature / extra_content)
            // verbatim in the side-map — never in args — for echo on
            // history replay in toMessages.
            const extra =
              (td as Record<string, unknown>).extra_content ??
              (td as Record<string, unknown>).thought_signature ??
              (td as Record<string, unknown>).providerMeta;
            if (extra != null) (acc as Record<string, unknown>)._extra = extra;
            const fnExtra =
              (td.function as Record<string, unknown> | undefined)?.extra_content ??
              (td.function as Record<string, unknown> | undefined)?.thought_signature;
            if (fnExtra != null) (acc as Record<string, unknown>)._extra = fnExtra;
            const fn = td.function as { name?: unknown; arguments?: unknown } | undefined;
            if (fn) {
              // A tool name is never split across deltas (only `arguments` is),
              // and some providers repeat the full name on every chunk. Take the
              // first non-empty name instead of concatenating, which used to
              // turn a repeated name into "echoecho" (unknown tool error).
              if (typeof fn.name === "string" && fn.name) acc.name = acc.name || fn.name;
              if (typeof fn.arguments === "string") acc.args += fn.arguments;
            }
          }
        }
        if (!finished && first.finish_reason) {
          // Payload SSE yang gagal di-decode berarti sebagian teks/finish_reason
          // hilang: jangan diterima sebagai jawaban sukses parsial.
          if (sseState.sawMalformed) {
            throw new ProviderError("network", "OpenAI-compat SSE stream contained malformed JSON payload");
          }
          finished = true;
          yield* flushCalls();
          // P6: content_filter (OpenAI safety filter) must not be invisible as
          // a plain "stop" — surface it as an extension event so observers can
          // distinguish a blocked response from a normal completion.
          if (first.finish_reason === "content_filter") {
            yield { type: "extension", kind: "content_filter", data: {} };
          }
          const mappedReason = mapFinishReason(first.finish_reason);
          // Jawaban kosong (mis. model hanya mengeluarkan reasoning lalu finish
          // stop) bukan penyelesaian sah. Tanpa guard ini kernel menandai turn
          // `completed` senyap tanpa teks/tool dan user tidak melihat kegagalan.
          if (
            (mappedReason === "stop" || mappedReason === "tool_calls") &&
            !emittedText &&
            !emittedToolCalls
          ) {
            throw new ProviderError(
              "server",
              "provider returned an empty response (no text or tool calls)",
            );
          }
          yield { type: "finish", reason: mappedReason };
        }
      }
      // Provider quirky bisa berakhir tanpa finish_reason (mis. [DONE] langsung).
      // Jika sudah ada tool delta terakumulasi, flush dulu + finish("tool_calls")
      // agar tool call tidak hilang diam-diam.
      if (!finished) {
        if (!sseState.sawDone) {
          throw new ProviderError("network", "OpenAI-compat SSE stream ended without finish reason or [DONE]");
        }
        // Stream yang memuat payload rusak tidak boleh ditutup sebagai stop
        // sintetis (jawaban parsial tampak sukses).
        if (sseState.sawMalformed) {
          throw new ProviderError("network", "OpenAI-compat SSE stream contained malformed JSON payload");
        }
        const hasCalls = order.some((index) => Boolean(calls.get(index)?.name));
        yield* flushCalls();
        if (!hasCalls && !emittedText && !emittedToolCalls) {
          throw new ProviderError(
            "server",
            "provider returned an empty response (no text or tool calls)",
          );
        }
        yield { type: "finish", reason: hasCalls ? "tool_calls" : "stop" };
      }
    },
  };
  return provider;
}

/**
 * [Audit 2026-12-02] OpenAI Chat Completions TIDAK menerima gambar di role
 * `tool` (spec: content hanya string/teks). Cline memakai pola produksi:
 * tool-result menjadi teks + placeholder, lalu synthetic `user` message
 * membawa gambarnya. Kita ikuti pola itu, tetapi synthetic user dibuat SEKALI
 * per run tool berurutan agar semua tool result paralel tetap mendahului pesan
 * non-tool (syarat OpenAI).
 */
const TOOL_IMAGE_PLACEHOLDER = "[image omitted from tool result: see the following user message]"

interface ToolImage {
  readonly name?: string
  readonly mime: string
  readonly bytes: Uint8Array
}

function toolMessageWire(message: Extract<Message, { role: "tool" }>): {
  wire: unknown
  images: readonly ToolImage[]
} {
  const content = (message as unknown as { content: unknown }).content
  const base = { role: "tool", tool_call_id: message.toolCallId }
  // Biner: gambar → placeholder + user; biner lain → placeholder teks biasa.
  if (content instanceof Uint8Array) {
    const mime = sniffImageMime(content)
    if (mime) {
      return {
        wire: { ...base, content: [{ type: "text", text: TOOL_IMAGE_PLACEHOLDER }] },
        images: [{ name: message.name, mime, bytes: content }],
      }
    }
    return { wire: { ...base, content: `[binary: ${content.byteLength} bytes]` }, images: [] }
  }
  // Content part[]: teks tetap di tool, gambar dipindah ke user.
  if (Array.isArray(content)) {
    const texts: { type: "text"; text: string }[] = []
    const images: ToolImage[] = []
    for (const part of content) {
      const p = part as { type?: string; text?: string; mime?: string; data?: Uint8Array }
      if (p?.type === "text" && typeof p.text === "string") {
        texts.push({ type: "text", text: p.text })
      } else if (p?.type === "image" && p.data instanceof Uint8Array) {
        images.push({
          name: message.name,
          mime: p.mime ?? sniffImageMime(p.data) ?? "image/png",
          bytes: p.data,
        })
      }
    }
    if (images.length === 0) {
      return {
        wire: { ...base, content: texts.length > 0 ? texts : JSON.stringify(content) },
        images: [],
      }
    }
    return {
      wire: { ...base, content: [...texts, { type: "text", text: TOOL_IMAGE_PLACEHOLDER }] },
      images,
    }
  }
  return {
    wire: { ...base, content: typeof content === "string" ? content : JSON.stringify(content) },
    images: [],
  }
}

function syntheticImageUser(images: readonly ToolImage[]): unknown {
  const content: unknown[] = []
  for (const image of images) {
    const label = image.name
      ? `Image from tool "${image.name}" (${image.mime}, ${image.bytes.byteLength} bytes):`
      : `Image from tool result (${image.mime}, ${image.bytes.byteLength} bytes):`
    content.push({ type: "text", text: label })
    content.push({
      type: "image_url",
      image_url: { url: `data:${image.mime};base64,${bytesToBase64(image.bytes)}` },
    })
  }
  return { role: "user", content }
}

function resolveReasoningHistory(
  configured: "current-turn" | "all" | "none" | undefined,
): "current-turn" | "all" | "none" {
  if (configured === "current-turn" || configured === "all" || configured === "none") {
    return configured
  }
  const raw = (process.env.MINICORE_REASONING_HISTORY ?? process.env.MINICODE_REASONING_HISTORY ?? "")
    .trim()
    .toLowerCase()
  if (raw === "all" || raw === "none" || raw === "current-turn") return raw
  return "current-turn"
}

function toMessages(
  messages: readonly Message[],
  takeMeta: (id: string) => unknown,
  reasoningHistory: "current-turn" | "all" | "none" = "current-turn",
): unknown[] {
  const out: unknown[] = []
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user") {
      lastUserIndex = i
      break
    }
  }
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!
    if (message.role !== "tool") {
      const includeReasoning =
        reasoningHistory === "all" ||
        (reasoningHistory === "current-turn" && i > lastUserIndex)
      out.push(toNonToolWire(message, takeMeta, includeReasoning))
      continue
    }
    // Kumpulkan run tool berurutan; synthetic user baru boleh setelah run
    // selesai agar semua tool_result paralel mendahului pesan non-tool.
    const images: ToolImage[] = []
    while (i < messages.length && messages[i]!.role === "tool") {
      const { wire, images: found } = toolMessageWire(
        messages[i] as Extract<Message, { role: "tool" }>,
      )
      out.push(wire)
      images.push(...found)
      i++
    }
    i--
    if (images.length > 0) out.push(syntheticImageUser(images))
  }
  return out
}

function toNonToolWire(
  message: Message,
  takeMeta: (id: string) => unknown,
  includeReasoning = true,
): unknown {
  if ((message as { role: string }).role === "system") {
    return {
      role: "system",
      content: toContent((message as unknown as { content: Content }).content),
    }
  }
  switch (message.role) {
    case "user":
      return { role: "user", content: toContent(message.content) }
    case "assistant":
      return {
        role: "assistant",
        content: toContent(message.content),
        // DeepSeek-style thinking: provider butuh reasoning_content di history
        // saat thinking mode aktif, agar multi-turn tidak 400. Default hanya
        // tool-loop turn aktif (`includeReasoning`) — reasoning turn lama yang
        // dipantulkan ulang membengkakkan prompt dan memicu model tertentu
        // membalas reasoning-only yang berakhir kosong.
        ...(includeReasoning && (message as { reasoning?: string }).reasoning
          ? { reasoning_content: (message as { reasoning?: string }).reasoning }
          : {}),
        tool_calls: message.toolCalls?.length
          ? message.toolCalls.map((call) => {
              // Echo provider metadata from the side-map (consume-once);
              // args are sent exactly as received, with no hidden keys.
              const extra = takeMeta(call.id)
              return {
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
                ...(extra != null ? { extra_content: extra } : {}),
              }
            })
          : undefined,
      }
    default:
      return { role: message.role, content: "" }
  }
}


function toContent(content: Content): unknown {
  if (typeof content === "string") return content;
  const parts: unknown[] = [];
  for (const part of content) {
    if (part.type === "text") parts.push({ type: "text", text: part.text });
    else parts.push({ type: "image_url", image_url: { url: `data:${part.mime};base64,${bytesToBase64(part.data)}` } });
  }
  return parts;
}

function bytesToBase64(bytes: Uint8Array): string {
  // btoa rejects inputs beyond ~0x80000000 bytes in some engines, and one giant
  // string concat is wasteful for multi-MB images. Chunk the input. The chunk
  // size is a multiple of 3 so every chunk ends on a base64 group boundary:
  // concatenating the raw outputs reproduces the whole-buffer encoding exactly
  // (only the final chunk carries '=' padding, which is then the correct
  // padding for the whole buffer). A non-multiple-of-3 chunk size breaks the
  // alignment and produces invalid base64 — see the chunked-base64 test.
  let out = "";
  const chunk = 0x7fe0; // 32736 = 10912 × 3
  for (let i = 0; i < bytes.length; i += chunk) {
    let part = "";
    const end = Math.min(i + chunk, bytes.length);
    for (let j = i; j < end; j++) part += String.fromCharCode(bytes[j]!);
    out += btoa(part);
  }
  return out;
}

function toTools(tools: readonly ToolSchema[]): unknown[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function mapFinishReason(reason: string): "stop" | "tool_calls" | "length" | "error" {
  if (reason === "tool_calls" || reason === "function_call") return "tool_calls";
  if (reason === "length" || reason === "max_tokens") return "length";
  if (
    reason === "stop" ||
    reason === "end_turn" ||
    reason === "stop_sequence" ||
    reason === "content_filter"
  ) {
    return "stop";
  }
  // Alasan tak dikenal (mis. "error", "malformed_function_call") tidak boleh
  // menyamar sebagai stop yang sukses; kernel menangani "error" sebagai gagal.
  return "error";
}

async function fetchOrThrow(url: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<Response> {
  // Network-level failures (DNS, refused, dropped) must surface as a
  // retryable ProviderError("network"), not a raw TypeError that the kernel
  // would later guess at as "unknown". A user abort is not a network failure:
  // propagate the AbortError as-is so the kernel maps it to AgentError aborted.
  try {
    return await fetch(url, { method: "POST", headers, body, signal });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new ProviderError("network", error instanceof Error ? error.message : String(error));
  }
}

async function readCappedErrorBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return response.text().catch(() => "");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let total = 0;
  let reachedEof = false;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      const room = maxBytes - total;
      const slice = value.byteLength > room ? value.subarray(0, room) : value;
      out += decoder.decode(slice, { stream: true });
      total += slice.byteLength;
      if (total >= maxBytes) break;
    }
    out += decoder.decode();
    return out;
  } catch {
    return out;
  } finally {
    if (!reachedEof) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const STREAM_ACTIVITY_SYMBOL = Symbol.for("minicode.streamActivity");

function notifyStreamActivity(signal: AbortSignal): void {
  try {
    const fn = (signal as unknown as Record<symbol, unknown>)[STREAM_ACTIVITY_SYMBOL];
    if (typeof fn === "function") (fn as () => void)();
  } catch {}
}

const utf8Encoder = new TextEncoder();
function utf8ByteLength(s: string): number {
  return s.length * 3 <= MAX_FRAME_BYTES ? s.length : utf8Encoder.encode(s).byteLength;
}

async function* sse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  state?: { sawDone: boolean; sawMalformed: boolean },
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBytes = 0;
  let reachedEof = false;
  // Abort pada fetch tidak selalu membatalkan reader.read() yang sedang
  // menunggu di semua runtime; panggil reader.cancel() eksplisit saat abort.
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    reader.releaseLock();
    throw new DOMException("aborted", "AbortError");
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      const { done, value } = await reader.read();
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      if (done) {
        reachedEof = true;
        break;
      }
      // Beritahu guard stream host bahwa koneksi mengirim byte (termasuk
      // komentar keepalive `: OPENROUTER PROCESSING` / `: ping`).
      if (value.byteLength > 0) notifyStreamActivity(signal);
      // HOST seam (F2): byte bounds. Sebelumnya stream menumpuk baris tanpa batas
      // sehingga satu `data:` raksasa (upstream rusak/hostil) di-buffer + JSON.parse
      // sebelum guard host sempat memotong event yang sudah ter-decode → OOM.
      totalBytes += value.byteLength;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw new ProviderError("invalid_request", "SSE stream exceeds total byte limit");
      }
      const prevLen = buffer.length;
      buffer += decoder.decode(value, { stream: true });
      let scanFrom = Math.max(0, prevLen);
      let lineStart = 0;
      let index: number;
      while ((index = buffer.indexOf("\n", scanFrom)) >= 0) {
        const line = buffer.slice(lineStart, index).replace(/\r$/, "");
        lineStart = index + 1;
        scanFrom = lineStart;
        if (utf8ByteLength(line) > MAX_FRAME_BYTES) {
          throw new ProviderError("invalid_request", "SSE frame exceeds byte limit");
        }
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") {
          if (state) state.sawDone = true;
          return;
        }
        if (payload) {
          try {
            yield JSON.parse(payload) as Record<string, unknown>;
          } catch {
            // Baris SSE lengkap per newline: payload rusak tidak akan
            // "diselesaikan" chunk berikutnya. Tandai agar stream tidak
            // ditutup sebagai sukses sintetis di akhir.
            if (state) state.sawMalformed = true;
          }
        }
      }
      if (lineStart > 0) buffer = buffer.slice(lineStart);
      // Satu baris tak-berakhir yang tumbuh melebihi cap frame = runaway buffer.
      if (utf8ByteLength(buffer) > MAX_FRAME_BYTES) {
        throw new ProviderError("invalid_request", "SSE frame exceeds byte limit");
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    // HOST seam (F2): cancel (bukan hanya releaseLock) agar exit prematur /
    // [DONE] melepas body & koneksi, bukan membiarkannya menggantung.
    if (!reachedEof) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function toProviderError(status: number, body: string, headers: Headers): ProviderError {
  const detail = body.slice(0, 500);
  const retryAfterMs = parseRetryAfter(headers.get("retry-after"));
  if (status === 429) {
    return new ProviderError("rate_limit", `rate limited (${status}): ${detail}`, retryAfterMs);
  }
  if (status === 401 || status === 403) return new ProviderError("auth", `auth failed (${status}): ${detail}`);
  if (status === 400 || status === 404 || status === 422) {
    // Providers phrase context overflow differently: OpenAI "maximum context
    // length", OpenRouter-style "context_length_exceeded", Anthropic "prompt
    // is too long", Gemini-style "input is too long". Missing a phrase turns
    // a compact-and-retry case into a terminal invalid_request throw.
    const lower = body.toLowerCase();
    const isContext = ["context_length", "context length", "maximum context", "prompt is too long", "input is too long"].some((phrase) =>
      lower.includes(phrase),
    );
    return new ProviderError(isContext ? "context_length_exceeded" : "invalid_request", `${status}: ${detail}`);
  }
  if (status >= 500) return new ProviderError("server", `server error (${status}): ${detail}`);
  return new ProviderError("unknown", `${status}: ${detail}`);
}

/**
 * Parse a `Retry-After` header in either RFC form — delta-seconds ("120")
 * or HTTP-date ("Wed, 21 Oct 2026 07:28:00 GMT") — into milliseconds from
 * now. Returns undefined when absent or unparsable; a past date yields 0.
 */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1_000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}
