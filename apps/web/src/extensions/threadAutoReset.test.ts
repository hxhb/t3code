import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import {
  THREAD_AUTO_RESET_STORAGE_KEY,
  clearDismissedAutoResetPeriod,
  deleteOwnedAutoResetArm,
  dismissAutoResetPeriod,
  evaluateThreadAutoReset,
  getDismissedAutoResetPeriod,
  getOwnedAutoResetArm,
  latestThreadActivityMs,
  parseThreadAutoResetConfig,
  readThreadAutoResetConfig,
  resolveDailyResetWindow,
  setOwnedAutoResetArm,
  setThreadAutoResetRule,
  takeAllOwnedAutoResetArms,
  updateThreadAutoResetConfig,
  type OwnedAutoResetArm,
  type ThreadAutoResetConfig,
  type ThreadAutoResetRule,
} from "./threadAutoReset";

const THREAD_KEY = "environment-1:thread-1";
const UPDATED_AT = "2026-05-10T00:00:00.000Z";

const localTime = (
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute = 0,
  second = 0,
  millisecond = 0,
): number => new Date(year, monthIndex, day, hour, minute, second, millisecond).getTime();

type ActivityShell = Pick<EnvironmentThreadShell, "latestRun" | "latestUserMessageAt">;

const activityShell = (latestRun: unknown, latestUserMessageAt: string | null): ActivityShell => ({
  latestRun: latestRun as ActivityShell["latestRun"],
  latestUserMessageAt,
});

const rule = (overrides: Partial<ThreadAutoResetRule> = {}): ThreadAutoResetRule => ({
  mode: "daily",
  dailyHour: 4,
  idleHours: 12,
  updatedAt: UPDATED_AT,
  ...overrides,
});

const configWith = (
  overrides: Partial<ThreadAutoResetConfig> = {},
  ruleOverrides: Partial<ThreadAutoResetRule> = {},
): ThreadAutoResetConfig => ({
  schemaVersion: 1,
  enabled: true,
  defaultMode: "daily",
  defaultDailyHour: 4,
  defaultIdleHours: 12,
  threads: { [THREAD_KEY]: rule(ruleOverrides) },
  ...overrides,
});

const evaluate = (input: Partial<Parameters<typeof evaluateThreadAutoReset>[0]> = {}) =>
  evaluateThreadAutoReset({
    config: configWith(),
    threadKey: THREAD_KEY,
    lastActivityMs: null,
    latestRunId: null,
    isRunning: false,
    freshContextSupported: true,
    dismissedPeriodKey: null,
    nowMs: localTime(2026, 4, 10, 10),
    ...input,
  });

describe("latestThreadActivityMs", () => {
  it("returns null for a missing shell or one without activity", () => {
    expect(latestThreadActivityMs(null)).toBeNull();
    expect(latestThreadActivityMs({ latestRun: null, latestUserMessageAt: null })).toBeNull();
  });

  it("prefers the run's completion, then its start, request, and the user message", () => {
    expect(
      latestThreadActivityMs(
        activityShell(
          {
            completedAt: "2026-05-10T04:00:00.000Z",
            startedAt: "2026-05-10T03:00:00.000Z",
            requestedAt: "2026-05-10T02:00:00.000Z",
          },
          "2026-05-10T01:00:00.000Z",
        ),
      ),
    ).toBe(Date.parse("2026-05-10T04:00:00.000Z"));
    expect(
      latestThreadActivityMs(
        activityShell(
          { completedAt: null, startedAt: "2026-05-10T03:00:00.000Z", requestedAt: null },
          null,
        ),
      ),
    ).toBe(Date.parse("2026-05-10T03:00:00.000Z"));
    expect(
      latestThreadActivityMs(
        activityShell(
          { completedAt: null, startedAt: null, requestedAt: "2026-05-10T02:00:00.000Z" },
          null,
        ),
      ),
    ).toBe(Date.parse("2026-05-10T02:00:00.000Z"));
    expect(latestThreadActivityMs(activityShell(null, "2026-05-10T01:00:00.000Z"))).toBe(
      Date.parse("2026-05-10T01:00:00.000Z"),
    );
  });

  it("returns null when the timestamp cannot be parsed", () => {
    expect(
      latestThreadActivityMs({ latestRun: null, latestUserMessageAt: "not-a-date" }),
    ).toBeNull();
  });
});

describe("resolveDailyResetWindow", () => {
  it("uses yesterday's boundary before the hour and today's after it", () => {
    const before = resolveDailyResetWindow(localTime(2026, 4, 10, 2, 30), 4);
    expect(before.boundaryMs).toBe(localTime(2026, 4, 9, 4));
    expect(before.nextBoundaryMs).toBe(localTime(2026, 4, 10, 4));
    expect(before.periodKey).toBe("daily:2026-05-09@04");

    const at = resolveDailyResetWindow(localTime(2026, 4, 10, 4), 4);
    expect(at.boundaryMs).toBe(localTime(2026, 4, 10, 4));
    expect(at.nextBoundaryMs).toBe(localTime(2026, 4, 11, 4));
    expect(at.periodKey).toBe("daily:2026-05-10@04");

    const after = resolveDailyResetWindow(localTime(2026, 4, 10, 4, 0, 0, 1), 4);
    expect(after.boundaryMs).toBe(localTime(2026, 4, 10, 4));
    expect(after.nextBoundaryMs).toBe(localTime(2026, 4, 11, 4));
  });

  it("keeps the period key on one local date through the night", () => {
    const early = resolveDailyResetWindow(localTime(2026, 4, 10, 0, 5), 4);
    const late = resolveDailyResetWindow(localTime(2026, 4, 10, 3, 59), 4);
    expect(early.periodKey).toBe("daily:2026-05-09@04");
    expect(late.periodKey).toBe(early.periodKey);
    expect(late.nextBoundaryMs).toBe(localTime(2026, 4, 10, 4));
  });

  it("normalizes an out-of-range hour", () => {
    const window = resolveDailyResetWindow(localTime(2026, 4, 10, 2), 99);
    expect(new Date(window.boundaryMs).getHours()).toBe(4);
    expect(window.periodKey).toBe("daily:2026-05-09@04");
  });
});

describe("evaluateThreadAutoReset daily mode", () => {
  const nowMs = localTime(2026, 4, 10, 10);

  it("is due when the last activity predates the latest boundary", () => {
    const evaluation = evaluate({
      lastActivityMs: localTime(2026, 4, 9, 23),
      nowMs,
    });
    expect(evaluation).toEqual({
      status: "due",
      rule: rule(),
      periodKey: "daily:2026-05-10@04",
      nextResetAtMs: localTime(2026, 4, 11, 4),
    });
  });

  it("stays fresh at or after the boundary", () => {
    expect(evaluate({ lastActivityMs: localTime(2026, 4, 10, 4), nowMs }).status).toBe("fresh");
    const after = evaluate({ lastActivityMs: localTime(2026, 4, 10, 9), nowMs });
    expect(after).toEqual({
      status: "fresh",
      rule: rule(),
      nextResetAtMs: localTime(2026, 4, 11, 4),
    });
  });

  it("does not reset a conversation that started after midnight but before the hour", () => {
    const evaluation = evaluate({
      lastActivityMs: localTime(2026, 4, 10, 1),
      nowMs: localTime(2026, 4, 10, 2),
    });
    expect(evaluation.status).toBe("fresh");
    expect(evaluation.periodKey).toBeUndefined();
  });

  it("is due once the clock passes a boundary after a late-night conversation", () => {
    const activity = localTime(2026, 4, 9, 23);
    expect(
      evaluate({ lastActivityMs: activity, nowMs: localTime(2026, 4, 10, 3, 59) }).status,
    ).toBe("fresh");
    expect(evaluate({ lastActivityMs: activity, nowMs: localTime(2026, 4, 10, 4) }).status).toBe(
      "due",
    );
  });

  it("reports a dismissed period instead of due", () => {
    const evaluation = evaluate({
      lastActivityMs: localTime(2026, 4, 9, 23),
      nowMs,
      dismissedPeriodKey: "daily:2026-05-10@04",
    });
    expect(evaluation).toEqual({
      status: "dismissed",
      rule: rule(),
      periodKey: "daily:2026-05-10@04",
      nextResetAtMs: localTime(2026, 4, 11, 4),
    });
  });
});

describe("evaluateThreadAutoReset idle mode", () => {
  const lastActivityMs = localTime(2026, 4, 10, 0);

  it("stays fresh with the exact threshold before the timeout", () => {
    const nowMs = lastActivityMs + 11 * 3_600_000;
    const evaluation = evaluate({
      config: configWith({}, { mode: "idle", idleHours: 12 }),
      lastActivityMs,
      latestRunId: "run-1",
      nowMs,
    });
    expect(evaluation).toEqual({
      status: "fresh",
      rule: rule({ mode: "idle", idleHours: 12 }),
      nextResetAtMs: lastActivityMs + 12 * 3_600_000,
    });
  });

  it("is due at the threshold and keys the period by the run", () => {
    const evaluation = evaluate({
      config: configWith({}, { mode: "idle", idleHours: 12 }),
      lastActivityMs,
      latestRunId: "run-1",
      nowMs: lastActivityMs + 12 * 3_600_000,
    });
    expect(evaluation).toEqual({
      status: "due",
      rule: rule({ mode: "idle", idleHours: 12 }),
      periodKey: "idle:run-1",
    });
  });

  it("falls back to the activity timestamp without a run id", () => {
    const evaluation = evaluate({
      config: configWith({}, { mode: "idle" }),
      lastActivityMs,
      nowMs: lastActivityMs + 12 * 3_600_000,
    });
    expect(evaluation.periodKey).toBe(`idle:${String(lastActivityMs)}`);
  });

  it("reports a dismissed idle period", () => {
    const evaluation = evaluate({
      config: configWith({}, { mode: "idle" }),
      lastActivityMs,
      latestRunId: "run-1",
      nowMs: lastActivityMs + 13 * 3_600_000,
      dismissedPeriodKey: "idle:run-1",
    });
    expect(evaluation).toMatchObject({ status: "dismissed", periodKey: "idle:run-1" });
  });
});

describe("evaluateThreadAutoReset boundaries", () => {
  it("is disabled when the global switch is off or the thread has no rule", () => {
    expect(
      evaluate({ config: configWith({ enabled: false }), lastActivityMs: 0, nowMs: 10 }).status,
    ).toBe("disabled");
    expect(evaluate({ config: configWith({ threads: {} }) }).status).toBe("disabled");
  });

  it("checks support before activity and activity before running", () => {
    expect(evaluate({ freshContextSupported: false }).status).toBe("unsupported");
    expect(evaluate({ freshContextSupported: false, lastActivityMs: 0 }).rule).toBeDefined();
    expect(evaluate({ lastActivityMs: null }).status).toBe("no-activity");
    expect(evaluate({ lastActivityMs: localTime(2026, 4, 9, 23), isRunning: true }).status).toBe(
      "running",
    );
  });

  it("does not report a running thread as due", () => {
    const evaluation = evaluate({
      lastActivityMs: localTime(2026, 4, 9, 23),
      isRunning: true,
    });
    expect(evaluation).toEqual({ status: "running", rule: rule() });
  });
});

describe("parseThreadAutoResetConfig", () => {
  it("returns defaults for missing or invalid input", () => {
    const defaults = {
      schemaVersion: 1,
      enabled: false,
      defaultMode: "daily",
      defaultDailyHour: 4,
      defaultIdleHours: 12,
      threads: {},
    };
    expect(parseThreadAutoResetConfig(null)).toEqual(defaults);
    expect(parseThreadAutoResetConfig("not json")).toEqual(defaults);
    expect(parseThreadAutoResetConfig("[]")).toEqual(defaults);
  });

  it("normalizes out-of-range hours and modes without throwing", () => {
    const parsed = parseThreadAutoResetConfig(
      JSON.stringify({
        enabled: true,
        defaultMode: "weekly",
        defaultDailyHour: 99,
        defaultIdleHours: 0,
      }),
    );
    expect(parsed.enabled).toBe(true);
    expect(parsed.defaultMode).toBe("daily");
    expect(parsed.defaultDailyHour).toBe(4);
    expect(parsed.defaultIdleHours).toBe(12);
  });

  it("keeps valid thread rules and normalizes each field", () => {
    const parsed = parseThreadAutoResetConfig(
      JSON.stringify({
        defaultDailyHour: 6,
        defaultIdleHours: 24,
        threads: {
          [THREAD_KEY]: {
            mode: "weekly",
            dailyHour: 30,
            idleHours: 500,
            threadTitle: "  Release prep  ",
            updatedAt: UPDATED_AT,
          },
          "": { mode: "idle" },
          broken: "nope",
        },
      }),
    );
    expect(Object.keys(parsed.threads)).toEqual([THREAD_KEY]);
    expect(parsed.threads[THREAD_KEY]).toEqual({
      mode: "daily",
      dailyHour: 6,
      idleHours: 24,
      threadTitle: "Release prep",
      updatedAt: UPDATED_AT,
    });
  });
});

const createLocalStorageStub = (): Storage => {
  const store = new Map<string, string>();
  return {
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => void store.delete(key),
    setItem: (key, value) => void store.set(key, value),
  };
};

const installWindow = (storage: Storage): EventTarget & { localStorage: Storage } => {
  const target = Object.assign(new EventTarget(), { localStorage: storage });
  vi.stubGlobal("window", target);
  return target;
};

describe("thread auto-reset storage", () => {
  let storage: Storage;

  beforeEach(() => {
    storage = createLocalStorageStub();
    installWindow(storage);
    clearDismissedAutoResetPeriod(THREAD_KEY);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearDismissedAutoResetPeriod(THREAD_KEY);
  });

  it("reads defaults when storage is empty", () => {
    expect(readThreadAutoResetConfig()).toEqual({
      schemaVersion: 1,
      enabled: false,
      defaultMode: "daily",
      defaultDailyHour: 4,
      defaultIdleHours: 12,
      threads: {},
    });
  });

  it("persists updates and notifies same-tab subscribers", () => {
    const target = installWindow(storage);
    const keys: string[] = [];
    target.addEventListener("t3code:local_storage_change", (event) => {
      keys.push((event as CustomEvent<{ key: string }>).detail.key);
    });

    updateThreadAutoResetConfig((config) => ({ ...config, enabled: true }));

    expect(keys).toEqual([THREAD_AUTO_RESET_STORAGE_KEY]);
    expect(readThreadAutoResetConfig().enabled).toBe(true);
    expect(JSON.parse(storage.getItem(THREAD_AUTO_RESET_STORAGE_KEY) ?? "{}")).toMatchObject({
      schemaVersion: 1,
      enabled: true,
    });
  });

  it("adds and removes a thread rule", () => {
    setThreadAutoResetRule(THREAD_KEY, rule({ idleHours: 8 }));
    expect(readThreadAutoResetConfig().threads[THREAD_KEY]).toEqual(rule({ idleHours: 8 }));

    setThreadAutoResetRule(THREAD_KEY, null);
    expect(readThreadAutoResetConfig().threads[THREAD_KEY]).toBeUndefined();
  });

  it("reads a config another tab wrote", () => {
    storage.setItem(
      THREAD_AUTO_RESET_STORAGE_KEY,
      JSON.stringify({ enabled: true, threads: { [THREAD_KEY]: rule() } }),
    );
    const config = readThreadAutoResetConfig();
    expect(config.enabled).toBe(true);
    expect(config.threads[THREAD_KEY]).toEqual(rule());
  });

  it("keeps the dismissed period per thread in memory", () => {
    expect(getDismissedAutoResetPeriod(THREAD_KEY)).toBeNull();
    dismissAutoResetPeriod(THREAD_KEY, "daily:2026-05-10@04");
    expect(getDismissedAutoResetPeriod(THREAD_KEY)).toBe("daily:2026-05-10@04");
    clearDismissedAutoResetPeriod(THREAD_KEY);
    expect(getDismissedAutoResetPeriod(THREAD_KEY)).toBeNull();
  });
});

const ownedArm = (
  threadKey: string,
  overrides: Partial<OwnedAutoResetArm> = {},
): OwnedAutoResetArm => ({
  threadKey,
  periodKey: "daily:2026-05-10@04",
  runId: "run-1",
  arm: 1_000,
  ...overrides,
});

describe("owned auto-reset arms", () => {
  afterEach(() => {
    takeAllOwnedAutoResetArms();
  });

  it("keeps one owned arm per thread across switches", () => {
    setOwnedAutoResetArm("thread-a", ownedArm("thread-a", { arm: 1_001 }));
    setOwnedAutoResetArm("thread-b", ownedArm("thread-b", { arm: 1_002 }));

    expect(getOwnedAutoResetArm("thread-a")).toEqual(ownedArm("thread-a", { arm: 1_001 }));
    expect(getOwnedAutoResetArm("thread-b")).toEqual(ownedArm("thread-b", { arm: 1_002 }));

    deleteOwnedAutoResetArm("thread-a");
    expect(getOwnedAutoResetArm("thread-a")).toBeUndefined();
    expect(getOwnedAutoResetArm("thread-b")?.arm).toBe(1_002);
  });

  it("takes every owned arm and clears the tracking map", () => {
    setOwnedAutoResetArm("thread-a", ownedArm("thread-a", { arm: 1_001 }));
    setOwnedAutoResetArm("thread-b", ownedArm("thread-b", { arm: 1_002 }));

    expect(takeAllOwnedAutoResetArms()).toEqual([
      ownedArm("thread-a", { arm: 1_001 }),
      ownedArm("thread-b", { arm: 1_002 }),
    ]);
    expect(getOwnedAutoResetArm("thread-a")).toBeUndefined();
    expect(getOwnedAutoResetArm("thread-b")).toBeUndefined();
    expect(takeAllOwnedAutoResetArms()).toEqual([]);
  });
});
