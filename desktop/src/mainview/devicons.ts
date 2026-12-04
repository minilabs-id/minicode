// Pemetaan ikon Devicon (https://devicon.dev/) ke aset SVG lokal di `views/mainview/icons/devicon/`.
// Memastikan blok kode Markdown, @file autocomplete, dan target tool file tampil kaya warna secara offline.

export interface DeviconSpec {
  key: string
  monoLight?: boolean
}

const MONO_LIGHT_KEYS = new Set(["rust", "markdown", "prisma"])

const LANG_TO_ICON: Record<string, string> = {
  ts: "typescript",
  typescript: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "react",
  jsx: "react",
  react: "react",
  js: "javascript",
  javascript: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  python: "python",
  pyw: "python",
  pyi: "python",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  fish: "bash",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  pwsh: "powershell",
  powershell: "powershell",
  json: "json",
  jsonc: "json",
  json5: "json",
  html: "html5",
  htm: "html5",
  html5: "html5",
  css: "css3",
  scss: "css3",
  sass: "css3",
  less: "css3",
  css3: "css3",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  yml: "yaml",
  yaml: "yaml",
  docker: "docker",
  dockerfile: "docker",
  git: "git",
  diff: "git",
  patch: "git",
  bun: "bun",
  node: "nodejs",
  nodejs: "nodejs",
  sql: "sqlite",
  sqlite: "sqlite",
  db: "sqlite",
  postgres: "postgresql",
  postgresql: "postgresql",
  pgsql: "postgresql",
  psql: "postgresql",
  java: "java",
  c: "c",
  cpp: "cplusplus",
  "c++": "cplusplus",
  cc: "cplusplus",
  cxx: "cplusplus",
  hpp: "cplusplus",
  h: "cplusplus",
  cs: "csharp",
  csharp: "csharp",
  php: "php",
  rb: "ruby",
  ruby: "ruby",
  kt: "kotlin",
  kotlin: "kotlin",
  kts: "kotlin",
  swift: "swift",
  dart: "dart",
  lua: "lua",
  svelte: "svelte",
  vue: "vuejs",
  vuejs: "vuejs",
  graphql: "graphql",
  gql: "graphql",
  xml: "xml",
  svg: "xml",
  nginx: "nginx",
  conf: "nginx",
  prisma: "prisma",
  tailwind: "tailwindcss",
  tailwindcss: "tailwindcss",
  vite: "vitejs",
  toml: "toml",
  next: "nextjs",
  nextjs: "nextjs",
  astro: "astro",
  zig: "zig",
}

function makeSpec(key: string): DeviconSpec {
  return MONO_LIGHT_KEYS.has(key) ? { key, monoLight: true } : { key }
}

/** Cari ikon Devicon berdasarkan tag bahasa blok kode Markdown. */
export function resolveDeviconForLang(lang: string): DeviconSpec | null {
  const clean = lang.trim().toLowerCase()
  if (!clean) return null
  const key = LANG_TO_ICON[clean]
  return key ? makeSpec(key) : null
}

/** Cari ikon Devicon berdasarkan nama/ekstensi berkas atau path target tool. */
export function resolveDeviconForPath(rawPath: string): DeviconSpec | null {
  const cleaned = rawPath
    .trim()
    .replace(/^path=/i, "")
    .replace(/(?::\d+(?::\d+)?)?(?:#L\d+(?:-L?\d+)?)?$/i, "")
  if (!cleaned) return null
  const base = cleaned.split(/[\\/]/).pop()?.toLowerCase() ?? ""
  if (!base) return null

  if (base === "package.json" || base === "package-lock.json" || base === ".nvmrc") {
    return makeSpec("nodejs")
  }
  if (base === "bun.lock" || base === "bun.lockb" || base === "bunfig.toml") {
    return makeSpec("bun")
  }
  if (base === "tsconfig.json" || /^tsconfig\..+\.json$/.test(base)) {
    return makeSpec("typescript")
  }
  if (base === "dockerfile" || /^dockerfile\./.test(base) || /^docker-compose\./.test(base)) {
    return makeSpec("docker")
  }
  if (base === ".gitignore" || base === ".gitattributes" || base === ".gitmodules") {
    return makeSpec("git")
  }
  if (base === "cargo.toml" || base === "cargo.lock") {
    return makeSpec("rust")
  }
  if (base === "go.mod" || base === "go.sum") {
    return makeSpec("go")
  }
  if (/^vite\.config\./.test(base)) {
    return makeSpec("vitejs")
  }
  if (/^tailwind\.config\./.test(base)) {
    return makeSpec("tailwindcss")
  }
  if (/^next\.config\./.test(base)) {
    return makeSpec("nextjs")
  }
  if (/^astro\.config\./.test(base)) {
    return makeSpec("astro")
  }
  if (base === "schema.prisma") {
    return makeSpec("prisma")
  }
  if (base === "nginx.conf") {
    return makeSpec("nginx")
  }

  const dot = base.lastIndexOf(".")
  if (dot >= 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1)
    const key = LANG_TO_ICON[ext]
    if (key) return makeSpec(key)
  }
  return null
}

/** Cari ikon Devicon untuk baris aktivitas tool (file target, git, bash/bun). */
export function resolveDeviconForTool(toolName: string, target?: string): DeviconSpec | null {
  if (target) {
    const fromTarget = resolveDeviconForPath(target)
    if (fromTarget) return fromTarget
  }
  if (toolName.startsWith("git_")) return makeSpec("git")
  if (toolName === "bash") {
    const t = (target ?? "").toLowerCase()
    if (/\bbun\b/.test(t)) return makeSpec("bun")
    if (/\bgit\b/.test(t)) return makeSpec("git")
    if (/\bdocker\b/.test(t)) return makeSpec("docker")
    if (/\bpython\b|\bpytest\b/.test(t)) return makeSpec("python")
    if (/\bcargo\b|\brustc\b/.test(t)) return makeSpec("rust")
    if (/\bgo\s+(?:test|build|run)\b/.test(t)) return makeSpec("go")
    if (/\bpwsh\b|\bpowershell\b/.test(t)) return makeSpec("powershell")
    return makeSpec("bash")
  }
  return null
}

/** Render tag HTML `<img>` Devicon dengan ukuran tetap agar tata letak tidak melompat. */
export function renderDeviconImgHtml(spec: DeviconSpec, size = 14, extraCls = ""): string {
  const cls = [
    "dev-icon",
    spec.monoLight ? "mono-light" : "",
    extraCls,
  ]
    .filter(Boolean)
    .join(" ")
  return `<img class="${cls}" src="./icons/devicon/${spec.key}.svg" width="${size}" height="${size}" alt="" decoding="async" />`
}
