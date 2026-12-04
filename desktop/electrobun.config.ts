import { existsSync, readdirSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import type { ElectrobunConfig } from "electrobun"

/** Kumpulkan sumber runtime `cli/`, `src/`, dan `#minicore` ke `minicode-core/` agar aplikasi Desktop mandiri tanpa `minicode` di PATH. */
function collectMinicodeCoreCopy(): Record<string, string> {
  const desktopDir = import.meta.dir
  const repoRoot = resolve(desktopDir, "..")
  const out: Record<string, string> = {}

  const addFile = (absPath: string) => {
    if (!existsSync(absPath)) return
    const relFromRepo = relative(repoRoot, absPath).replace(/\\/g, "/")
    const relFromDesktop = relative(desktopDir, absPath).replace(/\\/g, "/")
    out[relFromDesktop] = `minicode-core/${relFromRepo}`
  }

  const walk = (absDir: string) => {
    if (!existsSync(absDir)) return
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === ".minicode" || ent.name === "node_modules") continue
      const full = join(absDir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile() && !/\.(test|spec)\.(ts|js)$/.test(ent.name) && !ent.name.endsWith(".log")) {
        addFile(full)
      }
    }
  }

  addFile(join(repoRoot, "package.json"))
  addFile(join(repoRoot, "tsconfig.json"))
  addFile(join(repoRoot, "vendor", "minicore", "package.json"))
  walk(join(repoRoot, "cli"))
  walk(join(repoRoot, "src"))
  walk(join(repoRoot, "vendor", "minicore", "src"))
  return out
}

export default {
  app: {
    name: "MiniCode",
    identifier: "id.minilabs.minicode",
    version: "0.54.0",
    description: "Minimalist terminal-grade desktop coding agent powered by MiniCode daemon",
  },
  build: {
    mainProcess: "bun",
    bun: {
      entrypoint: "src/bun/index.ts",
    },
    views: {
      mainview: {
        entrypoint: "src/mainview/index.ts",
      },
    },
    copy: {
      "src/mainview/index.html": "views/mainview/index.html",
      "src/mainview/styles.css": "views/mainview/styles.css",
      "src/mainview/icons/*.svg": "views/mainview/icons",
      "src/mainview/icons/devicon/*.svg": "views/mainview/icons/devicon",
      "node_modules/@material-symbols/font-400/material-symbols-rounded.woff2":
        "views/mainview/fonts/material-symbols-rounded.woff2",
      "node_modules/@fontsource-variable/inter/files/inter-latin-standard-normal.woff2":
        "views/mainview/fonts/inter-latin-standard-normal.woff2",
      "node_modules/@fontsource-variable/inter/files/inter-latin-ext-standard-normal.woff2":
        "views/mainview/fonts/inter-latin-ext-standard-normal.woff2",
      "node_modules/@fontsource-variable/inter/files/inter-latin-standard-italic.woff2":
        "views/mainview/fonts/inter-latin-standard-italic.woff2",
      "node_modules/@fontsource-variable/inter/files/inter-latin-ext-standard-italic.woff2":
        "views/mainview/fonts/inter-latin-ext-standard-italic.woff2",
      ...collectMinicodeCoreCopy(),
    },
    win: {
      bundleCEF: false,
      defaultRenderer: "native",
      icon: "assets/icon.png",
    },
  },
  runtime: {
    exitOnLastWindowClosed: true,
  },
} satisfies ElectrobunConfig
