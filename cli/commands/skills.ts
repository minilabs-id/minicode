import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { findSkill, invalidateSkillCache, loadSkills, skillsRoot } from "../../src/skills/loader.ts"
import { sanitizeAnsi, sanitizeAnsiLine } from "../../src/ui/render/sanitize.ts"
import { renderTable } from "../../src/ui/render/table.ts"
import { c } from "../../src/ui/render/theme.ts"
import { allowLocalSubcommand, hasHelpFlag, positionalSubArg } from "../args.ts"

const SKILLS_HELP = `minicode skills — markdown skills in .minicode/skills/*.md

  minicode skills list [--allow-local-config]           list installed skills
  minicode skills show <name> [--allow-local-config]    show one skill
  minicode skills available                             list external pinned skills (not installed yet)
  minicode skills add <id>                              install one external pinned skill (verifies sha256)
  minicode skills remove <id>                           remove one installed external skill
  minicode skills verify [<id>]                         re-check installed external skill metadata
  minicode skills update <id>                           re-install a pinned external skill at its pinned ref

  External skills are pinned to a commit + sha256 and installed on demand.
  In interactive mode, run a skill with /name [arguments]. Unknown external
  skills can also be auto-installed when invoked from a session.`

const out = (msg: string): void => console.log(msg)
const err = (msg: string): void => console.error(msg)

export async function handleSkills(
  args: string[],
  getArg: (name: string) => string | undefined,
): Promise<never> {
  const cwdArg = getArg("--cwd")
  const allowLocal = allowLocalSubcommand(args)
  const sub = args[1]
  if (hasHelpFlag(args)) {
    out(SKILLS_HELP)
    process.exit(0)
  }
  if (sub === "available") {
    const { listExternalSkills } = await import("../../src/skills/installer.ts")
    const rows = await listExternalSkills()
    if (rows.length === 0) {
      out(c.dim("(registry eksternal kosong)"))
      process.exit(0)
    }
    const data = rows.map((r) => ({
      id: c.yellow(sanitizeAnsiLine(r.id)),
      status: r.installed ? c.green("installed") : c.dim("available"),
      roles: sanitizeAnsiLine(r.roles.join(",") || "-"),
      desc: sanitizeAnsiLine(r.description),
    }))
    out(
      `\n${c.bold("External Skills (pinned)")}\n` +
        renderTable(
          [
            { header: "Id", key: "id", width: 26 },
            { header: "Status", key: "status", width: 11 },
            { header: "Roles", key: "roles", width: 18 },
            { header: "Description", key: "desc", width: 52 },
          ],
          data,
        ) +
        `\n${c.dim("Install: minicode skills add <id>")}\n`,
    )
    process.exit(0)
  }
  if (sub === "add" || sub === "update") {
    const id = positionalSubArg(args, 2)
    if (!id) {
      err(`usage: minicode skills ${sub} <id>`)
      process.exit(2)
    }
    const { installExternalSkill } = await import("../../src/skills/installer.ts")
    const res = await installExternalSkill(id)
    if (!res.ok) {
      err(
        `gagal ${sub} ${sanitizeAnsiLine(id)}: ${sanitizeAnsiLine(res.message ?? "unknown error")}`,
      )
      process.exit(1)
    }
    out(
      `${c.green(res.status === "installed" ? "terpasang" : "terverifikasi")}: ${c.yellow(sanitizeAnsiLine(res.id))}${res.dir ? c.dim(` → ${sanitizeAnsiLine(res.dir)}`) : ""}`,
    )
    process.exit(0)
  }
  if (sub === "remove") {
    const id = positionalSubArg(args, 2)
    if (!id) {
      err("usage: minicode skills remove <id>")
      process.exit(2)
    }
    const dir = join(skillsRoot(), id)
    if (!existsSync(dir)) {
      err(`skill eksternal "${sanitizeAnsiLine(id)}" tidak terpasang`)
      process.exit(1)
    }
    await rm(dir, { recursive: true, force: true })
    invalidateSkillCache()
    out(`${c.green("dihapus")}: ${c.yellow(sanitizeAnsiLine(id))}`)
    process.exit(0)
  }
  if (sub === "verify") {
    const { verifyExternalSkill, verifyAllExternalSkills } = await import(
      "../../src/skills/installer.ts"
    )
    const id = positionalSubArg(args, 2)
    const results = id ? [await verifyExternalSkill(id)] : await verifyAllExternalSkills()
    const installed = results.filter((r) => r.status !== "missing")
    if (installed.length === 0) {
      out(c.dim("(tidak ada skill eksternal yang terpasang)"))
      process.exit(0)
    }
    for (const r of results) {
      if (r.status === "missing") continue
      out(
        `${r.ok ? c.green("ok") : c.red("FAIL")} ${sanitizeAnsiLine(r.id)}: ${sanitizeAnsiLine(r.message)}`,
      )
    }
    process.exit(results.some((r) => r.status !== "missing" && !r.ok) ? 1 : 0)
  }
  if (sub === "list" || sub === undefined) {
    const all = await loadSkills(cwdArg, { allowLocal })
    if (all.length === 0) {
      out(
        c.dim(
          allowLocal
            ? "(no skills yet - add markdown files in .minicode/skills/*.md)"
            : "(no global skills - pass --allow-local-config to include project .minicode/skills)",
        ),
      )
      process.exit(0)
    }
    const tableData = all.map((s) => ({
      skill: c.yellow(`/${sanitizeAnsiLine(s.name)}`),
      desc: sanitizeAnsiLine(s.description || "(no description)"),
      ...(s.source === "external"
        ? { source: c.dim(`external:${sanitizeAnsiLine(s.sourceLabel ?? "pinned")}`) }
        : {}),
    }))
    const columns = [
      { header: "Command", key: "skill", width: 18 },
      { header: "Description", key: "desc", width: 56 },
      ...(tableData.some((r) => "source" in r)
        ? [{ header: "Source", key: "source", width: 34 }]
        : []),
    ]
    out(`\n${c.bold("Installed Skills")}\n${renderTable(columns, tableData)}\n`)
    process.exit(0)
  }
  if (sub === "show") {
    const name = positionalSubArg(args, 2)
    if (!name) {
      err("usage: minicode skills show <name>")
      process.exit(2)
    }
    const s = await findSkill(name, cwdArg, { allowLocal })
    if (!s) {
      err(`skill "${sanitizeAnsiLine(name)}" not found - see: minicode skills list`)
      process.exit(1)
    }
    out(
      `${c.bold(c.cyan(`/${sanitizeAnsiLine(s.name)}`))} ${c.dim(`- ${sanitizeAnsiLine(s.description)}`)}${s.sourceLabel ? c.dim(` (external ${sanitizeAnsiLine(s.sourceLabel)})`) : ""}\n\n${sanitizeAnsi(s.body)}`,
    )
    process.exit(0)
  }
  err(`unknown skills subcommand: ${sanitizeAnsiLine(sub)}\n`)
  out(SKILLS_HELP)
  process.exit(2)
}
