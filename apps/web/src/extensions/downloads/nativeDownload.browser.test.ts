import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../../test/render";
import {
  asDownloadResource,
  canDownloadNatively,
  downloadMintResource,
  startNativeDownload,
} from "./nativeDownload";

function captureClicks(): {
  readonly clicked: HTMLAnchorElement[];
  readonly dispose: () => void;
} {
  const clicked: HTMLAnchorElement[] = [];
  const onClick = (event: MouseEvent) => {
    if (!(event.target instanceof HTMLAnchorElement)) return;
    clicked.push(event.target);
    event.preventDefault();
  };
  document.addEventListener("click", onClick, true);
  return {
    clicked,
    dispose: () => document.removeEventListener("click", onClick, true),
  };
}

const removeDownloadFrames = (): Disposable => ({
  [Symbol.dispose]: () => {
    for (const frame of document.querySelectorAll('iframe[name^="t3-download-"]')) frame.remove();
  },
});

describe("startNativeDownload", () => {
  it("hands a signed URL to a hidden frame without fetching it", () => {
    using _frames = removeDownloadFrames();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const capture = captureClicks();
    try {
      const url =
        "https://hub.example.test/proxy/env/api/assets/signed-token/report%20final.bin?file-revision=7";
      expect(startNativeDownload(url, "report final.bin")).toBe(true);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(capture.clicked).toHaveLength(1);
      const anchor = capture.clicked[0]!;
      expect(anchor.getAttribute("href")).toBe(url);
      expect(anchor.download).toBe("report final.bin");
      expect(anchor.getAttribute("rel")).toBeNull();
      const frame = document.querySelector<HTMLIFrameElement>(`iframe[name="${anchor.target}"]`);
      expect(frame?.hidden).toBe(true);
      expect(frame?.getAttribute("sandbox")).toBe("allow-downloads");
    } finally {
      capture.dispose();
      fetchSpy.mockRestore();
    }
  });

  it("uses a direct anchor for same-origin downloads", () => {
    using _frames = removeDownloadFrames();
    const capture = captureClicks();
    const url = `${window.location.origin}/api/assets/signed-token/report.bin`;
    try {
      expect(startNativeDownload(url, "report.bin")).toBe(true);

      expect(capture.clicked).toHaveLength(1);
      expect(capture.clicked[0]!.getAttribute("href")).toBe(url);
      expect(capture.clicked[0]!.target).toBe("");
      expect(document.querySelector('iframe[name^="t3-download-"]')).toBeNull();
    } finally {
      capture.dispose();
    }
  });

  it("downloads blob URLs in the app frame, which cannot be navigated", () => {
    using _frames = removeDownloadFrames();
    const capture = captureClicks();
    const url = URL.createObjectURL(new Blob(["report"]));
    try {
      expect(startNativeDownload(url, "report.txt")).toBe(true);

      expect(capture.clicked).toHaveLength(1);
      expect(capture.clicked[0]!.getAttribute("href")).toBe(url);
      expect(capture.clicked[0]!.target).toBe("");
    } finally {
      capture.dispose();
      URL.revokeObjectURL(url);
    }
  });

  it("refuses unsafe schemes without touching the document", () => {
    const capture = captureClicks();
    try {
      expect(startNativeDownload("javascript:alert(1)", "report.txt")).toBe(false);
      expect(startNativeDownload("file:///etc/passwd", "passwd")).toBe(false);
      expect(capture.clicked).toHaveLength(0);
    } finally {
      capture.dispose();
    }
  });

  it("keeps the Electron blob fallback for cross-origin network URLs", () => {
    using _bridge = stubGlobal("desktopBridge", {});
    const capture = captureClicks();
    try {
      expect(startNativeDownload("https://hub.example.test/api/assets/report", "report")).toBe(
        false,
      );
      expect(capture.clicked).toHaveLength(0);
    } finally {
      capture.dispose();
    }
  });
});

describe("asDownloadResource", () => {
  it("marks resources that can carry a disposition as attachments", () => {
    expect(asDownloadResource({ _tag: "attachment", attachmentId: "attachment-1" })).toEqual({
      _tag: "attachment",
      attachmentId: "attachment-1",
      disposition: "attachment",
    });
    expect(
      asDownloadResource({
        _tag: "attachment",
        attachmentId: "attachment-2",
        mimeType: "image/png",
      }),
    ).toBeNull();
    expect(
      asDownloadResource({
        _tag: "media-file",
        threadId: ThreadId.make("thread-1"),
        path: "/repo/report.pdf",
      }),
    ).toEqual({
      _tag: "media-file",
      threadId: ThreadId.make("thread-1"),
      path: "/repo/report.pdf",
      disposition: "attachment",
    });
    expect(
      asDownloadResource({
        _tag: "workspace-file",
        threadId: ThreadId.make("thread-1"),
        path: "report.pdf",
      }),
    ).toBeNull();
  });
});

describe("canDownloadNatively", () => {
  it("trusts local and same-origin URLs, but not a cross-origin response without a disposition", () => {
    expect(canDownloadNatively("blob:https://app.test/report")).toBe(true);
    expect(canDownloadNatively(`${window.location.origin}/api/assets/report`)).toBe(true);
    expect(canDownloadNatively("https://other.test/api/assets/report")).toBe(false);
    expect(canDownloadNatively("javascript:alert(1)")).toBe(false);
    expect(canDownloadNatively("mailto:test@example.com")).toBe(false);
  });
});

describe("downloadMintResource", () => {
  it("falls back to the original resource when it cannot carry a disposition", () => {
    const workspaceFile = {
      _tag: "workspace-file" as const,
      threadId: ThreadId.make("thread-1"),
      path: "report.pdf",
    };
    expect(downloadMintResource(workspaceFile)).toEqual(workspaceFile);
    expect(
      downloadMintResource({
        _tag: "media-file",
        threadId: ThreadId.make("thread-1"),
        path: "/repo/report.pdf",
      }),
    ).toMatchObject({ disposition: "attachment" });
    const inlineImage = {
      _tag: "attachment" as const,
      attachmentId: "attachment-image",
      mimeType: "image/png",
    };
    expect(downloadMintResource(inlineImage)).toEqual(inlineImage);
    expect(downloadMintResource(null)).toBeNull();
  });
});
