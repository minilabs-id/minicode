import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  allReferencedModelIconKeys,
  renderModelBrandIconHtml,
  resolveModelIcon,
} from "../src/mainview/model-icons.ts"
import { readText } from "./eol.ts"

const MODEL_ICONS_DIR = resolve(import.meta.dir, "..", "src", "mainview", "icons", "model")

describe("model-icons (Lobe Icons monokrom offline)", () => {
  test("mendeteksi brand model utama dari nama model langsung maupun ber-prefix router", () => {
    expect(resolveModelIcon("openai::gpt-4o")?.key).toBe("openai")
    expect(resolveModelIcon("openai::gpt-5.2-codex")?.key).toBe("openai")
    expect(resolveModelIcon("o3-mini")?.key).toBe("openai")
    expect(resolveModelIcon("openrouter::openai/o4-mini-high")?.key).toBe("openai")
    expect(resolveModelIcon("openrouter::anthropic/claude-sonnet-4")?.key).toBe("claude")
    expect(resolveModelIcon("google::gemini-2.5-pro")?.key).toBe("gemini")
    expect(resolveModelIcon("openrouter::google/gemma-3-27b-it")?.key).toBe("gemma")
    expect(resolveModelIcon("deepseek::deepseek-r1")?.key).toBe("deepseek")
    expect(resolveModelIcon("dashscope::qwen2.5-coder-32b")?.key).toBe("qwen")
    expect(resolveModelIcon("groq::llama-3.3-70b-versatile")?.key).toBe("meta")
    expect(resolveModelIcon("mistral::codestral-latest")?.key).toBe("mistral")
    expect(resolveModelIcon("xai::grok-3")?.key).toBe("grok")
    expect(resolveModelIcon("zai::glm-4.5")?.key).toBe("zhipu")
    expect(resolveModelIcon("moonshot::kimi-k2")?.key).toBe("kimi")
    expect(resolveModelIcon("minimax::minimax-m2")?.key).toBe("minimax")
    expect(resolveModelIcon("cohere::command-r-plus")?.key).toBe("cohere")
    expect(resolveModelIcon("perplexity::sonar-pro")?.key).toBe("perplexity")
    expect(resolveModelIcon("bedrock::amazon.nova-pro-v1:0")?.key).toBe("nova")
    expect(resolveModelIcon("nvidia::nemotron-70b")?.key).toBe("nvidia")
    expect(resolveModelIcon("azure::phi-4")?.key).toBe("microsoft")
    expect(resolveModelIcon("xiaomi::mimo-v2-flash")?.key).toBe("xiaomimimo")
    expect(resolveModelIcon("volcengine::doubao-1.5-pro")?.key).toBe("doubao")
    expect(resolveModelIcon("bytedance::seed-coder")?.key).toBe("doubao")
    expect(resolveModelIcon("tencent::hunyuan-turbo")?.key).toBe("hunyuan")
    expect(resolveModelIcon("stepfun::step-2-16k")?.key).toBe("stepfun")
    expect(resolveModelIcon("01ai::yi-lightning")?.key).toBe("yi")
    expect(resolveModelIcon("custom::inception/mercury-coder")?.key).toBe("inception")
    expect(resolveModelIcon("openrouter::arcee-ai/trinity")?.key).toBe("arcee")
    expect(resolveModelIcon("custom::opencode/big-pickle")?.key).toBe("opencode")
    expect(resolveModelIcon("custom::kwaipilot/kat-coder-pro")?.key).toBe("kwaikat")
  })

  test("fallback ke provider ID / hostname jika nama model kustom, dan null jika benar-benar asing", () => {
    expect(resolveModelIcon("openrouter::custom-v1")?.key).toBe("openrouter")
    expect(resolveModelIcon("ollama::my-local-model")?.key).toBe("ollama")
    expect(
      resolveModelIcon("my-proxy::custom-v1", [
        { id: "my-proxy", baseUrl: "https://openrouter.ai/api/v1" },
      ])?.key,
    ).toBe("openrouter")
    expect(
      resolveModelIcon("local::my-finetune", [
        { id: "local", baseUrl: "https://api.deepseek.com/v1" },
      ])?.key,
    ).toBe("deepseek")
    expect(resolveModelIcon("custom::unknown-model-xyz")).toBeNull()
    expect(resolveModelIcon("")).toBeNull()
    expect(resolveModelIcon("no-model")).toBeNull()
    expect(renderModelBrandIconHtml("custom::unknown-model-xyz")).toBeNull()
  })

  test("tidak salah cocok pada substring kata umum atau token pendek di tengah nama", () => {
    expect(resolveModelIcon("custom::verify-v2")).toBeNull()
    expect(resolveModelIcon("custom::sophie-chat")).toBeNull()
    expect(resolveModelIcon("custom::bo1-model")).toBeNull()
    expect(resolveModelIcon("custom::solarized-llm")).toBeNull()
    expect(resolveModelIcon("custom::my-seed-project")).toBeNull()
    expect(resolveModelIcon("custom::my-step-1")).toBeNull()
    expect(resolveModelIcon("custom::foo/bar-o1-baz")).toBeNull()
  })

  test("renderModelBrandIconHtml selalu merender kelas monokrom dan punya fallback runtime error", () => {
    expect(renderModelBrandIconHtml("openai::gpt-4o", undefined, 14)).toBe(
      '<img class="dev-icon model-brand-icon" src="./icons/model/openai.svg" width="14" height="14" alt="" decoding="async" />',
    )
    expect(renderModelBrandIconHtml("anthropic::claude-sonnet-4", undefined, 14)).toBe(
      '<img class="dev-icon model-brand-icon" src="./icons/model/claude.svg" width="14" height="14" alt="" decoding="async" />',
    )
    const indexTs = readText(resolve(import.meta.dir, "..", "src", "mainview", "index.ts"))
    expect(indexTs).toContain('img.classList.contains("model-brand-icon")')
    expect(indexTs).toContain("img.replaceWith(fallback)")
    const css = readText(resolve(import.meta.dir, "..", "src", "mainview", "styles.css"))
    expect(css).toContain(".f-model .model-brand-icon")
    expect(css).toContain(".f-model:hover .model-brand-icon")
  })

  test("aset SVG 1-to-1 (0 hilang, 0 yatim), semuanya murni monokrom, dan dependency bukan runtime", () => {
    const referenced = allReferencedModelIconKeys()
    const onDisk = readdirSync(MODEL_ICONS_DIR)
      .filter((f) => f.endsWith(".svg"))
      .map((f) => f.replace(/\.svg$/, ""))
      .sort()
    expect(onDisk).toEqual(referenced)
    for (const key of referenced) {
      const filePath = resolve(MODEL_ICONS_DIR, `${key}.svg`)
      expect(existsSync(filePath), `SVG hilang: ${key}.svg`).toBe(true)
      const svg = readFileSync(filePath, "utf8")
      expect(svg, `${key}.svg harus murni monokrom currentColor`).toContain("currentColor")
    }
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, "..", "package.json"), "utf8"))
    expect(pkg.dependencies?.["@lobehub/icons-static-svg"]).toBeUndefined()
    expect(pkg.devDependencies?.["@lobehub/icons-static-svg"]).toBeDefined()
  })
})
