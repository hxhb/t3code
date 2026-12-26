import type { AssetResource } from "@t3tools/contracts/assets";
import { expect, it, vi } from "vite-plus/test";

import { downloadMedia } from "~/components/media/mediaContent";
import { asDownloadResource, canUseNativeDownload, startNativeDownload } from "./nativeDownload";

function attachment(mimeType: string, attachmentId: string, fileName: string): AssetResource {
  return { _tag: "attachment", attachmentId, fileName, mimeType };
}

function captureAnchorClicks() {
  const clicked: HTMLAnchorElement[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicked.push(this);
  });
  return {
    clicked,
    [Symbol.dispose]: () => click.mockRestore(),
  };
}

const removeDownloadFrames = (): Disposable => ({
  [Symbol.dispose]: () => {
    for (const frame of document.querySelectorAll('iframe[name^="t3-download-"]')) frame.remove();
  },
});

it("starts a generic attachment download without reading it into a blob", () => {
  using _frames = removeDownloadFrames();
  using clicks = captureAnchorClicks();
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const resource = attachment("application/octet-stream", "attachment-1", "installer.dmg");
  const downloadResource = asDownloadResource(resource);
  const url =
    "https://hub.example.test/proxy/env/api/assets/signed-token/installer.dmg?file-revision=7";
  try {
    expect(canUseNativeDownload(downloadResource, url)).toBe(true);
    expect(startNativeDownload(url, "installer.dmg")).toBe(true);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(clicks.clicked[0]!.getAttribute("href")).toBe(url);
    expect(clicks.clicked[0]!.download).toBe("installer.dmg");
    expect(clicks.clicked[0]!.target).toMatch(/^t3-download-/);
  } finally {
    fetchSpy.mockRestore();
  }
});

it("keeps the blob fallback for cross-origin inline media", async () => {
  using clicks = captureAnchorClicks();
  const resource = attachment("image/png", "attachment-image", "image.png");
  const downloadResource = asDownloadResource(resource);
  const url = "https://hub.example.test/proxy/env/api/assets/signed-token/image.png";
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(new Blob(["png"], { type: "image/png" })));
  try {
    expect(canUseNativeDownload(downloadResource, url)).toBe(false);

    await downloadMedia(url, "image.png");

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(clicks.clicked[0]!.getAttribute("href")).toMatch(/^blob:/);
  } finally {
    fetchSpy.mockRestore();
  }
});

it("downloads same-origin inline media with a direct anchor", () => {
  using clicks = captureAnchorClicks();
  const resource = attachment("image/png", "attachment-image", "image.png");
  const downloadResource = asDownloadResource(resource);
  const url = `${window.location.origin}/api/assets/signed-token/image.png`;
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  try {
    expect(canUseNativeDownload(downloadResource, url)).toBe(true);
    expect(startNativeDownload(url, "image.png")).toBe(true);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(clicks.clicked[0]!.getAttribute("href")).toBe(url);
    expect(clicks.clicked[0]!.target).toBe("");
  } finally {
    fetchSpy.mockRestore();
  }
});
