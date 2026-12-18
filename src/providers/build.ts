import { randomUUID } from "node:crypto"
import type { ModelProvider } from "#minicore/core/provider.ts"
import { createOpenAICompatProvider } from "#minicore/providers/openai-compat.ts"
import { isLocalConfigProvider, type MinicodeConfig } from "../config.ts"
import { createAnthropicProvider } from "./anthropic.ts"
import {
  allowedEfforts,
  reasoningEffortForModel,
  thinkingFamily,
  withEffortFallback,
} from "./effort.ts"
import { withStreamGuards } from "./guards.ts"
import { createResponsesProvider } from "./responses.ts"

// Satu-satunya tempat membangun daftar provider dari config (hybrid anthropic/openai-compat).
// Dipakai CLI, sub-agent (task.ts), dan MCP server agar logika tidak terduplikasi.
// PENTING: id identitas provider WAJIB diteruskan — kalau tidak, router byId
// memetakan semua provider ke id generik "openai-compat" (provider terakhir menang).
// Thinking effort: default universal = omit (tanpa param). Knob hanya dikirim
// ke keluarga terbukti (OpenAI reasoning, Claude legacy/adaptive); jalur
// openai-compat yang campur dibungkus fail-soft (strip saat 400/500).
// Diekspor agar teruji tanpa membangun provider sungguhan.
export { mapReasoningToThinking } from "./anthropic.ts"

export function buildProviderList(cfg: MinicodeConfig): ModelProvider[] {
  const out: ModelProvider[] = []
  for (const p of cfg.providers) {
    if (p.providerHint === "responses") {
      out.push(
        // F-11/F-16: guard stream (timeout + text-cap) di satu titik bangun —
        // berlaku untuk semua adapter termasuk vendor yang tak boleh disentuh.
        withStreamGuards(
          createResponsesProvider({
            id: p.id,
            baseUrl: p.baseUrl,
            apiKey: p.apiKey,
            models: p.models,
            defaultModel: p.models[0],
            ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
            ...(p.reasoningEfforts ? { reasoningEfforts: p.reasoningEfforts } : {}),
          }),
        ),
      )
    } else if (p.providerHint === "anthropic" || p.baseUrl.includes("anthropic")) {
      // String effort diteruskan mentah; adapter memilih bentuk wire per
      // MODEL per request (legacy budget vs adaptive vs omit).
      out.push(
        withStreamGuards(
          createAnthropicProvider({
            id: p.id,
            apiKey: p.apiKey,
            baseUrl: p.baseUrl,
            models: p.models,
            defaultModel: p.models[0],
            ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
            ...(p.reasoningEfforts ? { reasoningEfforts: p.reasoningEfforts } : {}),
            ...(p.enablePromptCaching !== undefined
              ? { enablePromptCaching: p.enablePromptCaching }
              : {}),
          }) as unknown as ModelProvider,
        ),
      )
    } else {
      const isZen =
        p.baseUrl.includes("opencode.ai/zen") || p.id.includes("opencode") || p.id.includes("zen")
      const zenHeaders = isZen ? { "x-opencode-session": randomUUID() } : undefined
      const base = {
        id: p.id,
        baseUrl: p.baseUrl,
        apiKey: p.apiKey,
        models: p.models,
        defaultModel: p.models[0],
        ...(zenHeaders ? { headers: zenHeaders } : {}),
      }
      // Jalur openai-compat melayani semua keluarga (DeepSeek, free-tier,
      // custom gateway) — effort hanya untuk model reasoning yang levelnya
      // didukung; sisanya langsung tanpa effort + fail-soft bila ditolak.
      if (!p.reasoningEffort && !p.reasoningEfforts) {
        out.push(withStreamGuards(createOpenAICompatProvider(base)))
        continue
      }
      const effort = p.reasoningEffort ?? "per-model"
      out.push(
        withStreamGuards(
          withEffortFallback(
            createOpenAICompatProvider({
              ...base,
              ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
              ...(p.reasoningEfforts ? { reasoningEfforts: p.reasoningEfforts } : {}),
            }),
            createOpenAICompatProvider(base),
            {
              providerId: p.id,
              effort,
              modelForRequest: (request) => request.model ?? p.models[0] ?? "",
              shouldSend: (model: string): boolean => {
                if (thinkingFamily(model) !== "openai-reasoning") return false
                const selected = reasoningEffortForModel(
                  p.id,
                  model,
                  p.reasoningEfforts,
                  p.reasoningEffort,
                )
                return selected !== undefined && allowedEfforts(model).includes(selected)
              },
            },
          ),
        ),
      )
    }
  }
  return out
}

/**
 * Versi async: resolve referensi keystore (`keystore:<nama>`) ke secret OS, dan
 * buang provider yang kuncinya tidak bisa di-resolve.
 *
 * Provider harus punya API key: login OAuth tidak didukung lagi (2026-12) —
 * entri lama ber-`auth: "oauth"` tampil tanpa kunci dan di-skip di sini,
 * bukan mengirim header Authorization kosong.
 */
export async function buildProviderListAsync(cfg: MinicodeConfig): Promise<ModelProvider[]> {
  const { getSecret } = await import("../lib/keystore.ts")

  // E-3: dulu loop `await getSecret(...)` satu per satu. SecretRunner kini
  // async (spawn, bukan spawnSync), jadi `Promise.all` atas spinner itu
  // BENAR-BENAR paralel. `allSettled` dipakai supaya satu provider yang gagal
  // tak membatalkan yang lain; hasilnya TETAP dikumpulkan dalam urutan
  // `cfg.providers` agar urutan fallback router tidak berubah.
  const jobs = cfg.providers.map(async (p) => {
    const fromLocal = isLocalConfigProvider(p)
    // Referensi keystore (`keystore:<nama>`) di-resolve ke secret OS di sini
    // (lapisan provisioning) — config.ts tetap IO murni. Gagal = skip dengan
    // peringatan. Provider tanpa kunci (termasuk sisa entri OAuth lama) tidak
    // dibangun: lebih baik hilang dari daftar daripada mengirim header kosong.
    if (p.apiKey.startsWith("local-keystore:")) {
      // Secret yang dibuat khusus untuk config lokal (token acak). Aman
      // dipakai dari repo karena tidak bisa menunjuk credential global lain.
      const secret = await getSecret(
        `local-keystore-${p.apiKey.slice("local-keystore:".length)}`,
      ).catch(() => null)
      if (!secret) {
        process.stderr.write(
          `[auth] provider "${p.id}" local keystore entry missing — run: minicode config set-key ${p.id}\n`,
        )
        return null
      }
      return { ...p, apiKey: secret }
    } else if (p.apiKey.startsWith("keystore:")) {
      if (fromLocal) {
        process.stderr.write(
          `[auth] provider "${p.id}" from local repo config cannot access global keystore credentials — skipped.\n`,
        )
        return null
      }
      const secret = await getSecret(p.apiKey.slice("keystore:".length)).catch(() => null)
      if (!secret) {
        process.stderr.write(
          `[auth] provider "${p.id}" keystore entry missing/unreadable — skipped. Run: minicode config set-key ${p.id}\n`,
        )
        return null
      }
      return { ...p, apiKey: secret }
    }
    // Provider tanpa kunci (mis. sisa entri OAuth lama) tidak dibangun.
    if (!p.apiKey) {
      process.stderr.write(
        `[auth] provider "${p.id}" has no API key — skipped. Run: minicode config set-key ${p.id}\n`,
      )
      return null
    }
    return p
  })

  const settled = await Promise.allSettled(jobs)
  const resolved: MinicodeConfig = { ...cfg, providers: [] }
  settled.forEach((s, i) => {
    if (s.status === "fulfilled") {
      if (s.value !== null) {
        resolved.providers.push(s.value)
      }
      return
    }
    const id = cfg.providers[i]?.id ?? "?"
    process.stderr.write(`[auth] provider "${id}" resolution failed — skipped.\n`)
  })
  return buildProviderList(resolved)
}
