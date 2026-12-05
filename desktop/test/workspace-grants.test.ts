import { describe, expect, test } from "bun:test"
import { WorkspaceGrantSelections } from "../src/bun/workspace-grants.ts"

describe("Desktop workspace grant selection tickets", () => {
  test("selection is session-bound, expires, and can be consumed only once", () => {
    const tickets = new WorkspaceGrantSelections({ ttlMs: 1_000 })
    const issued = tickets.issue("sid-a", "C:\\work\\other", 100)
    expect(tickets.consume("sid-b", issued.selectionId, 200)).toBeNull()
    expect(tickets.consume("sid-a", issued.selectionId, 200)).toMatchObject({
      sid: "sid-a",
      path: "C:\\work\\other",
    })
    expect(tickets.consume("sid-a", issued.selectionId, 300)).toBeNull()

    const expired = tickets.issue("sid-a", "C:\\work\\expired", 100)
    expect(tickets.consume("sid-a", expired.selectionId, 1_100)).toBeNull()
  })

  test("pending tickets are bounded", () => {
    const tickets = new WorkspaceGrantSelections({ ttlMs: 10_000, maxPending: 2 })
    const first = tickets.issue("sid", "C:\\one", 100)
    tickets.issue("sid", "C:\\two", 101)
    tickets.issue("sid", "C:\\three", 102)
    expect(tickets.consume("sid", first.selectionId, 103)).toBeNull()
  })
})
