/**
 * Generator deterministik ikon aplikasi MiniCode Desktop (tanpa dependensi eksternal).
 *
 * Menghasilkan:
 * - `desktop/assets/icon.ico` : Multi-resolusi Windows (16, 24, 32, 48, 64, 128, 256)
 *   murni flat, 100% transparan tanpa bingkai, ukuran glif dimaksimalkan ke tepi kanvas.
 * - `desktop/assets/icon.png` : 512x512 RGBA transparan tanpa bingkai.
 * - `desktop/src/mainview/icons/app-icon.svg` : SVG vektor 62 sel kanonik 14x9 penuh tanpa margin buangan.
 *
 * Jalankan: `bun desktop/scripts/generate-icons.ts`
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { deflateSync } from "node:zlib"

// Matriks kanonik 14x9 (62 sel) yang identik persis dengan `desktop/src/mainview/icons/minilabs.svg`.
const GRID_ROWS = [
  "..........###.", // row 0 (3)
  ".###.....##.##", // row 1 (7)
  "#####...##..##", // row 2 (9)
  "##..##.##...##", // row 3 (8)
  "##....##....##", // row 4 (6)
  "##...##.....##", // row 5 (6)
  "##..##..##..##", // row 6 (8)
  "##.##....#####", // row 7 (9)
  ".###......###.", // row 8 (6)
] as const

const GRID_W = 14
const GRID_H = 9

// Gradien diagonal halus murni flat: biru langit -> pink umum (interpolasi 2-stop tanpa loncatan ungu).
const GRADIENT_STOPS: ReadonlyArray<{ at: number; rgb: readonly [number, number, number] }> = [
  { at: 0.0, rgb: [0x52, 0xc8, 0xff] },
  { at: 1.0, rgb: [0xff, 0x6e, 0xb8] },
]

function sampleGradient(tRaw: number): readonly [number, number, number] {
  const t = Math.max(0, Math.min(1, tRaw))
  for (let i = 0; i < GRADIENT_STOPS.length - 1; i++) {
    const a = GRADIENT_STOPS[i]!
    const b = GRADIENT_STOPS[i + 1]!
    if (t >= a.at && t <= b.at) {
      const f = (t - a.at) / Math.max(1e-6, b.at - a.at)
      return [
        Math.round(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * f),
        Math.round(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * f),
        Math.round(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * f),
      ]
    }
  }
  return GRADIENT_STOPS[GRADIENT_STOPS.length - 1]!.rgb
}

function isFilledCell(col: number, row: number): boolean {
  if (row < 0 || row >= GRID_H || col < 0 || col >= GRID_W) return false
  return GRID_ROWS[row]![col] === "#"
}

/**
 * Render RGBA buffer persegi `size x size` berlatar 100% transparan (murni flat, tanpa frame).
 * Bila `integerCellPx` disediakan, setiap sel grid 14x9 di-snap ke piksel bilangan bulat tepat
 * agar nol blur sub-piksel pada resolusi standar Windows (16/32/48/64/128/256/512).
 */
function renderIconRgba(
  size: number,
  opts: { integerCellPx?: number; glyphWidthPx?: number },
): Uint8Array {
  const rgba = new Uint8Array(size * size * 4)

  if (opts.integerCellPx !== undefined) {
    const cell = opts.integerCellPx
    const gw = GRID_W * cell
    const gh = GRID_H * cell
    const ox = Math.floor((size - gw) / 2)
    const oy = Math.floor((size - gh) / 2)
    for (let r = 0; r < GRID_H; r++) {
      for (let c = 0; c < GRID_W; c++) {
        if (!isFilledCell(c, r)) continue
        for (let py = 0; py < cell; py++) {
          const y = oy + r * cell + py
          if (y < 0 || y >= size) continue
          const v = (r * cell + py + 0.5) / gh
          for (let px = 0; px < cell; px++) {
            const x = ox + c * cell + px
            if (x < 0 || x >= size) continue
            const u = (c * cell + px + 0.5) / gw
            const [red, green, blue] = sampleGradient((u + v) * 0.5)
            const idx = (y * size + x) * 4
            rgba[idx] = red
            rgba[idx + 1] = green
            rgba[idx + 2] = blue
            rgba[idx + 3] = 255
          }
        }
      }
    }
    return rgba
  }

  // Jalur supersampling 8x untuk ukuran yang bukan kelipatan presisi 14 (mis. 24x24).
  const gw = opts.glyphWidthPx ?? Math.round(size * 0.916)
  const cellF = gw / GRID_W
  const gh = GRID_H * cellF
  const ox = (size - gw) / 2
  const oy = (size - gh) / 2
  const SS = 8
  const invSamples = 1 / (SS * SS)

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0
      let accG = 0
      let accB = 0
      let hits = 0
      for (let sy = 0; sy < SS; sy++) {
        const fy = y + (sy + 0.5) / SS - oy
        const row = Math.floor(fy / cellF)
        if (row < 0 || row >= GRID_H) continue
        const v = fy / gh
        for (let sx = 0; sx < SS; sx++) {
          const fx = x + (sx + 0.5) / SS - ox
          const col = Math.floor(fx / cellF)
          if (!isFilledCell(col, row)) continue
          const u = fx / gw
          const [red, green, blue] = sampleGradient((u + v) * 0.5)
          accR += red
          accG += green
          accB += blue
          hits++
        }
      }
      if (hits > 0) {
        const idx = (y * size + x) * 4
        rgba[idx] = Math.round(accR / hits)
        rgba[idx + 1] = Math.round(accG / hits)
        rgba[idx + 2] = Math.round(accB / hits)
        rgba[idx + 3] = Math.round(255 * hits * invSamples)
      }
    }
  }
  return rgba
}

// ── Pure PNG encoder (RGBA 8-bit, filter Sub/None optimal sederhana) ─────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, "ascii")
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1)
    raw[rowOff] = 0 // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowOff + 1)
  }
  const compressed = deflateSync(raw, { level: 9 })

  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

// ── Pure Windows Multi-Size ICO encoder (32-bit BGRA DIB <=128px, PNG 256px) ─

function encodeDib32ForIco(size: number, rgba: Uint8Array): Buffer {
  const headerSize = 40
  const xorBytes = size * size * 4
  // Setiap baris AND mask harus di-pad ke kelipatan 4 byte (32-bit).
  const andRowBytes = Math.ceil(size / 32) * 4
  const andBytes = andRowBytes * size
  const out = Buffer.alloc(headerSize + xorBytes + andBytes)

  // BITMAPINFOHEADER (biHeight = 2 * size sesuai kontrak format ICO)
  out.writeUInt32LE(headerSize, 0)
  out.writeInt32LE(size, 4)
  out.writeInt32LE(size * 2, 8)
  out.writeUInt16LE(1, 12) // biPlanes
  out.writeUInt16LE(32, 14) // biBitCount (32-bit BGRA)
  out.writeUInt32LE(0, 16) // BI_RGB
  out.writeUInt32LE(xorBytes + andBytes, 20)

  // Pixel data disimpan bottom-up dalam urutan BGRA.
  let dst = headerSize
  for (let y = size - 1; y >= 0; y--) {
    for (let x = 0; x < size; x++) {
      const src = (y * size + x) * 4
      out[dst++] = rgba[src + 2]! // B
      out[dst++] = rgba[src + 1]! // G
      out[dst++] = rgba[src]! // R
      out[dst++] = rgba[src + 3]! // A
    }
  }

  // 1-bit AND transparency mask (bottom-up; 1 = transparan, 0 = opak).
  const andBase = headerSize + xorBytes
  for (let y = size - 1; y >= 0; y--) {
    const maskRow = andBase + (size - 1 - y) * andRowBytes
    for (let x = 0; x < size; x++) {
      const alpha = rgba[(y * size + x) * 4 + 3]!
      if (alpha === 0) {
        const byteIdx = maskRow + (x >> 3)
        const bit = 7 - (x & 7)
        out[byteIdx] = out[byteIdx]! | (1 << bit)
      }
    }
  }

  return out
}

function encodeMultiSizeIco(frames: ReadonlyArray<{ size: number; payload: Buffer }>): Buffer {
  const count = frames.length
  const dirSize = 6 + count * 16
  const header = Buffer.alloc(dirSize)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type 1 = ICO
  header.writeUInt16LE(count, 4)

  let offset = dirSize
  for (let i = 0; i < count; i++) {
    const f = frames[i]!
    const entry = 6 + i * 16
    header[entry] = f.size >= 256 ? 0 : f.size
    header[entry + 1] = f.size >= 256 ? 0 : f.size
    header[entry + 2] = 0 // color count
    header[entry + 3] = 0 // reserved
    header.writeUInt16LE(1, entry + 4) // planes
    header.writeUInt16LE(32, entry + 6) // bit count
    header.writeUInt32LE(f.payload.length, entry + 8)
    header.writeUInt32LE(offset, entry + 12)
    offset += f.payload.length
  }

  return Buffer.concat([header, ...frames.map((f) => f.payload)])
}

function buildAppIconSvg(): string {
  const rects: string[] = []
  for (let r = 0; r < GRID_H; r++) {
    for (let c = 0; c < GRID_W; c++) {
      if (!isFilledCell(c, r)) continue
      // ViewBox 14x14 memaksimalkan lebar glif 100% penuh dan tetap simetris vertikal.
      const x = c
      const y = 2.5 + r
      rects.push(`    <rect x="${x}" y="${y}" width="1.02" height="1.02" />`)
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14" shape-rendering="crispEdges">`,
    `  <defs>`,
    `    <linearGradient id="mc-grad" x1="0" y1="2.5" x2="14" y2="11.5" gradientUnits="userSpaceOnUse">`,
    `      <stop offset="0%" stop-color="#52c8ff" />`,
    `      <stop offset="100%" stop-color="#ff6eb8" />`,
    `    </linearGradient>`,
    `  </defs>`,
    `  <g fill="url(#mc-grad)">`,
    ...rects,
    `  </g>`,
    `</svg>`,
    ``,
  ].join("\n")
}

function main(): void {
  const desktopDir = resolve(import.meta.dir, "..")
  const icoPath = resolve(desktopDir, "assets", "icon.ico")
  const pngPath = resolve(desktopDir, "assets", "icon.png")
  const svgPath = resolve(desktopDir, "src", "mainview", "icons", "app-icon.svg")

  // Verifikasi jumlah sel kanonik agar selalu tepat 62 sel (identik minilabs.svg).
  let filledCount = 0
  for (let r = 0; r < GRID_H; r++) {
    for (let c = 0; c < GRID_W; c++) {
      if (isFilledCell(c, r)) filledCount++
    }
  }
  if (filledCount !== 62) {
    throw new Error(`Matriks kanonik harus 62 sel, didapat ${filledCount}`)
  }

  const icoSpecs: ReadonlyArray<{
    size: number
    integerCellPx?: number
    glyphWidthPx?: number
    pngInIco?: boolean
  }> = [
    // 16px tetap snap 1px per sel agar garis 1px tetap tajam; 24..64 memakai lebar maksimal ~98%.
    { size: 16, integerCellPx: 1 },
    { size: 24, glyphWidthPx: 23.5 },
    { size: 32, glyphWidthPx: 31.5 },
    { size: 48, glyphWidthPx: 47 },
    { size: 64, glyphWidthPx: 63 },
    { size: 128, integerCellPx: 9 },
    { size: 256, integerCellPx: 18, pngInIco: true },
  ]

  const frames = icoSpecs.map((spec) => {
    const rgba = renderIconRgba(spec.size, spec)
    const payload = spec.pngInIco
      ? encodePngRgba(spec.size, spec.size, rgba)
      : encodeDib32ForIco(spec.size, rgba)
    return { size: spec.size, payload }
  })

  const icoBuf = encodeMultiSizeIco(frames)
  const png512Buf = encodePngRgba(512, 512, renderIconRgba(512, { integerCellPx: 36 }))
  const svgText = buildAppIconSvg()

  mkdirSync(dirname(icoPath), { recursive: true })
  writeFileSync(icoPath, icoBuf)
  writeFileSync(pngPath, png512Buf)
  writeFileSync(svgPath, svgText, "utf8")

  console.log(
    `Generated frameless flat icons: icon.ico (${icoBuf.length} B, ${frames.length} sizes), icon.png (${png512Buf.length} B, 512x512), app-icon.svg (${filledCount} cells)`,
  )
}

main()
