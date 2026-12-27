import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import { parseUrl } from "@t3tools/shared/url";

export function localServiceUrl(value: string): string | null {
  if (!/^https?:\/\//i.test(value) || value.includes("\\")) return null;
  const url = parseUrl(value);
  if (!url || url.username || url.password || url.port === "0") return null;
  if (isWildcardHost(url.hostname)) {
    url.hostname = url.hostname === "0.0.0.0" ? "127.0.0.1" : "[::1]";
  } else if (url.hostname !== "0.0.0.1" && !isLocalLoopbackHost(url.hostname)) {
    return null;
  }
  return url.href;
}
