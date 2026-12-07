import type { RunGit } from "./repository.ts";

export interface RemoteBranch {
  remote: string;
  name: string;
  expected: string;
}

export type RemoteBranchOperation = RemoteBranch &
  ({ kind: "checkout-remote" } | { kind: "rename-remote-branch"; next: string } | { kind: "delete-remote-branch" });

async function must(git: RunGit, args: string[]): Promise<string> {
  const result = await git(args);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} exited with ${result.code}`);
  return result.stdout.trim();
}

export async function resolveRemoteBranch(git: RunGit, name: string, expected: string): Promise<RemoteBranch> {
  const remotes = (await must(git, ["remote"])).split("\n");
  const remote = remotes.filter((remote) => name.startsWith(`${remote}/`)).sort((a, b) => b.length - a.length)[0];
  if (!remote) throw new Error("The remote is no longer configured.");
  return { remote, name: name.slice(remote.length + 1), expected };
}

async function reviewRemoteChange(git: RunGit, branch: RemoteBranch, next: string | null): Promise<void> {
  const urls = (await must(git, ["remote", "get-url", "--push", "--all", "--", branch.remote])).split("\n");
  const [url] = urls;
  if (!url || urls.length !== 1) throw new Error("A remote branch change requires exactly one push destination.");
  const ref = `refs/heads/${branch.name}`;
  const output = await must(git, ["ls-remote", "--symref", "--", url, "HEAD", ref, ...(next ? [next] : [])]);
  const lines = output.split("\n");
  const head = lines.find((line) => line.startsWith("ref: refs/heads/") && line.endsWith("\tHEAD"));
  if (!head) throw new Error("Could not identify the remote default branch.");
  if (head === `ref: ${ref}\tHEAD`) throw new Error("The remote default branch cannot be renamed or deleted.");
  if (!lines.includes(`${branch.expected}\t${ref}`))
    throw new Error("The remote branch changed or was deleted. Fetch and try again.");
  if (next && lines.some((line) => line.endsWith(`\t${next}`)))
    throw new Error("A branch with the new name already exists on the remote.");
}

async function checkout(git: RunGit, branch: RemoteBranch): Promise<string> {
  const tracking = `refs/remotes/${branch.remote}/${branch.name}`;
  const remoteRef = await must(git, ["show-ref", "--verify", "--hash", tracking]);
  if (remoteRef !== branch.expected) throw new Error("The remote-tracking branch changed. Refresh and try again.");
  const ref = `refs/heads/${branch.name}`;
  const branches = await must(git, ["for-each-ref", "--format=%(refname)%00%(upstream)", ref]);
  const local = branches.split("\n").find((line) => line.startsWith(`${ref}\0`));
  if (local && local !== `${ref}\0${tracking}`)
    throw new Error(`Local branch ${branch.name} already exists with a different upstream.`);
  await must(
    git,
    local ? ["switch", "--no-guess", "--", branch.name] : ["switch", "--track", "-c", branch.name, "--", tracking],
  );
  return `Checked out ${branch.name}, tracking ${branch.remote}/${branch.name}.`;
}

export async function runRemoteBranch(git: RunGit, operation: RemoteBranchOperation): Promise<string> {
  if (operation.kind === "checkout-remote") return checkout(git, operation);
  const ref = `refs/heads/${operation.name}`;
  const next = operation.kind === "rename-remote-branch" ? `refs/heads/${operation.next}` : null;
  if (next === ref) throw new Error("Enter a different branch name.");
  if (next) await must(git, ["check-ref-format", next]);
  await reviewRemoteChange(git, operation, next);
  const result = await git([
    "push",
    "--no-follow-tags",
    `--force-with-lease=${ref}:${operation.expected}`,
    ...(next ? ["--atomic", `--force-with-lease=${next}:`] : []),
    "--",
    operation.remote,
    ...(next ? [`${operation.expected}:${next}`] : []),
    `:${ref}`,
  ]);
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
  if (result.code !== 0) throw new Error(output || "The remote rejected the branch change.");
  return output;
}
