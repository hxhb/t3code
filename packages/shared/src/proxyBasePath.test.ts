import { describe, expect, it } from "vite-plus/test";

import {
  extractProxyBasePath,
  joinBasePathname,
  joinWsPathname,
  normalizeBasePathname,
  PEER_PROXY_PATH_PREFIX,
} from "./proxyBasePath.ts";
import { resolveRemotePairingTarget } from "./remote.ts";

describe("PEER_PROXY_PATH_PREFIX", () => {
  it("names the peer proxy mount point", () => {
    expect(PEER_PROXY_PATH_PREFIX).toBe("/proxy/env/");
  });
});

describe("extractProxyBasePath", () => {
  it("extracts the proxied environment base path", () => {
    expect(extractProxyBasePath("/proxy/env/env-123")).toBe("/proxy/env/env-123");
    expect(extractProxyBasePath("/proxy/env/env-123/")).toBe("/proxy/env/env-123");
    expect(extractProxyBasePath("/proxy/env/env-123/ws")).toBe("/proxy/env/env-123");
    expect(extractProxyBasePath("/proxy/env/env-123/assets/a.png")).toBe("/proxy/env/env-123");
  });

  it("ignores ordinary paths", () => {
    expect(extractProxyBasePath("/")).toBeNull();
    expect(extractProxyBasePath("")).toBeNull();
    expect(extractProxyBasePath("/foo/bar")).toBeNull();
    expect(extractProxyBasePath("/proxy")).toBeNull();
    expect(extractProxyBasePath("/proxy/env")).toBeNull();
    expect(extractProxyBasePath("/proxy/env/")).toBeNull();
    expect(extractProxyBasePath("/proxy/env/env-123-extra/no/prefix")).toBe(
      "/proxy/env/env-123-extra",
    );
    expect(extractProxyBasePath("/proxy/environment/env-123")).toBeNull();
    expect(extractProxyBasePath("/prefix/proxy/env/env-123")).toBeNull();
  });
});

describe("normalizeBasePathname", () => {
  it("keeps a proxied base path and adds the trailing slash", () => {
    expect(normalizeBasePathname("/proxy/env/env-123")).toBe("/proxy/env/env-123/");
    expect(normalizeBasePathname("/proxy/env/env-123/")).toBe("/proxy/env/env-123/");
    expect(normalizeBasePathname("/proxy/env/env-123/oauth/token")).toBe("/proxy/env/env-123/");
  });

  it("resets every other path to the root", () => {
    expect(normalizeBasePathname("/")).toBe("/");
    expect(normalizeBasePathname("")).toBe("/");
    expect(normalizeBasePathname("/foo/bar")).toBe("/");
    expect(normalizeBasePathname("/proxy/env/")).toBe("/");
  });
});

describe("joinBasePathname", () => {
  it("prefixes an absolute target under a proxied base path", () => {
    expect(joinBasePathname("/proxy/env/env-123/", "/oauth/token")).toBe(
      "/proxy/env/env-123/oauth/token",
    );
    expect(joinBasePathname("/proxy/env/env-123", "/oauth/token")).toBe(
      "/proxy/env/env-123/oauth/token",
    );
    expect(joinBasePathname("/proxy/env/env-123/ws", "/assets/a.png")).toBe(
      "/proxy/env/env-123/assets/a.png",
    );
  });

  it("adds a leading slash to a relative target", () => {
    expect(joinBasePathname("/proxy/env/env-123/", "oauth/token")).toBe(
      "/proxy/env/env-123/oauth/token",
    );
  });

  it("does not prefix an already joined target", () => {
    expect(joinBasePathname("/proxy/env/env-123/", "/proxy/env/env-123/oauth/token")).toBe(
      "/proxy/env/env-123/oauth/token",
    );
    expect(joinBasePathname("/proxy/env/env-123/", "/proxy/env/env-123")).toBe(
      "/proxy/env/env-123",
    );
    expect(joinBasePathname("/proxy/env/env-123/", "/proxy/env/env-123-other/token")).toBe(
      "/proxy/env/env-123/proxy/env/env-123-other/token",
    );
  });

  it("leaves the target untouched without a proxied base path", () => {
    expect(joinBasePathname("/", "/oauth/token")).toBe("/oauth/token");
    expect(joinBasePathname("", "/oauth/token")).toBe("/oauth/token");
    expect(joinBasePathname("/foo/bar", "/oauth/token")).toBe("/oauth/token");
    expect(joinBasePathname("/foo/bar", "oauth/token")).toBe("oauth/token");
  });
});

describe("joinWsPathname", () => {
  it("points a proxied base path at the proxied websocket", () => {
    expect(joinWsPathname("/proxy/env/env-123/")).toBe("/proxy/env/env-123/ws");
    expect(joinWsPathname("/proxy/env/env-123")).toBe("/proxy/env/env-123/ws");
  });

  it("falls back to /ws for a bare base path", () => {
    expect(joinWsPathname("")).toBe("/ws");
    expect(joinWsPathname("/")).toBe("/ws");
  });

  it("keeps any other path as-is", () => {
    expect(joinWsPathname("/custom")).toBe("/custom");
    expect(joinWsPathname("/foo/bar")).toBe("/foo/bar");
    expect(joinWsPathname("/proxy/env/")).toBe("/proxy/env/");
  });
});

describe("resolveRemotePairingTarget", () => {
  it("keeps a peer proxy base path on both base urls", () => {
    const target = resolveRemotePairingTarget({
      host: "https://t3.example.com/proxy/env/env-123/",
      pairingCode: "code-1",
    });

    expect(target.httpBaseUrl).toBe("https://t3.example.com/proxy/env/env-123/");
    expect(target.wsBaseUrl).toBe("wss://t3.example.com/proxy/env/env-123/");
  });

  it("resets an ordinary host path to the root", () => {
    const target = resolveRemotePairingTarget({
      host: "https://t3.example.com/some/other/path",
      pairingCode: "code-1",
    });

    expect(target.httpBaseUrl).toBe("https://t3.example.com/");
    expect(target.wsBaseUrl).toBe("wss://t3.example.com/");
  });
});
