import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ServerIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { ContextChip, ContextChipLabel } from "../components/ContextChip";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import {
  sshExtensionsActiveHere,
  listSshHosts,
  probeHubProxyEnabled,
  type SshHostSummary,
} from "./hubProfileSync";
import { parseSshHostLink } from "./sshHostContext";

type Target = NonNullable<ReturnType<typeof parseSshHostLink>>;

function SshHostDetails({ id, targetRef }: Target) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [host, setHost] = useState<SshHostSummary | "loading" | "offline" | "missing">("loading");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch live broker permissions only while the popover is mounted.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = async () => {
      if (!sshExtensionsActiveHere() || !(await probeHubProxyEnabled()) || signal.aborted)
        return "offline" as const;
      const result = await listSshHosts(signal);
      if (!result.enabled) return "offline" as const;
      return (
        result.hosts.find((entry) => entry.id === id && entry.targetRef === targetRef) ?? "missing"
      );
    };
    void read().then(
      (next) => {
        if (!signal.aborted) setHost(next);
      },
      () => {
        if (!signal.aborted) setHost("offline");
      },
    );
    return () => controller.abort();
  }, [id, targetRef]);
  const alias = `@ssh:${id}`;
  return (
    <div className="grid gap-2 text-sm">
      <strong className="break-all">{alias}</strong>
      {typeof host === "string" ? (
        <span className="text-muted-foreground">
          {host === "loading"
            ? gt`Checking SSH broker…`
            : host === "offline"
              ? gt`SSH broker unavailable`
              : gt`Host removed or target changed. Select it again.`}
        </span>
      ) : (
        <>
          <span className="break-words">{host.label}</span>
          <span>
            {host.permissionMode === "full"
              ? gt`Full access`
              : host.permissionMode === "read-only"
                ? gt`Read-only`
                : gt`Standard`}
          </span>
          {host.jumpHostId && <span>{gt`Jump: ${{ host: host.jumpHostId }}`}</span>}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => copyToClipboard(alias, undefined)}
        >
          {isCopied ? gt`Copied` : gt`Copy reference`}
        </Button>
        {typeof host !== "string" && (
          <Button
            size="xs"
            variant="ghost"
            render={<Link to="/settings/labs" hash={`ssh-host-${id}`} />}
          >
            {gt`Host settings`}
          </Button>
        )}
      </div>
    </div>
  );
}

export function SshHostContextChip(props: { kind: string; contextId: string; label: string }) {
  const target = parseSshHostLink(props);
  if (!target) return <ContextChip state="unresolved">{props.label}</ContextChip>;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <ContextChip
            kind="environment"
            render={<button type="button" />}
            data-markdown-copy={props.label}
          />
        }
      >
        <ServerIcon />
        <ContextChipLabel>{props.label}</ContextChipLabel>
      </PopoverTrigger>
      <PopoverPopup width="sm">
        <SshHostDetails key={props.contextId} {...target} />
      </PopoverPopup>
    </Popover>
  );
}
