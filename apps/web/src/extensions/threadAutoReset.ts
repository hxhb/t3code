import { useSyncExternalStore } from "react";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { subscribeLocalStorageKey } from "../hooks/useLocalStorage";

export const THREAD_AUTO_RESET_STORAGE_KEY = "t3code:thread-auto-reset:v1";

// Mirrors the event `useLocalStorage` dispatches, so a same-tab write reaches every subscriber.
const LOCAL_STORAGE_CHANGE_EVENT = "t3code:local_storage_change";

export const DEFAULT_THREAD_AUTO_RESET_DAILY_HOUR = 4;
export const DEFAULT_THREAD_AUTO_RESET_IDLE_HOURS = 12;
export const MIN_THREAD_AUTO_RESET_IDLE_HOURS = 1;
export const MAX_THREAD_AUTO_RESET_IDLE_HOURS = 168;

export type ThreadAutoResetMode = "daily" | "idle";

export interface ThreadAutoResetRule {
  readonly mode: ThreadAutoResetMode;
  readonly dailyHour: number;
  readonly idleHours: number;
  readonly threadTitle?: string;
  readonly updatedAt: string;
}

export interface ThreadAutoResetConfig {
  readonly schemaVersion: 1;
  readonly enabled: boolean;
  readonly defaultMode: ThreadAutoResetMode;
  readonly defaultDailyHour: number;
  readonly defaultIdleHours: number;
  readonly threads: Readonly<Record<string, ThreadAutoResetRule>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const normalizeInteger = (value: unknown, min: number, max: number, fallback: number): number => {
  const number = typeof value === "number" ? value : Number.NaN;
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
};

const normalizeMode = (value: unknown): ThreadAutoResetMode =>
  value === "idle" ? "idle" : "daily";

const parseRule = (
  value: unknown,
  defaults: Pick<ThreadAutoResetConfig, "defaultMode" | "defaultDailyHour" | "defaultIdleHours">,
): ThreadAutoResetRule | null => {
  if (!isRecord(value)) return null;
  const title =
    typeof value.threadTitle === "string" && value.threadTitle.trim() !== ""
      ? value.threadTitle.trim()
      : undefined;
  return {
    mode: normalizeMode(value.mode ?? defaults.defaultMode),
    dailyHour: normalizeInteger(value.dailyHour, 0, 23, defaults.defaultDailyHour),
    idleHours: normalizeInteger(
      value.idleHours,
      MIN_THREAD_AUTO_RESET_IDLE_HOURS,
      MAX_THREAD_AUTO_RESET_IDLE_HOURS,
      defaults.defaultIdleHours,
    ),
    ...(title === undefined ? {} : { threadTitle: title }),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
  };
};

export function parseThreadAutoResetConfig(raw: string | null): ThreadAutoResetConfig {
  const defaults: ThreadAutoResetConfig = {
    schemaVersion: 1,
    enabled: false,
    defaultMode: "daily",
    defaultDailyHour: DEFAULT_THREAD_AUTO_RESET_DAILY_HOUR,
    defaultIdleHours: DEFAULT_THREAD_AUTO_RESET_IDLE_HOURS,
    threads: {},
  };
  if (raw === null) return defaults;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaults;
  }
  if (!isRecord(parsed)) return defaults;
  const config: Pick<
    ThreadAutoResetConfig,
    "defaultMode" | "defaultDailyHour" | "defaultIdleHours"
  > = {
    defaultMode: normalizeMode(parsed.defaultMode),
    defaultDailyHour: normalizeInteger(
      parsed.defaultDailyHour,
      0,
      23,
      DEFAULT_THREAD_AUTO_RESET_DAILY_HOUR,
    ),
    defaultIdleHours: normalizeInteger(
      parsed.defaultIdleHours,
      MIN_THREAD_AUTO_RESET_IDLE_HOURS,
      MAX_THREAD_AUTO_RESET_IDLE_HOURS,
      DEFAULT_THREAD_AUTO_RESET_IDLE_HOURS,
    ),
  };
  const threads: Record<string, ThreadAutoResetRule> = {};
  if (isRecord(parsed.threads)) {
    for (const [threadKey, value] of Object.entries(parsed.threads)) {
      if (threadKey.trim() === "") continue;
      const rule = parseRule(value, config);
      if (rule !== null) threads[threadKey] = rule;
    }
  }
  return { schemaVersion: 1, enabled: parsed.enabled === true, ...config, threads };
}

const readRawConfig = (): string | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(THREAD_AUTO_RESET_STORAGE_KEY);
  } catch {
    return null;
  }
};

export function readThreadAutoResetConfig(): ThreadAutoResetConfig {
  return parseThreadAutoResetConfig(readRawConfig());
}

const notifyLocalStorageChange = (): void => {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent(LOCAL_STORAGE_CHANGE_EVENT, {
        detail: { key: THREAD_AUTO_RESET_STORAGE_KEY },
      }),
    );
  } catch {
    // A window without CustomEvent support keeps same-tab subscribers stale until the next write.
  }
};

const writeThreadAutoResetConfig = (config: ThreadAutoResetConfig): void => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THREAD_AUTO_RESET_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Quota or a blocked storage leaves the previous config in place; the notification still runs.
  }
  notifyLocalStorageChange();
};

export function updateThreadAutoResetConfig(
  updater: (config: ThreadAutoResetConfig) => ThreadAutoResetConfig,
): void {
  const next = updater(readThreadAutoResetConfig());
  writeThreadAutoResetConfig(parseThreadAutoResetConfig(JSON.stringify(next)));
}

export function setThreadAutoResetRule(threadKey: string, rule: ThreadAutoResetRule | null): void {
  updateThreadAutoResetConfig((config) => {
    const threads = { ...config.threads };
    if (rule === null) {
      delete threads[threadKey];
    } else {
      threads[threadKey] = rule;
    }
    return { ...config, threads };
  });
}

const subscribeConfig = (onChange: () => void) =>
  subscribeLocalStorageKey(THREAD_AUTO_RESET_STORAGE_KEY, onChange);

const getServerConfigSnapshot = (): string | null => null;

export function useThreadAutoResetConfig(): ThreadAutoResetConfig {
  const raw = useSyncExternalStore(subscribeConfig, readRawConfig, getServerConfigSnapshot);
  return parseThreadAutoResetConfig(raw);
}

const dismissedPeriodByThread = new Map<string, string>();
const dismissedPeriodListeners = new Set<() => void>();

const emitDismissedPeriodChange = (): void => {
  for (const listener of dismissedPeriodListeners) listener();
};

export function getDismissedAutoResetPeriod(threadKey: string): string | null {
  return dismissedPeriodByThread.get(threadKey) ?? null;
}

export function dismissAutoResetPeriod(threadKey: string, periodKey: string): void {
  if (dismissedPeriodByThread.get(threadKey) === periodKey) return;
  dismissedPeriodByThread.set(threadKey, periodKey);
  emitDismissedPeriodChange();
}

export function clearDismissedAutoResetPeriod(threadKey: string): void {
  if (!dismissedPeriodByThread.delete(threadKey)) return;
  emitDismissedPeriodChange();
}

const subscribeDismissedPeriods = (onChange: () => void) => {
  dismissedPeriodListeners.add(onChange);
  return () => {
    dismissedPeriodListeners.delete(onChange);
  };
};

export function useDismissedAutoResetPeriod(threadKey: string): string | null {
  return useSyncExternalStore(
    subscribeDismissedPeriods,
    () => getDismissedAutoResetPeriod(threadKey),
    () => null,
  );
}

export interface OwnedAutoResetArm {
  readonly threadKey: string;
  readonly periodKey: string;
  readonly runId: string | null;
  readonly arm: number;
}

// Keyed by thread so switching threads cannot lose the arm this extension created or disarm another thread's.
const ownedAutoResetArmByThread = new Map<string, OwnedAutoResetArm>();

export function getOwnedAutoResetArm(threadKey: string): OwnedAutoResetArm | undefined {
  return ownedAutoResetArmByThread.get(threadKey);
}

export function setOwnedAutoResetArm(threadKey: string, owned: OwnedAutoResetArm): void {
  ownedAutoResetArmByThread.set(threadKey, owned);
}

export function deleteOwnedAutoResetArm(threadKey: string): void {
  ownedAutoResetArmByThread.delete(threadKey);
}

export function takeAllOwnedAutoResetArms(): OwnedAutoResetArm[] {
  const owned = [...ownedAutoResetArmByThread.values()];
  ownedAutoResetArmByThread.clear();
  return owned;
}

const parseIsoMs = (value: string | null | undefined): number | null => {
  if (typeof value !== "string" || value === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export function latestThreadActivityMs(
  shell: Pick<EnvironmentThreadShell, "latestRun" | "latestUserMessageAt"> | null,
): number | null {
  if (shell === null) return null;
  const run = shell.latestRun;
  return parseIsoMs(
    run?.completedAt ?? run?.startedAt ?? run?.requestedAt ?? shell.latestUserMessageAt,
  );
}

export interface DailyResetWindow {
  readonly boundaryMs: number;
  readonly nextBoundaryMs: number;
  readonly periodKey: string;
}

const padTwo = (value: number): string => String(value).padStart(2, "0");

export function resolveDailyResetWindow(nowMs: number, dailyHour: number): DailyResetWindow {
  const hour = normalizeInteger(dailyHour, 0, 23, DEFAULT_THREAD_AUTO_RESET_DAILY_HOUR);
  const now = new Date(nowMs);
  const todayBoundary = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0, 0);
  const boundary =
    todayBoundary.getTime() <= nowMs
      ? todayBoundary
      : new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, hour, 0, 0, 0);
  const nextBoundary = new Date(
    boundary.getFullYear(),
    boundary.getMonth(),
    boundary.getDate() + 1,
    hour,
    0,
    0,
    0,
  );
  const periodKey = `daily:${boundary.getFullYear()}-${padTwo(boundary.getMonth() + 1)}-${padTwo(
    boundary.getDate(),
  )}@${padTwo(boundary.getHours())}`;
  return { boundaryMs: boundary.getTime(), nextBoundaryMs: nextBoundary.getTime(), periodKey };
}

export type ThreadAutoResetStatus =
  | "disabled"
  | "unsupported"
  | "no-activity"
  | "running"
  | "fresh"
  | "due"
  | "dismissed";

export interface ThreadAutoResetEvaluation {
  readonly status: ThreadAutoResetStatus;
  readonly rule?: ThreadAutoResetRule;
  readonly periodKey?: string;
  readonly nextResetAtMs?: number;
}

export interface EvaluateThreadAutoResetInput {
  readonly config: ThreadAutoResetConfig;
  readonly threadKey: string;
  readonly lastActivityMs: number | null;
  readonly latestRunId: string | null;
  readonly isRunning: boolean;
  readonly freshContextSupported: boolean;
  readonly dismissedPeriodKey: string | null;
  readonly nowMs: number;
}

const dueOrDismissed = (
  rule: ThreadAutoResetRule,
  periodKey: string,
  dismissedPeriodKey: string | null,
  nextResetAtMs: number | undefined,
): ThreadAutoResetEvaluation => {
  const status = dismissedPeriodKey === periodKey ? "dismissed" : "due";
  return {
    status,
    rule,
    periodKey,
    ...(nextResetAtMs === undefined ? {} : { nextResetAtMs }),
  };
};

export function evaluateThreadAutoReset(
  input: EvaluateThreadAutoResetInput,
): ThreadAutoResetEvaluation {
  const rule = input.config.threads[input.threadKey];
  if (!input.config.enabled || rule === undefined) return { status: "disabled" };
  if (!input.freshContextSupported) return { status: "unsupported", rule };
  if (input.lastActivityMs === null) return { status: "no-activity", rule };
  if (input.isRunning) return { status: "running", rule };

  if (rule.mode === "daily") {
    const window = resolveDailyResetWindow(input.nowMs, rule.dailyHour);
    if (input.lastActivityMs < window.boundaryMs) {
      return dueOrDismissed(
        rule,
        window.periodKey,
        input.dismissedPeriodKey,
        window.nextBoundaryMs,
      );
    }
    return { status: "fresh", rule, nextResetAtMs: window.nextBoundaryMs };
  }

  const thresholdMs = input.lastActivityMs + rule.idleHours * 3_600_000;
  const periodKey = `idle:${input.latestRunId ?? String(input.lastActivityMs)}`;
  if (input.nowMs >= thresholdMs) {
    return dueOrDismissed(rule, periodKey, input.dismissedPeriodKey, undefined);
  }
  return { status: "fresh", rule, nextResetAtMs: thresholdMs };
}
