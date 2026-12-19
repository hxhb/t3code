import { describe, expect, it } from "vite-plus/test";

import en from "./en.json";
import zh from "./zh.json";
import { loadForkTranslations } from "./loadForkTranslations";

const source = en as Record<string, unknown>;
const translated = zh as Record<string, unknown>;

/** A tree keeps its variables as one-element arrays, such as `["Revision ", ["revision"]]`. */
const placeholderNames = (value: unknown, found: Set<string> = new Set()): Set<string> => {
  if (!Array.isArray(value)) return found;
  if (value.length === 1 && typeof value[0] === "string") {
    found.add(value[0]);
    return found;
  }
  for (const part of value) placeholderNames(part, found);
  return found;
};

const isEmpty = (value: unknown): boolean =>
  Array.isArray(value) ? value.length === 0 : typeof value !== "string" || value.trim() === "";

describe("fork translation catalog", () => {
  it("holds exactly the keys en.json defines", () => {
    expect(Object.keys(translated).sort()).toEqual(Object.keys(source).sort());
  });

  it("translates every entry and keeps each placeholder", () => {
    for (const [key, english] of Object.entries(source)) {
      const chinese = translated[key];
      expect([key, isEmpty(chinese)]).toEqual([key, false]);
      expect([key, [...placeholderNames(chinese)].sort()]).toEqual([
        key,
        [...placeholderNames(english)].sort(),
      ]);
    }
  });

  it("loads the Chinese catalog for zh and nothing for any other locale", async () => {
    await expect(loadForkTranslations("zh")).resolves.toEqual(zh);
    const catalog = await loadForkTranslations("zh");
    expect(catalog?.["d1d1a52cef61e4ec"]).toBe("标准");
    await expect(loadForkTranslations("en")).resolves.toBeNull();
  });
});
