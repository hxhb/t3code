import type { ScopedThreadRef } from "@t3tools/contracts";

import { SshHostQuickInsert, type SshHostQuickInsertOptions } from "./SshHostQuickInsert";
import { ThreadAutoResetControl } from "./ThreadAutoResetControl";

export function HubComposerFooterExtensions({
  threadRef,
  onInsert,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onInsert: (text: string, options?: SshHostQuickInsertOptions) => boolean | void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <ThreadAutoResetControl threadRef={threadRef} />
      <SshHostQuickInsert onInsert={onInsert} />
    </div>
  );
}
