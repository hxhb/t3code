import { localServiceUrl } from "@t3tools/client-runtime/local-service-link";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react";
import { canOpenLinksInApp, type ResolveLinkTargetInput } from "../browser/browserLinkTarget";
import { openUrlInPreview, type OpenPreviewMutation } from "../browser/openFileInPreview";
import { recordVisitForThread } from "../browserHistoryStore";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { isElectron } from "../env";
import { readLocalStorageValue, useLocalStorage } from "../hooks/useLocalStorage";

const storageKey = "t3code:local-service-preview:v1";

export function useLocalServicePreviewSetting() {
  return useLocalStorage(storageKey, true, Schema.Boolean);
}

export function localPreviewTarget(url: string, event: ResolveLinkTargetInput["event"]) {
  if (
    isElectron ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    (event.button !== undefined && event.button !== 0)
  )
    return null;
  const target = localServiceUrl(url);
  return target && readLocalStorageValue(storageKey, true, Schema.Boolean) ? target : null;
}

export async function openLocalServicePreview(
  threadRef: ScopedThreadRef,
  url: string,
  openPreview: OpenPreviewMutation,
) {
  const available = canOpenLinksInApp(threadRef);
  if (available) {
    const result = await openUrlInPreview({ threadRef, url, openPreview }).catch(() => null);
    if (result?._tag === "Success") {
      recordVisitForThread(threadRef, url);
      return;
    }
    if (result && isAtomCommandInterrupted(result)) return;
  }
  const messages = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: messages(
        available
          ? msg("Could not open the local service in the integrated browser.")
          : msg("The integrated browser is unavailable or you do not have preview permission."),
      ),
    }),
  );
}
