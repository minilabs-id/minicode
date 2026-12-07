import { describe, expect, test } from "bun:test"
import { AttachmentSelections } from "../src/bun/attachment-selections.ts"
import { validateAttachmentSizes } from "../src/shared/attachments.ts"

describe("Desktop attachment selection tickets", () => {
  test("tickets are bound to a session and reject duplicate ids", () => {
    const tickets = new AttachmentSelections({ ttlMs: 1_000 })
    const issued = tickets.issue({
      sid: "sid-a",
      path: "C:\\private\\report.pdf",
      name: "report.pdf",
      sizeBytes: 120,
      temporary: false,
    }, 100)
    expect(issued).not.toBeNull()
    if (!issued) return

    expect(tickets.resolveMany("sid-b", [issued.selectionId], 200)).toBeNull()
    expect(tickets.resolveMany("sid-a", [issued.selectionId, issued.selectionId], 200)).toBeNull()
    expect(tickets.resolveMany("sid-a", [issued.selectionId], 200)?.[0]?.path).toBe("C:\\private\\report.pdf")
    expect(tickets.discard("sid-b", issued.selectionId)).toBeNull()
    expect(tickets.discard("sid-a", issued.selectionId)?.selectionId).toBe(issued.selectionId)
    expect(tickets.resolveMany("sid-a", [issued.selectionId], 201)).toBeNull()
  })

  test("tickets expire and the pending registry stays bounded", () => {
    const tickets = new AttachmentSelections({ ttlMs: 1_000, maxPending: 1 })
    const expired = tickets.issue({ sid: "sid", path: "C:\\old", name: "old", sizeBytes: 1, temporary: true }, 100)
    expect(expired).not.toBeNull()
    expect(tickets.resolveMany("sid", [expired!.selectionId], 1_100)).toBeNull()

    const first = tickets.issue({ sid: "sid", path: "C:\\one", name: "one", sizeBytes: 1, temporary: false }, 2_000)
    expect(first).not.toBeNull()
    expect(tickets.issue({ sid: "sid", path: "C:\\two", name: "two", sizeBytes: 1, temporary: false }, 2_001)).toBeNull()
  })

  test("attachment count, file size, and aggregate size have one shared limit", () => {
    expect(validateAttachmentSizes([0])).toBeNull()
    expect(validateAttachmentSizes(Array(11).fill(1))).toContain("Maksimal 10")
    expect(validateAttachmentSizes([15 * 1024 * 1024 + 1])).toContain("15 MiB")
    expect(validateAttachmentSizes([15 * 1024 * 1024, 15 * 1024 * 1024])).toBeNull()
    expect(validateAttachmentSizes([15 * 1024 * 1024, 15 * 1024 * 1024, 1])).toContain("30 MiB")
  })
})
