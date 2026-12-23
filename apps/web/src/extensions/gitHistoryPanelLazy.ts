import { lazy } from "react";

/** Keeps the History tab's panel out of the main right-panel chunk until the tab opens. */
export const LazyGitHistoryPanelHost = lazy(() =>
  import("./gitHistoryPanelHost").then((module) => ({
    default: module.GitHistoryPanelHost,
  })),
);
