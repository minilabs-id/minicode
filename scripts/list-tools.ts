#!/usr/bin/env bun
// Daftar tool bawaan yang teregistrasi. Dipakai docs/tools.md.
//
// KENAPA ada: docs dulu menyuruh `bun -e "import ..."`, yang justru DITOLAK
// bash-guard minicode sendiri ("inline interpreter code"). Skrip ini adalah
// bentuk yang bisa dijalankan di dalam harness maupun di CI.

import { allTools } from "../src/tools/index.ts"

const names = allTools.map((t) => t.name)
if (process.argv.includes("--json")) {
  process.stdout.write(`${JSON.stringify(names)}\n`)
} else {
  process.stdout.write(`${names.length} tool: ${names.join(" ")}\n`)
}
