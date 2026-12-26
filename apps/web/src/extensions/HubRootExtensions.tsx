import { HubClientProfileSync } from "./HubClientProfileSync";
import { HubSshMcpSync } from "./HubSshMcpSync";
import { LinkedEnvironmentAutoConnector } from "./LinkedEnvironmentAutoConnector";

/**
 * The Hub-only components the root route mounts. `__root.tsx` keeps a single mount line so a
 * rebase onto a new upstream release only has to re-add that line.
 */
export function HubRootExtensions() {
  return (
    <>
      <LinkedEnvironmentAutoConnector />
      <HubClientProfileSync />
      <HubSshMcpSync />
    </>
  );
}
