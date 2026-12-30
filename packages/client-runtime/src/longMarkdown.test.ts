import { expect, it } from "vite-plus/test";
import { shouldDeferMarkdown, timelineSizeHint } from "./longMarkdown.ts";

it("leaves streaming blocks, short replies and standalone Markdown intact", () => {
  const text = "long reply\n".repeat(2000);
  expect(shouldDeferMarkdown(text, true, false)).toBe(true);
  expect(shouldDeferMarkdown(text, true, true)).toBe(false);
  expect(shouldDeferMarkdown(text, false, false)).toBe(false);
  expect(shouldDeferMarkdown("short", true, false)).toBe(false);
});

it("does not budget several oversized replies as a single screen of short rows", () => {
  const reply = (text: string, streaming = false) => ({
    kind: "message",
    message: { role: "assistant", text, streaming },
  });
  const dense = "const value = 42;\n".repeat(1200);
  const rows = [reply("ok"), reply(dense), { kind: "event" }];
  expect(timelineSizeHint(rows) * rows.length).toBeGreaterThan(1400);
  expect(timelineSizeHint([reply(dense, true), reply("ok")])).toBe(90);
  expect(timelineSizeHint(Array(100).fill(reply(dense)))).toBe(90);
});
