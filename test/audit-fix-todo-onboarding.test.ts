// Kontrak todo_write diajarkan langsung pada schema yang dikirim ke model:
// baca identitas kanonik, pilih delta atau daftar penuh, dan patuhi gerbang.

import { expect, test } from "bun:test"
import { todoWriteTool } from "../src/tools/todo.ts"

test("todo_write: deskripsi mengajarkan todo_read + echo taskId sebelum perubahan", () => {
  const d = todoWriteTool.description
  expect(d).toContain("todo_read")
  expect(d).toContain("taskId")
  expect(d).toContain("never invent IDs")
})

test("todo_write: menjelaskan kapan memakai daftar penuh dan aturan verification gate", () => {
  const d = todoWriteTool.description
  expect(d).toContain("Use todos only to initialize or reorder the full list")
  expect(d).toContain("completed without passing verification becomes blocked")
})
