import { branchName, readDefaultBranches } from "./ref-operations.ts";
import { type RemoteBranchOperation, runRemoteBranch } from "./remote-branches.ts";
import type { RunGit } from "./repository.ts";

export type ResetMode = "soft" | "mixed" | "hard";

export type PushTags = { kind: "all" } | { kind: "selected"; names: readonly string[] };

export type GitOperation =
  | RemoteBranchOperation
  | { kind: "discard-tracked"; head: string }
  | { kind: "fetch" }
  | { kind: "pull" }
  | { kind: "commit"; message: string; amend: boolean }
  | { kind: "push"; force: boolean; remote: string; branch: string; tags?: PushTags }
  | { kind: "add-remote"; name: string; url: string }
  | { kind: "remove-remote"; name: string }
  | { kind: "stash" }
  | { kind: "stash-apply"; expected: string }
  | { kind: "stash-pop"; expected?: string }
  | { kind: "stash-drop"; expected: string }
  | { kind: "create-branch"; name: string; commit: string }
  | { kind: "rename-branch"; reference: string; name: string; expected: string; protectDefault?: boolean }
  | {
      kind: "delete-branch";
      reference: string;
      expected: string;
      protectDefault?: boolean;
      force?: boolean;
      removeWorktree?: string;
    }
  | { kind: "create-tag"; name: string; commit: string }
  | { kind: "rename-tag"; name: string; next: string; expected: string }
  | { kind: "delete-tag"; name: string; expected: string }
  | { kind: "checkout-commit"; target: string }
  | { kind: "checkout-branch"; name: string }
  | { kind: "rebase"; target: string }
  | { kind: "cherry-pick"; target: string }
  | { kind: "revert"; target: string }
  | { kind: "reset"; mode: ResetMode; target: string; targetName: string; branch: string; head: string };

function local(reference: string): string {
  return reference.startsWith("refs/heads/") ? reference.slice("refs/heads/".length) : reference;
}

const FIXED: Partial<Record<GitOperation["kind"], string[]>> = {
  fetch: ["fetch", "--all", "--prune"],
  pull: ["pull", "--ff-only"],
  stash: ["stash", "push", "--include-untracked"],
  "stash-apply": ["stash", "apply", "stash@{0}"],
  "stash-pop": ["stash", "pop"],
  "stash-drop": ["stash", "drop", "stash@{0}"],
};

function refArgs(operation: GitOperation): string[] | null {
  switch (operation.kind) {
    case "create-branch":
      return ["branch", "--", operation.name, operation.commit];
    case "rename-branch":
      return ["branch", "-m", "--", local(operation.reference), operation.name];
    case "delete-branch":
      return ["branch", operation.force ? "-D" : "-d", "--", local(operation.reference)];
    case "create-tag":
      return ["tag", "--", operation.name, operation.commit];
    case "checkout-commit":
      return ["checkout", "--detach", operation.target];
    case "checkout-branch":
      return ["switch", "--", operation.name];
    default:
      return null;
  }
}

function historyArgs(operation: GitOperation): string[] | null {
  switch (operation.kind) {
    case "rebase":
      return ["rebase", operation.target];
    case "cherry-pick":
      return ["cherry-pick", operation.target];
    case "revert":
      return ["revert", "--no-edit", operation.target];
    case "reset":
      return ["reset", `--${operation.mode}`, operation.target];
    case "discard-tracked":
      return ["restore", `--source=${operation.head}`, "--staged", "--worktree", "--", "."];
    default:
      return null;
  }
}

function remoteArgs(operation: GitOperation): string[] | null {
  switch (operation.kind) {
    case "commit":
      return ["commit", ...(operation.amend ? ["--amend"] : []), "-m", operation.message];
    case "push": {
      const branch = `refs/heads/${operation.branch}`;
      const tags = operation.tags?.kind === "selected" ? operation.tags.names : [];
      return [
        "push",
        ...(operation.force ? [`--force-with-lease=${branch}`] : []),
        "--no-follow-tags",
        ...(operation.tags?.kind === "all" ? ["--tags"] : []),
        "--set-upstream",
        "--",
        operation.remote,
        `HEAD:${branch}`,
        ...tags.map((name) => `refs/tags/${name}:refs/tags/${name}`),
      ];
    }
    case "add-remote":
      return ["remote", "add", "--", operation.name, operation.url];
    case "remove-remote":
      return ["remote", "remove", "--", operation.name];
    default:
      return null;
  }
}

function operationArgs(operation: GitOperation): string[] {
  return FIXED[operation.kind] ?? refArgs(operation) ?? historyArgs(operation) ?? remoteArgs(operation) ?? [];
}

export function operationPreview(operation: GitOperation): string {
  if (operation.kind === "rename-tag") return `Rename local tag ${operation.name} to ${operation.next}`;
  if (operation.kind === "delete-tag") return `Delete local tag ${operation.name}`;
  if (operation.kind === "checkout-remote") return `Checkout ${operation.remote}/${operation.name}`;
  if (operation.kind === "delete-remote-branch") return `Delete ${operation.name} on ${operation.remote}`;
  if (operation.kind === "rename-remote-branch")
    return `Rename ${operation.name} to ${operation.next} on ${operation.remote}`;
  const command = `git ${operationArgs(operation).join(" ")}`;
  if (operation.kind === "delete-branch" && operation.removeWorktree)
    return `git worktree remove -- "${operation.removeWorktree}"\n${command}`;
  return command;
}

export function recoveryCommands(operation: GitOperation): string | null {
  if (operation.kind === "rebase") return "git rebase --continue | --skip | --abort";
  if (operation.kind === "cherry-pick") return "git cherry-pick --continue | --skip | --abort";
  if (operation.kind === "revert") return "git revert --continue | --skip | --abort";
  return null;
}

async function read(git: RunGit, args: string[]): Promise<string | null> {
  const result = await git(args);
  return result.code === 0 ? result.stdout.trim() : null;
}

async function must(git: RunGit, args: string[]): Promise<string> {
  const result = await git(args);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} exited with ${result.code}`);
  return result.stdout.trim();
}

async function remoteNames(git: RunGit): Promise<string[]> {
  return (await must(git, ["remote"])).split("\n").filter(Boolean);
}

async function untrackedContent(git: RunGit): Promise<string[]> {
  const paths = (await must(git, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  const hashes: string[] = [];
  for (let index = 0; index < paths.length; index += 100)
    hashes.push(await must(git, ["hash-object", "--no-filters", "--", ...paths.slice(index, index + 100)]));
  return hashes;
}

async function fingerprint(git: RunGit): Promise<string> {
  return JSON.stringify([
    await read(git, ["rev-parse", "--verify", "HEAD"]),
    await read(git, ["symbolic-ref", "--quiet", "HEAD"]),
    await must(git, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]),
    await must(git, ["diff", "--binary", "--no-ext-diff"]),
    await must(git, ["diff", "--cached", "--binary", "--no-ext-diff"]),
    await untrackedContent(git),
  ]);
}

type BranchOperation = Extract<GitOperation, { kind: "rename-branch" | "delete-branch" }>;

export class RefChangedError extends Error {}

async function checkBranch(
  git: RunGit,
  operation: Pick<BranchOperation, "kind" | "reference" | "expected" | "protectDefault">,
  allowWorktree = false,
): Promise<{ upstream: string; worktree: string }> {
  if (!operation.reference.startsWith("refs/heads/")) throw new Error("Only local branches can be changed.");
  const record = await must(git, [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(HEAD)%00%(worktreepath)%00%(upstream)",
    operation.reference,
  ]);
  const row = record.split("\n").find((line) => line.startsWith(`${operation.reference}\0`));
  const [, commit = "", head = "", worktree = "", upstream = ""] = (row ?? "").split("\0");
  if (!commit) throw new RefChangedError("This branch has already been deleted.");
  if (commit !== operation.expected)
    throw new RefChangedError("Branch changed since the graph was loaded. Refresh and try again.");
  if (operation.protectDefault && (await readDefaultBranches(git)).has(branchName(operation.reference)))
    throw new Error("The default branch cannot be renamed or deleted.");
  const current = head === "*";
  if (operation.kind === "delete-branch" && (current || (!allowWorktree && worktree)))
    throw new Error(`Cannot delete a branch checked out in a worktree.${worktree ? `\n${worktree}` : ""}`);
  if (operation.kind === "rename-branch" && !current && worktree)
    throw new Error(`Cannot rename a branch checked out in another worktree.\n${worktree}`);
  return { upstream, worktree };
}

async function checkRemovableWorktree(git: RunGit, reference: string, path: string): Promise<void> {
  const output = await must(git, ["worktree", "list", "--porcelain", "-z"]);
  const entries = output.split("\0\0").map((entry) => entry.split("\0"));
  if (entries[0]?.[0] === `worktree ${path}`) throw new Error("The primary worktree cannot be removed.");
  const matches = entries.filter((fields) => fields.includes(`branch ${reference}`));
  if (matches.length !== 1 || matches[0]?.[0] !== `worktree ${path}`)
    throw new Error("The branch worktree changed. Refresh and try again.");
  if (matches[0].some((field) => field === "locked" || field.startsWith("locked ")))
    throw new Error(`The worktree is locked.\n${path}`);
}

export async function reviewGraphBranchAction(
  git: RunGit,
  operation: Pick<BranchOperation, "kind" | "reference" | "expected" | "protectDefault">,
): Promise<{ needsForce: boolean; worktree?: string }> {
  const { upstream, worktree } = await checkBranch(git, operation, true);
  if (operation.kind === "rename-branch") return { needsForce: false };
  if (worktree) await checkRemovableWorktree(git, operation.reference, worktree);
  return { needsForce: await branchNeedsForce(git, operation.expected, upstream), ...(worktree ? { worktree } : {}) };
}

async function branchNeedsForce(git: RunGit, commit: string, upstream: string): Promise<boolean> {
  const tracked = upstream ? await read(git, ["rev-parse", "--verify", "--quiet", `${upstream}^{commit}`]) : null;
  const base = tracked ?? (await must(git, ["rev-parse", "--verify", "HEAD"]));
  const merged = await git(["merge-base", "--is-ancestor", commit, base]);
  if (merged.code > 1) throw new Error(merged.stderr.trim() || "Could not check whether the branch is merged.");
  return merged.code === 1;
}

async function branchGuard(git: RunGit, operation: GitOperation): Promise<void> {
  if (operation.kind !== "rename-branch" && operation.kind !== "delete-branch") return;
  await checkBranch(git, operation);
  if (operation.kind === "delete-branch") return;
  if (operation.name === local(operation.reference)) throw new Error("Enter a different branch name.");
  await must(git, ["check-ref-format", `refs/heads/${operation.name}`]);
}

async function guardPush(git: RunGit, operation: Extract<GitOperation, { kind: "push" }>): Promise<void> {
  if (operation.tags?.kind === "selected") {
    for (const name of operation.tags.names) {
      const tag = `refs/tags/${name}`;
      await must(git, ["check-ref-format", tag]);
      if (!(await read(git, ["show-ref", "--verify", "--hash", tag])))
        throw new Error(`The selected local tag ${name} no longer exists.`);
    }
  }
  if ((await read(git, ["symbolic-ref", "--quiet", "--short", "HEAD"])) !== operation.branch)
    throw new Error("Push stopped because the current branch changed. Try again.");
  if (!(await remoteNames(git)).includes(operation.remote))
    throw new Error("The selected remote no longer exists. Try again.");
}

export async function checkStash(git: RunGit, expected: string): Promise<void> {
  const current = await read(git, ["rev-parse", "--verify", "--quiet", "refs/stash"]);
  if (!current) throw new RefChangedError("This stash no longer exists.");
  if (current !== expected)
    throw new RefChangedError("Stash changed since the graph was loaded. Refresh and try again.");
}

async function guard(git: RunGit, operation: GitOperation): Promise<void> {
  if (operation.kind === "discard-tracked" && (await read(git, ["rev-parse", "HEAD"])) !== operation.head)
    throw new Error("Discard stopped because HEAD changed. Refresh and try again.");
  if (operation.kind === "push") await guardPush(git, operation);
  if (operation.kind === "stash-apply" || operation.kind === "stash-drop") await checkStash(git, operation.expected);
  if (operation.kind === "stash-pop" && operation.expected !== undefined) await checkStash(git, operation.expected);
  if (
    operation.kind === "reset" &&
    ((await read(git, ["symbolic-ref", "--quiet", "--short", "HEAD"])) !== operation.branch ||
      (await read(git, ["rev-parse", "--verify", "HEAD"])) !== operation.head)
  )
    throw new Error("Reset stopped because the current branch or HEAD changed. Refresh and try again.");
  await branchGuard(git, operation);
}

async function verifyDiscard(git: RunGit, head: string): Promise<void> {
  const remaining = await must(git, ["diff", "--name-only", "--ignore-submodules=dirty", head, "--"]);
  const staged = await must(git, ["diff", "--cached", "--name-only", head, "--"]);
  if (remaining || staged)
    throw new Error(
      `Discard incomplete. Tracked changes remain. Filename case collisions require a case-sensitive filesystem; concurrent edits can also leave changes.\nSome files may already have been restored. Review the file list.\n\n${remaining}\n${staged}`.trimEnd(),
    );
}

async function removeReviewedWorktree(
  git: RunGit,
  operation: Extract<BranchOperation, { kind: "delete-branch" }>,
  path: string,
): Promise<void> {
  const { upstream, worktree } = await checkBranch(git, operation, true);
  if (worktree !== path) throw new Error("The branch worktree changed. Refresh and try again.");
  await checkRemovableWorktree(git, operation.reference, path);
  if (!operation.force && (await branchNeedsForce(git, operation.expected, upstream)))
    throw new Error("The branch is no longer fully merged. Review the deletion again.");
  await must(git, ["worktree", "remove", "--", path]);
}

export async function readTagObject(git: RunGit, name: string, commit: string): Promise<string> {
  const ref = `refs/tags/${name}`;
  const record = await must(git, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ref]);
  const row = record.split("\n").find((line) => line.startsWith(`${ref}\0`));
  const [, object, symbolic] = (row ?? "").split("\0");
  if (!object) throw new RefChangedError("This tag has already been deleted.");
  if (symbolic) throw new Error("Symbolic tags cannot be edited.");
  if ((await read(git, ["rev-parse", "--verify", `${object}^{commit}`])) !== commit)
    throw new RefChangedError("This tag moved to another commit. Refresh and try again.");
  return object;
}

async function editTag(
  git: RunGit,
  operation: Extract<GitOperation, { kind: "rename-tag" | "delete-tag" }>,
): Promise<string> {
  const ref = `refs/tags/${operation.name}`;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(operation.expected)) throw new Error("Invalid tag object.");
  await must(git, ["check-ref-format", ref]);
  if (operation.kind === "delete-tag") {
    await must(git, ["update-ref", "--no-deref", "-d", ref, operation.expected]);
    return `Deleted local tag ${operation.name}.`;
  }
  const next = `refs/tags/${operation.next}`;
  await must(git, ["check-ref-format", next]);
  await must(git, [
    "-c",
    String.raw`alias.herdr-update-refs=!f() { printf "%s\n" "$@" | git update-ref --no-deref --stdin; }; f`,
    "herdr-update-refs",
    `create ${next} ${operation.expected}`,
    `delete ${ref} ${operation.expected}`,
  ]);
  return `Renamed local tag ${operation.name} to ${operation.next}.`;
}

export class ReviewedOperation {
  private constructor(
    readonly operation: GitOperation,
    private readonly snapshot: string | null,
  ) {}

  static async review(git: RunGit, operation: GitOperation): Promise<ReviewedOperation> {
    return new ReviewedOperation(
      operation,
      operation.kind === "reset" || operation.kind === "discard-tracked" ? await fingerprint(git) : null,
    );
  }

  get preview(): string {
    return operationPreview(this.operation);
  }

  async run(git: RunGit): Promise<string> {
    if (this.snapshot !== null && (await fingerprint(git)) !== this.snapshot)
      throw new Error("Repository changed after review; review the operation again.");
    const operation = this.operation;
    const worktree = operation.kind === "delete-branch" ? operation.removeWorktree : undefined;
    if (operation.kind === "delete-branch" && worktree) await removeReviewedWorktree(git, operation, worktree);
    try {
      return await this.apply(git);
    } catch (error) {
      if (!worktree) throw error;
      throw new Error(
        `Removed worktree ${worktree}. Branch deletion failed.\n${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async apply(git: RunGit): Promise<string> {
    await guard(git, this.operation);
    if (
      this.operation.kind === "checkout-remote" ||
      this.operation.kind === "rename-remote-branch" ||
      this.operation.kind === "delete-remote-branch"
    )
      return runRemoteBranch(git, this.operation);
    if (this.operation.kind === "rename-tag" || this.operation.kind === "delete-tag")
      return editTag(git, this.operation);
    const result = await git(["-c", "core.editor=true", ...operationArgs(this.operation)]);
    const stdout = result.stdout.trim();
    const stderr = result.stderr.trim();
    const message = [stdout, stderr].filter(Boolean).join("\n") || "Git completed without output.";
    if (result.code !== 0) throw new Error(message);
    if (this.operation.kind === "discard-tracked") await verifyDiscard(git, this.operation.head);
    return message;
  }
}

export async function validateName(git: RunGit, kind: "branch" | "tag", name: string): Promise<string | null> {
  const result = await git(
    kind === "branch" ? ["check-ref-format", "--branch", name] : ["check-ref-format", `refs/tags/${name}`],
  );
  if (result.code === 0) return null;
  return result.stderr.trim() || `'${name}' is not a valid ${kind} name`;
}

export async function headMessage(git: RunGit): Promise<string> {
  return (await must(git, ["log", "-1", "--format=%B"])).trimEnd();
}

export async function commitSubject(git: RunGit, sha: string): Promise<string | null> {
  return read(git, ["show", "-s", "--format=%s", "--end-of-options", sha]);
}
