import { startTransition, useState, type ComponentProps, type ReactNode } from "react";
import { MarkdownTable } from "../components/chat/MarkdownTable";
import { useClientSettings } from "../hooks/useSettings";
import { observeIntersection } from "../lib/observeIntersection";

function useBlockVisibility() {
  const [ready, setReady] = useState(false);
  const observe = (element: HTMLDivElement | null) => {
    if (!element) return;
    const root = element.closest(".messages-timeline-scroll");
    if (!root || typeof IntersectionObserver === "undefined") {
      setReady(true);
      return;
    }
    const owner = element.ownerDocument;
    const upgrade = () => {
      const selection = owner.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(element, true)) {
        owner.addEventListener("selectionchange", upgrade);
        return;
      }
      owner.removeEventListener("selectionchange", upgrade);
      startTransition(() => setReady(true));
    };
    const stop = observeIntersection(
      element,
      (entry) => {
        if (entry.isIntersecting) upgrade();
        else owner.removeEventListener("selectionchange", upgrade);
      },
      { root, rootMargin: "700px 0px" },
    );
    return () => {
      stop();
      owner.removeEventListener("selectionchange", upgrade);
    };
  };
  return { ready, observe };
}

export function ProgressiveCode({ code, children }: { code: string; children: ReactNode }) {
  const { ready, observe } = useBlockVisibility();
  const wrap = useClientSettings((settings) => settings.wordWrap);
  if (ready) return children;
  return (
    <div
      ref={observe}
      dir="ltr"
      data-wrap={wrap}
      className="chat-markdown-codeblock my-[0.65rem] overflow-clip border border-transparent leading-snug"
    >
      <div aria-hidden className="h-8.5 sm:h-7.5" />
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function ProgressiveTable(props: ComponentProps<"table">) {
  const { ready, observe } = useBlockVisibility();
  if (ready) return <MarkdownTable {...props} />;
  return (
    <div ref={observe} className="chat-markdown-table-container overflow-x-auto pb-7.5 sm:pb-6.5">
      <table {...props} />
    </div>
  );
}
