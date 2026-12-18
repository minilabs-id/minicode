// Regresi format progres update (audit motion update, Fase A).
// Kasus tepi: progres dari bridge bisa NaN/Infinity/>1 — label dan aria-valuenow
// tidak boleh menampilkan angka mustahil.
import { describe, expect, test } from "bun:test"
import { describeUpdateStatus } from "../src/mainview/format.ts"

const MB = 1024 * 1024

describe("format progres update", () => {
  test("persen + ukuran tampil saat progres dilaporkan", () => {
    const desc = describeUpdateStatus(
      {
        state: "updating",
        phase: "downloading",
        progress: 0.42,
        bytesDownloaded: 12.4 * MB,
        totalBytes: 38 * MB,
      } as never,
      false,
    )
    expect(desc.meta).toContain("42%")
    expect(desc.meta).toContain("12.4 MB/38 MB")
    expect(desc.meta).toContain("mengunduh")
  })

  test("progres dijepit ke 0..100", () => {
    const clamp = (progress: number) =>
      describeUpdateStatus({ state: "updating", phase: "downloading", progress } as never, false).meta
    expect(clamp(-1)).toContain("0%")
    expect(clamp(1.7)).toContain("100%")
  })

  test("progres NaN/Infinity tidak menjadi angka di label", () => {
    for (const progress of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const meta = describeUpdateStatus({ state: "updating", phase: "downloading", progress } as never, false).meta
      expect(meta).not.toContain("NaN")
      expect(meta).not.toContain("Infinity")
      expect(meta).toContain("mengunduh")
      expect(meta).not.toContain("%")
    }
  })

  test("ukuran tidak tampil bila total tidak masuk akal", () => {
    const meta = describeUpdateStatus(
      {
        state: "updating",
        phase: "downloading",
        progress: 0.5,
        bytesDownloaded: 1 * MB,
        totalBytes: 0,
      } as never,
      false,
    ).meta
    expect(meta).toContain("50%")
    expect(meta).not.toContain("MB")
  })

  test("fase pasang tidak menampilkan persen lama", () => {
    const meta = describeUpdateStatus({ state: "updating", phase: "installing" } as never, false).meta
    expect(meta).toContain("memasang")
    expect(meta).not.toContain("%")
  })
})
