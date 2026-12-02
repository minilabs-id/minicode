import { expect, test } from "bun:test"
import { validateArgs } from "#minicore"
import { coerceToolArgs } from "../src/policy/tool-args-coerce.ts"
import { bashTool } from "../src/tools/bash.ts"

// [Audit 2026-12-02 / R1b] Coercion generik: alias per tool + JSON-string
// untuk properti array/object, terbatas pada schema. Tidak boleh menutupi
// properti asing / tipe ambigu.
test("alias command->cmd; cmd kanonik menang; alias dibuang", () => {
  expect(coerceToolArgs("bash", undefined, { command: "git status" }).args).toEqual({
    cmd: "git status",
  })
  expect(coerceToolArgs("bash", undefined, { cmd: "dir", command: "rm -rf /" }).args).toEqual({
    cmd: "dir",
  })
  expect(coerceToolArgs("bash", undefined, { cmd: "", command: "echo hi" }).args).toEqual({
    cmd: "echo hi",
  })
})

test("JSON-string untuk array/object dan item nested", () => {
  const schema = {
    type: "object",
    properties: {
      todos: {
        type: "array",
        items: {
          type: "object",
          properties: { text: { type: "string" }, done: { type: "boolean" } },
        },
      },
    },
  }
  const result = coerceToolArgs("todo_write", schema, {
    todos: '[{"text":"a","done":false},{"text":"b"}]',
  })
  expect(result.args).toEqual({ todos: [{ text: "a", done: false }, { text: "b" }] })
  expect(result.changed).toBe(true)
})

test("properti asing / tipe ambigu tidak diubah", () => {
  const schema = { type: "object", properties: { count: { type: "number" } } }
  const input = { count: "yes", extra: "x" }
  const result = coerceToolArgs("some_tool", schema, input)
  expect(result.args).toEqual(input)
  expect(result.changed).toBe(false)
})

test("bash schema menerima command sebagai alias (MCP/daemon path)", () => {
  const parsed = validateArgs(bashTool.parameters, { command: "git status" })
  expect(parsed.ok).toBe(true)
})
