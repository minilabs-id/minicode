// Token estimation: an injectable policy. The kernel's default is a plain
// chars/4 heuristic — swap it per model without touching the kernel.
// Truncation in executor.ts must stay in the same unit as this heuristic, so
// the chars-per-token factor lives here as the single source of truth.

import type { ToolSchema } from "./tool.ts";
import type { Content, Message } from "./types.ts";

export const DEFAULT_CHARS_PER_TOKEN = 4;

export type TokenEstimator = ((text: string) => number) & {
  /** Kunci cache deterministik opsional agar estimasi pesan/skema bisa di-memoisasi O(1). */
  cacheKey?: () => string;
};

export const defaultTokenEstimator: TokenEstimator = Object.assign(
  (text: string) => Math.ceil(text.length / DEFAULT_CHARS_PER_TOKEN),
  { cacheKey: () => "minicore:default:v1" },
);

// Cache O(1) per referensi Message/ToolSchema untuk estimator deterministik yang
// menyediakan `cacheKey()`. Estimator tanpa `cacheKey` (mis. closure stateful di
// test) selalu dihitung ulang tanpa menyentuh cache.
const MAX_CACHE_KEYS_PER_ITEM = 6;
const msgTokenCache = new WeakMap<Message, Map<string, number>>();
const toolTokenCache = new WeakMap<ToolSchema, Map<string, number>>();
const sysTokenCache = new Map<string, { text: string; tokens: number }>();

function cacheGet<K extends object>(map: WeakMap<K, Map<string, number>>, item: K, key: string): number | undefined {
  return map.get(item)?.get(key);
}

function cacheSet<K extends object>(map: WeakMap<K, Map<string, number>>, item: K, key: string, value: number): void {
  let byKey = map.get(item);
  if (!byKey) {
    byKey = new Map();
    map.set(item, byKey);
  }
  if (!byKey.has(key) && byKey.size >= MAX_CACHE_KEYS_PER_ITEM) {
    const oldest = byKey.keys().next();
    if (!oldest.done) byKey.delete(oldest.value);
  }
  byKey.set(key, value);
}

export function contentToText(content: Content): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : `[image:${part.mime}]`)).join("\n");
}

/**
 * Token estimate for inline image bytes. The text placeholder above would
 * price a 100KB image at ~15 tokens, hiding it from budget pressure until
 * the context genuinely overflows — so image parts are priced from their
 * base64 wire size instead.
 */
export function estimateImageTokens(byteLength: number): number {
  return Math.ceil(Math.ceil((byteLength * 4) / 3) / DEFAULT_CHARS_PER_TOKEN);
}

/**
 * [Audit 2026-12-02] Biaya token gambar sebagai **content part** (bukan teks
 * data URL). Provider menagih per patch vision, bukan per byte base64.
 * Flat 1.500 mengikuti Cline (1.600) / OpenCode (1.500) / Continue (1.024);
 * bila dimensi diketahui, pakai formula patch provider yang konservatif.
 */
const DEFAULT_VISION_TOKENS_PER_IMAGE = 1_500;

export function estimateVisionTokens(
  byteLength: number,
  dims?: { readonly width: number; readonly height: number },
): number {
  if (!(byteLength > 0)) return 0;
  if (dims && dims.width > 0 && dims.height > 0) {
    const openai = Math.ceil(Math.ceil(dims.width / 32) * Math.ceil(dims.height / 32) * 1.2);
    const anthropic = Math.ceil(dims.width / 28) * Math.ceil(dims.height / 28);
    return Math.max(DEFAULT_VISION_TOKENS_PER_IMAGE, openai, anthropic);
  }
  return DEFAULT_VISION_TOKENS_PER_IMAGE;
}

function estimateContent(content: Content, est: TokenEstimator): number {
  if (typeof content === "string") return est(content);
  let total = 0;
  for (const part of content) {
    if (part.type === "text") total += est(part.text);
    else total += estimateVisionTokens(part.data.byteLength);
  }
  return total;
}

/**
 * Best-effort JSON stringify with fallback to `String(value)` for cyclic inputs
 * (note: `String(value)` may still throw for null-prototype or symbol values).
 */
export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function estimateMessageUncached(message: Message, est: TokenEstimator): number {
  switch (message.role) {
    case "user":
      return estimateContent(message.content, est);
    case "assistant": {
      let blocksTokens = 0;
      if (message.reasoningBlocks?.length) {
        for (const b of message.reasoningBlocks) {
          if (typeof b.signature === "string" && b.signature) blocksTokens += est(b.signature);
          if (b.type === "redacted_thinking" && typeof b.data === "string") blocksTokens += est(b.data);
        }
      }
      return (
        estimateContent(message.content, est) +
        est(safeStringify(message.toolCalls ?? [])) +
        est(message.reasoning ?? "") +
        blocksTokens
      );
    }
    case "tool": {
      const c = message.content;
      // Binary tool results (e.g. images): JSON.stringify of a Uint8Array
      // explodes into a {"0":..} map, faking pressure and triggering
      // premature compaction. Price it as image bytes instead.
      if (c instanceof Uint8Array) return estimateVisionTokens(c.byteLength);
      return est(typeof c === "string" ? c : safeStringify(c ?? null));
    }
    default:
      return 0;
  }
}

export function estimateMessage(message: Message, est: TokenEstimator): number {
  const key = est.cacheKey?.();
  if (key !== undefined) {
    const cached = cacheGet(msgTokenCache, message, key);
    if (cached !== undefined) return cached;
    const computed = estimateMessageUncached(message, est);
    cacheSet(msgTokenCache, message, key, computed);
    return computed;
  }
  return estimateMessageUncached(message, est);
}

export function estimateMessages(messages: readonly Message[], est: TokenEstimator): number {
  const key = est.cacheKey?.();
  let total = 0;
  if (key !== undefined) {
    for (const message of messages) {
      let val = cacheGet(msgTokenCache, message, key);
      if (val === undefined) {
        val = estimateMessageUncached(message, est);
        cacheSet(msgTokenCache, message, key, val);
      }
      total += val;
    }
    return total;
  }
  for (const message of messages) total += estimateMessageUncached(message, est);
  return total;
}

export interface DualTokenEstimate {
  raw: number;
  calibrated: number;
}

const msgDualCache = new WeakMap<Message, Map<string, DualTokenEstimate>>();

/**
 * Estimasi raw + terkalibrasi dalam satu pass, dengan cache per objek pesan.
 * Dipakai untuk mempertahankan pembulatan per-teks estimator kalibrasi tanpa
 * memindai histori dua kali.
 */
export function estimateMessagesDual(
  messages: readonly Message[],
  rawEst: TokenEstimator,
  factor: number,
): DualTokenEstimate {
  const key = `${rawEst.cacheKey?.() ?? "raw"}:${factor}`;
  let raw = 0;
  let calibrated = 0;
  for (const message of messages) {
    let byKey = msgDualCache.get(message);
    let hit = byKey?.get(key);
    if (!hit) {
      let msgRaw = 0;
      let msgCalibrated = 0;
      const dual: TokenEstimator = (text: string) => {
        const r = rawEst(text);
        msgRaw += r;
        const c = Math.ceil(r * factor);
        msgCalibrated += c;
        return c;
      };
      estimateMessageUncached(message, dual);
      hit = { raw: msgRaw, calibrated: msgCalibrated };
      if (!byKey) {
        byKey = new Map();
        msgDualCache.set(message, byKey);
      }
      if (!byKey.has(key) && byKey.size >= MAX_CACHE_KEYS_PER_ITEM) {
        const oldest = byKey.keys().next();
        if (!oldest.done) byKey.delete(oldest.value);
      }
      byKey.set(key, hit);
    }
    raw += hit.raw;
    calibrated += hit.calibrated;
  }
  return { raw, calibrated };
}

/** The fixed per-request cost of the tool schemas sent with every call. */
export function estimateTools(tools: readonly ToolSchema[], est: TokenEstimator): number {
  const key = est.cacheKey?.();
  let total = 0;
  if (key !== undefined) {
    for (const tool of tools) {
      let val = cacheGet(toolTokenCache, tool, key);
      if (val === undefined) {
        val = est(tool.name) + est(tool.description) + est(safeStringify(tool.parameters));
        cacheSet(toolTokenCache, tool, key, val);
      }
      total += val;
    }
    return total;
  }
  for (const tool of tools) total += est(tool.name) + est(tool.description) + est(safeStringify(tool.parameters));
  return total;
}

/** The fixed per-request cost of the system prompt. */
export function estimateSystem(system: string | undefined, est: TokenEstimator): number {
  if (!system) return 0;
  const key = est.cacheKey?.();
  if (key !== undefined) {
    const cached = sysTokenCache.get(key);
    if (cached && cached.text === system) return cached.tokens;
    const tokens = est(system);
    if (sysTokenCache.size >= MAX_CACHE_KEYS_PER_ITEM) {
      const oldest = sysTokenCache.keys().next();
      if (!oldest.done) sysTokenCache.delete(oldest.value);
    }
    sysTokenCache.set(key, { text: system, tokens });
    return tokens;
  }
  return est(system);
}

/**
 * Single source for the current context size: messages + system + tools —
 * everything sent per request. Shared by the loop (pressure evaluation)
 * and the Session getter (observability) so no duplicate estimator can
 * drift. Pure over its arguments; takes the store shape instead of
 * SessionInternal to avoid a session<->loop circular import.
 */
export function estimateSessionContext(
  store: { messages: readonly Message[] },
  system: string | undefined,
  tools: readonly ToolSchema[],
  est: TokenEstimator,
): number {
  return (
    estimateMessages(store.messages, est) +
    estimateSystem(system, est) +
    estimateTools(tools, est)
  );
}