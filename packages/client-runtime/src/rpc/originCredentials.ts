/**
 * Cookies belong to one origin. A browser refuses a credentialed response whose
 * `Access-Control-Allow-Origin` is `*`, and a packaged server answers every origin that way, so a
 * cross-origin request has to leave credentials out. Same-origin keeps them, which is where the
 * session cookie lives. Outside a browser there is no page origin, so the caller's default stands.
 */
export function environmentRequestCredentials(
  requestUrl: string,
  pageOrigin: string | undefined = globalThis.location?.origin,
): RequestCredentials | undefined {
  if (pageOrigin === undefined || pageOrigin === "") return undefined;
  try {
    const page = new URL(pageOrigin);
    // Only a web page has this problem. The desktop renderer runs off a custom scheme and keeps
    // whatever credential mode its layer chose.
    if (page.protocol !== "http:" && page.protocol !== "https:") return undefined;
    return new URL(requestUrl).origin === page.origin ? "include" : "omit";
  } catch {
    return undefined;
  }
}
