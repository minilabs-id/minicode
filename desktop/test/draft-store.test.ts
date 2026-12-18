// Draft composer per sesi: tidak bocor lintas sesi, lampiran difilter per sid.

import { describe, expect, test } from "bun:test"
import { SessionDraftStore } from "../src/mainview/draft-store.ts"

function att(sid: string, id: string) {
  return { selectionId: id, sid, name: `${id}.txt`, sizeBytes: 1 }
}

describe("SessionDraftStore", () => {
  test("simpan & ambil draft per sid; take menghapus entri", () => {
    const store = new SessionDraftStore()
    store.save("a", { text: "pesan A", attachments: [] })
    expect(store.take("b")).toBeUndefined()
    expect(store.take("a")).toEqual({ text: "pesan A", attachments: [] })
    expect(store.take("a")).toBeUndefined()
  })

  test("draft kosong tidak disimpan (dan menimpa entri lama dengan hapus)", () => {
    const store = new SessionDraftStore()
    store.save("a", { text: "ada", attachments: [] })
    store.save("a", { text: "", attachments: [] })
    expect(store.take("a")).toBeUndefined()
  })

  test("lampiran sid lain tidak ikut tersimpan/dipulihkan", () => {
    const store = new SessionDraftStore()
    store.save("a", { text: "x", attachments: [att("a", "1"), att("b", "2")] })
    const got = store.take("a")!
    expect(got.attachments.map((x) => x.selectionId)).toEqual(["1"])
  })

  test("hanya lampiran (tanpa teks) tetap dianggap draft", () => {
    const store = new SessionDraftStore()
    store.save("a", { text: "", attachments: [att("a", "1")] })
    expect(store.take("a")?.attachments).toHaveLength(1)
  })
})
