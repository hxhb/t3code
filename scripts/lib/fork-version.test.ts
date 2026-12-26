import { expect, it } from "vite-plus/test";
import { compareSemverVersions } from "@t3tools/shared/semver";
import {
  checkReleaseHistory,
  formatForkVersion,
  nextForkVersion,
  parseForkTags,
  parseForkVersion,
  resolveForkVersion,
} from "./fork-version.ts";

const config = { upstreamVersion: "0.1.17", releaseNumber: 41, prereleaseLabel: "proxy" } as const;
const current = formatForkVersion(config);
const defaults = {
  upstream: "0.1.17",
  explicit: undefined,
  envVersion: undefined,
  dev: false,
  devNumber: 1,
  suffix: "proxy",
};

it("keeps development builds between consecutive releases and resets on upgrade", () => {
  const dev = resolveForkVersion(config, { ...defaults, dev: true });
  const next = nextForkVersion(config, "0.1.17");
  expect(dev).toBe("0.1.17-proxy.41.dev.1");
  expect(compareSemverVersions(current, dev)).toBeLessThan(0);
  expect(compareSemverVersions(dev, formatForkVersion(next))).toBeLessThan(0);
  expect(formatForkVersion(next)).toBe("0.1.17-proxy.42");
  expect(formatForkVersion(nextForkVersion(config, "0.1.18"))).toBe("0.1.18-proxy.1");
  expect(() => nextForkVersion(config, "0.1.16")).toThrow(/older/);
  for (const explicit of [
    "0.1.17",
    "0.1.17-proxy.43",
    "0.1.17-proxy.40",
    "0.1.17-proxy.41.dev.1",
  ]) {
    expect(() => resolveForkVersion(config, { ...defaults, explicit })).toThrow(/Expected/);
  }
  expect(() =>
    resolveForkVersion(config, { ...defaults, explicit: current, envVersion: "0.1.17" }),
  ).toThrow();
  expect(() => resolveForkVersion(config, { ...defaults, upstream: "0.1.18" })).toThrow(/baseline/);
  expect(resolveForkVersion(config, { ...defaults, upstream: "0.1.18", dev: true })).toBe(
    "0.1.18-proxy.1.dev.1",
  );
  expect(() => resolveForkVersion(config, { ...defaults, upstream: "0.1.16", dev: true })).toThrow(
    /older/,
  );
  expect(() => parseForkVersion(JSON.stringify({ ...config, releaseNumber: 1.5 }))).toThrow();
});

it("pins supplemental builds to the peeled release commit and blocks duplicate, skipped and older releases", () => {
  const tags = parseForkTags(
    `aaaa\trefs/tags/fork-v${current}\nbbbb\trefs/tags/fork-v${current}^{}\ncccc\trefs/tags/fork-v${current}.dev.1`,
  );
  const history = {
    config,
    tags,
    versions: ["0.1.17-proxy.12", current],
    head: "bbbb",
    publishNpm: false,
    bump: false,
  };
  expect(tags.size).toBe(1);
  expect(() => checkReleaseHistory(history)).not.toThrow();
  expect(() => checkReleaseHistory({ ...history, head: "aaaa" })).toThrow(/different/);
  expect(() => checkReleaseHistory({ ...history, publishNpm: true })).toThrow(/already/);
  expect(() =>
    checkReleaseHistory({ ...history, config: { ...config, releaseNumber: 43 } }),
  ).toThrow(/42/);
  expect(() =>
    checkReleaseHistory({ ...history, config: { ...config, releaseNumber: 40 } }),
  ).toThrow(/below/);
  expect(() =>
    checkReleaseHistory({ ...history, config: { ...config, releaseNumber: 42 }, bump: true }),
  ).toThrow(/Finish/);
  expect(() =>
    checkReleaseHistory({ ...history, config: { ...config, releaseNumber: 42 }, publishNpm: true }),
  ).not.toThrow();
});
