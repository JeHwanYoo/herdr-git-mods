import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHistoryPage } from "../../src/git/history.ts";
import { readRebasePlan, runRebase } from "../../src/git/rebase.ts";
import { readBranches } from "../../src/git/ref-operations.ts";
import { readRemotes } from "../../src/git/remotes.ts";
import type { GitResult } from "../../src/git/repository.ts";
import {
  checkStash,
  RefChangedError,
  ReviewedOperation,
  readTagObject,
  reviewGraphBranchAction,
} from "../../src/git/workflows.ts";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function git(cwd: string, args: string[]): Promise<GitResult> {
  const child = Bun.spawn(["git", ...args], { cwd, env: ENV, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

async function must(cwd: string, ...args: string[]): Promise<string> {
  const result = await git(cwd, args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

async function repo(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "herdr-git-ops-")));
  folders.push(dir);
  await must(dir, "init", "-b", "main");
  return dir;
}

async function commit(dir: string, name: string, text: string, message: string): Promise<string> {
  await writeFile(join(dir, name), text);
  await must(dir, "add", name);
  await must(dir, "commit", "-m", message);
  return must(dir, "rev-parse", "HEAD");
}

async function subjects(dir: string): Promise<string[]> {
  return (await must(dir, "log", "--format=%s")).split("\n");
}

test("interactive rebase applies reword, squash and drop in the order shown newest first", async () => {
  const dir = await repo();
  const base = await commit(dir, "a.txt", "a\n", "base");
  await commit(dir, "b.txt", "b\n", "second");
  await commit(dir, "c.txt", "c\n", "third");
  await commit(dir, "d.txt", "d\n", "fourth");
  const runner = (args: string[]) => git(dir, args);
  const plan = await readRebasePlan(runner, { kind: "onto", target: base });
  expect(plan.entries.map((entry) => entry.message)).toEqual(["fourth", "third", "second"]);
  const [fourth, third, second] = plan.entries;
  if (!fourth || !third || !second) throw new Error("missing entries");
  second.action = "reword";
  second.message = "second, it's reworded";
  third.action = "fixup";
  fourth.action = "drop";
  const result = await runRebase(runner, { kind: "start", plan });
  expect(result).toMatchObject({ active: false, success: true });
  expect(await subjects(dir)).toEqual(["second, it's reworded", "base"]);
  expect(await must(dir, "ls-files")).toBe("a.txt\nb.txt\nc.txt");
});

test("interactive rebase refuses invalid plans and a HEAD that moved after review", async () => {
  const dir = await repo();
  await commit(dir, "a.txt", "a\n", "base");
  const first = await commit(dir, "b.txt", "b\n", "second");
  const runner = (args: string[]) => git(dir, args);
  const plan = await readRebasePlan(runner, { kind: "inclusive", target: first });
  const [entry] = plan.entries;
  if (!entry) throw new Error("missing entry");
  entry.action = "squash";
  await expect(runRebase(runner, { kind: "start", plan })).rejects.toThrow("Squash and Fixup");
  entry.action = "pick";
  await commit(dir, "c.txt", "c\n", "moved");
  await expect(runRebase(runner, { kind: "start", plan })).rejects.toThrow("Branch or HEAD changed");
  expect(await subjects(dir)).toEqual(["moved", "second", "base"]);
});

test("an edit stop is detected, amended, and continued to completion", async () => {
  const dir = await repo();
  await commit(dir, "a.txt", "a\n", "base");
  const target = await commit(dir, "b.txt", "b\n", "second");
  await commit(dir, "c.txt", "c\n", "third");
  const runner = (args: string[]) => git(dir, args);
  const plan = await readRebasePlan(runner, { kind: "inclusive", target });
  const second = plan.entries[1];
  if (!second) throw new Error("missing entry");
  second.action = "edit";
  const stopped = await runRebase(runner, { kind: "start", plan });
  expect(stopped).toMatchObject({ active: true, success: true, message: "second" });
  const reopened = await readRebasePlan(runner, { kind: "inclusive", target });
  expect(reopened).toMatchObject({ active: true, branch: "main" });
  expect((await runRebase(runner, { kind: "amend", message: "second amended" })).active).toBe(true);
  const done = await runRebase(runner, { kind: "continue" });
  expect(done).toMatchObject({ active: false, success: true });
  expect(await subjects(dir)).toEqual(["third", "second amended", "base"]);
  await expect(runRebase(runner, { kind: "abort" })).rejects.toThrow("No rebase is in progress");
});

test("branch rename and delete refuse moved branches and worktree checkouts", async () => {
  const dir = await repo();
  await commit(dir, "a.txt", "a\n", "base");
  await must(dir, "branch", "feature");
  await must(dir, "branch", "other");
  const tree = join(dir, "..", `${dir.split("/").pop()}-tree`);
  folders.push(tree);
  await must(dir, "worktree", "add", tree, "other");
  const runner = (args: string[]) => git(dir, args);
  const branches = await readBranches(runner);
  expect(branches[0]).toMatchObject({ reference: "refs/heads/main", current: true });
  const feature = branches.find((branch) => branch.reference === "refs/heads/feature");
  const other = branches.find((branch) => branch.reference === "refs/heads/other");
  if (!feature || !other) throw new Error("missing branches");
  expect(other.worktree).toBe(await realpath(tree));
  const remove = await ReviewedOperation.review(runner, {
    kind: "delete-branch",
    reference: other.reference,
    expected: other.commit,
  });
  await expect(remove.run(runner)).rejects.toThrow("checked out in a worktree");
  const rename = await ReviewedOperation.review(runner, {
    kind: "rename-branch",
    reference: feature.reference,
    name: "renamed",
    expected: feature.commit,
  });
  await commit(dir, "b.txt", "b\n", "move main");
  await must(dir, "branch", "-f", "feature", "HEAD");
  await expect(rename.run(runner)).rejects.toThrow("Branch changed");
  const fresh = (await readBranches(runner)).find((branch) => branch.reference === "refs/heads/feature");
  if (!fresh) throw new Error("missing branch");
  await ReviewedOperation.review(runner, {
    kind: "rename-branch",
    reference: fresh.reference,
    name: "renamed",
    expected: fresh.commit,
  }).then((operation) => operation.run(runner));
  expect(await must(dir, "branch", "--list", "renamed")).toContain("renamed");
});

test("graph branch actions refuse a branch that became the remote default", async () => {
  const dir = await repo();
  const head = await commit(dir, "a.txt", "a\n", "base");
  await must(dir, "branch", "release/stable");
  await must(dir, "update-ref", "refs/remotes/origin/release/stable", head);
  const runner = (args: string[]) => git(dir, args);
  const target = { reference: "refs/heads/release/stable", expected: head, protectDefault: true };
  const rename = await ReviewedOperation.review(runner, { kind: "rename-branch", name: "renamed", ...target });
  const remove = await ReviewedOperation.review(runner, { kind: "delete-branch", ...target });
  await must(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release/stable");
  await expect(rename.run(runner)).rejects.toThrow("default branch");
  await expect(remove.run(runner)).rejects.toThrow("default branch");
  expect(await must(dir, "rev-parse", target.reference)).toBe(head);
});

test("graph branch deletion distinguishes unmerged changes and a deleted ref", async () => {
  const dir = await repo();
  const main = await commit(dir, "a.txt", "a\n", "base");
  await must(dir, "switch", "-c", "feature");
  const feature = await commit(dir, "b.txt", "b\n", "feature change");
  await must(dir, "switch", "main");
  const runner = (args: string[]) => git(dir, args);
  const target = {
    kind: "delete-branch" as const,
    reference: "refs/heads/feature",
    expected: feature,
    protectDefault: true,
  };
  expect(await reviewGraphBranchAction(runner, target)).toEqual({ needsForce: true });
  await expect((await ReviewedOperation.review(runner, target)).run(runner)).rejects.toThrow();
  expect(await must(dir, "rev-parse", target.reference)).toBe(feature);
  await (await ReviewedOperation.review(runner, { ...target, force: true })).run(runner);
  await expect(reviewGraphBranchAction(runner, target)).rejects.toThrow("already been deleted");
  expect(await must(dir, "rev-parse", "HEAD")).toBe(main);
});

test("reviewed branch deletion preserves a dirty worktree and can remove a missing worktree registration", async () => {
  const dir = await repo();
  const head = await commit(dir, "a.txt", "a\n", "base");
  const tree = `${dir}-tree`;
  const moved = `${tree}-moved`;
  folders.push(tree, moved);
  await must(dir, "worktree", "add", "-b", "feature", tree);
  const runner = (args: string[]) => git(dir, args);
  const target = {
    kind: "delete-branch" as const,
    reference: "refs/heads/feature",
    expected: head,
    protectDefault: true,
  };
  expect(await reviewGraphBranchAction(runner, target)).toEqual({ needsForce: false, worktree: tree });
  const deletion = await ReviewedOperation.review(runner, { ...target, removeWorktree: tree });
  await writeFile(join(tree, "a.txt"), "uncommitted\n");
  await expect(deletion.run(runner)).rejects.toThrow();
  expect(await Bun.file(join(tree, "a.txt")).text()).toBe("uncommitted\n");
  expect(await must(dir, "rev-parse", target.reference)).toBe(head);
  await rename(tree, moved);
  await deletion.run(runner);
  expect(await must(dir, "worktree", "list", "--porcelain")).not.toContain(tree);
  await expect(reviewGraphBranchAction(runner, target)).rejects.toThrow("already been deleted");
  expect(await Bun.file(join(moved, "a.txt")).text()).toBe("uncommitted\n");
});

test("discarding tracked changes keeps untracked files and stops when HEAD moved", async () => {
  const dir = await repo();
  const head = await commit(dir, "a.txt", "a\n", "base");
  await writeFile(join(dir, "a.txt"), "edited\n");
  await writeFile(join(dir, "new.txt"), "keep\n");
  const runner = (args: string[]) => git(dir, args);
  await (await ReviewedOperation.review(runner, { kind: "discard-tracked", head })).run(runner);
  expect(await Bun.file(join(dir, "a.txt")).text()).toBe("a\n");
  expect(await Bun.file(join(dir, "new.txt")).text()).toBe("keep\n");
  await writeFile(join(dir, "a.txt"), "edited again\n");
  const stale = await ReviewedOperation.review(runner, { kind: "discard-tracked", head });
  await must(dir, "commit", "-am", "moved");
  await expect(stale.run(runner)).rejects.toThrow("Repository changed");
});

test("push refuses a changed branch", async () => {
  const dir = await repo();
  await commit(dir, "a.txt", "a\n", "base");
  const remote = `${dir}-remote.git`;
  folders.push(remote);
  await must(dir, "init", "--bare", "-b", "main", remote);
  await must(dir, "remote", "add", "origin", remote);
  await must(dir, "branch", "alpha");
  const runner = (args: string[]) => git(dir, args);
  expect(await readRemotes(runner)).toEqual([{ name: "origin", url: remote, pushUrl: remote }]);
  const push = await ReviewedOperation.review(runner, { kind: "push", force: false, remote: "origin", branch: "main" });
  await must(dir, "switch", "alpha");
  await expect(push.run(runner)).rejects.toThrow("current branch changed");
  await must(dir, "switch", "main");
  await push.run(runner);
  expect(await must(remote, "rev-parse", "main")).toBe(await must(dir, "rev-parse", "HEAD"));
});

test("renaming and deleting local tags use the reviewed object", async () => {
  const dir = await repo();
  const head = await commit(dir, "a.txt", "a\n", "base");
  await must(dir, "tag", "-a", "v1", "-m", "release notes");
  await must(dir, "tag", "taken");
  const runner = (args: string[]) => git(dir, args);
  const expected = await readTagObject(runner, "v1", head);
  const rename = { kind: "rename-tag" as const, name: "v1", expected };
  await expect((await ReviewedOperation.review(runner, { ...rename, next: "taken" })).run(runner)).rejects.toThrow();
  expect(await must(dir, "rev-parse", "refs/tags/v1")).toBe(expected);
  expect(await must(dir, "rev-parse", "refs/tags/taken")).toBe(head);
  await (await ReviewedOperation.review(runner, { ...rename, next: "release/v1" })).run(runner);
  expect(await must(dir, "rev-parse", "refs/tags/release/v1")).toBe(expected);
  await expect(readTagObject(runner, "v1", head)).rejects.toThrow("already been deleted");
  const remove = await ReviewedOperation.review(runner, { kind: "delete-tag", name: "release/v1", expected });
  await must(dir, "tag", "-f", "release/v1", head);
  await expect(remove.run(runner)).rejects.toThrow();
  expect(await must(dir, "rev-parse", "refs/tags/release/v1")).toBe(head);
  await (await ReviewedOperation.review(runner, { kind: "delete-tag", name: "release/v1", expected: head })).run(
    runner,
  );
  expect(await must(dir, "tag", "--list")).toBe("taken");
});

test("push includes only the selected tags, or all tags when requested", async () => {
  const dir = await repo();
  const head = await commit(dir, "a.txt", "a\n", "base");
  const remote = `${dir}-remote.git`;
  folders.push(remote);
  await must(dir, "init", "--bare", "-b", "main", remote);
  await must(dir, "remote", "add", "origin", remote);
  await must(dir, "config", "push.followTags", "true");
  await must(dir, "tag", "-a", "v1", "-m", "first");
  await must(dir, "tag", "v2");
  await must(dir, "tag", "v3");
  const runner = (args: string[]) => git(dir, args);
  const push = { kind: "push" as const, force: false, remote: "origin", branch: "main" };
  await (await ReviewedOperation.review(runner, push)).run(runner);
  expect(await must(remote, "rev-parse", "main")).toBe(head);
  expect(await must(remote, "tag", "--list")).toBe("");
  await (await ReviewedOperation.review(runner, { ...push, tags: { kind: "selected", names: ["v2", "v3"] } })).run(
    runner,
  );
  expect(await must(remote, "tag", "--list")).toBe("v2\nv3");
  await (await ReviewedOperation.review(runner, { ...push, tags: { kind: "all" } })).run(runner);
  expect(await must(remote, "tag", "--list")).toBe("v1\nv2\nv3");
  const originalTag = await must(remote, "rev-parse", "refs/tags/v1");
  await must(dir, "tag", "-f", "v1", head);
  const replace = await ReviewedOperation.review(runner, {
    ...push,
    force: true,
    tags: { kind: "selected", names: ["v1"] },
  });
  await expect(replace.run(runner)).rejects.toThrow();
  expect(await must(remote, "rev-parse", "refs/tags/v1")).toBe(originalTag);
});

test("remote branch checkout creates a tracking branch and reuses it", async () => {
  const dir = await repo();
  const head = await commit(dir, "a.txt", "a\n", "base");
  await must(dir, "remote", "add", "origin", ".");
  await must(dir, "update-ref", "refs/remotes/origin/topic/one", head);
  const runner = (args: string[]) => git(dir, args);
  const target = { kind: "checkout-remote" as const, remote: "origin", name: "topic/one", expected: head };
  const checkout = await ReviewedOperation.review(runner, target);
  await checkout.run(runner);
  expect(await must(dir, "branch", "--show-current")).toBe("topic/one");
  expect(await must(dir, "rev-parse", "--symbolic-full-name", "@{upstream}")).toBe("refs/remotes/origin/topic/one");
  await must(dir, "switch", "main");
  await checkout.run(runner);
  expect(await must(dir, "branch", "--show-current")).toBe("topic/one");
});

test("remote branch edits protect the default, reject stale refs, and move branches atomically", async () => {
  const dir = await repo();
  const head = await commit(dir, "a.txt", "a\n", "base");
  const remote = `${dir}-remote.git`;
  folders.push(remote);
  await must(dir, "init", "--bare", "-b", "main", remote);
  await must(dir, "remote", "add", "origin", remote);
  await must(dir, "push", "origin", "HEAD:main", "HEAD:topic/one", "HEAD:occupied");
  const runner = (args: string[]) => git(dir, args);
  const target = { remote: "origin", name: "topic/one", expected: head };
  const remove = { ...target, kind: "delete-remote-branch" as const };
  const rename = { ...target, kind: "rename-remote-branch" as const, next: "topic/two" };
  await expect((await ReviewedOperation.review(runner, { ...remove, name: "main" })).run(runner)).rejects.toThrow(
    "default branch",
  );
  await expect((await ReviewedOperation.review(runner, { ...rename, next: "occupied" })).run(runner)).rejects.toThrow(
    "already exists",
  );
  await (await ReviewedOperation.review(runner, rename)).run(runner);
  expect(await must(remote, "branch", "--list", "topic/one")).toBe("");
  expect(await must(remote, "rev-parse", "refs/heads/topic/two")).toBe(head);
  const moved = await commit(dir, "b.txt", "b\n", "move remote");
  await must(dir, "push", "origin", "HEAD:topic/two");
  await expect((await ReviewedOperation.review(runner, { ...remove, name: "topic/two" })).run(runner)).rejects.toThrow(
    "changed",
  );
  await (await ReviewedOperation.review(runner, { ...remove, name: "topic/two", expected: moved })).run(runner);
  expect(await must(remote, "branch", "--list", "topic/two")).toBe("");
});

test("stash commit refs classify refs/stash, apply/pop/drop safely, and reject stale stash refs", async () => {
  const dir = await repo();
  await commit(dir, "a.txt", "base\n", "base");
  await writeFile(join(dir, "a.txt"), "first stash\n");
  await must(dir, "stash", "push", "-m", "first");
  const firstStash = await must(dir, "rev-parse", "refs/stash");
  const runner = (args: string[]) => git(dir, args);

  const page = await readHistoryPage(runner, { start: null, offset: 0, count: 20 }, null);
  const stashCommit = page.commits.find((entry) => entry.sha === firstStash);
  expect(stashCommit?.refs).toContainEqual({ name: "stash", kind: "stash" });

  await (await ReviewedOperation.review(runner, { kind: "stash-apply", expected: firstStash })).run(runner);
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("first stash\n");
  expect(await must(dir, "rev-parse", "refs/stash")).toBe(firstStash);

  await writeFile(join(dir, "a.txt"), "second stash\n");
  await must(dir, "stash", "push", "-m", "second");
  const secondStash = await must(dir, "rev-parse", "refs/stash");

  await expect(checkStash(runner, firstStash)).rejects.toThrow(RefChangedError);
  await expect(
    (await ReviewedOperation.review(runner, { kind: "stash-drop", expected: firstStash })).run(runner),
  ).rejects.toThrow(RefChangedError);
  expect(await must(dir, "rev-parse", "refs/stash")).toBe(secondStash);

  await (await ReviewedOperation.review(runner, { kind: "stash-drop", expected: secondStash })).run(runner);
  expect(await must(dir, "rev-parse", "refs/stash")).toBe(firstStash);

  await (await ReviewedOperation.review(runner, { kind: "stash-pop", expected: firstStash })).run(runner);
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("first stash\n");
  expect((await git(dir, ["rev-parse", "--verify", "--quiet", "refs/stash"])).code).not.toBe(0);
  await expect(checkStash(runner, firstStash)).rejects.toThrow(RefChangedError);
});
