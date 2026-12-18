import { describe, expect, test } from "bun:test"
import { filterRelevant, parseBingRss, parseWikipediaSearch } from "../src/tools/web_search.ts"

// Regresi audit 2026-12-14: web_search gagal 78.9% karena rantai keyless mati
// (firecrawl 403, marginalia 429). Parser dipisah dari fetch agar kontraknya
// bisa diuji tanpa jaringan.

const RSS = `<?xml version="1.0" encoding="utf-8" ?><rss version="2.0"><channel>
<title>Bing: bun sqlite</title>
<item><title>Bun &amp; SQLite</title><link>https://bun.sh/docs/api/sqlite</link><description>&lt;p&gt;Fast SQLite &amp; more&lt;/p&gt;</description></item>
<item><title>Don&#39;t panic</title><link>https://example.test/a?x=1&amp;y=2</link><description>plain</description></item>
<item><title>no link</title><description>skip me</description></item>
</channel></rss>`

describe("parseBingRss", () => {
  test("mendekode entitas, membuang item tanpa link, menghormati count", () => {
    const rows = parseBingRss(RSS, 5)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({
      title: "Bun & SQLite",
      url: "https://bun.sh/docs/api/sqlite",
      snippet: "Fast SQLite & more",
    })
    expect(rows[1]?.title).toBe("Don't panic")
    expect(rows[1]?.url).toBe("https://example.test/a?x=1&y=2")
    expect(parseBingRss(RSS, 1)).toHaveLength(1)
  })

  test("tanpa item = kosong (bukan hasil palsu)", () => {
    expect(parseBingRss("<rss><channel></channel></rss>", 5)).toEqual([])
  })
})

describe("filterRelevant: hasil acak Bing dibuang", () => {
  test("baris tanpa kata kunci query disaring; yang relevan dipertahankan", () => {
    const rows = [
      { title: "Change display brightness in Windows", url: "https://a", snippet: "support" },
      { title: "How to Use the TypeScript satisfies Operator", url: "https://b", snippet: "guide" },
      { title: "Microsoft Support", url: "https://c", snippet: "help" },
    ]
    const kept = filterRelevant("typescript satisfies operator", rows)
    expect(kept.map((r) => r.url)).toEqual(["https://b"])
  })

  test("query tanpa token bermakna = tidak menyaring apa pun", () => {
    const rows = [{ title: "x", url: "https://a", snippet: "" }]
    expect(filterRelevant("the and for", rows)).toEqual(rows)
  })

  test("cocok pada snippet, bukan hanya judul", () => {
    const rows = [{ title: "Untitled", url: "https://a", snippet: "all about tokio select" }]
    expect(filterRelevant("rust tokio select", rows)).toHaveLength(1)
  })
})

describe("parseWikipediaSearch", () => {
  test("membentuk URL artikel dan membersihkan snippet HTML", () => {
    const rows = parseWikipediaSearch(
      {
        query: {
          search: [
            {
              title: "SQLite",
              snippet: 'A <span class="searchmatch">database</span> engine',
            },
            { title: "", snippet: "no title" },
            { title: "Bun (software)", snippet: "" },
          ],
        },
      },
      2,
    )
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({
      title: "SQLite",
      url: "https://en.wikipedia.org/wiki/SQLite",
      snippet: "A database engine",
    })
    expect(rows[1]?.url).toBe("https://en.wikipedia.org/wiki/Bun_(software)")
  })

  test("payload kosong = kosong", () => {
    expect(parseWikipediaSearch({}, 3)).toEqual([])
    expect(parseWikipediaSearch({ query: {} }, 3)).toEqual([])
  })
})
