// Pemetaan otomatis nama model / provider ke aset SVG monokrom lokal Lobe Icons
// (`@lobehub/icons-static-svg`, MIT) di `views/mainview/icons/model/`.
// Semua ikon dibundel offline dan dirender hitam-putih agar selaras dengan UI flat
// dan tetap mematuhi batas navigasi `views://mainview/*`.

import type { ProviderSummaryRef } from "./format.ts"

export interface ModelIconSpec {
  /** Nama file (tanpa `.svg`) di `./icons/model/`. */
  key: string
}

const icon = (key: string): ModelIconSpec => ({ key })

/**
 * Daftar aturan pencocokan nama model (diuji berurutan: yang lebih spesifik
 * lebih dulu agar misalnya `codestral` → Mistral dan `gemma` → Gemma, bukan Google).
 * Token pendek berisiko (`o1`/`o3`/`o4`, `step-\d`, `seed-*`) dijangkar ketat agar
 * tidak salah cocok pada nama model kustom.
 */
const MODEL_RULES: ReadonlyArray<readonly [RegExp, ModelIconSpec]> = [
  // Anthropic / Claude
  [/(?:^|[^a-z0-9])(claude|sonnet|opus|haiku)(?:$|[^a-z0-9])/, icon("claude")],
  [/(?:^|[^a-z0-9])anthropic(?:$|[^a-z0-9])/, icon("anthropic")],
  // Google / Gemini / Gemma / PaLM
  [/(?:^|[^a-z0-9])gemini(?:$|[^a-z0-9])/, icon("gemini")],
  [/(?:^|[^a-z0-9])gemma(?:$|[^a-z0-9])/, icon("gemma")],
  [/(?:^|[^a-z0-9])palm(?:$|[^a-z0-9])/, icon("palm")],
  // DeepSeek
  [/(?:^|[^a-z0-9])deepseek(?:$|[^a-z0-9])/, icon("deepseek")],
  // Alibaba / Qwen
  [/(?:^|[^a-z0-9])(qwen\d*|qwq|qvq)(?:$|[^a-z0-9])/, icon("qwen")],
  // OpenAI (GPT / reasoning series di awal segmen / Codex / DALL·E)
  [
    /(?:^|[^a-z0-9])(gpt\d*|chatgpt|codex|text-embedding-\d|whisper|dall-?e)(?:$|[^a-z0-9])/,
    icon("openai"),
  ],
  [
    /^o[134](?:-(?:mini|pro|preview|high|low|medium|turbo|deep-research))?(?:$|[^a-z0-9])/,
    icon("openai"),
  ],
  [/(?:^|[^a-z0-9])openai(?:$|[^a-z0-9])/, icon("openai")],
  // xAI / Grok
  [/(?:^|[^a-z0-9])grok(?:$|[^a-z0-9])/, icon("grok")],
  [/(?:^|[^a-z0-9])x-?ai(?:$|[^a-z0-9])/, icon("xai")],
  // Meta / Llama
  [/(?:^|[^a-z0-9])(llama\d*|codellama)(?:$|[^a-z0-9])/, icon("meta")],
  // Mistral
  [
    /(?:^|[^a-z0-9])(mistral|mixtral|codestral|devstral|magistral|pixtral|ministral|voxtral)(?:$|[^a-z0-9])/,
    icon("mistral"),
  ],
  // Zhipu / GLM / Z.ai
  [/(?:^|[^a-z0-9])chatglm(?:$|[^a-z0-9])/, icon("chatglm")],
  [/(?:^|[^a-z0-9])(glm\d*|zhipu)(?:$|[^a-z0-9])/, icon("zhipu")],
  [/(?:^|[^a-z0-9])z\.?ai(?:$|[^a-z0-9])/, icon("zai")],
  // Moonshot / Kimi
  [/(?:^|[^a-z0-9])kimi(?:$|[^a-z0-9])/, icon("kimi")],
  [/(?:^|[^a-z0-9])moonshot(?:$|[^a-z0-9])/, icon("moonshot")],
  // MiniMax
  [/(?:^|[^a-z0-9])(minimax|abab\d*)(?:$|[^a-z0-9])/, icon("minimax")],
  // ByteDance / Doubao / Seed (dibatasi ke varian model Seed nyata)
  [/(?:^|[^a-z0-9])doubao(?:$|[^a-z0-9])/, icon("doubao")],
  [/^seed-(?:coder|thinking|oss|\d)(?:$|[^a-z0-9])/, icon("doubao")],
  // Tencent Hunyuan
  [/(?:^|[^a-z0-9])hunyuan(?:$|[^a-z0-9])/, icon("hunyuan")],
  // StepFun (`step-\d` hanya di awal segmen nama model)
  [/(?:^|[^a-z0-9])stepfun(?:$|[^a-z0-9])/, icon("stepfun")],
  [/^step-\d(?:$|[^a-z0-9])/, icon("stepfun")],
  // 01.AI / Yi
  [/(?:^|[^a-z0-9])(yi-(?:lightning|large|medium|vision|coder|spark|\d)|01-?ai)(?:$|[^a-z0-9])/, icon("yi")],
  // KwaiKAT / KwaiPilot
  [/(?:^|[^a-z0-9])(kwaikat|kat-?coder)(?:$|[^a-z0-9])/, icon("kwaikat")],
  [/(?:^|[^a-z0-9])kwaipilot(?:$|[^a-z0-9])/, icon("kwaipilot")],
  // OpenCode
  [/(?:^|[^a-z0-9])opencode(?:$|[^a-z0-9])/, icon("opencode")],
  // Cohere
  [/(?:^|[^a-z0-9])(cohere|command(?:-?[ar]|\s|$)|aya)(?:$|[^a-z0-9])/, icon("cohere")],
  // Perplexity / Sonar
  [/(?:^|[^a-z0-9])(perplexity|sonar)(?:$|[^a-z0-9])/, icon("perplexity")],
  // Amazon Nova
  [/(?:^|[^a-z0-9])nova(?:-(?:pro|lite|micro|premier|canvas|reel|sonic))?(?:$|[^a-z0-9])/, icon("nova")],
  // NVIDIA Nemotron
  [/(?:^|[^a-z0-9])(nvidia|nemotron)(?:$|[^a-z0-9])/, icon("nvidia")],
  // Microsoft Phi
  [/(?:^|[^a-z0-9])phi-?\d+(?:$|[^a-z0-9])/, icon("microsoft")],
  // Xiaomi MiMo
  [/(?:^|[^a-z0-9])(mimo|xiaomi)(?:$|[^a-z0-9])/, icon("xiaomimimo")],
  // AI21 / Jamba
  [/(?:^|[^a-z0-9])(jamba|ai21)(?:$|[^a-z0-9])/, icon("ai21")],
  // IBM Granite
  [/(?:^|[^a-z0-9])(granite|ibm)(?:$|[^a-z0-9])/, icon("ibm")],
  // Upstage Solar
  [/(?:^|[^a-z0-9])(solar|upstage)(?:$|[^a-z0-9])/, icon("upstage")],
  // Baichuan / InternLM / SenseNova / Spark / Ernie / Wenxin
  [/(?:^|[^a-z0-9])baichuan(?:$|[^a-z0-9])/, icon("baichuan")],
  [/(?:^|[^a-z0-9])internlm(?:$|[^a-z0-9])/, icon("internlm")],
  [/(?:^|[^a-z0-9])sensenova(?:$|[^a-z0-9])/, icon("sensenova")],
  [/(?:^|[^a-z0-9])(sparkdesk|iflytek)(?:$|[^a-z0-9])/, icon("spark")],
  [/(?:^|[^a-z0-9])(ernie|wenxin)(?:$|[^a-z0-9])/, icon("wenxin")],
  // LongCat / Arcee / Kling / Snowflake / Nous Hermes / Inception Mercury / Liquid / Reka / FLUX
  [/(?:^|[^a-z0-9])longcat(?:$|[^a-z0-9])/, icon("longcat")],
  [/(?:^|[^a-z0-9])arcee(?:$|[^a-z0-9])/, icon("arcee")],
  [/(?:^|[^a-z0-9])kling(?:$|[^a-z0-9])/, icon("kling")],
  [/(?:^|[^a-z0-9])(arctic|snowflake)(?:$|[^a-z0-9])/, icon("snowflake")],
  [/(?:^|[^a-z0-9])(hermes|nousresearch)(?:$|[^a-z0-9])/, icon("nousresearch")],
  [/(?:^|[^a-z0-9])(mercury|inception)(?:$|[^a-z0-9])/, icon("inception")],
  [/(?:^|[^a-z0-9])(lfm|liquid)(?:$|[^a-z0-9])/, icon("liquid")],
  [/(?:^|[^a-z0-9])reka(?:$|[^a-z0-9])/, icon("reka")],
  [/(?:^|[^a-z0-9])flux(?:$|[^a-z0-9])/, icon("flux")],
  [/(?:^|[^a-z0-9])(copilot|github-?copilot)(?:$|[^a-z0-9])/, icon("githubcopilot")],
]

/** Fallback pencocokan berdasarkan ID atau hostname provider (dipakai bila nama model tak dikenal). */
const PROVIDER_RULES: ReadonlyArray<readonly [RegExp, ModelIconSpec]> = [
  [/(?:^|[^a-z0-9])openai(?:$|[^a-z0-9])/, icon("openai")],
  [/(?:^|[^a-z0-9])anthropic(?:$|[^a-z0-9])/, icon("anthropic")],
  [/(?:^|[^a-z0-9])claude(?:$|[^a-z0-9])/, icon("claude")],
  [/(?:^|[^a-z0-9])gemini(?:$|[^a-z0-9])/, icon("gemini")],
  [/(?:^|[^a-z0-9])vertex(?:ai)?(?:$|[^a-z0-9])/, icon("vertexai")],
  [/(?:^|[^a-z0-9])bedrock(?:$|[^a-z0-9])/, icon("bedrock")],
  [/(?:^|[^a-z0-9])azure(?:$|[^a-z0-9])/, icon("azure")],
  [/(?:^|[^a-z0-9])google(?:$|[^a-z0-9])/, icon("google")],
  [/(?:^|[^a-z0-9])deepseek(?:$|[^a-z0-9])/, icon("deepseek")],
  [/(?:^|[^a-z0-9])(qwen|dashscope|aliyuncs)(?:$|[^a-z0-9])/, icon("qwen")],
  [/(?:^|[^a-z0-9])mistral(?:$|[^a-z0-9])/, icon("mistral")],
  [/(?:^|[^a-z0-9])(xai|grok)(?:$|[^a-z0-9])/, icon("grok")],
  [/(?:^|[^a-z0-9])(zhipu|bigmodel)(?:$|[^a-z0-9])/, icon("zhipu")],
  [/(?:^|[^a-z0-9])z\.?ai(?:$|[^a-z0-9])/, icon("zai")],
  [/(?:^|[^a-z0-9])kimi(?:$|[^a-z0-9])/, icon("kimi")],
  [/(?:^|[^a-z0-9])moonshot(?:$|[^a-z0-9])/, icon("moonshot")],
  [/(?:^|[^a-z0-9])minimax(?:$|[^a-z0-9])/, icon("minimax")],
  [/(?:^|[^a-z0-9])kwaikat(?:$|[^a-z0-9])/, icon("kwaikat")],
  [/(?:^|[^a-z0-9])kwaipilot(?:$|[^a-z0-9])/, icon("kwaipilot")],
  [/(?:^|[^a-z0-9])opencode(?:$|[^a-z0-9])/, icon("opencode")],
  [/(?:^|[^a-z0-9])cohere(?:$|[^a-z0-9])/, icon("cohere")],
  [/(?:^|[^a-z0-9])perplexity(?:$|[^a-z0-9])/, icon("perplexity")],
  [/(?:^|[^a-z0-9])nvidia(?:$|[^a-z0-9])/, icon("nvidia")],
  [/(?:^|[^a-z0-9])openrouter(?:$|[^a-z0-9])/, icon("openrouter")],
  [/(?:^|[^a-z0-9])groq(?:$|[^a-z0-9])/, icon("groq")],
  [/(?:^|[^a-z0-9])together(?:$|[^a-z0-9])/, icon("together")],
  [/(?:^|[^a-z0-9])fireworks(?:$|[^a-z0-9])/, icon("fireworks")],
  [/(?:^|[^a-z0-9])cerebras(?:$|[^a-z0-9])/, icon("cerebras")],
  [/(?:^|[^a-z0-9])sambanova(?:$|[^a-z0-9])/, icon("sambanova")],
  [/(?:^|[^a-z0-9])baseten(?:$|[^a-z0-9])/, icon("baseten")],
  [/(?:^|[^a-z0-9])cloudflare(?:$|[^a-z0-9])/, icon("cloudflare")],
  [/(?:^|[^a-z0-9])huggingface(?:$|[^a-z0-9])/, icon("huggingface")],
  [/(?:^|[^a-z0-9])(siliconflow|siliconcloud)(?:$|[^a-z0-9])/, icon("siliconcloud")],
  [/(?:^|[^a-z0-9])ollama(?:$|[^a-z0-9])/, icon("ollama")],
  [/(?:^|[^a-z0-9])lm-?studio(?:$|[^a-z0-9])/, icon("lmstudio")],
  [/(?:^|[^a-z0-9])vllm(?:$|[^a-z0-9])/, icon("vllm")],
  [/(?:^|[^a-z0-9])(githubcopilot|copilot)(?:$|[^a-z0-9])/, icon("githubcopilot")],
  [/(?:^|[^a-z0-9])meta(?:$|[^a-z0-9])/, icon("meta")],
  [/(?:^|[^a-z0-9])microsoft(?:$|[^a-z0-9])/, icon("microsoft")],
]

/** Deteksi ikon brand model dari string `provider::model` atau nama model mentah. */
export function resolveModelIcon(
  rawModel: string,
  providers?: ReadonlyArray<ProviderSummaryRef>,
): ModelIconSpec | null {
  const trimmed = rawModel.trim()
  if (!trimmed || trimmed === "no-model") return null

  const sep = trimmed.indexOf("::")
  const providerId = sep >= 0 ? trimmed.slice(0, sep).trim() : ""
  const modelPart = (sep >= 0 ? trimmed.slice(sep + 2) : trimmed).trim().toLowerCase()

  // Cek nama model akhir dulu (setelah slash terakhir pada format router `org/model`),
  // lalu seluruh string model (agar `anthropic/custom-model` tetap terdeteksi).
  const slash = modelPart.lastIndexOf("/")
  const modelCandidates =
    slash >= 0 ? [modelPart.slice(slash + 1), modelPart] : [modelPart]
  for (const candidate of modelCandidates) {
    if (!candidate) continue
    for (const [re, spec] of MODEL_RULES) {
      if (re.test(candidate)) return spec
    }
  }

  // Fallback ke ID / hostname provider bila nama model tidak mengenali brand.
  const matchedProvider = providerId ? providers?.find((p) => p.id === providerId) : undefined
  let host = ""
  if (matchedProvider?.baseUrl) {
    try {
      host = new URL(matchedProvider.baseUrl).hostname.toLowerCase()
    } catch {}
  }
  const providerCandidates = [providerId.toLowerCase(), host].filter(Boolean)
  for (const candidate of providerCandidates) {
    for (const [re, spec] of PROVIDER_RULES) {
      if (re.test(candidate)) return spec
    }
  }
  return null
}

/**
 * Render HTML `<img>` ikon brand model monokrom bila terdeteksi; kembalikan `null`
 * agar pemanggil bisa fallback ke ikon robot (`biIcon("robot")`).
 */
export function renderModelBrandIconHtml(
  rawModel: string,
  providers?: ReadonlyArray<ProviderSummaryRef>,
  size = 14,
): string | null {
  const spec = resolveModelIcon(rawModel, providers)
  if (!spec) return null
  return `<img class="dev-icon model-brand-icon" src="./icons/model/${spec.key}.svg" width="${size}" height="${size}" alt="" decoding="async" />`
}

/** Daftar semua kunci unik yang dipakai resolver (dipakai test kelengkapan aset). */
export function allReferencedModelIconKeys(): string[] {
  const keys = new Set<string>()
  for (const [, spec] of MODEL_RULES) keys.add(spec.key)
  for (const [, spec] of PROVIDER_RULES) keys.add(spec.key)
  return [...keys].sort()
}
