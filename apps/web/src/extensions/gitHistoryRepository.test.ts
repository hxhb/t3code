import { expect, it } from "vite-plus/test";

import { shouldWaitForGitHistoryRepository } from "./gitHistoryRepository";

const pending = { isPending: true, hasData: false };
const refreshing = { isPending: true, hasData: true };
const settled = { isPending: false, hasData: true };

const base = {
  selectedRepository: false,
  threadCwd: "/repo",
  threadFolderIsRepo: true,
  tracksFolders: true,
  folderStatus: settled,
  taskFolder: settled,
  projectFolders: settled,
};

it("does not wait when a repository is already selected", () => {
  expect(
    shouldWaitForGitHistoryRepository({
      ...base,
      selectedRepository: true,
      folderStatus: pending,
      taskFolder: pending,
      projectFolders: pending,
    }),
  ).toBe(false);
});

it("waits only while a needed answer is missing", () => {
  expect(shouldWaitForGitHistoryRepository({ ...base, folderStatus: pending })).toBe(true);
  expect(shouldWaitForGitHistoryRepository({ ...base, folderStatus: refreshing })).toBe(false);
  expect(
    shouldWaitForGitHistoryRepository({
      ...base,
      threadFolderIsRepo: false,
      folderStatus: settled,
      taskFolder: pending,
    }),
  ).toBe(true);
  expect(
    shouldWaitForGitHistoryRepository({
      ...base,
      threadFolderIsRepo: false,
      folderStatus: settled,
      taskFolder: refreshing,
    }),
  ).toBe(false);
});

it("does not wait for a non-repo project that tracks no folders", () => {
  expect(
    shouldWaitForGitHistoryRepository({
      ...base,
      threadFolderIsRepo: false,
      tracksFolders: false,
      taskFolder: pending,
      projectFolders: pending,
    }),
  ).toBe(false);
});
