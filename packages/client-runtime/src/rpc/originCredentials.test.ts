import { describe, expect, it } from "@effect/vitest";

import { environmentRequestCredentials } from "./originCredentials.ts";

describe("environment request credentials", () => {
  it("keeps cookies on the page's own origin and drops them across origins", () => {
    expect(
      environmentRequestCredentials(
        "http://127.0.0.1:3773/.well-known/t3/environment",
        "http://127.0.0.1:3773",
      ),
    ).toBe("include");
    // A packaged server answers every origin with `*`, which a credentialed request cannot read.
    expect(
      environmentRequestCredentials(
        "http://100.64.0.8:3773/.well-known/t3/environment",
        "http://127.0.0.1:3773",
      ),
    ).toBe("omit");
    // Outside a browser there is no page origin, so the caller's default stands.
    expect(environmentRequestCredentials("http://100.64.0.8:3773/", undefined)).toBeUndefined();
    // The desktop renderer runs off its own scheme; its layer already picked a credential mode.
    expect(environmentRequestCredentials("http://127.0.0.1:3773/", "app://t3")).toBeUndefined();
    expect(environmentRequestCredentials("http://127.0.0.1:3773/", "null")).toBeUndefined();
    expect(environmentRequestCredentials("not a url", "http://127.0.0.1:3773")).toBeUndefined();
  });
});
