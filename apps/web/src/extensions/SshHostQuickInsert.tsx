import { ServerIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT } from "gt-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { cn } from "../lib/utils";
import type { SshPermissionMode } from "./hubProfileSync";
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
  const permissionLabel = (mode: SshPermissionMode): string =>
    mode === "read-only" ? gt`Read-only` : mode === "full" ? gt`Full access` : gt`Standard`;
  const tooltip = gt`Insert an SSH host reference`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button aria-label={tooltip} size="xs" type="button" variant="ghost">
                <ServerIcon className="size-3.5" />
              </Button>
            }
          />
        }
        label={tooltip}
      />
      <PopoverPopup align="start" className="w-80" side="top" sideOffset={8}>
        <div className="flex flex-col gap-2 p-2">
          <Input
            aria-label={gt`Search SSH hosts`}
            placeholder={gt`Search SSH hosts`}
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // The composer's form sends on Enter; this search must not submit the prompt.
              if (event.key === "Enter") event.preventDefault();
            }}
          />
          <div className="max-h-64 overflow-y-auto">
            {shown.length === 0 ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">
                <T>No SSH host matches.</T>
              </p>
            ) : (
              shown.map((host) => (
                <button
                  key={host.id}
                  className={cn(
                    "flex w-full flex-col items-start gap-1 rounded-md px-2 py-1.5 text-left",
                    "hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring",
                  )}
                  type="button"
                  onClick={() => {
                    onInsert(`@ssh:${host.id} `, { ensureLeadingBoundary: true });
                    setOpen(false);
                    setQuery("");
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
