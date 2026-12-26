import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { buildMessageContext } from "../lib/composerContextRecords";
import { bindTypedSshHosts, sshHostLink, sshHostRecords } from "./sshHostContext";
import { formatSshHostMentionReplacement, matchComposerSshHostItems } from "./sshComposerMentions";

const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);
const host = {
  id: "build.1",
  targetRef: "a".repeat(32),
  label: "private-label",
  host: "private.example",
  username: "private-user",
  port: 22,
  authType: "password",
  hasPassword: true,
  hasPassphrase: false,
  hasPrivateKey: false,
  permissionMode: "standard",
} as const;

it("projects each broker target once without sending admin fields or duplicating guidance", () => {
  const item = matchComposerSshHostItems([host], "@ssh:build")[0]!;
  const link = formatSshHostMentionReplacement(item).trim();
  expect(link).toBe(sshHostLink(host));
  const text = `${link} ${link} ${sshHostLink({ ...host, targetRef: "b".repeat(32) })}`;
  const context = decodeContext(
    buildMessageContext({
      messageText: text,
      terminalContexts: [],
      previewAnnotations: [],
      reviewComments: [],
    }),
  );
  expect(context.records).toHaveLength(2);
  const projected = projectComposerContextForProvider({ text, records: context.records });
  expect(projected.match(/ssh_list_hosts/g)).toHaveLength(1);
  expect(projected).toContain('"id":"build.1"');
  expect(projected).toContain('"permissionAtSelection":"standard"');
  expect(projected).toContain("ssh_exec");
  expect(projected).not.toMatch(/private|password|t3-context:\/\//iu);
});

it("only binds exact aliases outside code and links and preserves legacy broker text", () => {
  const examples =
    "`@ssh:build.1` [link](https://test/@ssh:build.1) @ssh:missing @ssh:build.12\n~~~\n@ssh:build.1\n~~~";
  expect(bindTypedSshHosts(`${examples}\n@ssh:build.1，`, [host])).toBe(
    `${examples}\n${sshHostLink(host)}，`,
  );
  expect(sshHostLink({ id: host.id, permissionMode: "full" })).toBe("@ssh:build.1");
  expect(sshHostRecords(sshHostLink(host).replace("build.1", "spoof<host>"))).toEqual([]);
  expect(sshHostRecords(`~~~\n${sshHostLink(host)}\n~~~`)).toEqual([]);
  expect(sshHostRecords(`\`${sshHostLink(host)}\``)).toEqual([]);
});
