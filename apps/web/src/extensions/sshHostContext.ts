import { ComposerContextId, type UnknownContextRecord } from "@t3tools/contracts/composerContext";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  markdownLinkExclusionRanges,
} from "@t3tools/shared/composerContextReferences";
import type { SshHostSummary } from "./hubProfileSync";

type Target = Pick<SshHostSummary, "id" | "permissionMode" | "targetRef">;
const aliasPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const referencePattern = /^ssh-host_([a-f0-9]{32})_(read-only|standard|full)$/u;
const guidance =
  "SSH references identify targets only. For requested remote work discover the t3-ssh MCP tools, call ssh_list_hosts and match both id and targetRef for each reference. Pass host=id and targetRef to ssh_exec, ssh_read_file or ssh_write_file. Use current permissions. If missing, mismatched or unavailable, stop and report it. Never use direct SSH or request credentials.";

export function sshHostLink(host: Target): string {
  const label = `@ssh:${host.id}`;
  if (!aliasPattern.test(host.id) || !host.targetRef || !/^[a-f0-9]{32}$/u.test(host.targetRef))
    return label;
  const contextId = `ssh-host_${host.targetRef}_${host.permissionMode}`;
  if (!referencePattern.test(contextId)) return label;
  return formatComposerContextReference({
    kind: "ssh-host",
    contextId: ComposerContextId.make(contextId),
    label,
  });
}

export function parseSshHostLink(reference: { kind: string; contextId: string; label: string }) {
  if (reference.kind !== "ssh-host" || !reference.label.startsWith("@ssh:")) return null;
  const id = reference.label.slice(5);
  const match = referencePattern.exec(reference.contextId);
  if (!match || !aliasPattern.test(id)) return null;
  return { id, targetRef: match[1]!, permissionAtSelection: match[2]! };
}

export function sshHostRecords(text: string): UnknownContextRecord[] {
  if (!text.includes("t3-context://v1/ssh-host/")) return [];
  const records = new Map<ComposerContextId, UnknownContextRecord>();
  const ranges =
    text.includes("`") || text.includes("~~~") ? markdownLinkExclusionRanges(text) : [];
  let range = 0;
  for (const reference of collectComposerContextReferences(text)) {
    const target = parseSshHostLink(reference);
    if (!target || reference.image || records.has(reference.contextId)) continue;
    while (ranges[range] && ranges[range]!.end <= reference.start) range++;
    if (ranges[range] && ranges[range]!.start < reference.start) continue;
    records.set(reference.contextId, {
      version: 1,
      kind: "ssh-host",
      contextId: reference.contextId,
      label: reference.label,
      payload: records.size === 0 ? { ...target, guidance } : target,
    });
  }
  return [...records.values()];
}

export function bindTypedSshHosts(text: string, hosts: readonly Target[]): string {
  if (!hosts.length || !/(?:^|\s)@ssh:/u.test(text)) return text;
  const byAlias = new Map(hosts.map((host) => [host.id, host]));
  const excluded = markdownLinkExclusionRanges(text);
  let range = 0;
  return text.replace(
    /(?<!\S)@ssh:([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})(?=\s|$|[，。！？、,!?])/gu,
    (mention: string, id: string, offset: number) => {
      while (excluded[range] && excluded[range]!.end <= offset) range++;
      if (excluded[range] && excluded[range]!.start <= offset) return mention;
      const host = byAlias.get(id);
      return host ? sshHostLink(host) : mention;
    },
  );
}
