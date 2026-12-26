import { useAtomValue } from "@effect/atom-react";
import { TimerResetIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useGT } from "gt-react";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";

import { ComposerControl } from "../components/chat/ComposerControl";
import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Switch } from "../components/ui/switch";
import {
  armFreshSession,
  disarmFreshSession,
  readFreshSessionArm,
  useFreshSessionArmed,
} from "../components/chat/freshSessionArms";
import { useQuietThreadShell } from "../state/entities";
import { serverEnvironment } from "../state/server";
import {
  clearDismissedAutoResetPeriod,
  deleteOwnedAutoResetArm,
  dismissAutoResetPeriod,
  evaluateThreadAutoReset,
  getOwnedAutoResetArm,
  latestThreadActivityMs,
  readThreadAutoResetConfig,
  setOwnedAutoResetArm,
  setThreadAutoResetRule,
  takeAllOwnedAutoResetArms,
  useDismissedAutoResetPeriod,
  useThreadAutoResetConfig,
  type ThreadAutoResetRule,
} from "./threadAutoReset";

const DAILY_HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const IDLE_HOURS = [2, 4, 6, 8, 12, 24, 48, 72] as const;

const padTwo = (value: number): string => String(value).padStart(2, "0");
const formatHour = (hour: number): string => `${padTwo(hour)}:00`;

export function ThreadAutoResetControl({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const config = useThreadAutoResetConfig();
  const threadKey = scopedThreadKey(threadRef);
  const threadShell = useQuietThreadShell(threadRef);
  const freshSessionArmed = useFreshSessionArmed(threadKey);
  const freshContextSupported = useAtomValue(
    serverEnvironment.configValueAtom(threadRef.environmentId),
    (serverConfig) =>
      serverConfig === null ? null : serverConfig.environment.capabilities.freshContext === true,
  );
  const dismissedPeriodKey = useDismissedAutoResetPeriod(threadKey);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [open, setOpen] = useState(false);

  const rule = config.threads[threadKey];
  const ruleEnabled = rule !== undefined;
  const threadTitle = threadShell?.title ?? "";
  const storedTitle = rule?.threadTitle ?? "";
  const latestRunId = threadShell?.latestRun?.runId ?? null;
  const isRunning = threadRuntimeIsActive(threadShell?.runtime);
  const lastActivityMs = latestThreadActivityMs(threadShell);
  const evaluation = evaluateThreadAutoReset({
    config,
    threadKey,
    lastActivityMs,
    latestRunId,
    isRunning,
    freshContextSupported: freshContextSupported !== false,
    dismissedPeriodKey,
    nowMs,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the native fresh-session arm in step with the stored rule and the user's cancel
  useEffect(() => {
    if (!config.enabled) {
      for (const owned of takeAllOwnedAutoResetArms()) {
        disarmFreshSession(owned.threadKey, owned.arm);
      }
      return;
    }
    const owned = getOwnedAutoResetArm(threadKey);
    if (!ruleEnabled) {
      if (owned !== undefined) {
        disarmFreshSession(threadKey, owned.arm);
        deleteOwnedAutoResetArm(threadKey);
      }
      return;
    }
    if (evaluation.status !== "due" || evaluation.periodKey === undefined) {
      if (owned !== undefined && !freshSessionArmed) {
        deleteOwnedAutoResetArm(threadKey);
      }
      return;
    }
    if (freshSessionArmed) return;
    if (owned !== undefined && owned.runId === latestRunId) {
      dismissAutoResetPeriod(threadKey, evaluation.periodKey);
      deleteOwnedAutoResetArm(threadKey);
      return;
    }
    if (freshContextSupported !== true) return;
    armFreshSession(threadKey);
    const arm = readFreshSessionArm(threadKey);
    if (arm === undefined) {
      deleteOwnedAutoResetArm(threadKey);
    } else {
      setOwnedAutoResetArm(threadKey, {
        threadKey,
        periodKey: evaluation.periodKey,
        runId: latestRunId,
        arm,
      });
    }
  }, [
    config.enabled,
    ruleEnabled,
    evaluation.status,
    evaluation.periodKey,
    freshSessionArmed,
    freshContextSupported,
    latestRunId,
    threadKey,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the wall clock and the next reset boundary only move outside React
  useEffect(() => {
    if (!config.enabled) return;
    const nextResetAtMs = evaluation.status === "fresh" ? evaluation.nextResetAtMs : undefined;
    const timer =
      nextResetAtMs === undefined
        ? null
        : window.setTimeout(
            () => setNowMs(Date.now()),
            Math.min(Math.max(1000, nextResetAtMs - nowMs + 1000), 86_400_000),
          );
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") setNowMs(Date.now());
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [config.enabled, evaluation.status, evaluation.nextResetAtMs, nowMs]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the settings list shows the thread's live title, which only the shell knows
  useEffect(() => {
    if (!config.enabled || !ruleEnabled) return;
    const title = threadTitle.trim();
    if (title === "" || storedTitle === title) return;
    const current = readThreadAutoResetConfig().threads[threadKey];
    if (current === undefined || current.threadTitle === title) return;
    setThreadAutoResetRule(threadKey, {
      ...current,
      threadTitle: title,
      updatedAt: new Date().toISOString(),
    });
  }, [config.enabled, ruleEnabled, threadTitle, storedTitle, threadKey]);

  if (!config.enabled) return null;

  const enableRule = () => {
    const title = threadShell?.title?.trim();
    clearDismissedAutoResetPeriod(threadKey);
    setThreadAutoResetRule(threadKey, {
      mode: config.defaultMode,
      dailyHour: config.defaultDailyHour,
      idleHours: config.defaultIdleHours,
      ...(title === undefined || title === "" ? {} : { threadTitle: title }),
      updatedAt: new Date().toISOString(),
    });
  };

  const disableRule = () => {
    setThreadAutoResetRule(threadKey, null);
  };

  const updateRule = (
    patch: Partial<Pick<ThreadAutoResetRule, "mode" | "dailyHour" | "idleHours">>,
  ) => {
    if (rule === undefined) return;
    const title = threadShell?.title?.trim();
    clearDismissedAutoResetPeriod(threadKey);
    setThreadAutoResetRule(threadKey, {
      ...rule,
      ...patch,
      ...(title === undefined || title === "" ? {} : { threadTitle: title }),
      updatedAt: new Date().toISOString(),
    });
  };

  const restorePeriod = () => {
    clearDismissedAutoResetPeriod(threadKey);
    setNowMs(Date.now());
  };

  const ruleSummary =
    rule === undefined
      ? null
      : rule.mode === "daily"
        ? gt`Daily at ${{ time: formatHour(rule.dailyHour) }}`
        : gt`After ${{ hours: String(rule.idleHours) }} idle hours`;

  const armed = ruleEnabled && evaluation.status === "due" && freshSessionArmed;
  const tooltip =
    rule === undefined
      ? gt`Auto-reset context: off`
      : armed
        ? gt`The next message starts a fresh context`
        : evaluation.status === "dismissed"
          ? gt`Auto-reset context: skipped for this period`
          : evaluation.status === "unsupported"
            ? gt`Auto-reset context: unsupported by this server`
            : ruleSummary === null
              ? gt`Auto-reset context`
              : gt`Auto-reset context: ${{ rule: ruleSummary }}`;

  const statusText = (() => {
    switch (evaluation.status) {
      case "fresh": {
        if (evaluation.nextResetAtMs === undefined) return null;
        if (rule !== undefined && rule.mode === "idle") {
          const remainingHours = Math.max(
            1,
            Math.ceil((evaluation.nextResetAtMs - nowMs) / 3_600_000),
          );
          return gt`Idle reset in about ${{ hours: String(remainingHours) }} hours`;
        }
        const next = new Date(evaluation.nextResetAtMs);
        const now = new Date(nowMs);
        const isToday =
          next.getFullYear() === now.getFullYear() &&
          next.getMonth() === now.getMonth() &&
          next.getDate() === now.getDate();
        const time = `${padTwo(next.getHours())}:${padTwo(next.getMinutes())}`;
        return isToday
          ? gt`Next reset: today at ${{ time }}`
          : gt`Next reset: tomorrow at ${{ time }}`;
      }
      case "due":
        return freshSessionArmed
          ? gt`Ready: the next message starts a fresh context`
          : gt`Due now, arming the next message`;
      case "dismissed":
        return gt`Skipped for this period`;
      case "no-activity":
        return gt`On: the rule applies after the first message`;
      case "running":
        return gt`On: waits for the current run to finish`;
      case "unsupported":
        return gt`This server cannot start a fresh context`;
      default:
        return null;
    }
  })();

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              rule === undefined ? (
                <Button aria-label={tooltip} size="icon-xs" type="button" variant="ghost">
                  <TimerResetIcon className="size-3.5 text-muted-foreground/70" />
                </Button>
              ) : (
                <ComposerControl
                  aria-label={tooltip}
                  className="gap-1 px-1.5 data-popup-open:bg-accent"
                  size="xs"
                >
                  <span className="relative grid place-items-center">
                    <TimerResetIcon className="size-3.5 text-primary" />
                    {armed ? (
                      <span
                        aria-hidden="true"
                        className="absolute -end-0.5 -top-0.5 size-2 rounded-full bg-primary ring-2 ring-background"
                      />
                    ) : null}
                  </span>
                  <span className="text-2xs font-medium tabular-nums text-primary">
                    {rule.mode === "daily" ? formatHour(rule.dailyHour) : `${rule.idleHours}h`}
                  </span>
                </ComposerControl>
              )
            }
          />
        }
        label={tooltip}
      />
      <PopoverPopup align="end" className="w-72" padding="none" side="top" sideOffset={8}>
        <div className="flex flex-col gap-2.5 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">{gt`Auto-reset context`}</span>
            <Switch
              aria-label={gt`Auto-reset this thread's context`}
              checked={ruleEnabled}
              onCheckedChange={(checked) => {
                if (checked === true) enableRule();
                else disableRule();
              }}
            />
          </div>
          {rule === undefined ? null : (
            <>
              <div className="grid grid-cols-2 gap-1">
                <Button
                  size="xs"
                  type="button"
                  variant={rule.mode === "daily" ? "secondary" : "ghost"}
                  onClick={() => updateRule({ mode: "daily" })}
                >
                  {gt`Daily`}
                </Button>
                <Button
                  size="xs"
                  type="button"
                  variant={rule.mode === "idle" ? "secondary" : "ghost"}
                  onClick={() => updateRule({ mode: "idle" })}
                >
                  {gt`After idle`}
                </Button>
              </div>
              {rule.mode === "daily" ? (
                <div className="space-y-1.5">
                  <span className="text-xs text-muted-foreground">{gt`Reset time`}</span>
                  <Select
                    value={String(rule.dailyHour)}
                    onValueChange={(value) => {
                      if (value !== null) updateRule({ dailyHour: Number(value) });
                    }}
                  >
                    <SelectTrigger aria-label={gt`Daily reset time`} className="w-full" size="sm">
                      <SelectValue>{() => formatHour(rule.dailyHour)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup
                      alignItemWithTrigger={false}
                      className="max-h-[min(12rem,var(--available-height))]"
                    >
                      {DAILY_HOURS.map((hour) => (
                        <SelectItem key={hour} value={String(hour)}>
                          {formatHour(hour)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    {gt`04:00 avoids clearing a conversation that is still going at midnight.`}
                  </p>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <span className="text-xs text-muted-foreground">{gt`Idle timeout`}</span>
                  <Select
                    value={String(rule.idleHours)}
                    onValueChange={(value) => {
                      if (value !== null) updateRule({ idleHours: Number(value) });
                    }}
                  >
                    <SelectTrigger aria-label={gt`Idle timeout`} className="w-full" size="sm">
                      <SelectValue>
                        {() => gt`${{ hours: String(rule.idleHours) }} hours`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup
                      alignItemWithTrigger={false}
                      className="max-h-[min(12rem,var(--available-height))]"
                    >
                      {IDLE_HOURS.map((hours) => (
                        <SelectItem key={hours} value={String(hours)}>
                          {gt`${{ hours: String(hours) }} hours`}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    {gt`Counts from the last message or finished run in this thread.`}
                  </p>
                </div>
              )}
            </>
          )}
          {statusText !== null || evaluation.status === "dismissed" ? (
            <div className="flex items-center gap-2 border-border/60 border-t pt-2 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1">{statusText}</span>
              {evaluation.status === "dismissed" ? (
                <Button size="xs" type="button" variant="ghost" onClick={restorePeriod}>
                  {gt`Restore this reset`}
                </Button>
              ) : null}
            </div>
          ) : null}
          {rule === undefined ? (
            <p className="text-xs text-muted-foreground">
              {gt`On, this thread starts a fresh context when the rule says it is time.`}
            </p>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
