import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";

import { SshHostQuickInsert, type SshHostQuickInsertOptions } from "./SshHostQuickInsert";
import { ThreadAutoResetControl } from "./ThreadAutoResetControl";

export function HubComposerFooterExtensions({
  threadRef,
  linkedEnvironments,
  addedEnvironmentIds,
  onInsert,
  onInsertEnvironment,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly addedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onInsert: (text: string, options?: SshHostQuickInsertOptions) => boolean | void;
  readonly onInsertEnvironment: (environmentId: EnvironmentId, label: string) => boolean | void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <ThreadAutoResetControl threadRef={threadRef} />
      <SshHostQuickInsert
        addedEnvironmentIds={addedEnvironmentIds}
        currentEnvironmentId={threadRef.environmentId}
        linkedEnvironments={linkedEnvironments}
        onInsert={onInsert}
        onInsertEnvironment={onInsertEnvironment}
      />
    </div>
  );
}
