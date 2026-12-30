import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import ChatMarkdown from "../components/ChatMarkdown";
import { collectThreadFindRanges } from "../components/chat/threadFindHighlights";
import {
  captureAssistantTextSelection,
  resolveAssistantCitationRange,
} from "../lib/assistantTextSelection";

it("keeps distant fences searchable without mounting all their highlighters and controls", async () => {
  const text =
    Array.from(
      { length: 36 },
      (_, index) =>
        `\`\`\`ts\nconst needle${index} = ${index};\n${"const value = 'example';\n".repeat(16)}\`\`\`\n`,
    ).join("\n") + "\n|Column|\n|---|\n|table-needle|\n";
  await using screen = await render(
    <div className="messages-timeline-scroll" style={{ height: 480, overflow: "auto" }}>
      <div data-timeline-row-id="reply">
        <div data-thread-find-text data-assistant-citation-source="reply">
          <ChatMarkdown text={text} cwd={undefined} previewMarkdownFences />
        </div>
      </div>
    </div>,
  );
  const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  const blocks = () => viewport.querySelectorAll(".chat-markdown-codeblock");
  await vi.waitFor(() => expect(blocks()[0]?.querySelector(".chat-markdown-shiki")).toBeTruthy());
  expect(blocks()).toHaveLength(36);
  expect(blocks()[35]?.querySelector("button")).toBeNull();
  const height = viewport.scrollHeight;
  const match = () => collectThreadFindRanges(viewport, "needle35")[0]?.range;
  expect(match()?.toString()).toBe("needle35");
  expect(collectThreadFindRanges(viewport, "table-needle")).toHaveLength(1);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(match()!);
  const citation = captureAssistantTextSelection(viewport, selection)!;
  selection.removeAllRanges();
  viewport.scrollTop = viewport.scrollHeight;
  await vi.waitFor(() => expect(blocks()[35]?.querySelector(".chat-markdown-shiki")).toBeTruthy());
  await vi.waitFor(() =>
    expect(viewport.querySelector(".chat-markdown-table-container button")).toBeTruthy(),
  );
  expect(match()?.toString()).toBe("needle35");
  expect(resolveAssistantCitationRange(citation.source, citation.selector)?.toString()).toBe(
    "needle35",
  );
  expect(Math.abs(viewport.scrollHeight - height)).toBeLessThanOrEqual(2);
});
