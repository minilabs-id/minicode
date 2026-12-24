// P2.12 — penemuan daemon: endpoint + lease kehidupan.
//
// Kenapa file, bukan registry terpusat: daemon adalah milik SATU workspace
// (`<cwd>/.minicode`), sama seperti sesinya. Registry lintas-workspace akan
// membuat sesi proyek A terlihat dari proyek B — kebocoran scope yang tak
// diminta siapa pun.
//
// Dua aturan keras:
//   1. PID BUKAN otoritas. PID dapat didaur ulang oleh OS; mencocokkan PID
//      "masih hidup" = klaim yang bisa salah. PID dicatat untuk diagnosis
//      manusia, TIDAK PERNAH untuk memutuskan.
//   2. Recency BUKAN liveness. File yang masih hangat bisa jadi milik proses
//      yang baru saja crash. Status "alive" hanya boleh datang dari probe
//      koneksi yang berhasil; lease segar hanya menghasilkan "suspect" —
//      ada kandidat, belum terbukti.

import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { userInfo } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { killWindowsPidTreeAsync } from "../lib/process-tree.ts"
import { resolveTrustedExecutable } from "../lib/trusted-exec.ts"
import { sanitizeSpawnEnv } from "../policy/scrub.ts"

const ENDPOINT_FILE = "daemon-endpoint.json"
const LEASE_FILE = "daemon-lease.json"
const START_LOCK_FILE = "daemon-start.lock"
const DEFAULT_START_LOCK_STALE_MS = 20_000

/** Lease dianggap basi bila lebih tua dari ini (heartbeat jauh lebih sering). */
const LEASE_STALE_MS = 15_000

export interface DaemonEndpoint {
  version: 1
  port: number
  host: string
  /** Incarnation daemon — diputar setiap start; kembar = bukan milik kita. */
  incarnation: string
  startedAt: number
  /** Label workspace (dibasuh) — diagnosis, bukan kunci keputusan. */
  workspace: string
  /**
   * AKAR KEPERCAYAAN LOKAL (base64url, 32 byte acak).
   *
   * Daemon tak dapat menunggu "capability" dari klien yang belum terautentikasi
   * — itu lingkaran. Jadi berkas endpoint (0600, di dalam `.minicode/` yang
   * gitignored) menjadi sumber kepercayaan: siapa pun yang bisa membacanya
   * berada di level akses yang sama dengan kepemilikan repo itu sendiri, dan
   * dari situ ia MENERBITKAN capability bercakupan + ber-TTL.
   *
   * Konsekuensi yang disadari: secret ada di disk. Imbalannya: secret tidak
   * pernah lewat IPC, capability yang beredar tetap terbatas cakupan dan
   * waktu, dan restart memutar inkarnasi sehingga capability lama mati.
   */
  bootstrap: string
  /** Aditif: versi core daemon saat mulai (untuk deteksi drift CLI vs Desktop). */
  coreVersion?: string
  /** Aditif: daftar kapabilitas aditif daemon. */
  capabilities?: string[]
}

export interface DaemonLease {
  version: 1
  incarnation: string
  /** Diagnosis manusia saja — TIDAK PERNAH jadi dasar keputusan. */
  pid: number
  updatedAt: number
}

export type DiscoveryStatus = "none" | "stale" | "suspect" | "foreign"

export interface DiscoveryResult {
  status: DiscoveryStatus
  endpoint: DaemonEndpoint | null
  lease: DaemonLease | null
  /** Alasan manusia (sanitasi) untuk status non-ok. */
  reason?: string
  endpointPath: string
  leasePath: string
}

function endpointPath(cwd?: string): string {
  // Baca/penemuan TIDAK boleh membuat direktori `.minicode/` sebagai efek samping;
  // pembuatan direktori hanya dilakukan di jalur tulis (`writeEndpoint`/`writeLease`).
  return join(resolve(cwd ?? process.cwd(), ".minicode"), ENDPOINT_FILE)
}

function leasePath(cwd?: string): string {
  return join(resolve(cwd ?? process.cwd(), ".minicode"), LEASE_FILE)
}

function startLockPath(cwd?: string, lockFile = START_LOCK_FILE): string {
  return join(resolve(cwd ?? process.cwd(), ".minicode"), lockFile)
}

let cachedCoreVersion: string | null = null

/** Baca versi paket core MiniCode sekali saja dari package.json (tanpa impor cli/). */
export function readDaemonCoreVersion(): string {
  if (cachedCoreVersion !== null) return cachedCoreVersion
  try {
    const pkgUrl = new URL("../../package.json", import.meta.url)
    const parsed = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: unknown }
    cachedCoreVersion = typeof parsed.version === "string" ? parsed.version : "0.0.0"
  } catch {
    cachedCoreVersion = "0.0.0"
  }
  return cachedCoreVersion
}

export interface DaemonStartLock {
  readonly path: string
  release(): void
}

/** True bila lock start sudah ditinggalkan pemegang mati / kedaluwarsa. */
function isStartLockStale(path: string, staleMs: number): boolean {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      pid?: unknown
      createdAt?: unknown
    }
    const pid = typeof raw.pid === "number" ? raw.pid : -1
    const createdAt = typeof raw.createdAt === "number" ? raw.createdAt : 0
    return isPidDead(pid) || Date.now() - createdAt >= staleMs
  } catch {
    try {
      const st = statSync(path)
      return Date.now() - st.mtimeMs >= staleMs
    } catch {
      return true
    }
  }
}

/** Hapus marker reclaim hanya bila pemegangnya sudah mati/kedaluwarsa. */
function removeStaleReclaimMarker(markerPath: string, staleMs: number): boolean {
  try {
    const raw = JSON.parse(readFileSync(markerPath, "utf8")) as {
      pid?: unknown
      createdAt?: unknown
    }
    const pid = typeof raw.pid === "number" ? raw.pid : -1
    const createdAt = typeof raw.createdAt === "number" ? raw.createdAt : 0
    if (!isPidDead(pid) && Date.now() - createdAt < staleMs) return false
  } catch {
    try {
      const st = statSync(markerPath)
      if (Date.now() - st.mtimeMs < staleMs) return false
    } catch {
      return false
    }
  }
  try {
    unlinkSync(markerPath)
    return true
  } catch {
    return false
  }
}

/**
 * Kunci atomik lintas proses (`O_CREAT | O_EXCL`) untuk mencegah double-spawn
 * ketika CLI dan Desktop menyalakan daemon pada workspace yang sama secara serentak.
 *
 * Takeover lock stale diserialisasi lewat marker `<lock>.reclaim` (O_EXCL):
 * hanya pemegang marker yang boleh unlink lock stale lalu membuat lock baru.
 * Tanpa marker, dua penantang sama-sama bisa melihat lock stale, A unlink +
 * membuat lock baru, lalu B (yang sudah memutuskan stale) meng-unlink lock A.
 */
export function tryAcquireDaemonStartLock(
  cwd?: string,
  opts?: { staleMs?: number; lockFile?: string },
): DaemonStartLock | null {
  const path = startLockPath(cwd, opts?.lockFile)
  const dir = resolve(path, "..")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const staleMs = Math.max(2_000, opts?.staleMs ?? DEFAULT_START_LOCK_STALE_MS)
  const token = randomBytes(8).toString("hex")
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() })

  const makeLock = (): DaemonStartLock => {
    let released = false
    return {
      path,
      release: () => {
        if (released) return
        released = true
        try {
          const raw = JSON.parse(readFileSync(path, "utf8")) as { token?: unknown }
          if (raw.token !== token) return
          unlinkSync(path)
        } catch {}
      },
    }
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600)
      try {
        writeFileSync(fd, `${payload}\n`, "utf8")
      } finally {
        try {
          closeSync(fd)
        } catch {}
      }
      return makeLock()
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code
      if (code !== "EEXIST") return null
      if (!isStartLockStale(path, staleMs)) return null

      const markerPath = `${path}.reclaim`
      try {
        const markerFd = openSync(markerPath, "wx", 0o600)
        try {
          writeFileSync(
            markerFd,
            `${JSON.stringify({ pid: process.pid, token, createdAt: Date.now() })}\n`,
            "utf8",
          )
        } finally {
          try {
            closeSync(markerFd)
          } catch {}
        }
      } catch (re) {
        if ((re as NodeJS.ErrnoException | null)?.code === "EEXIST") {
          // Kontender lain sedang merebut lock stale ini. Jangan ikut unlink;
          // coba lagi hanya bila marker-nya sendiri sudah ditinggalkan.
          if (removeStaleReclaimMarker(markerPath, staleMs)) continue
        }
        return null
      }
      try {
        // Cek ulang setelah memegang hak reclaim: lock bisa saja sudah diganti
        // lock segar di antara pembacaan awal dan pembuatan marker.
        if (!isStartLockStale(path, staleMs)) return null
        try {
          unlinkSync(path)
        } catch {}
        const fd = openSync(path, "wx", 0o600)
        try {
          writeFileSync(fd, `${payload}\n`, "utf8")
        } finally {
          try {
            closeSync(fd)
          } catch {}
        }
        return makeLock()
      } catch {
        return null
      } finally {
        try {
          unlinkSync(markerPath)
        } catch {}
      }
    }
  }
  return null
}

/**
 * Win32 mengabaikan mode POSIX, jadi `0600` pada berkas endpoint (yang memuat
 * bootstrap secret) TIDAK membatasi siapa pun. Satu-satunya kontrol nyata
 * adalah ACL: cabut warisan lalu beri hak penuh hanya ke user pemilik.
 *
 * Best-effort dan senyap: kegagalan icacls (kebijakan domain, PATH aneh)
 * tidak boleh menggagalkan daemon — tapi juga tidak boleh dianggap aman.
 * Residual yang tersisa (mesin multi-user Windows tanpa izin mengubah ACL)
 * didokumentasikan di docs/security.md.
 */
/** Seam uji: amati pemanggilan hardening (tersedia juga di non-Windows). */
let aclProbe: ((path: string) => void) | null = null
export function __setDiscoveryAclProbeForTest(fn: ((path: string) => void) | null): void {
  aclProbe = fn
}

function hardenAcl(path: string, probeTarget = path): void {
  aclProbe?.(probeTarget)
  if (process.platform !== "win32") return
  let user = ""
  try {
    user = userInfo().username
  } catch {
    return
  }
  if (!user) return
  const icacls = resolveTrustedExecutable("icacls")
  if (!isAbsolute(icacls)) return
  try {
    execFileSync(icacls, [path, "/inheritance:r", "/grant:r", `${user}:F`], {
      stdio: "ignore",
      windowsHide: true,
      env: sanitizeSpawnEnv(process.env),
    })
  } catch {}
}

/**
 * Tulis atomik (tmp O_EXCL + ACL + rename) supaya pembaca tak pernah melihat
 * file separuh maupun secret ber-ACL terbuka sebelum rename.
 *
 * E-20: `rename` mengganti inode, jadi ACL dipasang pada tmp SEBELUM rename
 * untuk endpoint (bootstrap secret), sementara lease cukup 0600 tanpa icacls.
 */
function writeAtomic(path: string, value: unknown, opts: { hardenAcl: boolean }): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" })
    if (opts.hardenAcl) hardenAcl(tmp, path)
    renameSync(tmp, path)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw err
  }
}

const STALE_TMP_GRACE_MS = 60_000
const DAEMON_TMP_RE = /^(?:daemon-endpoint|daemon-lease)\.json\.(\d+)\.[0-9a-f]+\.tmp$/

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException | null)?.code !== "EPERM"
  }
}

/**
 * F-9: sapu file `.tmp` sisa SIGKILL di `.minicode/` (termasuk yang memuat
 * bootstrap secret) bila pemilik PID-nya sudah mati atau lebih tua dari grace.
 */
function sweepStaleDiscoveryTmp(dir: string, now = Date.now()): void {
  try {
    for (const name of readdirSync(dir)) {
      const m = DAEMON_TMP_RE.exec(name)
      if (!m) continue
      const full = join(dir, name)
      const pid = Number(m[1])
      try {
        const st = statSync(full)
        if (now - st.mtimeMs >= STALE_TMP_GRACE_MS || isPidDead(pid)) {
          unlinkSync(full)
        }
      } catch {}
    }
  } catch {}
}

export function writeEndpoint(ep: DaemonEndpoint, cwd?: string): string {
  const p = endpointPath(cwd)
  const dir = resolve(p, "..")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  sweepStaleDiscoveryTmp(dir)
  writeAtomic(p, ep, { hardenAcl: true })
  return p
}

export function readEndpoint(cwd?: string): DaemonEndpoint | null {
  const p = endpointPath(cwd)
  if (!existsSync(p)) return null
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as DaemonEndpoint
    if (
      raw?.version !== 1 ||
      typeof raw.port !== "number" ||
      !Number.isInteger(raw.port) ||
      raw.port <= 0 ||
      raw.port > 65535 ||
      typeof raw.incarnation !== "string" ||
      raw.incarnation.length === 0 ||
      typeof raw.bootstrap !== "string" ||
      raw.bootstrap.length < 32
    ) {
      return null
    }
    const host = typeof raw.host === "string" ? raw.host.trim() : "127.0.0.1"
    // Endpoint daemon wajib loopback agar file endpoint yang dimanipulasi
    // tidak dapat mengarahkan klien + capability ke host remote.
    if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
      return null
    }
    return { ...raw, host }
  } catch {
    return null
  }
}

export function writeLease(l: DaemonLease, cwd?: string): string {
  const p = leasePath(cwd)
  const dir = resolve(p, "..")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  sweepStaleDiscoveryTmp(dir)
  writeAtomic(p, l, { hardenAcl: false })
  return p
}

export function readLease(cwd?: string): DaemonLease | null {
  const p = leasePath(cwd)
  if (!existsSync(p)) return null
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as DaemonLease
    if (raw?.version !== 1 || typeof raw.incarnation !== "string") return null
    if (typeof raw.updatedAt !== "number") return null
    return { ...raw, pid: typeof raw.pid === "number" ? raw.pid : -1 }
  } catch {
    return null
  }
}

/**
 * Penemuan = kueri turunan (baca endpoint + lease) + penilaian kehidupan.
 *
 * Menghasilkan status, BUKAN boolean "ada/tidak": caller yang memutuskan
 * "hidup" haruslah yang melakukan probe koneksi. Fungsi ini sengaja tak punya
 * akses jaringan agar tidak bisa "membuktikan" kehidupan yang tak ia uji.
 */
export function discover(cwd?: string, now = Date.now()): DiscoveryResult {
  const endpointPathResolved = endpointPath(cwd)
  const leasePathResolved = leasePath(cwd)
  const endpoint = readEndpoint(cwd)
  const lease = readLease(cwd)

  if (!endpoint && !lease) {
    return {
      status: "none",
      endpoint: null,
      lease: null,
      endpointPath: endpointPathResolved,
      leasePath: leasePathResolved,
    }
  }
  if (!endpoint) {
    return {
      status: "stale",
      endpoint: null,
      lease,
      reason: "lease ada tanpa endpoint (daemon mati tak rapi)",
      endpointPath: endpointPathResolved,
      leasePath: leasePathResolved,
    }
  }
  if (!lease) {
    return {
      status: "stale",
      endpoint,
      lease: null,
      reason: "endpoint ada tanpa lease (belum pernah heartbeat)",
      endpointPath: endpointPathResolved,
      leasePath: leasePathResolved,
    }
  }
  // Incarnation beda = file endpoint ditulis daemon lain, lease belum
  // menyusul (atau sebaliknya) — dua "kepala" berbeda = keadaan tak konsisten,
  // bukan daemon yang sehat.
  if (lease.incarnation !== endpoint.incarnation) {
    return {
      status: "foreign",
      endpoint,
      lease,
      reason: "incarnation endpoint != lease",
      endpointPath: endpointPathResolved,
      leasePath: leasePathResolved,
    }
  }
  const age = now - lease.updatedAt
  // Tolak lease dengan timestamp jauh di masa depan (skew > 5 dtk) agar file
  // lease tak bisa dipalsukan menjadi "segar selamanya".
  if (!Number.isFinite(age) || age > LEASE_STALE_MS || age < -5_000) {
    return {
      status: "stale",
      endpoint,
      lease,
      reason:
        age < -5_000
          ? `lease updatedAt berada di masa depan (${Math.round(-age)}ms)`
          : `lease ${Math.round(age)}ms > ${LEASE_STALE_MS}ms (segarnya habis)`,
      endpointPath: endpointPathResolved,
      leasePath: leasePathResolved,
    }
  }
  // Segar = kandidat. BUKAN "hidup" — caller wajib probe.
  return {
    status: "suspect",
    endpoint,
    lease,
    endpointPath: endpointPathResolved,
    leasePath: leasePathResolved,
  }
}

/**
 * Hapus endpoint/lease HANYA bila milik incarnation kita.
 *
 * Tanpa penguncian incarnation, daemon yang baru start bisa menghapus berkas
 * milik penggantinya (atau sebaliknya) saat shutdown lambat — yang tersisa
 * adalah daemon hidup tanpa penemuan, terlihat "mati" padahal jalan.
 */
export function clearDiscovery(incarnation: string, cwd?: string): boolean {
  let removed = 0
  for (const p of [endpointPath(cwd), leasePath(cwd)]) {
    try {
      const raw = JSON.parse(readFileSync(p, "utf8")) as { incarnation?: string }
      if (raw?.incarnation !== incarnation) continue
      unlinkSync(p)
      removed++
    } catch {
      // File sudah tak ada / tak terbaca — bukan kegagalan yang perlu dilaporkan.
    }
  }
  return removed > 0
}

/** Cek apakah PID masih hidup di OS (hanya untuk konfirmasi proses berakhir saat stop). */
export function isPidAlive(pid: number): boolean {
  return !isPidDead(pid)
}

function readProcessCommandLine(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (process.platform === "win32") {
    try {
      const ps = resolveTrustedExecutable("powershell")
      const out = execFileSync(
        ps,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${Math.floor(pid)}").CommandLine`,
        ],
        {
          encoding: "utf8",
          timeout: 1_500,
          windowsHide: true,
          env: sanitizeSpawnEnv(process.env),
        },
      )
      return out?.trim() || null
    } catch {
      return null
    }
  }
  try {
    const raw = readFileSync(`/proc/${Math.floor(pid)}/cmdline`, "utf8")
    if (raw) return raw.replace(/\0+/g, " ").trim()
  } catch {}
  try {
    const ps = resolveTrustedExecutable("ps")
    const out = execFileSync(ps, ["-p", String(Math.floor(pid)), "-o", "args="], {
      encoding: "utf8",
      timeout: 1_000,
      env: sanitizeSpawnEnv(process.env),
      windowsHide: true,
    })
    return out?.trim() || null
  } catch {
    return null
  }
}

/**
 * Eskalasi penghentian paksa hanya bila graceful shutdown gagal/macet DAN
 * command line PID terverifikasi memang milik `minicode daemon` (anti PID-reuse).
 */
export async function terminateStuckDaemonProcess(opts: {
  pid?: number | null
  incarnation?: string | null
  cwd?: string
}): Promise<{ terminated: boolean; discoveryCleared: boolean }> {
  let terminated = false
  const pid =
    typeof opts.pid === "number" && Number.isInteger(opts.pid) && opts.pid > 0 ? opts.pid : null
  if (pid && !isPidDead(pid)) {
    const cmd = (readProcessCommandLine(pid) ?? "").toLowerCase()
    const looksLikeMinicodeDaemon =
      cmd.includes("daemon") &&
      (cmd.includes("minicode") || cmd.includes("cli/index") || cmd.includes("cli\\index"))
    if (looksLikeMinicodeDaemon) {
      if (process.platform === "win32") {
        terminated = await killWindowsPidTreeAsync(pid, {
          env: sanitizeSpawnEnv(process.env),
          timeoutMs: 2_000,
        })
      } else {
        try {
          process.kill(-pid, "SIGKILL")
          terminated = true
        } catch {
          try {
            process.kill(pid, "SIGKILL")
            terminated = true
          } catch {}
        }
      }
    }
  }
  const inc = opts.incarnation?.trim()
  const discoveryCleared = inc ? clearDiscovery(inc, opts.cwd) : false
  return { terminated, discoveryCleared }
}

/**
 * Hentikan proses CLI `minicode` eksternal secara aman (anti PID-reuse):
 * verifikasi command line OS harus milik CLI `minicode` dan BUKAN proses daemon.
 */
export async function terminateVerifiedCliProcess(
  pid: number,
): Promise<{ terminated: boolean; reason?: string }> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return { terminated: false, reason: "invalid-pid" }
  }
  if (isPidDead(pid)) {
    return { terminated: true, reason: "already-dead" }
  }
  const cmd = (readProcessCommandLine(pid) ?? "").toLowerCase()
  const looksLikeMinicodeCli =
    !cmd.includes("daemon") &&
    (cmd.includes("minicode") || cmd.includes("cli/index") || cmd.includes("cli\\index"))
  if (!looksLikeMinicodeCli) {
    return { terminated: false, reason: "pid-not-verified-cli" }
  }
  if (process.platform === "win32") {
    const killed = await killWindowsPidTreeAsync(pid, {
      env: sanitizeSpawnEnv(process.env),
      timeoutMs: 2_500,
    })
    return { terminated: killed || isPidDead(pid) }
  }
  try {
    process.kill(pid, "SIGTERM")
  } catch {
    return { terminated: isPidDead(pid) }
  }
  const deadline = Date.now() + 1_500
  while (Date.now() < deadline) {
    if (isPidDead(pid)) return { terminated: true }
    await new Promise((r) => setTimeout(r, 80))
  }
  try {
    process.kill(pid, "SIGKILL")
  } catch {}
  return { terminated: isPidDead(pid) }
}
