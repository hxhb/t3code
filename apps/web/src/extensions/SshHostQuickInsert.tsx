import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";
import { useGT } from "gt-react";

import { EnvironmentMachineIcon } from "../components/EnvironmentMachineIcon";
import { ComposerControl } from "../components/chat/ComposerControl";
import { Badge } from "../components/ui/badge";
import { Input } from "../components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { cn } from "../lib/utils";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironmentMachines,
} from "../state/environments";
import type { SshHostSummary, SshPermissionMode } from "./hubProfileSync";
import { sshHostLink } from "./sshHostContext";
import {
  listQuickInsertEnvironments,
  useSshComposerHosts,
  type QuickInsertEnvironmentItem,
} from "./sshComposerMentions";

const permissionBadgeVariant = (mode: SshPermissionMode) =>
  mode === "read-only" ? "info" : mode === "full" ? "warning" : "secondary";

/**
 * Inserts a linked environment context chip or `@ssh:<alias>` reference. Hidden until at least
 * one paired/linked machine or broker-managed SSH host is available, keeping a stock install
 * unchanged.
 */
type QuickInsertEntry =
  | {
      readonly key: string;
      readonly kind: "environment";
      readonly item: QuickInsertEnvironmentItem;
    }
  | {
      readonly key: string;
      readonly kind: "ssh-host";
      readonly item: SshHostSummary;
    };

export function SshHostQuickInsert({
  currentEnvironmentId,
  linkedEnvironments,
  addedEnvironmentIds,
  onInsert,
  onInsertEnvironment,
}: {
  readonly currentEnvironmentId: EnvironmentId;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly addedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onInsert: (text: string) => boolean;
  readonly onInsertEnvironment: (environmentId: EnvironmentId, label: string) => boolean | void;
}) {
  const gt = useGT();
  const hosts = useSshComposerHosts(true);
  const environments = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  const connectedIds = useConnectedEnvironmentIds();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const inserted = useRef(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const connectedEnvironmentIds = new Set(connectedIds);
  const allEnvironments = listQuickInsertEnvironments({
    currentEnvironmentId,
    environments,
    linkedEnvironments,
    machines,
    connectedEnvironmentIds,
    addedEnvironmentIds,
    query: "",
  });
  const hasEnvironments = allEnvironments.length > 0;
  const hasSshHosts = hosts.length > 0;

  if (!hasEnvironments && !hasSshHosts) return null;

  const shownEnvironments = listQuickInsertEnvironments({
    currentEnvironmentId,
    environments,
    linkedEnvironments,
    machines,
    connectedEnvironmentIds,
    addedEnvironmentIds,
    query,
  });
  const needle = query.trim().toLowerCase();
  const shownHosts =
    needle === ""
      ? hosts
      : hosts.filter(
          (host) =>
            host.id.toLowerCase().includes(needle) ||
            host.label.toLowerCase().includes(needle) ||
            host.host.toLowerCase().includes(needle),
        );
  const labelById = new Map(hosts.map((host) => [host.id, host.label]));
  const entries: ReadonlyArray<QuickInsertEntry> = [
    ...shownEnvironments.map((item) => ({
      key: `environment:${item.environmentId}`,
      kind: "environment" as const,
      item,
    })),
    ...shownHosts.map((item) => ({
      key: `ssh-host:${item.id}`,
      kind: "ssh-host" as const,
      item,
    })),
  ];
  const showSections = shownEnvironments.length > 0 && shownHosts.length > 0;
  const activeIndex = entries.length === 0 ? -1 : Math.min(highlightedIndex, entries.length - 1);
  const permissionLabel = (mode: SshPermissionMode): string =>
    mode === "read-only" ? gt`Read-only` : mode === "full" ? gt`Full access` : gt`Standard`;

  const tooltip =
    hasEnvironments && hasSshHosts
      ? gt`Insert an environment or SSH host reference`
      : hasEnvironments
        ? gt`Insert a linked environment reference`
        : gt`Insert an SSH host reference`;
  const searchPlaceholder =
    hasEnvironments && hasSshHosts
      ? gt`Search environments or SSH hosts`
      : hasEnvironments
        ? gt`Search linked environments`
        : gt`Search SSH hosts`;
  const emptyText =
    hasEnvironments && hasSshHosts
      ? gt`No matching environment or SSH host.`
      : hasEnvironments
        ? gt`No linked environment matches.`
        : gt`No SSH host matches.`;

  const closeAndReset = () => {
    setOpen(false);
    setQuery("");
    setHighlightedIndex(0);
  };

  const selectEntry = (entry: QuickInsertEntry) => {
    if (entry.kind === "environment") {
      if (!entry.item.added) {
        inserted.current = onInsertEnvironment(entry.item.environmentId, entry.item.label) === true;
      }
      closeAndReset();
      return;
    }
    inserted.current = onInsert(`${sshHostLink(entry.item)} `);
    closeAndReset();
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      inserted.current = false;
      return;
    }
    setQuery("");
    setHighlightedIndex(0);
  };

  const moveHighlight = (nextIndex: number) => {
    setHighlightedIndex(nextIndex);
    const nextEntry = entries[nextIndex];
    if (nextEntry !== undefined) {
      optionRefs.current.get(nextEntry.key)?.scrollIntoView({ block: "nearest" });
    }
  };

  const setOptionRef = (key: string) => (node: HTMLButtonElement | null) => {
    if (node === null) optionRefs.current.delete(key);
    else optionRefs.current.set(key, node);
  };

  const renderEnvironmentRow = (env: QuickInsertEnvironmentItem, index: number) => {
    const key = `environment:${env.environmentId}`;
    const statusLabel = env.connected ? gt`Connected` : gt`Offline`;
    return (
      <button
        key={key}
        ref={setOptionRef(key)}
        aria-selected={index === activeIndex}
        className={cn(
          "flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left",
          "hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring",
          index === activeIndex && "bg-accent/50",
        )}
        role="option"
        type="button"
        onClick={() => selectEntry({ key, kind: "environment", item: env })}
        onMouseMove={() => {
          if (index !== activeIndex) setHighlightedIndex(index);
        }}
      >
        <EnvironmentMachineIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground"
          kind={env.machine}
        />
        <span
          aria-label={statusLabel}
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            env.connected ? "bg-success" : "bg-muted-foreground/40",
          )}
        />
        <span className="min-w-0 flex-1 truncate text-xs text-foreground">{env.label}</span>
        {env.added ? (
          <Badge className="ms-auto shrink-0" size="sm" variant="secondary">
            {gt`Added`}
          </Badge>
        ) : null}
      </button>
    );
  };

  const renderSshHostRow = (host: SshHostSummary, index: number) => {
    const key = `ssh-host:${host.id}`;
    return (
      <button
        key={key}
        ref={setOptionRef(key)}
        aria-selected={index === activeIndex}
        className={cn(
          "flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1 text-left",
          "hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring",
          index === activeIndex && "bg-accent/50",
        )}
        role="option"
        type="button"
        onClick={() => selectEntry({ key, kind: "ssh-host", item: host })}
        onMouseMove={() => {
          if (index !== activeIndex) setHighlightedIndex(index);
        }}
      >
        <span className="flex w-full items-center gap-1.5">
          <span className="truncate font-mono text-xs text-foreground">{`@ssh:${host.id}`}</span>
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
              {gt`Jump`}
              {` ${labelById.get(host.jumpHostId) ?? host.jumpHostId}`}
            </Badge>
          )}
        </span>
      </button>
    );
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
                <EnvironmentMachineIcon aria-hidden="true" className="size-3.5" kind="server" />
              </ComposerControl>
            }
          />
        }
        label={tooltip}
      />
      <PopoverPopup
        finalFocus={() => !inserted.current}
        align="start"
        className="w-72 overflow-hidden"
        padding="none"
        side="top"
        sideOffset={8}
      >
        <div className="flex max-h-[min(20rem,calc(var(--available-height)-4px))] flex-col gap-1.5 overflow-hidden p-1.5">
          <Input
            autoFocus
            aria-label={searchPlaceholder}
            className="shrink-0"
            placeholder={searchPlaceholder}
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
                if (entries.length > 0) moveHighlight((activeIndex + 1) % entries.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                if (entries.length > 0) {
                  moveHighlight((activeIndex - 1 + entries.length) % entries.length);
                }
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                const entry = entries[activeIndex];
                if (entry !== undefined) selectEntry(entry);
              }
            }}
          />
          <div
            className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
            role="listbox"
          >
            {entries.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted-foreground" role="presentation">
                {emptyText}
              </p>
            ) : (
              <>
                {showSections ? (
                  <p
                    className="px-2 pb-1 pt-0.5 font-medium text-2xs text-muted-foreground"
                    role="presentation"
                  >
                    {gt`Linked environments`}
                  </p>
                ) : null}
                {shownEnvironments.map((env, index) => renderEnvironmentRow(env, index))}
                {showSections ? (
                  <div className="mt-1 border-border/60 border-t pt-1" role="presentation">
                    <p className="px-2 pb-1 pt-0.5 font-medium text-2xs text-muted-foreground">
                      {gt`SSH hosts`}
                    </p>
                  </div>
                ) : null}
                {shownHosts.map((host, index) =>
                  renderSshHostRow(host, shownEnvironments.length + index),
                )}
              </>
            )}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
