#!/usr/bin/env bun
// Sinkronisasi & validasi versi rilis CLI + Desktop dalam satu sumber kebenaran.
// Menjaga `package.json`, `desktop/package.json`, dan `desktop/electrobun.config.ts`
// tidak pernah drift saat rilis CLI & Desktop dibuat bersamaan.

import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const ROOT = resolve(import.meta.dir, "..")

const PATHS = {
  rootPkg: join(ROOT, "package.json"),
  desktopPkg: join(ROOT, "desktop", "package.json"),
  electrobunCfg: join(ROOT, "desktop", "electrobun.config.ts"),
}

function readVersions(): { root: string; desktop: string; electrobun: string } {
  const rootPkg = JSON.parse(readFileSync(PATHS.rootPkg, "utf8")) as { version?: string }
  const desktopPkg = JSON.parse(readFileSync(PATHS.desktopPkg, "utf8")) as { version?: string }
  const electrobunSrc = readFileSync(PATHS.electrobunCfg, "utf8")
  const m = electrobunSrc.match(/version:\s*"([^"]+)"/)
  return {
    root: rootPkg.version ?? "",
    desktop: desktopPkg.version ?? "",
    electrobun: m?.[1] ?? "",
  }
}

function writeJsonVersion(path: string, version: string): void {
  const raw = readFileSync(path, "utf8")
  const updated = raw.replace(/("version"\s*:\s*)"[^"]+"/, `$1"${version}"`)
  if (updated === raw && !raw.includes(`"${version}"`)) {
    throw new Error(`field "version" tidak ditemukan di ${path}`)
  }
  writeFileSync(path, updated, "utf8")
}

function writeElectrobunVersion(path: string, version: string): void {
  const raw = readFileSync(path, "utf8")
  const updated = raw.replace(/(version:\s*)"[^"]+"/, `$1"${version}"`)
  if (updated === raw && !raw.includes(`"${version}"`)) {
    throw new Error(`field app.version tidak ditemukan di ${path}`)
  }
  writeFileSync(path, updated, "utf8")
}

const arg = process.argv[2]?.trim()
if (!arg || arg === "--check") {
  const v = readVersions()
  const ok = SEMVER_RE.test(v.root) && v.root === v.desktop && v.root === v.electrobun
  if (!ok) {
    console.error(
      `[release-sync] Versi tidak sinkron: root=${v.root}, desktop/package.json=${v.desktop}, electrobun=${v.electrobun}`,
    )
    process.exit(1)
  }
  console.log(`[release-sync] OK (${v.root})`)
  process.exit(0)
}

const nextVersion = arg.startsWith("v") ? arg.slice(1) : arg
if (!SEMVER_RE.test(nextVersion)) {
  console.error(`[release-sync] Format semver tidak valid: ${arg}`)
  process.exit(1)
}

writeJsonVersion(PATHS.rootPkg, nextVersion)
writeJsonVersion(PATHS.desktopPkg, nextVersion)
writeElectrobunVersion(PATHS.electrobunCfg, nextVersion)
console.log(`[release-sync] Seluruh manifes disetel ke ${nextVersion}`)
