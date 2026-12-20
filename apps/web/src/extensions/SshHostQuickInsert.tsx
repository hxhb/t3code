import { ServerIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT } from "gt-react";

import { ComposerControl } from "../components/chat/ComposerControl";
import { Badge } from "../components/ui/badge";
import { Input } from "../components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { cn } from "../lib/utils";
import type { SshHostSummary, SshPermissionMode } from "./hubProfileSync";
import { useSshComposerHosts } from "./sshComposerMentions";

const permissionBadgeVariant = (mode: SshPermissionMode) =>
  mode === "read-only" ? "info" : mode === "full" ? "warning" : "secondary";

/**
 * Inserts `@ssh:<alias>` for a host the Hub's SSH broker manages. Hidden until the broker is
 * configured with at least one host, so a stock install keeps the same composer.
 */
export interface SshHostQuickInsertOptions {
  readonly ensureLeadingBoundary?: boolean;
}

export function SshHostQuickInsert({
  onInsert,
}: {
  readonly onInsert: (text: string, options?: SshHostQuickInsertOptions) => boolean | void;
}) {
  const gt = useGT();
  const hosts = useSshComposerHosts(true);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  if (hosts.length === 0) return null;

  const needle = query.trim().toLowerCase();
  const shown =
    needle === ""
      ? hosts
      : hosts.filter(
          (host) =>
            host.id.toLowerCase().includes(needle) ||
            host.label.toLowerCase().includes(needle) ||
            host.host.toLowerCase().includes(needle),
        );
  const labelById = new Map(hosts.map((host) => [host.id, host.label]));
  const activeIndex = shown.length === 0 ? -1 : Math.min(highlightedIndex, shown.length - 1);
  const permissionLabel = (mode: SshPermissionMode): string =>
    mode === "read-only" ? gt`Read-only` : mode === "full" ? gt`Full access` : gt`Standard`;
  const tooltip = gt`Insert an SSH host reference`;

  const selectHost = (host: SshHostSummary) => {
    onInsert(`@ssh:${host.id} `, { ensureLeadingBoundary: true });
    setOpen(false);
    setQuery("");
    setHighlightedIndex(0);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) return;
    setQuery("");
    setHighlightedIndex(0);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <ComposerControl
                aria-label={tooltip}
                className="size-7 p-0 data-popup-open:bg-accent sm:size-6"
                size="xs"
              >
                <ServerIcon className="size-3.5" />
              </ComposerControl>
            }
          />
        }
        label={tooltip}
      />
      <PopoverPopup align="start" className="w-72" side="top" sideOffset={8}>
        <div className="flex flex-col gap-2 p-2">
          <Input
            autoFocus
            aria-label={gt`Search SSH hosts`}
            placeholder={gt`Search SSH hosts`}
            size="sm"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setHighlightedIndex(0);
            }}
            onKeyDown={(event) => {
              // The composer's form sends on Enter; this search must not submit the prompt.
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (shown.length > 0) setHighlightedIndex((activeIndex + 1) % shown.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                if (shown.length > 0) {
                  setHighlightedIndex((activeIndex - 1 + shown.length) % shown.length);
                }
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                const host = shown[activeIndex];
                if (host !== undefined) selectHost(host);
              }
            }}
          />
          <div className="max-h-64 overflow-y-auto">
            {shown.length === 0 ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">
                <T>No SSH host matches.</T>
              </p>
            ) : (
              shown.map((host, index) => (
                <button
                  key={host.id}
                  aria-selected={index === activeIndex}
                  className={cn(
                    "flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1 text-left",
                    "hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring",
                    index === activeIndex && "bg-accent/50",
                  )}
                  type="button"
                  onClick={() => selectHost(host)}
                  onMouseMove={() => {
                    if (index !== activeIndex) setHighlightedIndex(index);
                  }}
                >
                  <span className="flex w-full items-center gap-1.5">
                    <span className="truncate font-mono text-xs text-foreground">
                      {`@ssh:${host.id}`}
                    </span>
                    <Badge
                      className="ms-auto"
                      size="sm"
                      variant={permissionBadgeVariant(host.permissionMode)}
                    >
                      {permissionLabel(host.permissionMode)}
                    </Badge>
                  </span>
                  <span className="flex w-full items-center gap-1.5 truncate text-xs text-muted-foreground">
                    <span className="truncate">{host.label}</span>
                    {host.jumpHostId === undefined ? null : (
                      <Badge size="sm" variant="outline">
                        <T>Jump</T>
                        {` ${labelById.get(host.jumpHostId) ?? host.jumpHostId}`}
                      </Badge>
                    )}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
