// Utilitas ikon jendela native Windows untuk MiniCode Desktop.
//
// Electrobun 2.0.8 membungkus launcher & runtime ke `launcher.exe` + `bun.exe`, namun
// `BrowserWindow` belum memanggil `setWindowIcon` saat jendela dibuat sehingga `HWND`
// mewarisi `IDI_APPLICATION` (logo jendela bawaan Windows) pada thumbnail hover taskbar
// maupun Alt+Tab. Modul ini menetapkan AppUserModelID proses dan mengirim `WM_SETICON`
// (`ICON_SMALL` + `ICON_BIG`) serta ikon kelas jendela dari `app.ico` bundel/aset.

import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const IMAGE_ICON = 1
const LR_LOADFROMFILE = 0x0010
const LR_DEFAULTSIZE = 0x0040
const WM_SETICON = 0x0080
const ICON_SMALL = 0
const ICON_BIG = 1
const GCLP_HICON = -14
const GCLP_HICONSM = -34
const SM_CXICON = 11
const SM_CYICON = 12
const SM_CXSMICON = 49
const SM_CYSMICON = 50

let cachedIconPath: string | null = null
let cachedSmallIcon: unknown = null
let cachedBigIcon: unknown = null
let appIdApplied = false

function toUtf16Z(text: string): Uint8Array {
  return Buffer.from(`${text}\0`, "utf16le")
}

function toUtf8Z(text: string): Uint8Array {
  return Buffer.from(`${text}\0`, "utf8")
}

/**
 * Cari path `icon.ico` / `Resources/app.ico` untuk instalasi Windows terpasang maupun mode dev.
 * Diuji deterministik lewat injeksi `execPath` dan `moduleDir`.
 */
export function resolveWindowsAppIconPath(opts?: {
  execPath?: string
  moduleDir?: string
  existsFn?: (path: string) => boolean
}): string | null {
  const exists = opts?.existsFn ?? existsSync
  const execDir = dirname(opts?.execPath ?? process.execPath)
  const modDir = opts?.moduleDir ?? import.meta.dir
  const candidates = [
    resolve(execDir, "..", "Resources", "app.ico"),
    resolve(execDir, "Resources", "app.ico"),
    resolve(modDir, "..", "..", "assets", "icon.ico"),
  ]
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return null
}

/**
 * Daftarkan AppUserModelID aplikasi sebelum jendela dibuat agar Windows Taskbar mengikat
 * proses `bun.exe` yang membuka jendela ke shortcut & identitas `id.minilabs.minicode`.
 */
export async function applyWindowsAppIdentity(appId = "id.minilabs.minicode"): Promise<boolean> {
  if (process.platform !== "win32" || appIdApplied) return false
  try {
    const { dlopen, FFIType, ptr } = await import("bun:ffi")
    const shell32 = dlopen("shell32.dll", {
      SetCurrentProcessExplicitAppUserModelID: {
        args: [FFIType.ptr],
        returns: FFIType.i32,
      },
    })
    const buf = toUtf16Z(appId)
    const hr = shell32.symbols.SetCurrentProcessExplicitAppUserModelID(ptr(buf))
    appIdApplied = hr === 0
    return appIdApplied
  } catch {
    return false
  }
}

/**
 * Terapkan `app.ico` ke `HWND` jendela Desktop Windows agar preview hover taskbar dan Alt+Tab
 * tidak lagi menampilkan ikon default aplikasi Windows (`IDI_APPLICATION`).
 */
export async function applyWindowsWindowIcon(opts?: {
  windowPtr?: unknown
  iconPath?: string | null
  execPath?: string
}): Promise<boolean> {
  if (process.platform !== "win32") return false
  const icoPath = opts?.iconPath ?? resolveWindowsAppIconPath({ execPath: opts?.execPath })
  if (!icoPath || !existsSync(icoPath)) return false

  let applied = false

  // 1. Coba API wrapper native Electrobun bila pointer jendela tersedia.
  if (opts?.windowPtr) {
    try {
      const { dlopen, FFIType, ptr } = await import("bun:ffi")
      const wrapperPath = join(dirname(opts?.execPath ?? process.execPath), "libNativeWrapper.dll")
      if (existsSync(wrapperPath)) {
        const wrapper = dlopen(wrapperPath, {
          setWindowIcon: {
            args: [FFIType.ptr, FFIType.ptr],
            returns: FFIType.void,
          },
        })
        const cPath = toUtf8Z(icoPath)
        wrapper.symbols.setWindowIcon(
          opts.windowPtr as Parameters<typeof wrapper.symbols.setWindowIcon>[0],
          ptr(cPath),
        )
        applied = true
      }
    } catch {}
  }

  // 2. Pastikan `WM_SETICON` (ICON_SMALL + ICON_BIG) dan `GCLP_HICON`/`GCLP_HICONSM` benar-benar
  // terpasang langsung pada semua `HWND` top-level milik proses ini lewat `user32.dll`.
  try {
    const { dlopen, FFIType, JSCallback, ptr } = await import("bun:ffi")
    const user32 = dlopen("user32.dll", {
      GetSystemMetrics: { args: [FFIType.i32], returns: FFIType.i32 },
      LoadImageW: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.i32, FFIType.u32],
        returns: FFIType.ptr,
      },
      SendMessageW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.ptr],
        returns: FFIType.ptr,
      },
      SetClassLongPtrW: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr],
        returns: FFIType.ptr,
      },
      IsWindow: { args: [FFIType.ptr], returns: FFIType.bool },
      EnumWindows: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
      GetWindowThreadProcessId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
    })

    if (cachedIconPath !== icoPath || !cachedSmallIcon || !cachedBigIcon) {
      const pathBuf = toUtf16Z(icoPath)
      const pathPtr = ptr(pathBuf)
      const smW = user32.symbols.GetSystemMetrics(SM_CXSMICON) || 16
      const smH = user32.symbols.GetSystemMetrics(SM_CYSMICON) || 16
      const lgW = user32.symbols.GetSystemMetrics(SM_CXICON) || 32
      const lgH = user32.symbols.GetSystemMetrics(SM_CYICON) || 32
      cachedSmallIcon =
        user32.symbols.LoadImageW(null, pathPtr, IMAGE_ICON, smW, smH, LR_LOADFROMFILE) ??
        user32.symbols.LoadImageW(
          null,
          pathPtr,
          IMAGE_ICON,
          16,
          16,
          LR_LOADFROMFILE | LR_DEFAULTSIZE,
        )
      cachedBigIcon =
        user32.symbols.LoadImageW(null, pathPtr, IMAGE_ICON, lgW, lgH, LR_LOADFROMFILE) ??
        user32.symbols.LoadImageW(
          null,
          pathPtr,
          IMAGE_ICON,
          32,
          32,
          LR_LOADFROMFILE | LR_DEFAULTSIZE,
        )
      cachedIconPath = icoPath
    }

    const stampHwnd = (hwnd: NonNullable<Parameters<typeof user32.symbols.IsWindow>[0]>) => {
      const hSmall = cachedSmallIcon as Parameters<typeof user32.symbols.SendMessageW>[3]
      const hBig = cachedBigIcon as Parameters<typeof user32.symbols.SendMessageW>[3]
      if (hSmall) {
        user32.symbols.SendMessageW(hwnd, WM_SETICON, ICON_SMALL, hSmall)
        user32.symbols.SetClassLongPtrW(hwnd, GCLP_HICONSM, hSmall)
      }
      if (hBig) {
        user32.symbols.SendMessageW(hwnd, WM_SETICON, ICON_BIG, hBig)
        user32.symbols.SetClassLongPtrW(hwnd, GCLP_HICON, hBig)
      }
      if (hSmall || hBig) applied = true
    }

    if (
      opts?.windowPtr &&
      user32.symbols.IsWindow(
        opts.windowPtr as Parameters<typeof user32.symbols.IsWindow>[0],
      )
    ) {
      stampHwnd(opts.windowPtr as NonNullable<Parameters<typeof user32.symbols.IsWindow>[0]>)
    }

    const pidBuf = new Uint32Array(1)
    const pidPtr = ptr(pidBuf)
    const enumCb = new JSCallback(
      (hwnd: unknown) => {
        if (!hwnd) return true
        user32.symbols.GetWindowThreadProcessId(
          hwnd as Parameters<typeof user32.symbols.GetWindowThreadProcessId>[0],
          pidPtr,
        )
        if (pidBuf[0] === process.pid) {
          stampHwnd(hwnd as NonNullable<Parameters<typeof user32.symbols.IsWindow>[0]>)
        }
        return true
      },
      { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    )
    try {
      user32.symbols.EnumWindows(enumCb.ptr, null)
    } finally {
      enumCb.close()
    }
  } catch {}

  return applied
}
