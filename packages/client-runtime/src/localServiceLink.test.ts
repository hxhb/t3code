import { describe, expect, it } from "vite-plus/test";
import { localServiceUrl } from "./localServiceLink.ts";

describe("local service links", () => {
  it.each([
    ["localhost", "localhost"],
    ["127.0.0.1", "127.0.0.1"],
    ["127.0.0.2", "127.0.0.2"],
    ["0.0.0.1", "0.0.0.1"],
    ["0.0.0.0", "127.0.0.1"],
    ["[::]", "[::1]"],
    ["[::1]", "[::1]"],
  ])("opens %s on the environment, preserving the request", (host, target) => {
    expect(localServiceUrl(`https://${host}:8443/a%20b?next=%2F#top`)).toBe(
      `https://${target}:8443/a%20b?next=%2F#top`,
    );
  });

  it.each([
    "https://localhost.example.org:8080",
    "http://127.0.0.1@example.org/",
    "http://user@localhost/",
    "http://192.168.1.2:3000",
    "https://example.org/?next=http://localhost",
    "http://localhost:0/",
    "http://localhost:99999",
    "file://localhost/path",
    "//localhost:3000",
    "not a link",
  ])("leaves %s to the normal handler", (url) => {
    expect(localServiceUrl(url)).toBeNull();
  });
});
