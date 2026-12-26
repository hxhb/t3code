import { expect, it } from "vite-plus/test";
import { lanCidrMatcher, parseLanCidrs } from "./lanCidrs.ts";

it("rejects the entire list when any entry is malformed, unaligned or reserved", () => {
  for (const invalid of [
    "0.0.0.0/0",
    "203.0.113.1/24",
    "169.254.0.0/16",
    "169.0.0.0/8",
    "224.0.0.0/4",
    "1.2.3.4/33",
    "256.0.0.0/8",
    "127.0.0.0/8",
    "",
    "::1/128",
  ])
    expect(parseLanCidrs(`203.0.113.0/24,${invalid}`)).toBeNull();
  expect(parseLanCidrs("203.0.113.0/24,".repeat(400) + "203.0.113.0/24")).toBeNull();
});

it("normalizes duplicates, supports single hosts and includes both subnet boundaries", () => {
  expect(parseLanCidrs(" ")).toEqual([]);
  expect(parseLanCidrs("203.0.113.7/32, 203.0.113.7/32")).toEqual(["203.0.113.7/32"]);
  const matches = lanCidrMatcher(["203.0.113.7/32", "198.51.100.128/25"]);
  expect(matches("::ffff:203.0.113.7")).toBe(true);
  expect(matches("203.0.113.8")).toBe(false);
  expect(matches("198.51.100.127")).toBe(false);
  expect(matches("198.51.100.128")).toBe(true);
  expect(matches("198.51.100.255")).toBe(true);
  expect(matches("198.51.101.0")).toBe(false);
});
