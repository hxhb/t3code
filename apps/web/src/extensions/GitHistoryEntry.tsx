import type { EnvironmentId, ReviewDiffFileStat } from "@t3tools/contracts";
import type { FileDiffContentsLoader } from "@pierre/diffs";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Columns2Icon,
  CopyIcon,
  FileDiff,
  GitBranchIcon,
  Rows3Icon,
  SearchIcon,
  TextWrapIcon,
} from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { memo, useLayoutEffect, useRef, useState, type UIEvent } from "react";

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
import { formatRelativeTimeLabel } from "~/timestampFormat";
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
import { Input } from "~/components/ui/input";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Skeleton } from "~/components/ui/skeleton";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { StyledDiffCodeView } from "~/components/diffs/StyledDiffCodeView";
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
            <div className="relative min-w-0 flex-[1_1_9rem]">
              <SearchIcon
                className="pointer-events-none absolute inset-y-0 start-2.5 my-auto size-3.5 text-muted-foreground/60"
                aria-hidden="true"
              />
              <Input
                size="sm"
                style={{ paddingInlineStart: "1.9rem" }}
                value={search}
                onChange={(event) => {
                  setPreviewState(null);
                  resetListScroll();
                  setSearchState({ scopeKey, value: event.target.value });
                }}
                placeholder={gt`Search commits`}
                aria-label={gt`Search commits`}
              />
            </div>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Refresh history`}
                  onClick={refresh}
                />
              }
              label={gt`Refresh history`}
            >
              <RefreshIcon size="sm" refreshing={status === "loading" || status === "refreshing"} />
            </SharedTooltipTrigger>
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
  onToggle: () => void;
  onPreviewFile: (
    commit: GitHistoryCommit,
    file: ReviewDiffFileStat,
    trigger: HTMLElement | null,
  ) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const relativeTime = formatRelativeTimeLabel(props.commit.authoredAt, undefined, messages);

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
        <div className="ms-5 me-1.5 mb-1 border-s border-border/40 ps-2">
          {props.filesError ? (
            <p className="px-1 py-1 text-2xs text-error/80">{props.filesError}</p>
          ) : props.filesLoading ? (
            <div
              className="space-y-1.5 px-1 py-1"
              role="status"
              aria-label={gt`Loading commit files`}
            >
              <Skeleton className="h-3 w-2/3" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          ) : props.files.length === 0 ? (
            <p className="px-1 py-1 text-2xs text-muted-foreground">
              <T>No files in this commit.</T>
            </p>
          ) : (
            <div className="space-y-0.5 py-0.5">
              {props.files.map((file) => (
                <button
                  key={`${file.previousPath ?? ""}:${file.path}`}
                  type="button"
                  className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-sm px-1 py-1 text-left outline-none transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:ring-inset"
                  onClick={(event) => props.onPreviewFile(props.commit, file, event.currentTarget)}
                  data-git-history-file={file.path}
                >
                  <FileDiff
                    className="size-3.5 shrink-0 text-muted-foreground/60"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-2xs leading-4" dir="auto">
                    {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
                  </span>
                  <DiffStatLabel
                    additions={file.additions}
                    deletions={file.deletions}
                    className="shrink-0"
                  />
                </button>
              ))}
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
  return (
    <GitHistoryCommitRowView
      commit={props.commit}
      expanded={expanded}
      files={files}
      filesLoading={expanded && filesQuery.data === null && filesQuery.error === null}
      filesError={filesQuery.error}
      onToggle={() => setExpanded((value) => !value)}
      onPreviewFile={props.onPreviewFile}
    />
  );
});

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
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const settings = useClientSettings((value) => ({
    diffLayout: value.diffLayout,
    wordWrap: value.wordWrap,
  }));
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const diffLayout = settings.diffLayout;
  const wordWrap = wordWrapOverride ?? settings.wordWrap;
  const backRef = useRef<HTMLButtonElement>(null);
  const path = props.file.previousPath
    ? `${props.file.previousPath} → ${props.file.path}`
    : props.file.path;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus into the preview when it opens
  useLayoutEffect(() => {
    backRef.current?.focus();
  }, []);

  return (
    <div
      className="@container/history-preview absolute inset-0 flex flex-col overflow-hidden bg-background"
      data-testid="git-history-preview"
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-2 py-1.5">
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
        <span className="min-w-0 flex-1 truncate font-mono text-xs" dir="auto">
          {path}
        </span>
        <span className="shrink-0 @max-[30rem]/history-preview:hidden">
          <DiffStatLabel
            additions={props.file.additions}
            deletions={props.file.deletions}
            layout="inline"
            className="text-2xs"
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
        {props.error !== null ? (
          <div className="flex h-full items-center justify-center px-5 text-center text-xs text-error/80">
            {props.error}
          </div>
        ) : props.loading ? (
          <GitHistorySkeleton />
        ) : props.renderable?.kind === "files" ? (
          <StyledDiffCodeView
            className="h-full min-h-0 overflow-auto"
            items={props.renderable.files.map((fileDiff, index) => ({
              id: `${props.commit.sha}:${resolveFileDiffPath(fileDiff)}:${index}`,
              type: "diff" as const,
              fileDiff,
              collapsed: false,
              version: 0,
            }))}
            options={{
              diffStyle: diffLayout === "split" ? "split" : "unified",
              lineDiffType: "none",
              overflow: wordWrap ? "wrap" : "scroll",
              theme: diffThemeName,
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              stickyHeaders: true,
              ...(props.loadDiffFiles === undefined ? {} : { loadDiffFiles: props.loadDiffFiles }),
            }}
          />
        ) : props.renderable?.kind === "raw" ? (
          <div className="h-full overflow-auto p-3">
            <p className="mb-2 text-2xs text-muted-foreground">{props.renderable.reason}</p>
            <pre className="whitespace-pre-wrap break-words font-mono text-2xs">
              {props.renderable.text}
            </pre>
          </div>
        ) : (
          <div className="flex h-full items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
            <T>No patch available for this file.</T>
          </div>
        )}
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
  const gt = useGT();
  const messages = useMessages();
  const getDiffFileContents = useAtomCommand(reviewEnvironment.diffFileContents);

  const previewQuery = useEnvironmentQuery(
    reviewEnvironment.diffPreview({
      environmentId: props.environmentId,
      input: {
        cwd: props.cwd,
        commitSha: props.commit.sha,
        ignoreWhitespace: props.ignoreWhitespace,
        includeFileFingerprints: true,
        file: {
          path: props.file.path,
          previousPath: props.file.previousPath,
          sourceKind: "commit",
          ...(props.file.changeType === undefined ? {} : { changeType: props.file.changeType }),
        },
      },
    }),
    messages,
  );
  const source = previewQuery.data?.sources.find((candidate) => candidate.kind === "commit");
  const renderable =
    source === undefined
      ? null
      : getRenderablePatch(source.diff, `git-history:${source.diffHash}`, {
          compactPartialHunkOffsets: true,
        });

  const previewSource = source;
  const loadPreviewFileContents = useStableCallback(
    async (fileDiff: Parameters<FileDiffContentsLoader>[0]) => {
      if (previewSource === undefined) {
        throw new Error(gt`Diff file contents are unavailable for this commit.`);
      }
      return createGitDiffFileContentsLoader(getDiffFileContents, {
        environmentId: props.environmentId,
        cwd: props.cwd,
        sourceKind: "commit",
        baseRef: previewSource.baseRef,
        headRef: previewSource.headRef,
        cacheKey: previewSource.diffHash,
      })(fileDiff);
    },
  );

  return (
    <GitHistoryFilePreviewView
      commit={props.commit}
      file={props.file}
      renderable={renderable}
      error={previewQuery.error}
      loading={source === undefined && previewQuery.error === null}
      loadDiffFiles={loadPreviewFileContents}
      onBack={props.onBack}
    />
  );
}
