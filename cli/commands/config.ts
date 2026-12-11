import {
  loadConfig,
  removeLspServer,
  removeMcpServer,
  saveLspServer,
  saveMcpServer,
} from "../../src/config.ts"
import { detectAndSave, removeProvider } from "../../src/providers/provision.ts"
import { t } from "../../src/ui/i18n/locale.ts"
import { formatError } from "../../src/ui/render/errors.ts"
import { sanitizeAnsiLine } from "../../src/ui/render/sanitize.ts"
import { renderTable } from "../../src/ui/render/table.ts"
import { c, glyphs } from "../../src/ui/render/theme.ts"
import { allowLocalSubcommand, positionalSubArg } from "../args.ts"

// Akhiran baris untuk tabel yang dicetak bersama judul. Konstanta bernama
// (bukan `"\n"` lepas) supaya tidak tertukar dengan escape di template literal.
const NEWLINE = "\n"

// Help kontekstual per subcommand. Sebelumnya ketiga cabang ini mencetak HELP
// global 45 baris dan exit 0 — user tidak tahu apa yang salah dan skrip tidak
// bisa mendeteksi kegagalan.
const CONFIG_HELP = `minicode config — provider, MCP, and LSP

  minicode config add --baseUrl <url> --apiKey <key> [--id <id>] [--global|--local]
  minicode config list
  minicode config remove <id> [--global|--local]
  minicode config detect --baseUrl <url> --apiKey <key>
  minicode config context-window                          list all explicit windows
  minicode config context-window <provider>               windows of one provider
  minicode config context-window <provider> <model> <v>   set (128k, 200k, 1m, 1024x1024)
  minicode config context-window <provider> <model> auto  back to auto-detection
  minicode config set-key <id> [--global|--local]      move API key to OS store (DPAPI on Windows)
  minicode config delete-key <id>                      forget stored key (provider stays disabled)

  minicode config mcp <add|list|remove>    MCP servers used by minicode
  minicode config lsp <add|list|remove>    language servers per extension

  [--allow-local-config] read local .minicode/config.json (default: ignore)`

const MCP_HELP = `minicode config mcp — MCP servers used by minicode

  minicode config mcp add <id> --command <cmd> --args "<a1,a2>" [--env K=V]
  minicode config mcp add <id> --url <https://…> [--header K=V] [--allow-private]
  minicode config mcp list
  minicode config mcp remove <id>

  [--global|--local]   save to ~/.minicode (default) or local .minicode/`

const LSP_HELP = `minicode config lsp — language servers per file extension

  minicode config lsp add <ext> --command <cmd> [--args "<a1,a2>"] [--env K=V]
  minicode config lsp list
  minicode config lsp remove <ext>

  [--global|--local]   save to ~/.minicode (default) or local .minicode/`

const errLog = (msg: string): void => console.error(msg)

/** Cetak help lalu keluar: 0 bila user memang meminta, 2 bila salah pakai
 * (aturan kontrak: gagal runtime = 1). */
function showHelp(text: string, asked: boolean, unknown?: string): never {
  if (!asked)
    errLog(`unknown subcommand: ${unknown === undefined ? "" : sanitizeAnsiLine(unknown)}\n`)
  console.log(text)
  process.exit(asked ? 0 : 2)
}

/**
 * Cetak pesan "usage:" ke stderr lalu keluar 2 (salah pakai = exit 2).
 *
 * SATU writer untuk semua cabang usage — sebelumnya tiap cabang punya
 * panggilan stderr sendiri sehingga tiap cabang menambah writer baru dan
 * menyentuh batas inventaris OAP-008. Pola yang sama dipakai perintah lain
 * ("kumpulkan, tulis sekali"): output ke stderr tetap persis sama, dan
 * `never` menjaga alur kontrol (setelahnya unreachable) seperti `process.exit`.
 */
function usageError(message: string): never {
  errLog(message)
  process.exit(2)
}

const isHelpFlag = (s: string | undefined): boolean =>
  s === undefined || s === "--help" || s === "-h"

const allowLocalHere = (args: readonly string[]): boolean => allowLocalSubcommand(args)

const positionalArg = (args: readonly string[], i: number): string | undefined =>
  positionalSubArg(args, i)

/** Parse daftar `K=V` dipisah koma (`--env` / `--header`) menjadi objek. */
function parseKvList(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const kv of (raw ?? "").split(",")) {
    const [k, ...rest] = kv.split("=")
    if (k && rest.length) out[k.trim()] = rest.join("=").trim()
  }
  return out
}

/** Parse daftar nilai dipisah koma (`--args`) menjadi array string bersih. */
function parseCsvList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

export async function handleConfig(
  args: string[],
  getArg: (name: string) => string | undefined,
  _help: string,
): Promise<never> {
  const sub = args[1]
  const wantHelp = args.includes("--help") || args.includes("-h")
  if (sub === "add") {
    if (wantHelp) showHelp(CONFIG_HELP, true)
    const baseUrl = getArg("--baseUrl")
    const apiKey = getArg("--apiKey")
    const id = getArg("--id")
    if (!baseUrl || !apiKey) {
      usageError("usage: minicode config add --baseUrl <url> --apiKey <key> [--id <id>]")
    }
    const useLocal = args.includes("--local")
    let entry: Awaited<ReturnType<typeof detectAndSave>>
    try {
      entry = await detectAndSave(baseUrl, apiKey, id, {
        // Default GLOBAL seperti remove/set-key: menulis provider+key ke
        // .minicode/ repo diam-diam rawan ikut ter-commit plaintext.
        // Eksplisit --local bila memang mau per-repo.
        global: !useLocal,
        cwd: getArg("--cwd"),
        allowLocal: useLocal,
        // Anthropic tidak punya GET /models; tanpa fallback provider valid
        // akan ditolak sebagai "no models". Custom OpenAI-compat tetap harus
        // melaporkan modelnya sendiri.
        ...(baseUrl.includes("anthropic") ? { fallbackModels: ["claude-sonnet-4"] } : {}),
      })
    } catch (e) {
      errLog(`failed: ${formatError(e)}`)
      process.exit(1)
    }
    console.log(
      `${c.green("ok")} Saved provider "${c.bold(sanitizeAnsiLine(entry.id))}" (${sanitizeAnsiLine(entry.providerHint ?? "?")}) models: ${entry.models
        .slice(0, 5)
        .map((m) => sanitizeAnsiLine(m))
        .join(", ")}${entry.models.length > 5 ? " ..." : ""} (${entry.models.length} total)`,
    )
    process.exit(0)
  } else if (sub === "list") {
    // P10: list branch WAJIB menghormati --cwd seperti branch tulis —
    // sebelumnya membaca process.cwd() diam-diam (config yang salah).
    // Audit #07: local hanya bila operator opt-in (aturan universal).
    const cfg = await loadConfig(getArg("--cwd"), { allowLocal: allowLocalHere(args) })
    if (cfg.providers.length === 0)
      console.log(c.dim("(no providers yet - add one via `minicode config add` or the wizard)"))
    else {
      const tableData = cfg.providers.map((p) => ({
        id: c.cyan(sanitizeAnsiLine(p.id)),
        url: sanitizeAnsiLine(p.baseUrl),
        models: String(p.models.length),
        hint: c.dim(sanitizeAnsiLine(p.providerHint ?? "?")),
      }))
      console.log(
        `\n${c.bold("Configured LLM Providers")}\n` +
          renderTable(
            [
              { header: "ID", key: "id", width: 24 },
              { header: "Base URL", key: "url", width: 34 },
              { header: "Models", key: "models", width: 6, align: "right" },
              { header: "Type", key: "hint", width: 12 },
            ],
            tableData,
          ) +
          "\n",
      )
    }
    process.exit(0)
  } else if (sub === "remove") {
    if (wantHelp) showHelp(CONFIG_HELP, true)
    const id = positionalArg(args, 2)
    if (!id) {
      usageError("usage: minicode config remove <id> [--global|--local] [--cwd <dir>]")
    }
    const useGlobal = !args.includes("--local")
    const cwdArg = getArg("--cwd")
    const existing = await loadConfig(useGlobal ? undefined : cwdArg, { allowLocal: !useGlobal })
    const found = existing.providers.some((p) => p.id === id)
    if (found) await removeProvider(id, { global: useGlobal, cwd: cwdArg })
    console.log(
      `${c.green("ok")} Removed provider ${sanitizeAnsiLine(id)} (${useGlobal ? "global" : "local"}${found ? "" : " — was not configured"})`,
    )
    process.exit(0)
  } else if (sub === "context-window") {
    if (wantHelp) showHelp(CONFIG_HELP, true)
    // Jendela konteks MANUAL untuk model yang providernya tidak melaporkan
    // kapasitas. Tanpa ini satu-satunya jalan adalah mengedit JSON dan menebak
    // angka; salah tebak ke atas = request ditolak 400 di tengah turn, ke bawah
    // = kompaksi prematur.
    //
    // Bentuk:
    //   minicode config context-window                     → daftar semua nilai
    //   minicode config context-window <provider>          → nilai provider itu
    //   minicode config context-window <provider> <model> <nilai>
    //   minicode config context-window <provider> <model> auto   → kembali deteksi
    const pid = positionalArg(args, 2)
    const model = positionalArg(args, 3)
    const value = positionalArg(args, 4)
    const { assignContextWindow, summarizeContextWindows } = await import(
      "../../src/policy/context-window-assign.ts"
    )
    const { describeContextWindow } = await import("../../src/policy/context-window-presets.ts")
    const globalFlag = args.includes("--global")
    const localFlag = args.includes("--local")
    const cwdArg = getArg("--cwd")
    // Bila --local diminta eksplisit, baca juga config lokal tanpa mengharuskan
    // flag kedua --allow-local-config.
    const canReadLocal = allowLocalHere(args) || localFlag
    const cfg = await loadConfig(cwdArg, { allowLocal: canReadLocal })

    if (!pid) {
      // Daftar ringkas seluruh provider: model mana yang punya nilai eksplisit.
      const rows = cfg.providers.flatMap((p) =>
        summarizeContextWindows(p).map((w) => ({
          provider: p.id,
          model: w.model === "*" ? c.dim("* (default)") : w.model,
          window: describeContextWindow(w.tokens),
          source: w.source === "user" ? c.cyan("manual") : c.dim(w.source),
        })),
      )
      if (rows.length === 0) {
        console.log(
          `${c.dim("no explicit context windows — all models use automatic detection")}\n` +
            `  ${c.dim("set one: minicode config context-window <provider> <model> 128k")}`,
        )
        process.exit(0)
      }
      console.log(
        `
${c.bold("Context windows")}
` +
          renderTable(
            [
              { header: "Provider", key: "provider", width: 18 },
              { header: "Model", key: "model", width: 30 },
              { header: "Window", key: "window", width: 10, align: "right" },
              { header: "Origin", key: "source", width: 10 },
            ],
            rows,
          ) +
          NEWLINE,
      )
      process.exit(0)
    }

    const provider = cfg.providers.find((p) => p.id === pid)
    if (!provider) {
      console.error(`provider ${c.bold(sanitizeAnsiLine(pid))} not found — see: minicode providers`)
      process.exit(1)
    }

    if (!model || !value) {
      const rows = summarizeContextWindows(provider).map((w) => ({
        model: w.model === "*" ? c.dim("* (default)") : sanitizeAnsiLine(w.model),
        window: describeContextWindow(w.tokens),
        source: w.source === "user" ? c.cyan("manual") : c.dim(w.source),
      }))
      if (rows.length === 0)
        console.log(`${c.dim(`${provider.id}: no explicit windows (automatic detection)`)}`)
      else
        console.log(
          `
${c.bold(`Context windows — ${sanitizeAnsiLine(provider.id)}`)}
` +
            renderTable(
              [
                { header: "Model", key: "model", width: 34 },
                { header: "Window", key: "window", width: 10, align: "right" },
                { header: "Origin", key: "source", width: 10 },
              ],
              rows,
            ) +
            NEWLINE,
        )
      console.log(
        `  ${c.dim(
          `set: minicode config context-window ${sanitizeAnsiLine(provider.id)} <model> <128k|1m|1024x1024|auto>`,
        )}`,
      )
      process.exit(0)
    }

    const outcome = assignContextWindow(provider, model, value)
    if (!outcome.ok) {
      console.error(`${c.red("failed")} ${formatError(outcome.error)}`)
      process.exit(1)
    }
    const { saveProvider } = await import("../../src/providers/provision.ts")
    // Pertahankan scope asli provider bila user tidak memaksa --global/--local:
    // mencegah duplikasi provider lokal ke config global (paritas /context).
    const inGlobal = (await loadConfig(undefined, { allowLocal: false })).providers.some(
      (p) => p.id === pid,
    )
    const global = localFlag ? false : globalFlag ? true : inGlobal || !canReadLocal
    await saveProvider(outcome.provider, { global, ...(cwdArg ? { cwd: cwdArg } : {}) })
    const shown = sanitizeAnsiLine(model)
    const where = global ? "global" : "local"
    if (outcome.tokens === null) {
      console.log(`${c.green("ok")} ${shown}: back to automatic detection (${where})`)
    } else {
      console.log(
        `${c.green("ok")} ${shown}: ${describeContextWindow(outcome.tokens)} ` +
          `(${outcome.tokens.toLocaleString("en-US")} tokens) — ${where}`,
      )
    }
    process.exit(0)
  } else if (sub === "set-key" || sub === "delete-key") {
    if (wantHelp) showHelp(CONFIG_HELP, true)
    // Pindahkan API key provider dari config plaintext ke penyimpanan OS
    // (Windows: DPAPI user-scope; selain itu: berkas chmod 600 + peringatan
    // jujur). Config hanya menyimpan referensi `keystore:provider:<id>`.
    const id = positionalArg(args, 2)
    if (!id) {
      usageError("usage: minicode config set-key <id> [--global|--local] [--cwd <dir>]")
    }
    const { deleteSecret, setSecret } = await import("../../src/lib/keystore.ts")
    const key = `provider:${id}`
    if (sub === "delete-key") {
      // deleteSecret fail-closed: false = store tak bisa dibaca/di-parse atau
      // tak bisa ditulis, jadi key MASIH ADA di berkas. Jangan klaim "Removed"
      // dalam kasus itu.
      const removed = await deleteSecret(key)
      if (!removed) {
        console.error(
          "could not remove stored key (keystore unreadable or unwritable — no change made)",
        )
        process.exit(1)
      }
      console.log(
        `${c.green("ok")} Removed stored key for ${c.bold(sanitizeAnsiLine(id))} — update config apiKey manually (provider stays disabled until re-set)`,
      )
      process.exit(0)
    }
    if (!process.stdin.isTTY) {
      console.error(
        "config set-key needs an interactive terminal (refusing to read secret from pipe)",
      )
      process.exit(1)
    }
    const { loadConfig } = await import("../../src/config.ts")
    const { saveProvider } = await import("../../src/providers/provision.ts")
    const global = !args.includes("--local")
    const cfg = await loadConfig(getArg("--cwd"), {
      allowLocal: allowLocalHere(args) || !global,
    })
    const entry = cfg.providers.find((p) => p.id === id)
    if (!entry) {
      console.error(
        `provider "${sanitizeAnsiLine(id)}" not found in config — add it first before running set-key`,
      )
      process.exit(1)
    }
    const { askSecret } = await import("../../src/ui/input/input.ts")
    const secret = await askSecret(
      `API key for ${sanitizeAnsiLine(id)} (hidden, empty = cancel) > `,
    )
    if (!secret) {
      console.log(c.yellow("canceled"))
      process.exit(1)
    }
    const backend = await setSecret(key, secret)
    if (!backend) {
      console.error("could not store secret (keystore unavailable, locked, corrupt, or unwritable)")
      process.exit(1)
    }
    await saveProvider({ ...entry, apiKey: `keystore:${key}` }, { global, cwd: getArg("--cwd") })
    console.log(
      `${c.green("ok")} Stored key for ${c.bold(sanitizeAnsiLine(id))} via ${backend} (${global ? "global" : "local"} config now references it)`,
    )
    process.exit(0)
  } else if (sub === "detect") {
    if (args.includes("--help") || args.includes("-h")) {
      console.log("usage: minicode config detect --baseUrl <url> --apiKey <key>")
      process.exit(0)
    }
    const baseUrl = getArg("--baseUrl")
    const apiKey = getArg("--apiKey")
    if (!baseUrl || !apiKey) {
      usageError("usage: minicode config detect --baseUrl <url> --apiKey <key>")
    }
    const { detectModels } = await import("../../src/providers/detect.ts")
    const res = await detectModels(baseUrl, apiKey).catch((e) => {
      // Host mati total (bukan sekadar tanpa /models) — katakan begitu,
      // jangan "Detected 0 models" yang menyalahkan kredensial.
      console.error(`${c.red("failed")} ${formatError(e)} — ${t("err.networkFix")}`)
      process.exit(1)
    })
    console.log(
      `${c.green("ok")} Detected ${res.models.length} models (${sanitizeAnsiLine(res.providerHint)}):\n${res.models.map((m) => `  ${glyphs.dot} ${sanitizeAnsiLine(m)}`).join("\n")}`,
    )
    process.exit(0)
  } else if (sub === "mcp") {
    const mcpSub = args[2]
    if (wantHelp) showHelp(MCP_HELP, true)
    if (mcpSub === "add") {
      const id = positionalArg(args, 3)
      const command = getArg("--command")
      const cmdArgsRaw = getArg("--args")
      const url = getArg("--url")
      // Dua bentuk transport: stdio (--command) atau Streamable HTTP (--url).
      if (!id || (!command && !url)) {
        usageError(
          'usage: minicode config mcp add <id> --command <cmd> --args "<a1,a2>" [--env K=V]\n' +
            "       minicode config mcp add <id> --url <https://…> [--header K=V] [--allow-private]\n" +
            "       [--global|--local]",
        )
      }
      const env = parseKvList(getArg("--env"))

      if (url) {
        const headers = parseKvList(getArg("--header"))
        try {
          const parsed = new URL(url)
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            console.error(`URL must use http/https, not ${parsed.protocol}`)
            process.exit(2)
          }
        } catch {
          console.error(`Invalid URL: ${sanitizeAnsiLine(url)}`)
          process.exit(2)
        }
        // P10: add branch WAJIB menghormati --cwd seperti remove —
        // sebelumnya menulis ke process.cwd() diam-diam (salah direktori).
        await saveMcpServer(
          {
            id,
            url,
            ...(Object.keys(headers).length ? { headers } : {}),
            ...(args.includes("--allow-private") ? { allowPrivateHost: true } : {}),
          },
          { global: !args.includes("--local"), cwd: getArg("--cwd") },
        )
        console.log(
          `${c.green("ok")} Saved MCP server "${c.bold(sanitizeAnsiLine(id))}" (http): ${sanitizeAnsiLine(url)}`,
        )
        process.exit(0)
      }

      const cmdArgs = parseCsvList(cmdArgsRaw)
      await saveMcpServer(
        { id, command, args: cmdArgs, ...(Object.keys(env).length ? { env } : {}) },
        { global: !args.includes("--local"), cwd: getArg("--cwd") },
      )
      console.log(
        `${c.green("ok")} Saved MCP server "${c.bold(sanitizeAnsiLine(id))}": ${sanitizeAnsiLine(command ?? "")} ${cmdArgs.map((a) => sanitizeAnsiLine(a)).join(" ")}`,
      )
      process.exit(0)
    } else if (mcpSub === "list") {
      const cfg = await loadConfig(getArg("--cwd"), { allowLocal: allowLocalHere(args) })
      if (!cfg.mcpServers?.length)
        console.log(c.dim("(no MCP servers configured - add via minicode config mcp add)"))
      else {
        // Server bisa stdio (command+args) atau HTTP (url). Tampilkan keduanya
        // di kolom yang sama supaya tabel tetap ringkas.
        const tableData = cfg.mcpServers.map((m) => ({
          id: c.cyan(sanitizeAnsiLine(m.id)),
          command: m.url ? c.dim("(http)") : sanitizeAnsiLine(m.command ?? ""),
          args: c.dim(sanitizeAnsiLine(m.url ?? (m.args ?? []).join(" "))),
        }))
        console.log(
          `\n${c.bold("Configured MCP Servers")}\n` +
            renderTable(
              [
                { header: "Server ID", key: "id", width: 14 },
                { header: "Command", key: "command", width: 20 },
                { header: "Args / URL", key: "args", width: 36 },
              ],
              tableData,
            ) +
            "\n",
        )
      }
      process.exit(0)
    } else if (mcpSub === "remove") {
      const id = positionalArg(args, 3)
      if (!id) {
        usageError("usage: minicode config mcp remove <id> [--global|--local]")
      }
      await removeMcpServer(id, { global: !args.includes("--local"), cwd: getArg("--cwd") })
      console.log(
        `${c.green("ok")} Removed MCP server ${sanitizeAnsiLine(id)} (${!args.includes("--local") ? "global" : "local"})`,
      )
      process.exit(0)
    } else {
      showHelp(MCP_HELP, isHelpFlag(mcpSub), mcpSub)
    }
  } else if (sub === "lsp") {
    const lspSub = args[2]
    if (wantHelp) showHelp(LSP_HELP, true)
    if (lspSub === "add") {
      const ext = positionalArg(args, 3)
      const command = getArg("--command")
      const cmdArgsRaw = getArg("--args") ?? ""
      if (!ext || !command) {
        usageError(
          'usage: minicode config lsp add <ext> --command <cmd> [--args "<arg1,arg2>"] [--env K=V] [--global|--local]',
        )
      }
      const cmdArgs = parseCsvList(cmdArgsRaw)
      const env = parseKvList(getArg("--env"))
      await saveLspServer(
        { ext, command, args: cmdArgs, ...(Object.keys(env).length ? { env } : {}) },
        { global: !args.includes("--local"), cwd: getArg("--cwd") },
      )
      console.log(
        `${c.green("ok")} Saved LSP server for ${c.bold(sanitizeAnsiLine(ext))}: ${sanitizeAnsiLine(command)} ${cmdArgs.map((a) => sanitizeAnsiLine(a)).join(" ")}`,
      )
      process.exit(0)
    } else if (lspSub === "list") {
      const cfg = await loadConfig(getArg("--cwd"), { allowLocal: allowLocalHere(args) })
      if (!cfg.lspServers?.length)
        console.log(c.dim("(no LSP servers configured - add via minicode config lsp add)"))
      else {
        const tableData = cfg.lspServers.map((l) => ({
          ext: c.cyan(sanitizeAnsiLine(l.ext)),
          command: sanitizeAnsiLine(l.command),
          args: c.dim(sanitizeAnsiLine(l.args.join(" "))),
        }))
        console.log(
          `\n${c.bold("Configured LSP Language Servers")}\n` +
            renderTable(
              [
                { header: "Extension", key: "ext", width: 12 },
                { header: "Command", key: "command", width: 22 },
                { header: "Arguments", key: "args", width: 36 },
              ],
              tableData,
            ) +
            "\n",
        )
      }
      process.exit(0)
    } else if (lspSub === "remove") {
      const ext = positionalArg(args, 3)
      if (!ext) {
        usageError("usage: minicode config lsp remove <ext> [--global|--local]")
      }
      await removeLspServer(ext, { global: !args.includes("--local"), cwd: getArg("--cwd") })
      console.log(
        `${c.green("ok")} Removed LSP server for ${sanitizeAnsiLine(ext)} (${!args.includes("--local") ? "global" : "local"})`,
      )
      process.exit(0)
    } else {
      showHelp(LSP_HELP, isHelpFlag(lspSub), lspSub)
    }
  } else {
    showHelp(CONFIG_HELP, isHelpFlag(sub), sub)
  }
}
