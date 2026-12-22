import "~/index.css";
import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../test/render";
import ChatMarkdown from "../components/ChatMarkdown";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../components/ComposerPromptEditorTiptap";
import { UserMessageContextReferenceChip } from "../components/chat/UserMessageContextChips";
import { __resetHubProxyProbeForTests } from "./hubProfileSync";
import { sshHostLink } from "./sshHostContext";

it("round trips an SSH chip through the editor and checks the broker only on opening it", async () => {
  const editor = createRef<ComposerPromptEditorHandle>();
  const host = {
    id: "build.1",
    label: "Build server",
    permissionMode: "standard",
    targetRef: "a".repeat(32),
  } as const;
  const value = `Check ${sshHostLink(host)} now`;
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ hosts: [host] }))
    .mockResolvedValueOnce(Response.json({ hosts: [{ ...host, targetRef: "b".repeat(32) }] }));
  __resetHubProxyProbeForTests();
  const original = window.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href)
      .pathname;
    if (path === "/proxy/env/_enabled") return Promise.resolve(Response.json({ enabled: true }));
    if (path === "/proxy/hub/ssh/hosts") return request();
    return original(input, init);
  });
  try {
    await using screen = await render(
      <ComposerPromptEditorTiptap
        editorRef={editor}
        value={value}
        cursor={value.length}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={vi.fn()}
        onPaste={vi.fn()}
        onCommandKeyDown={() => false}
      />,
    );
    const chip = page.getByRole("button", { name: "@ssh:build.1" });
    await expect.element(chip).toBeVisible();
    expect(editor.current?.readSnapshot().value).toBe(value);
    expect(request).not.toHaveBeenCalled();
    await chip.click();
    await expect.element(page.getByText("Build server")).toBeVisible();
    await screen.rerender(
      <ChatMarkdown
        text={value}
        cwd={undefined}
        renderContextReference={(reference) => (
          <UserMessageContextReferenceChip
            reference={reference}
            record={undefined}
            annotationImage={null}
            attachment={null}
            onExpandImage={vi.fn()}
            onExpandVideo={vi.fn()}
            onOpenFile={vi.fn()}
          />
        )}
      />,
    );
    await chip.click();
    await expect
      .element(page.getByText("Host removed or target changed. Select it again."))
      .toBeVisible();
  } finally {
    vi.unstubAllGlobals();
    __resetHubProxyProbeForTests();
  }
});
