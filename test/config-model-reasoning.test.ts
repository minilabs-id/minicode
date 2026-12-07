import { expect, test } from "bun:test"
import { normalizeConfig } from "../src/config.ts"

test("normalizeConfig keeps only valid per-model reasoning effort overrides", () => {
  const cfg = normalizeConfig({
    providers: [
      {
        id: "provider",
        baseUrl: "https://example.test/v1",
        models: ["gpt-5.4"],
        reasoningEfforts: {
          "gpt-5.4": "high",
          "gpt-4o": "extreme",
          "": "low",
        },
      },
    ],
  })
  expect(cfg.providers[0]?.reasoningEfforts).toEqual({ "gpt-5.4": "high" })
})
