import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReviewDiffChangeType, ReviewDiffFileStat } from "@t3tools/contracts/review";
import {
  cloneFileDiffMetadata,
  type FileDiffContentsLoader,
  type FileDiffMetadata,
  type FileDiffOptions,
} from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Columns2Icon,
  CopyIcon,
  GitBranchIcon,
  Rows3Icon,
  SearchIcon,
  SquareArrowRightIcon,
  SquareDotIcon,
  SquareMinusIcon,
  SquarePlusIcon,
  TextWrapIcon,
} from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { memo, useLayoutEffect, useRef, useState, type ReactNode, type UIEvent } from "react";

import { cn } from "~/lib/utils";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import {
  getRenderablePatch,
  useDiffThemeName,
  resolveFileDiffPath,
  type RenderablePatch,
} from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { createGitDiffFileContentsLoader } from "~/lib/diffFileContents";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { useDebouncedValue } from "~/state/queries";
import { reviewEnvironment } from "~/state/review";
import { vcsEnvironment } from "~/state/vcs";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxStatus,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import { DiffStatLabel } from "~/components/chat/DiffStatLabel";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Skeleton } from "~/components/ui/skeleton";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { DiffWorkerPoolProvider } from "~/components/DiffWorkerPoolProvider";
import { DIFF_VIEW_UNSAFE_CSS, StyledDiffCodeView } from "~/components/diffs/StyledDiffCodeView";
import {
  fetchGitHistory,
  gitHistoryBranchOptions,
  gitHistoryFilesInput,
  useGitHistoryPager,
  type GitHistoryCommit,
  type GitHistoryConnection,
  type GitHistoryErrorCode,
} from "./gitHistory";

/** A colon cannot appear in a Git ref, so no real branch can collide with the HEAD sentinel. */
const HEAD_BRANCH = "t3:history:head";
const SEARCH_DEBOUNCE_MS = 250;

function gitHistoryFileKey(file: ReviewDiffFileStat): string {
  return `${file.previousPath ?? ""}\0${file.path}`;
}

function gitHistoryFileDisplayPath(file: ReviewDiffFileStat): string {
  return file.previousPath ? `${file.previousPath} → ${file.path}` : file.path;
}

function resolveGitHistoryChangeType(file: ReviewDiffFileStat): ReviewDiffChangeType {
  return file.changeType ?? (file.previousPath ? "rename-changed" : "change");
}

function gitHistoryFileStatusMeta(gt: ReturnType<typeof useGT>, file: ReviewDiffFileStat) {
  const changeType = resolveGitHistoryChangeType(file);
  switch (changeType) {
    case "new":
      return {
        changeType,
        Icon: SquarePlusIcon,
        label: gt({ context: "git file status" })`Added`,
        toneClassName: "text-diff-addition-foreground",
      };
    case "deleted":
      return {
        changeType,
        Icon: SquareMinusIcon,
        label: gt`Deleted`,
        toneClassName: "text-diff-deletion-foreground",
      };
    case "rename-pure":
      return {
        changeType,
        Icon: SquareArrowRightIcon,
        label: gt`Renamed`,
        toneClassName: "text-[var(--diff-modified-icon,var(--info-foreground))]",
      };
    case "rename-changed":
      return {
        changeType,
        Icon: SquareArrowRightIcon,
        label: gt`Renamed and modified`,
        toneClassName: "text-warning-foreground",
      };
    case "change":
      return {
        changeType,
        Icon: SquareDotIcon,
        label: gt`Modified`,
        toneClassName: "text-[var(--diff-modified-icon,var(--info-foreground))]",
      };
  }
}

function GitHistoryFileStatus({ file }: { file: ReviewDiffFileStat }) {
  const gt = useGT();
  const status = gitHistoryFileStatusMeta(gt, file);
  const StatusIcon = status.Icon;
  return (
    <SharedTooltipTrigger
      render={
        <span
          className={cn(
            "inline-flex w-[1.25em] shrink-0 items-center justify-center text-xs leading-4",
            status.toneClassName,
          )}
          data-git-history-status={status.changeType}
        />
      }
      label={status.label}
    >
      <StatusIcon className="size-[1.1em] shrink-0" aria-hidden="true" />
      <span className="sr-only">{status.label}</span>
    </SharedTooltipTrigger>
  );
}

interface GitHistoryPanelProps {
  environmentId: EnvironmentId;
  connection: GitHistoryConnection;
  cwd: string;
  repositoryName?: string | undefined;
  currentBranch?: string | null | undefined;
}

export function GitHistoryPanel({
  environmentId,
  connection,
  cwd,
  repositoryName,
  currentBranch,
}: GitHistoryPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const settings = useClientSettings((value) => ({
    diffIgnoreWhitespace: value.diffIgnoreWhitespace,
  }));
  const scopeKey = JSON.stringify([environmentId, cwd]);
  const [branchState, setBranchState] = useState<{
    readonly scopeKey: string;
    readonly value: string | null;
    readonly label: string | null;
  }>({ scopeKey, value: null, label: null });
  const branch = branchState.scopeKey === scopeKey ? branchState : null;
  const effectiveRef = branch?.value ?? currentBranch ?? null;
  const previewKey = JSON.stringify([scopeKey, effectiveRef]);
  const [searchState, setSearchState] = useState<{
    readonly scopeKey: string;
    readonly value: string;
  }>({ scopeKey, value: "" });
  const search = searchState.scopeKey === scopeKey ? searchState.value : "";
  const [branchQueryState, setBranchQueryState] = useState<{
    readonly scopeKey: string;
    readonly value: string;
  }>({ scopeKey, value: "" });
  const branchQuery = branchQueryState.scopeKey === scopeKey ? branchQueryState.value : "";
  const [branchPickerState, setBranchPickerState] = useState<{
    readonly scopeKey: string;
    readonly open: boolean;
  }>({ scopeKey, open: false });
  const branchPickerOpen = branchPickerState.scopeKey === scopeKey && branchPickerState.open;
  const branchQueryTerm = branchQuery.trim();
  const debouncedBranchQueryValue = useDebouncedValue(branchQueryTerm, 200);
  const debouncedBranchQuery = branchQueryTerm === "" ? "" : debouncedBranchQueryValue;
  const searchTerm = search.trim();
  const debouncedSearchValue = useDebouncedValue(searchTerm, SEARCH_DEBOUNCE_MS);
  const debouncedSearch = searchTerm === "" ? "" : debouncedSearchValue;
  const [previewState, setPreviewState] = useState<{
    readonly key: string;
    readonly commit: GitHistoryCommit;
    readonly file: ReviewDiffFileStat;
  } | null>(null);
  if (branchState.scopeKey !== scopeKey) {
    setBranchState({ scopeKey, value: null, label: null });
  }
  if (searchState.scopeKey !== scopeKey) setSearchState({ scopeKey, value: "" });
  if (branchQueryState.scopeKey !== scopeKey) setBranchQueryState({ scopeKey, value: "" });
  if (branchPickerState.scopeKey !== scopeKey) setBranchPickerState({ scopeKey, open: false });
  if (previewState !== null && previewState.key !== previewKey) setPreviewState(null);
  const preview = previewState?.key === previewKey ? previewState : null;
  const listRef = useRef<HTMLDivElement>(null);
  const listScrollTopRef = useRef(0);
  const previewTriggerRef = useRef<HTMLElement | null>(null);
  const restorePreviewFocusRef = useRef(false);
  const scrollResetKey = JSON.stringify([environmentId, cwd, effectiveRef]);
  const lastScrollResetKeyRef = useRef(scrollResetKey);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- recovers the scroll offset after the preview hides and shows the list again
  useLayoutEffect(() => {
    const node = listRef.current;
    if (preview !== null || node === null) return;
    node.scrollTop = listScrollTopRef.current;
  }, [preview]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns focus to the file button that opened the preview
  useLayoutEffect(() => {
    if (preview !== null || !restorePreviewFocusRef.current) return;
    restorePreviewFocusRef.current = false;
    previewTriggerRef.current?.focus();
  }, [preview]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new checkout or ref must start at the top
  useLayoutEffect(() => {
    if (lastScrollResetKeyRef.current === scrollResetKey) return;
    lastScrollResetKeyRef.current = scrollResetKey;
    listScrollTopRef.current = 0;
    if (listRef.current !== null) listRef.current.scrollTop = 0;
  }, [scrollResetKey]);

  const captureListScroll = () => {
    if (listRef.current !== null) listScrollTopRef.current = listRef.current.scrollTop;
  };
  const resetListScroll = () => {
    listScrollTopRef.current = 0;
    if (listRef.current !== null) listRef.current.scrollTop = 0;
  };

  const pageKey = JSON.stringify([environmentId, cwd, effectiveRef, debouncedSearch]);
  const pager = useGitHistoryPager({
    key: pageKey,
    enabled: true,
    loadPage: ({ offset, headSha, signal }) =>
      fetchGitHistory({
        connection,
        cwd,
        ...(branch?.value ? { branch: branch.value } : {}),
        ...(debouncedSearch === "" ? {} : { search: debouncedSearch }),
        ...(offset === 0 ? {} : { offset }),
        ...(headSha === undefined ? {} : { headSha }),
        signal,
      }),
  });
  const { commits, hasMore, loaded, status, error, errorMode } = pager;

  const branchesQuery = useEnvironmentQuery(
    branchPickerOpen
      ? vcsEnvironment.listRefs({
          environmentId,
          input: {
            cwd,
            includeMatchingRemoteRefs: true,
            refKind: "all",
            ...(debouncedBranchQuery === "" ? {} : { query: debouncedBranchQuery }),
            limit: 200,
          },
        })
      : null,
    messages,
  );
  const branchOptions = gitHistoryBranchOptions(branchesQuery.data?.refs ?? []);
  const branchOptionByValue = new Map(branchOptions.map((option) => [option.value, option]));
  const branchTotal = branchesQuery.data?.totalCount ?? 0;

  const refresh = () => {
    resetListScroll();
    if (branchPickerOpen) branchesQuery.refresh();
    pager.refresh();
  };

  const selectBranch = (value: string) => {
    resetListScroll();
    setPreviewState(null);
    if (value === HEAD_BRANCH) {
      setBranchState({ scopeKey, value: null, label: null });
      return;
    }
    const option = branchOptionByValue.get(value);
    setBranchState({ scopeKey, value, label: option?.label ?? value });
  };

  const errorMessage = gitHistoryErrorMessage(gt, error);
  const showEmpty = loaded && commits.length === 0 && error === null;
  const branchLabel = branch?.label ?? currentBranch ?? gt`Current branch`;
  const openPreviewFile = useStableCallback(
    (commit: GitHistoryCommit, file: ReviewDiffFileStat, trigger: HTMLElement | null) => {
      captureListScroll();
      previewTriggerRef.current = trigger;
      setPreviewState({ key: previewKey, commit, file });
    },
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-git-history-panel>
      {preview === null ? (
        <div className="shrink-0 border-b border-border/60 px-2 py-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              {repositoryName ? (
                <span
                  className="min-w-0 max-w-44 truncate text-2xs text-muted-foreground/80"
                  dir="auto"
                >
                  {repositoryName}
                </span>
              ) : null}
              <Combobox
                items={[HEAD_BRANCH, ...branchOptions.map((option) => option.value)]}
                value={branch?.value ?? HEAD_BRANCH}
                onValueChange={(value) => {
                  if (typeof value === "string") selectBranch(value);
                }}
                onOpenChange={(open) => {
                  setBranchPickerState({ scopeKey, open });
                  if (!open) setBranchQueryState({ scopeKey, value: "" });
                }}
                autoHighlight
              >
                <ComboboxTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="sm"
                      className="min-w-0 max-w-52 shrink justify-start"
                    />
                  }
                  aria-label={gt`History branch: ${{ branch: branchLabel }}`}
                >
                  <GitBranchIcon
                    className="size-3.5 shrink-0 text-muted-foreground/80"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 truncate text-xs text-foreground" dir="auto">
                    {branchLabel}
                  </span>
                  <ChevronDownIcon
                    className="size-3 shrink-0 text-muted-foreground/70"
                    aria-hidden="true"
                  />
                </ComboboxTrigger>
                <ComboboxPopup align="start" className="w-72 max-w-[calc(100vw-1rem)]">
                  <ComboboxSearchInput
                    placeholder={gt`Search branches...`}
                    value={branchQuery}
                    onChange={(event) => {
                      setBranchQueryState({ scopeKey, value: event.target.value });
                    }}
                  />
                  <ComboboxEmpty>
                    <T>No matching branches.</T>
                  </ComboboxEmpty>
                  {branchTotal > branchOptions.length ? (
                    <ComboboxStatus>
                      {gt`Showing ${{ shown: branchOptions.length }} of ${{ total: branchTotal }} branches. Type to narrow.`}
                    </ComboboxStatus>
                  ) : null}
                  <ComboboxList className="max-h-64">
                    {(item: string) => (
                      <ComboboxItem key={item} value={item}>
                        {item === HEAD_BRANCH ? (
                          <T>Current branch</T>
                        ) : (
                          <span className="truncate font-mono text-xs" dir="auto">
                            {branchOptionByValue.get(item)?.label ?? item}
                          </span>
                        )}
                      </ComboboxItem>
                    )}
                  </ComboboxList>
                </ComboboxPopup>
              </Combobox>
            </div>
            <div className="flex min-w-0 flex-[1_1_11rem] items-center gap-1">
              <InputGroup className="min-w-0 flex-1">
                <InputGroupAddon align="inline-start">
                  <SearchIcon aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  size="compact"
                  value={search}
                  onChange={(event) => {
                    setPreviewState(null);
                    resetListScroll();
                    setSearchState({ scopeKey, value: event.target.value });
                  }}
                  placeholder={gt`Search commits`}
                  aria-label={gt`Search commits`}
                />
              </InputGroup>
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className="shrink-0"
                    aria-label={gt`Refresh history`}
                    onClick={refresh}
                  />
                }
                label={gt`Refresh history`}
              >
                <RefreshIcon
                  size="sm"
                  refreshing={status === "loading" || status === "refreshing"}
                />
              </SharedTooltipTrigger>
            </div>
          </div>
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1">
        <div
          ref={listRef}
          onScroll={(event: UIEvent<HTMLDivElement>) => {
            listScrollTopRef.current = event.currentTarget.scrollTop;
          }}
          className="absolute inset-0 overflow-auto overscroll-contain"
          aria-hidden={preview !== null ? true : undefined}
          inert={preview !== null}
          data-git-history-list
        >
          {!loaded && error === null ? (
            <GitHistorySkeleton />
          ) : error !== null && !loaded ? (
            <GitHistoryErrorState message={errorMessage} onRetry={pager.retry} />
          ) : showEmpty ? (
            <div className="flex h-full items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
              <T>No commits found.</T>
            </div>
          ) : (
            <>
              {error !== null && errorMode === "reset" ? (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-3 py-1.5 text-2xs text-error/90"
                >
                  <span className="min-w-0">{errorMessage}</span>
                  <Button type="button" variant="ghost-muted" size="sm" onClick={pager.retry}>
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}
              {commits.map((commit) => (
                <GitHistoryCommitRow
                  key={commit.sha}
                  commit={commit}
                  environmentId={environmentId}
                  cwd={cwd}
                  ignoreWhitespace={settings.diffIgnoreWhitespace}
                  onPreviewFile={openPreviewFile}
                />
              ))}
              {error !== null && errorMode === "more" ? (
                <div
                  role="alert"
                  className="m-2 flex items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/30 px-2 py-1.5 text-2xs text-error/90"
                >
                  <span className="min-w-0">{errorMessage}</span>
                  <Button type="button" variant="ghost-muted" size="sm" onClick={pager.retry}>
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}
              {hasMore && error === null ? (
                <div className="p-2">
                  <Button
                    type="button"
                    variant="ghost-muted"
                    size="sm"
                    className="w-full"
                    disabled={status !== "idle"}
                    onClick={pager.loadMore}
                  >
                    {status === "loading-more" ? <T>Loading more commits...</T> : <T>Load more</T>}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>

        {preview !== null ? (
          <GitHistoryFilePreview
            environmentId={environmentId}
            cwd={cwd}
            commit={preview.commit}
            file={preview.file}
            ignoreWhitespace={settings.diffIgnoreWhitespace}
            onBack={() => {
              restorePreviewFocusRef.current = true;
              setPreviewState(null);
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function gitHistoryErrorMessage(
  gt: ReturnType<typeof useGT>,
  error: GitHistoryErrorCode | null,
): string {
  switch (error) {
    case "not-connected":
      return gt`The environment is not connected.`;
    case "unsupported-auth":
      return gt`History is not available over this connection type.`;
    case "unauthorized":
      return gt`Your session cannot read this repository's history.`;
    case "unsupported":
      return gt`This server does not support history yet. Update it to use this feature.`;
    case "branch-not-found":
      return gt`This branch no longer exists. Choose another branch.`;
    case "snapshot-not-found":
      return gt`This history snapshot expired. Refresh to load the latest commits.`;
    case "workspace-not-allowed":
      return gt`This workspace is not available on the history server.`;
    case "rate-limited":
      return gt`History is rate limited. Wait a moment and try again.`;
    case "too-large":
      return gt`This history is too large to load. Narrow the branch or search.`;
    case "not-a-repository":
      return gt`This folder is not a Git repository.`;
    case "invalid-branch":
      return gt`This branch name cannot be read.`;
    case "invalid-response":
      return gt`This server returned an unexpected response. Update it and try again.`;
    case "timeout":
      return gt`History took too long to load. Try again.`;
    case "request-failed":
      return gt`Could not load history. Try again.`;
    case null:
      return "";
  }
}

function GitHistorySkeleton() {
  const gt = useGT();
  return (
    <div className="space-y-3 px-2 py-2" role="status" aria-label={gt`Loading history`}>
      {Array.from({ length: 8 }, (_, index) => (
        <div key={index} className="space-y-1.5">
          <Skeleton className="h-3 w-3/4" />
          <Skeleton className="h-2.5 w-2/5" />
        </div>
      ))}
    </div>
  );
}

function GitHistoryErrorState(props: { message: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
    >
      <p className="text-xs text-muted-foreground">{props.message}</p>
      <Button type="button" variant="outline" size="sm" onClick={props.onRetry}>
        <T>Retry</T>
      </Button>
    </div>
  );
}

function CopyShaButton({ sha }: { sha: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-micro"
          variant="ghost-muted"
          aria-label={isCopied ? gt`Copied` : gt`Copy commit SHA`}
          onClick={(event) => {
            event.stopPropagation();
            copyToClipboard(sha, undefined);
          }}
        />
      }
      label={isCopied ? gt`Copied` : gt`Copy SHA`}
    >
      {isCopied ? <CheckIcon className="size-3 text-success" /> : <CopyIcon className="size-3" />}
    </SharedTooltipTrigger>
  );
}

export function GitHistoryCommitRowView(props: {
  commit: GitHistoryCommit;
  expanded: boolean;
  files: ReadonlyArray<ReviewDiffFileStat>;
  filesLoading: boolean;
  filesError: string | null;
  expandedFileKeys?: ReadonlySet<string> | undefined;
  onToggle: () => void;
  onToggleFile?: ((file: ReviewDiffFileStat) => void) | undefined;
  onPreviewFile: (
    commit: GitHistoryCommit,
    file: ReviewDiffFileStat,
    trigger: HTMLElement | null,
  ) => void;
  renderFileDiff?: ((file: ReviewDiffFileStat) => ReactNode) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const relativeTime = formatRelativeTimeLabel(props.commit.authoredAt, messages);

  return (
    <div
      className="group/commit border-b border-border/40 last:border-b-0 [contain-intrinsic-block-size:auto_3.5rem] [content-visibility:auto]"
      data-git-history-commit={props.commit.sha}
    >
      <div className="flex items-start gap-0.5 px-1.5 py-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 rounded-md px-1 py-1 text-left outline-none transition-colors group-hover/commit:bg-muted/40 focus-visible:bg-muted/40 focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:ring-inset"
          aria-expanded={props.expanded}
          onClick={props.onToggle}
          data-git-history-expand={props.commit.sha}
        >
          <ChevronRightIcon
            className={cn(
              "mt-0.5 size-3.5 shrink-0 text-muted-foreground/70 transition-transform",
              props.expanded && "rotate-90",
            )}
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs leading-5 font-medium" dir="auto">
              {props.commit.subject || gt`(no subject)`}
            </span>
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-2xs leading-4 text-muted-foreground">
              <span className="truncate" dir="auto">
                {props.commit.author || gt`Unknown author`}
              </span>
              {relativeTime ? (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/50">
                    ·
                  </span>
                  <span className="shrink-0">{relativeTime}</span>
                </>
              ) : null}
              <span aria-hidden="true" className="text-muted-foreground/50">
                ·
              </span>
              <span className="shrink-0 font-mono tabular-nums">
                {props.commit.sha.slice(0, 7)}
              </span>
            </span>
          </span>
        </button>
        <span className="mt-1 opacity-0 transition-opacity group-hover/commit:opacity-100 group-focus-within/commit:opacity-100 pointer-coarse:opacity-100">
          <CopyShaButton sha={props.commit.sha} />
        </span>
      </div>
      {props.expanded ? (
        <div className="mx-1.5 mb-1">
          {props.filesError ? (
            <p className="ms-3 px-1 py-1 text-2xs text-error/80">{props.filesError}</p>
          ) : props.filesLoading ? (
            <div
              className="ms-3 space-y-1.5 px-1 py-1"
              role="status"
              aria-label={gt`Loading commit files`}
            >
              <Skeleton className="h-3 w-2/3" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          ) : props.files.length === 0 ? (
            <p className="ms-3 px-1 py-1 text-2xs text-muted-foreground">
              <T>No files in this commit.</T>
            </p>
          ) : (
            <div className="space-y-0.5 py-0.5">
              {props.files.map((file) => {
                const fileKey = gitHistoryFileKey(file);
                const displayPath = gitHistoryFileDisplayPath(file);
                const fileExpanded = props.expandedFileKeys?.has(fileKey) ?? false;
                return (
                  <div key={fileKey} className="min-w-0">
                    <div className="ms-3 flex min-w-0 items-center gap-1.5 rounded-sm px-0.5 py-0.5 text-xs leading-4 transition-colors hover:bg-muted/50">
                      <Button
                        type="button"
                        size="icon-micro"
                        variant="ghost-muted"
                        className="shrink-0"
                        aria-expanded={fileExpanded}
                        aria-label={
                          fileExpanded
                            ? gt`Collapse diff for ${{ path: displayPath }}`
                            : gt`Expand diff for ${{ path: displayPath }}`
                        }
                        onClick={() => props.onToggleFile?.(file)}
                        data-git-history-file-expand={file.path}
                      >
                        <ChevronRightIcon
                          className={cn(
                            "size-3.5 text-muted-foreground/70 transition-transform",
                            fileExpanded && "rotate-90",
                          )}
                          aria-hidden="true"
                        />
                      </Button>
                      <button
                        type="button"
                        className="min-w-0 flex-1 cursor-pointer truncate rounded-sm py-0.5 text-left font-sans text-xs leading-4 outline-none transition-colors hover:text-foreground focus-visible:bg-muted/60 focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:ring-inset"
                        onClick={(event) =>
                          props.onPreviewFile(props.commit, file, event.currentTarget)
                        }
                        data-git-history-file={file.path}
                      >
                        <span dir="auto">{displayPath}</span>
                      </button>
                      <DiffStatLabel
                        additions={file.additions}
                        deletions={file.deletions}
                        className="shrink-0 font-mono text-xs leading-4"
                      />
                      <GitHistoryFileStatus file={file} />
                    </div>
                    {fileExpanded ? (
                      <div
                        className="mt-0.5 mb-1.5 overflow-hidden rounded-md border border-border/60 bg-background"
                        data-git-history-file-diff={file.path}
                      >
                        {props.renderFileDiff?.(file)}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

const GitHistoryCommitRow = memo(function GitHistoryCommitRow(props: {
  commit: GitHistoryCommit;
  environmentId: EnvironmentId;
  cwd: string;
  ignoreWhitespace: boolean;
  onPreviewFile: (
    commit: GitHistoryCommit,
    file: ReviewDiffFileStat,
    trigger: HTMLElement | null,
  ) => void;
}) {
  const messages = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [expandedFileKeys, setExpandedFileKeys] = useState<ReadonlySet<string>>(() => new Set());
  const filesInput = gitHistoryFilesInput(expanded, {
    cwd: props.cwd,
    commitSha: props.commit.sha,
    ignoreWhitespace: props.ignoreWhitespace,
  });
  const filesQuery = useEnvironmentQuery(
    filesInput !== null
      ? reviewEnvironment.diffPreview({
          environmentId: props.environmentId,
          input: filesInput,
        })
      : null,
    messages,
  );
  const source = filesQuery.data?.sources.find((candidate) => candidate.kind === "commit");
  const files = source?.files?.toSorted((left, right) => left.path.localeCompare(right.path)) ?? [];
  const toggleFile = useStableCallback((file: ReviewDiffFileStat) => {
    const fileKey = gitHistoryFileKey(file);
    setExpandedFileKeys((current) => {
      const next = new Set(current);
      if (next.has(fileKey)) next.delete(fileKey);
      else next.add(fileKey);
      return next;
    });
  });
  return (
    <GitHistoryCommitRowView
      commit={props.commit}
      expanded={expanded}
      files={files}
      filesLoading={expanded && filesQuery.data === null && filesQuery.error === null}
      filesError={filesQuery.error}
      expandedFileKeys={expandedFileKeys}
      onToggle={() => setExpanded((value) => !value)}
      onToggleFile={toggleFile}
      onPreviewFile={props.onPreviewFile}
      renderFileDiff={(file) => (
        <GitHistoryInlineFileDiff
          environmentId={props.environmentId}
          cwd={props.cwd}
          commit={props.commit}
          file={file}
          ignoreWhitespace={props.ignoreWhitespace}
        />
      )}
    />
  );
});

function useGitHistoryFileDiff(input: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly commitSha: string;
  readonly file: ReviewDiffFileStat;
  readonly ignoreWhitespace: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const getDiffFileContents = useAtomCommand(reviewEnvironment.diffFileContents);

  const query = useEnvironmentQuery(
    input.enabled
      ? reviewEnvironment.diffPreview({
          environmentId: input.environmentId,
          input: {
            cwd: input.cwd,
            commitSha: input.commitSha,
            ignoreWhitespace: input.ignoreWhitespace,
            includeFileFingerprints: true,
            file: {
              path: input.file.path,
              previousPath: input.file.previousPath,
              sourceKind: "commit",
              ...(input.file.changeType === undefined ? {} : { changeType: input.file.changeType }),
            },
          },
        })
      : null,
    messages,
  );
  const source = query.data?.sources.find((candidate) => candidate.kind === "commit");
  const renderable =
    source === undefined
      ? null
      : getRenderablePatch(source.diff, `git-history:${source.diffHash}`, {
          compactPartialHunkOffsets: true,
        });

  const loadDiffFiles = useStableCallback(
    async (fileDiff: Parameters<FileDiffContentsLoader>[0]) => {
      if (source === undefined) {
        throw new Error(gt`Diff file contents are unavailable for this commit.`);
      }
      return createGitDiffFileContentsLoader(getDiffFileContents, {
        environmentId: input.environmentId,
        cwd: input.cwd,
        sourceKind: "commit",
        baseRef: source.baseRef,
        headRef: source.headRef,
        cacheKey: source.diffHash,
      })(fileDiff);
    },
  );

  return {
    diffKey: source?.diffHash ?? null,
    renderable,
    error: query.error,
    loading: input.enabled && source === undefined && query.error === null,
    loadDiffFiles,
  };
}

function InlineHistoryFileDiffItem(props: {
  fileDiff: FileDiffMetadata;
  options: FileDiffOptions<undefined, undefined>;
}) {
  const [cloned] = useState(() => cloneFileDiffMetadata(props.fileDiff));
  return <FileDiff fileDiff={cloned} options={props.options} />;
}

export function GitHistoryDiffContent(props: {
  mode: "preview" | "inline";
  commitSha: string;
  diffKey?: string | null | undefined;
  renderable: RenderablePatch | null;
  error: string | null;
  loading: boolean;
  diffLayout: "stacked" | "split";
  wordWrap: boolean;
  loadDiffFiles?: FileDiffContentsLoader | undefined;
}) {
  const gt = useGT();
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const isPreview = props.mode === "preview";
  const diffStyle = props.diffLayout === "split" ? "split" : "unified";
  const overflow = props.wordWrap ? "wrap" : "scroll";

  if (props.error !== null) {
    return (
      <div
        className={
          isPreview
            ? "flex h-full items-center justify-center px-5 text-center text-xs text-error/80"
            : "px-2.5 py-2 text-xs text-error/80"
        }
      >
        {props.error}
      </div>
    );
  }
  if (props.loading) {
    return isPreview ? (
      <GitHistorySkeleton />
    ) : (
      <div className="space-y-1.5 px-2.5 py-2" role="status" aria-label={gt`Loading file diff`}>
        <Skeleton className="h-3 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    );
  }
  if (props.renderable?.kind === "files") {
    if (isPreview) {
      return (
        <StyledDiffCodeView
          className="h-full min-h-0 overflow-auto"
          items={props.renderable.files.map((fileDiff, index) => ({
            id: `${props.commitSha}:${resolveFileDiffPath(fileDiff)}:${index}`,
            type: "diff" as const,
            fileDiff,
            collapsed: false,
            version: 0,
          }))}
          options={{
            diffStyle,
            lineDiffType: "none",
            overflow,
            theme: diffThemeName,
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
            themeType: resolvedTheme,
            stickyHeaders: true,
            ...(props.loadDiffFiles === undefined ? {} : { loadDiffFiles: props.loadDiffFiles }),
          }}
        />
      );
    }
    const inlineOptions: FileDiffOptions<undefined, undefined> = {
      diffStyle,
      lineDiffType: "none",
      overflow,
      disableFileHeader: true,
      theme: diffThemeName,
      preferredHighlighter: PREFERRED_HIGHLIGHTER,
      themeType: resolvedTheme,
      unsafeCSS: DIFF_VIEW_UNSAFE_CSS,
      ...(props.loadDiffFiles === undefined ? {} : { loadDiffFiles: props.loadDiffFiles }),
    };
    return (
      <DiffWorkerPoolProvider>
        <div className="diff-render-surface overflow-x-auto [--code-background:var(--background)]">
          {props.renderable.files.map((fileDiff) => (
            <InlineHistoryFileDiffItem
              key={`${props.commitSha}:${props.diffKey ?? ""}:${fileDiff.prevName ?? ""}\0${resolveFileDiffPath(fileDiff)}:${fileDiff.type}:${fileDiff.cacheKey ?? ""}`}
              fileDiff={fileDiff}
              options={inlineOptions}
            />
          ))}
        </div>
      </DiffWorkerPoolProvider>
    );
  }
  if (props.renderable?.kind === "raw") {
    return (
      <div className={isPreview ? "h-full overflow-auto p-3" : "overflow-auto p-2.5"}>
        <p className="mb-2 text-2xs text-muted-foreground">{props.renderable.reason}</p>
        <pre className="whitespace-pre-wrap break-words font-mono text-(length:--font-size-code,var(--text-xs)) leading-relaxed">
          {props.renderable.text}
        </pre>
      </div>
    );
  }
  return (
    <div
      className={
        isPreview
          ? "flex h-full items-center justify-center px-5 text-center text-xs text-muted-foreground/70"
          : "px-2.5 py-2 text-xs text-muted-foreground/70"
      }
    >
      <T>No patch available for this file.</T>
    </div>
  );
}

function GitHistoryInlineFileDiff(props: {
  environmentId: EnvironmentId;
  cwd: string;
  commit: GitHistoryCommit;
  file: ReviewDiffFileStat;
  ignoreWhitespace: boolean;
}) {
  const settings = useClientSettings((value) => ({
    diffLayout: value.diffLayout,
    wordWrap: value.wordWrap,
  }));
  const diff = useGitHistoryFileDiff({
    enabled: true,
    environmentId: props.environmentId,
    cwd: props.cwd,
    commitSha: props.commit.sha,
    file: props.file,
    ignoreWhitespace: props.ignoreWhitespace,
  });
  return (
    <GitHistoryDiffContent
      mode="inline"
      commitSha={props.commit.sha}
      diffKey={diff.diffKey}
      renderable={diff.renderable}
      error={diff.error}
      loading={diff.loading}
      diffLayout={settings.diffLayout}
      wordWrap={settings.wordWrap}
      loadDiffFiles={diff.loadDiffFiles}
    />
  );
}

export function GitHistoryFilePreviewView(props: {
  commit: GitHistoryCommit;
  file: ReviewDiffFileStat;
  renderable: RenderablePatch | null;
  error: string | null;
  loading: boolean;
  loadDiffFiles?: FileDiffContentsLoader;
  onBack: () => void;
}) {
  const gt = useGT();
  const settings = useClientSettings((value) => ({
    diffLayout: value.diffLayout,
    wordWrap: value.wordWrap,
  }));
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const diffLayout = settings.diffLayout;
  const wordWrap = wordWrapOverride ?? settings.wordWrap;
  const backRef = useRef<HTMLButtonElement>(null);
  const path = gitHistoryFileDisplayPath(props.file);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus into the preview when it opens
  useLayoutEffect(() => {
    backRef.current?.focus();
  }, []);

  return (
    <div
      className="@container/history-preview absolute inset-0 flex flex-col overflow-hidden bg-background"
      data-testid="git-history-preview"
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-2 py-1.5 text-xs leading-4">
        <Button
          ref={backRef}
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Back to history`}
          onClick={props.onBack}
        >
          <ArrowLeftIcon className="size-3.5" />
        </Button>
        <span className="min-w-0 flex-1 truncate font-sans text-xs leading-4" dir="auto">
          {path}
        </span>
        <span className="shrink-0 @max-[30rem]/history-preview:hidden">
          <DiffStatLabel
            additions={props.file.additions}
            deletions={props.file.deletions}
            layout="inline"
            className="font-mono text-xs leading-4"
          />
        </span>
        <span className="contents @max-[30rem]/history-preview:hidden">
          <ToggleGroup
            aria-label={gt`Diff layout`}
            className="shrink-0"
            variant="segmented"
            value={[diffLayout]}
            onValueChange={(value) => {
              const next = value[0];
              if (next === "stacked" || next === "split") {
                updateClientSettings({ diffLayout: next });
              }
            }}
          >
            <Toggle aria-label={gt`Stacked diff view`} value="stacked">
              <Rows3Icon className="size-3.5" />
            </Toggle>
            <Toggle aria-label={gt`Split diff view`} value="split">
              <Columns2Icon className="size-3.5" />
            </Toggle>
          </ToggleGroup>
        </span>
        <SharedTooltipTrigger
          render={
            <Toggle
              aria-label={wordWrap ? gt`Disable diff line wrapping` : gt`Enable diff line wrapping`}
              variant="ghost"
              size="sm"
              pressed={wordWrap}
              onPressedChange={(pressed) => setWordWrapOverride(Boolean(pressed))}
            />
          }
          label={wordWrap ? gt`Disable line wrapping` : gt`Enable line wrapping`}
        >
          <TextWrapIcon className="size-3.5" />
        </SharedTooltipTrigger>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        <GitHistoryDiffContent
          mode="preview"
          commitSha={props.commit.sha}
          renderable={props.renderable}
          error={props.error}
          loading={props.loading}
          diffLayout={diffLayout}
          wordWrap={wordWrap}
          {...(props.loadDiffFiles === undefined ? {} : { loadDiffFiles: props.loadDiffFiles })}
        />
      </div>
    </div>
  );
}

function GitHistoryFilePreview(props: {
  environmentId: EnvironmentId;
  cwd: string;
  commit: GitHistoryCommit;
  file: ReviewDiffFileStat;
  ignoreWhitespace: boolean;
  onBack: () => void;
}) {
  const diff = useGitHistoryFileDiff({
    enabled: true,
    environmentId: props.environmentId,
    cwd: props.cwd,
    commitSha: props.commit.sha,
    file: props.file,
    ignoreWhitespace: props.ignoreWhitespace,
  });

  return (
    <GitHistoryFilePreviewView
      commit={props.commit}
      file={props.file}
      renderable={diff.renderable}
      error={diff.error}
      loading={diff.loading}
      loadDiffFiles={diff.loadDiffFiles}
      onBack={props.onBack}
    />
  );
}
