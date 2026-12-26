import type { AssetResource } from "@t3tools/contracts/assets";

const DOWNLOAD_FRAME_TTL_MS = 60_000;
const LOCAL_DOWNLOAD_URL = /^(?:blob|data):/i;
let nextFrameId = 0;

type DownloadTarget = "local" | "same-origin" | "cross-origin";

function downloadTarget(url: string): DownloadTarget | null {
  if (typeof window === "undefined") return null;
  const value = url.trim();
  if (value.length === 0) return null;
  if (LOCAL_DOWNLOAD_URL.test(value)) return "local";
  try {
    const parsed = new URL(value, window.location.href);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin === window.location.origin ? "same-origin" : "cross-origin";
  } catch {
    return null;
  }
}

/**
 * Hands a URL to the browser's download pipeline instead of reading it into a Blob.
 * Network downloads navigate a hidden frame, so an error page cannot replace the app.
 * Returns false when the caller must keep its Blob fallback, such as Electron network URLs.
 */
export function startNativeDownload(url: string, fileName: string): boolean {
  if (typeof document === "undefined") return false;
  const target = downloadTarget(url);
  if (target === null) return false;
  if (target === "cross-origin" && window.desktopBridge !== undefined) return false;
  const container = document.body ?? document.documentElement;
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = "none";
  if (target !== "cross-origin") {
    container.append(anchor);
    anchor.click();
    anchor.remove();
    return true;
  }
  const frame = document.createElement("iframe");
  frame.name = `t3-download-${++nextFrameId}`;
  frame.hidden = true;
  frame.tabIndex = -1;
  frame.setAttribute("aria-hidden", "true");
  // Downloads still start; scripts and top-level navigation in an error page do not.
  frame.setAttribute("sandbox", "allow-downloads");
  container.append(frame);
  anchor.target = frame.name;
  container.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => frame.remove(), DOWNLOAD_FRAME_TTL_MS);
  return true;
}

/** The same asset requested as a download; some resource tags cannot carry a disposition. */
export function asDownloadResource(resource: AssetResource): AssetResource | null {
  switch (resource._tag) {
    case "media-file":
    case "draft-workspace-file":
      return { ...resource, disposition: "attachment" };
    case "attachment":
      // The server keeps image, video, and audio attachments inline even when asked to download.
      return /^(?:image|video|audio)\//i.test(resource.mimeType ?? "")
        ? null
        : { ...resource, disposition: "attachment" };
    default:
      return null;
  }
}

/** The resource to mint for a save: attachment when possible, otherwise the original preview. */
export function downloadMintResource(resource: AssetResource | null): AssetResource | null {
  return resource === null ? null : (asDownloadResource(resource) ?? resource);
}

/** A cross-origin URL needs the server's attachment disposition; same-origin honors `download`. */
export function canDownloadNatively(url: string): boolean {
  const target = downloadTarget(url);
  return target === "local" || target === "same-origin";
}

/** A server attachment disposition or a same-origin response can use the native path. */
export function canUseNativeDownload(downloadResource: AssetResource | null, url: string): boolean {
  return downloadResource !== null || canDownloadNatively(url);
}
