export const PEER_PROXY_PATH_PREFIX = "/proxy/env/";

const PEER_PROXY_BASE_PATH = new RegExp(`^(${PEER_PROXY_PATH_PREFIX}[^/]+)(?:/|$)`);

/**
 * Returns "/proxy/env/<envId>" for a path served under a peer proxy, or null for any other path.
 */
export function extractProxyBasePath(pathname: string): string | null {
  const match = PEER_PROXY_BASE_PATH.exec(pathname);
  return match?.[1] ?? null;
}

/**
 * Keeps a peer proxy base path (with its trailing slash) and resets every other path to "/".
 */
export function normalizeBasePathname(pathname: string): string {
  const prefix = extractProxyBasePath(pathname);
  return prefix === null ? "/" : `${prefix}/`;
}

/**
 * Joins an absolute target path under a peer proxy base path. Without a proxy base path the target
 * is returned untouched, so ordinary origins keep their default URL resolution.
 */
export function joinBasePathname(basePathname: string, targetPathname: string): string {
  const prefix = extractProxyBasePath(basePathname);
  if (prefix === null) return targetPathname;
  if (targetPathname === prefix || targetPathname.startsWith(`${prefix}/`)) return targetPathname;
  const normalizedTarget = targetPathname.startsWith("/") ? targetPathname : `/${targetPathname}`;
  return `${prefix}${normalizedTarget}`;
}

/**
 * Resolves the websocket path under a peer proxy base path.
 */
export function joinWsPathname(wsBasePathname: string): string {
  const prefix = extractProxyBasePath(wsBasePathname);
  if (prefix !== null) return `${prefix}/ws`;
  if (wsBasePathname === "" || wsBasePathname === "/") return "/ws";
  return wsBasePathname;
}
