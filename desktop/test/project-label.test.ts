import { describe, expect, test } from "bun:test"
import {
  groupSidebarSessions,
  listArchivedSidebarSessions,
  liveSidebarProjectLabel,
  projectDisplayName,
} from "../src/mainview/format.ts"

describe("projectDisplayName (nama proyek proper)", () => {
  test("nama folder biasa jadi Title Case", () => {
    expect(projectDisplayName("C:/GitHub/minicode")).toBe("Minicode")
    expect(projectDisplayName("/home/budi/Desktop Kerja")).toBe("Desktop Kerja")
    expect(projectDisplayName("myApp")).toBe("MyApp")
  })

  test("pemisah folder dirapikan jadi spasi", () => {
    expect(projectDisplayName("D:/repo/minicode-core")).toBe("Minicode Core")
    expect(projectDisplayName("D:/repo/my__proj--x")).toBe("My Proj X")
    expect(projectDisplayName("D:/repo/foo.bar")).toBe("Foo Bar")
    expect(projectDisplayName("D:/repo/.hidden")).toBe("Hidden")
  })

  test("akronim kapital pendek dibiarkan utuh", () => {
    expect(projectDisplayName("D:/repo/UI")).toBe("UI")
    // Kata kapital panjang tidak menyimpan kapitalisasi internal: "Openai API"
    // adalah hasil proper-case yang jujur, bukan "OPENAI API" yang berteriak.
    expect(projectDisplayName("D:/repo/OPENAI_API")).toBe("Openai API")
    expect(projectDisplayName("D:/repo/minicode")).toBe("Minicode")
  })

  test("path kosong/ganjil tidak menghasilkan nama sampah", () => {
    expect(projectDisplayName("")).toBe("")
    expect(projectDisplayName("   ")).toBe("")
    // Akar drive bukan nama proyek: kosong, biar pemanggil memakai fallback.
    expect(projectDisplayName("D:/")).toBe("")
    expect(projectDisplayName("C:")).toBe("")
    expect(projectDisplayName("C:\\kerja\\api\\")).toBe("Api")
  })
})

describe("label proyek di sidebar memakai nama proper", () => {
  test("grup sidebar & arsip", () => {
    const groups = groupSidebarSessions(
      [{ sid: "a", updatedAt: 1, cwd: "C:/work/minicode-core", preview: "halo" }],
      "",
      1,
    )
    expect(groups.map((g) => g.label)).toEqual(["Minicode Core"])

    const archived = listArchivedSidebarSessions([
      { sid: "b", updatedAt: 1, cwd: "C:/work/proyek-lama", preview: "lama", archived: true },
    ])
    expect(archived.map((s) => s.projectLabel)).toEqual(["Proyek Lama"])
  })

  test("label proyek baris Live", () => {
    expect(liveSidebarProjectLabel("C:/kerja/minicode-core", "C:/kerja/web")).toBe("Minicode Core")
    expect(liveSidebarProjectLabel("C:/kerja/UI", "C:/kerja/web")).toBe("UI")
  })
})
