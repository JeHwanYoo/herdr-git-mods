import type { AsyncContext, Context } from "gpui-kit";
import type { RebaseTarget } from "../git/rebase.ts";
import type { BranchTarget } from "../git/ref-operations.ts";
import { type RemoteBranch, resolveRemoteBranch } from "../git/remote-branches.ts";
import {
  checkStash,
  type GitOperation,
  operationPreview,
  RefChangedError,
  ReviewedOperation,
  readTagObject,
  recoveryCommands,
  reviewGraphBranchAction,
} from "../git/workflows.ts";
import type { ChangesTab } from "./changes.ts";
import { BranchManager, openNamePrompt } from "./commands/branch.ts";
import {
  COMMANDS,
  type CommandContext,
  type CommandId,
  progressLabel,
  RESULT_NAMES,
  statusLabel,
  TITLES,
  unavailable,
} from "./commands/catalog.ts";
import { CommitDialog } from "./commands/commit.ts";
import { openConfirm } from "./commands/confirm.ts";
import { type CommandHost, errorMessage, type OperationDone } from "./commands/host.ts";
import { RebaseEditor } from "./commands/rebase.ts";
import { openAddRemote, RemoteList } from "./commands/remote.ts";
import { ResetFlow } from "./commands/reset.ts";
import { type ResultLine, showResult, showResultLines } from "./commands/result.ts";
import { type TargetCommand, TargetPicker } from "./commands/target.ts";
import { ModUpdate } from "./commands/update.ts";
import type { FilesTab } from "./explorer.ts";
import type { GraphTab } from "./graph.ts";
import type { PickerRow } from "./overlay.ts";
import type { AppShortcut, CommandHandler, GraphAction, QuickAction, QuickActionState, Services } from "./shell.ts";
import { DIALOG } from "./theme.ts";
import type { WorkspacesBox } from "./workspaces.ts";

type GraphBranchTarget = { reference: string; expected: string; protectDefault: boolean };

const STASH_DIALOG = {
  apply: {
    title: "Apply stash",
    lines: ["Apply stash@{0} to the working tree?", "The stash entry will be kept."],
    primary: "[Enter] Apply",
    command: "stash",
    kind: "stash-apply",
  },
  pop: {
    title: "Pop stash",
    lines: ["Pop stash@{0} into the working tree?", "Removes the stash entry if it applies cleanly."],
    primary: "[Enter] Pop",
    command: "stash-pop",
    kind: "stash-pop",
  },
  drop: {
    title: "Drop stash",
    lines: ["Drop stash@{0}?", "The stashed changes will be permanently deleted."],
    primary: "[Enter] Drop",
    command: "stash",
    kind: "stash-drop",
  },
} as const;

const QUICK: Record<QuickAction, CommandId> = {
  fetch: "fetch",
  pull: "pull",
  commit: "commit",
  push: "push",
  branch: "branches",
  stash: "stash-changes",
};

const GRAPH: Record<GraphAction, CommandId> = {
  checkout: "checkout",
  rebase: "rebase",
  "cherry-pick": "cherry-pick",
  revert: "revert",
  reset: "reset",
  "copy-sha": "copy-sha",
};

const CONFIRMED: readonly CommandId[] = [
  "discard-all",
  "pull",
  "push",
  "cherry-pick",
  "revert",
  "stash-changes",
  "stash-pop",
];

export interface CommandTargets {
  changes: ChangesTab;
  graph: GraphTab;
  files: FilesTab;
  workspaces: WorkspacesBox;
}

function listStatus(query: string, count: number): string {
  if (!query) return "";
  if (count === 0) return "No matching commands";
  return count === 1 ? "1 matching command" : `${count} matching commands`;
}

function pullLines(preview: string, output: string, success: boolean): ResultLine[] {
  const lines: ResultLine[] = [{ text: preview, tone: "accent", bold: true }, { text: "" }];
  for (const line of output.split("\n")) {
    if (!success) lines.push({ text: line, tone: "error" });
    else if (line.startsWith("Updating ") || line === "Fast-forward" || line === "Already up to date.")
      lines.push({ text: line, tone: "success", bold: true });
    else lines.push({ text: line });
  }
  return lines;
}

export class Commands implements CommandHandler, CommandHost {
  private running: CommandId | null = null;
  readonly update: ModUpdate;

  constructor(
    readonly services: Services,
    private readonly targets: CommandTargets,
  ) {
    this.update = new ModUpdate(services.overlay);
  }

  release(): void {
    this.running = null;
    this.update.release();
  }

  context(): CommandContext {
    const repository = this.services.repository();
    const facts = this.services.facts();
    const ready = repository?.state === "ready" ? repository : null;
    return {
      repository: ready !== null,
      remotes: facts.remotes,
      branch: ready?.branch.name ?? null,
      upstream: ready?.branch.upstream ?? null,
      changes: (ready?.files.length ?? 0) > 0,
      staged: ready?.files.some((file) => file.staged !== null && file.staged !== "conflict") ?? false,
      stash: facts.stash,
      head: facts.head,
      selected: this.services.selectedCommit(),
    };
  }

  fail(name: string, message: string, cx?: AsyncContext): void {
    showResult(this.services.overlay, name, false, message, undefined, cx);
  }

  private rows(query: string): PickerRow[] {
    const context = this.context();
    return COMMANDS.filter((id) => TITLES[id].toLowerCase().includes(query)).map((id) => {
      const reason = unavailable(id, context);
      return {
        id,
        label: TITLES[id],
        status: (id === "update" ? this.update.status() : null) ?? statusLabel(reason),
        disabled: reason !== null,
      };
    });
  }

  openPalette(cx: Context): void {
    this.services.overlay.open({
      kind: "picker",
      title: "Commands",
      width: DIALOG.wide,
      columns: { label: "Command", status: "Status", width: 42 },
      rows: (query) => this.rows(query),
      footer: (query, count) => listStatus(query, count),
      primary: "[Enter] Run",
      secondary: "[Esc] Close",
      onChoose: (row, cx) => this.dispatch(row.id as CommandId, cx),
    });
    cx.notify();
  }

  quickAction(action: QuickAction, cx: Context): void {
    if (action === "stash") this.openStash(cx);
    else this.dispatch(QUICK[action], cx);
  }

  quickActionState(action: QuickAction): QuickActionState {
    const id = QUICK[action];
    const busy = this.services.busy();
    const context = this.context();
    return {
      enabled: action === "stash" ? this.services.repository()?.state === "ready" : unavailable(id, context) === null,
      running: busy && this.running === id ? progressLabel(id) : null,
      primary: action === "commit" && context.staged,
    };
  }

  shortcut(shortcut: AppShortcut, cx: Context): boolean {
    if (shortcut === "workspace") this.targets.workspaces.manage(cx);
    else if (shortcut === "files-search") {
      if (this.services.activeTab() === "files") this.targets.files.shortcut("files-search");
      else {
        this.services.setTab("changes", cx);
        this.targets.changes.openFilesSearch(cx);
      }
    } else if (shortcut in QUICK) this.quickAction(shortcut as QuickAction, cx);
    else if (this.services.activeTab() !== "graph") return false;
    else if (shortcut === "actions") this.openCommitActions();
    else if (shortcut in GRAPH) this.graphAction(shortcut as GraphAction, cx);
    else return false;
    return true;
  }

  private graphAction(action: GraphAction, cx: AsyncContext): void {
    const context = this.context();
    const id = GRAPH[action];
    if (!context.selected) {
      this.fail(RESULT_NAMES[id], "no commit selected");
      return;
    }
    this.dispatch(id, cx);
  }

  private openCommitActions(): void {
    const sha = this.services.selectedCommit();
    if (!sha) return;
    const context = this.context();
    const ids: CommandId[] = [
      "branch-at-commit",
      "tag",
      "rebase",
      "interactive-rebase",
      "checkout",
      "cherry-pick",
      "revert",
      "reset",
      "copy-sha",
    ];
    this.services.overlay.open({
      kind: "picker",
      title: "Commit actions",
      search: false,
      rows: ids.map((id) => ({ id, label: TITLES[id], disabled: unavailable(id, context) !== null })),
      footer: sha.slice(0, 8),
      primary: "[Enter] Continue",
      onChoose: (row, cx) => this.dispatch(row.id as CommandId, cx),
    });
  }

  private openStash(cx: AsyncContext): void {
    if (this.services.repository()?.state !== "ready") {
      this.fail(RESULT_NAMES["stash-changes"], "not a Git repository", cx);
      return;
    }
    const context = this.context();
    this.services.overlay.open({
      kind: "picker",
      title: "Stash",
      width: DIALOG.medium,
      search: false,
      rows: (["stash-changes", "stash-pop"] as const).map((id) => {
        const reason = unavailable(id, context);
        return { id, label: TITLES[id], status: statusLabel(reason), disabled: reason !== null };
      }),
      footer: "Choose a stash operation",
      primary: "[Enter] Continue",
      onChoose: (row, cx) => this.dispatch(row.id as CommandId, cx),
    });
  }

  private openResetFlow(target: BranchTarget, cx: AsyncContext): void {
    const { branch, head } = this.context();
    if (!branch || !head) {
      this.fail(RESULT_NAMES.reset, "Checkout a branch before resetting", cx);
      return;
    }
    new ResetFlow(this, { branch, head, target }, cx).open();
  }

  private openRebaseEditor(target: RebaseTarget, cx: AsyncContext): void {
    new RebaseEditor(this, cx).open(target, cx);
  }

  private openTarget(id: TargetCommand, cx: AsyncContext): void {
    const context = this.context();
    const commit = context.selected ?? (id === "interactive-rebase" || id === "reset" ? context.head : null);
    if (!commit || !context.repository) return;
    new TargetPicker(this, id, commit, {
      rebase: (target, cx) => this.openRebaseEditor(target, cx),
      reset: (target, cx) => this.openResetFlow(target, cx),
    }).open(cx);
  }

  editGraphRemote(action: "checkout" | "rename" | "delete", name: string, commit: string, cx: Context): void {
    const { overlay } = this.services;
    const git = this.services.git();
    if (!git) return;
    const context = this.services.context();
    const opened = overlay.current();
    const current = () => context === this.services.context();
    const stillOpen = () => current() && opened === overlay.current();
    cx.spawn(async (cx) => {
      try {
        const branch = await resolveRemoteBranch(git, name, commit);
        if (!stillOpen()) return;
        if (action === "rename") this.openRemoteRename(branch, current);
        else this.confirmRemoteBranch(action, branch, current);
      } catch (error) {
        if (!stillOpen()) return;
        this.fail("Remote branch", errorMessage(error), cx);
      }
      cx.notify();
    });
  }

  private openRemoteRename(branch: RemoteBranch, current: () => boolean): void {
    this.services.overlay.open({
      kind: "form",
      title: "Rename remote branch",
      lines: [
        `Renames ${branch.name} on ${branch.remote}.`,
        "Local branches and their upstream settings are unchanged.",
      ],
      fields: [{ label: "New branch name", value: branch.name }],
      primary: "[Enter] Rename",
      onSubmit: ([value], cx) => {
        if (!current()) return "The repository changed.";
        const next = value?.trim();
        if (!next || next === branch.name) return "Enter a different branch name.";
        this.run("branches", { ...branch, kind: "rename-remote-branch", next }, cx);
        return null;
      },
    });
  }

  private confirmRemoteBranch(action: "checkout" | "delete", branch: RemoteBranch, current: () => boolean): void {
    const checkout = action === "checkout";
    const ref = `${branch.remote}/${branch.name}`;
    this.services.overlay.open({
      kind: "confirm",
      title: checkout ? "Checkout remote branch" : "Delete remote branch",
      lines: checkout
        ? [`Checkout ${ref}?`, `Creates or switches to a local branch tracking ${ref}.`]
        : [`Delete ${branch.name} on ${branch.remote}?`, "Local branches are unchanged."],
      primary: checkout ? "[Enter] Checkout" : "[Enter] Delete",
      onConfirm: (cx) => {
        if (!current()) return;
        this.run(
          checkout ? "checkout" : "branches",
          {
            ...branch,
            kind: checkout ? "checkout-remote" : "delete-remote-branch",
          },
          cx,
        );
      },
    });
  }

  editGraphStash(action: "apply" | "pop" | "drop", commit: string, cx: Context): void {
    const { overlay } = this.services;
    const git = this.services.git();
    if (!git) return;
    const context = this.services.context();
    const opened = overlay.current();
    const current = () => context === this.services.context();
    const stillOpen = () => current() && opened === overlay.current();
    const dialog = STASH_DIALOG[action];
    cx.spawn(async (cx) => {
      try {
        await checkStash(git, commit);
        if (!stillOpen()) return;
        overlay.open({
          kind: "confirm",
          title: dialog.title,
          lines: [...dialog.lines],
          primary: dialog.primary,
          onConfirm: (cx) => {
            if (current()) this.run(dialog.command, { kind: dialog.kind, expected: commit }, cx);
          },
        });
      } catch (error) {
        if (!stillOpen()) return;
        if (error instanceof RefChangedError) this.services.refresh("history", cx);
        this.fail(dialog.title, errorMessage(error), cx);
      }
      cx.notify();
    });
  }

  editGraphTag(action: "rename" | "delete", name: string, commit: string, cx: Context): void {
    const { overlay } = this.services;
    const git = this.services.git();
    if (!git) return;
    const context = this.services.context();
    const opened = overlay.current();
    const current = () => context === this.services.context();
    const stillOpen = () => current() && opened === overlay.current();
    cx.spawn(async (cx) => {
      try {
        const expected = await readTagObject(git, name, commit);
        if (!stillOpen()) return;
        if (action === "delete") {
          overlay.open({
            kind: "confirm",
            title: "Delete local tag",
            lines: [`Delete the local tag ${name}?`],
            primary: "[Enter] Delete",
            onConfirm: (cx) => {
              if (current()) this.run("tag", { kind: "delete-tag", name, expected }, cx);
            },
          });
        } else this.openGraphTagRename(name, expected, current);
      } catch (error) {
        if (!stillOpen()) return;
        if (error instanceof RefChangedError) this.services.refresh("history", cx);
        this.fail(action === "delete" ? "Delete tag" : "Rename tag", errorMessage(error), cx);
      }
      cx.notify();
    });
  }

  private openGraphTagRename(name: string, expected: string, current: () => boolean): void {
    this.services.overlay.open({
      kind: "form",
      title: "Rename local tag",
      fields: [{ label: "Name", value: name }],
      onSubmit: ([value], cx) => {
        if (!current()) return "The repository changed.";
        const next = value?.trim();
        if (!next) return "Enter a tag name.";
        if (next === name) return "Enter a different tag name.";
        this.run("tag", { kind: "rename-tag", name, next, expected }, cx);
        return null;
      },
    });
  }

  editGraphBranch(action: "rename" | "delete", name: string, commit: string, cx: Context): void {
    const { overlay } = this.services;
    const git = this.services.git();
    if (!git) return;
    const context = this.services.context();
    const opened = overlay.current();
    const target = { reference: `refs/heads/${name}`, expected: commit, protectDefault: true };
    const kind = action === "delete" ? "delete-branch" : "rename-branch";
    const stillOpen = () => context === this.services.context() && opened === overlay.current();
    cx.spawn(async (cx) => {
      try {
        const review = await reviewGraphBranchAction(git, { kind, ...target });
        if (!stillOpen()) return;
        if (action === "delete") this.openGraphBranchDelete(name, target, context, review);
        else this.openGraphBranchRename(name, target, context);
      } catch (error) {
        if (!stillOpen()) return;
        if (error instanceof RefChangedError) this.services.refresh("history", cx);
        this.fail(action === "delete" ? "Delete branch" : "Rename branch", errorMessage(error), cx);
      }
      cx.notify();
    });
  }

  private openGraphBranchDelete(
    name: string,
    target: GraphBranchTarget,
    context: string,
    { needsForce, worktree }: { needsForce: boolean; worktree?: string },
  ): void {
    const title = worktree ? "Remove worktree and delete branch" : "Delete branch";
    const deleteLabel = needsForce ? "Force delete" : "Delete";
    const lines = worktree ? [`Remove this worktree and delete ${name}?`, worktree] : [`Delete ${name}?`];
    if (needsForce) lines.push("The branch is not fully merged. Its commits may lose their branch reference.");
    this.services.overlay.open({
      kind: "confirm",
      title: needsForce && !worktree ? "Force delete branch" : title,
      lines,
      primary: worktree ? `[Enter] Remove and ${deleteLabel.toLowerCase()}` : `[Enter] ${deleteLabel}`,
      onConfirm: (cx) => {
        if (context !== this.services.context()) return;
        this.run("branches", { kind: "delete-branch", ...target, force: needsForce, removeWorktree: worktree }, cx);
      },
    });
  }

  private openGraphBranchRename(name: string, target: GraphBranchTarget, context: string): void {
    this.services.overlay.open({
      kind: "form",
      title: "Rename branch",
      fields: [{ label: "Name", value: name }],
      onSubmit: ([value], cx) => {
        if (context !== this.services.context()) return "The repository changed.";
        const next = value?.trim();
        if (!next) return "Enter a branch name.";
        if (next === name) return "Enter a different branch name.";
        this.run("branches", { kind: "rename-branch", ...target, name: next }, cx);
        return null;
      },
    });
  }

  confirm(command: CommandId, operation: GitOperation, cx: AsyncContext): void {
    openConfirm(this, command, operation, cx);
  }

  run(command: CommandId, operation: GitOperation, cx: AsyncContext, done?: OperationDone): void {
    const services = this.services;
    if (services.busy()) {
      this.fail("Action", "Wait for the current Git operation.", cx);
      return;
    }
    const git = services.git();
    if (!git) {
      this.fail(RESULT_NAMES[command], "Not a Git repository", cx);
      return;
    }
    const context = services.context();
    this.running = command;
    cx.spawn(async (cx) => {
      let reviewed: ReviewedOperation;
      try {
        reviewed = await ReviewedOperation.review(git, operation);
      } catch (error) {
        this.fail(RESULT_NAMES[command], errorMessage(error), cx);
        cx.notify();
        return;
      }
      services.mutate(
        context,
        progressLabel(command),
        async (git, cx) => {
          let output: string;
          let success = true;
          try {
            output = await reviewed.run(git);
          } catch (error) {
            success = false;
            const recovery = recoveryCommands(operation);
            output = `${errorMessage(error)}${recovery ? `\n\nResolve conflicts, then use: ${recovery}` : ""}`;
          }
          if (!done?.(success, output, cx)) this.report(command, operation, success, output, cx);
          if (!success) throw new Error(output.split("\n")[0] ?? output);
        },
        cx,
      );
      cx.notify();
    });
  }

  private report(
    command: CommandId,
    operation: GitOperation,
    success: boolean,
    output: string,
    cx: AsyncContext,
  ): void {
    const overlay = this.services.overlay;
    const preview = operationPreview(operation);
    if (success && operation.kind === "remove-remote") {
      new RemoteList(this, cx).open(cx);
      return;
    }
    if (operation.kind === "pull") {
      showResultLines(
        overlay,
        `Pull ${success ? "complete" : "failed"}`,
        success,
        pullLines(preview, output, success),
        cx,
      );
      return;
    }
    const title =
      success && command === "commit" ? "✓ Committed" : `${RESULT_NAMES[command]} ${success ? "complete" : "failed"}`;
    const lines: ResultLine[] = [{ text: preview, tone: "accent", bold: true }, { text: "" }];
    for (const text of output.split("\n")) lines.push({ text, tone: success ? "text" : "error" });
    showResultLines(overlay, title, success, lines, cx);
  }

  private operation(id: CommandId): GitOperation | string {
    const context = this.context();
    switch (id) {
      case "discard-all":
        return context.head ? { kind: "discard-tracked", head: context.head } : "no HEAD commit to restore";
      case "fetch":
        return { kind: "fetch" };
      case "pull":
        return { kind: "pull" };
      case "push": {
        const remote = context.remotes[0];
        if (!remote) return "no remotes configured";
        return context.branch ? { kind: "push", force: false, remote, branch: context.branch } : "detached HEAD";
      }
      case "stash-changes":
        return { kind: "stash" };
      case "stash-pop":
        return { kind: "stash-pop" };
      default:
        return "operation is unavailable";
    }
  }

  private flows(id: CommandId, cx: AsyncContext): boolean {
    const flows: Partial<Record<CommandId, () => void>> = {
      update: () => this.update.open(cx),
      refresh: () => this.services.refresh("repository", cx),
      "switch-repository": () => this.targets.workspaces.manage(cx),
      reset: () => this.openTarget("reset", cx),
      "copy-sha": () => this.targets.graph.copySha(cx),
      commit: () => new CommitDialog(this, cx).open(),
      stash: () => this.openStash(cx),
      "add-remote": () => openAddRemote(this),
      "show-remotes": () => new RemoteList(this, cx).open(cx),
      branches: () => new BranchManager(this, cx).open(cx),
      checkout: () => this.openTarget("checkout", cx),
      rebase: () => this.openTarget("rebase", cx),
      "interactive-rebase": () => this.openTarget("interactive-rebase", cx),
      "cherry-pick": () => this.openTarget("cherry-pick", cx),
      revert: () => this.openTarget("revert", cx),
      "branch-at-head": () => openNamePrompt(this, "branch-at-head"),
      "branch-at-commit": () => openNamePrompt(this, "branch-at-commit"),
      tag: () => openNamePrompt(this, "tag"),
    };
    const flow = flows[id];
    flow?.();
    return flow !== undefined;
  }

  dispatch(id: CommandId, cx: AsyncContext): void {
    if (this.services.busy() && id !== "switch-repository") {
      this.fail("Action", "Wait for the current Git operation.", cx);
      return;
    }
    const reason = unavailable(id, this.context());
    if (reason) {
      this.fail(RESULT_NAMES[id], reason, cx);
      return;
    }
    if (!this.flows(id, cx)) {
      const operation = this.operation(id);
      if (typeof operation === "string") this.fail(RESULT_NAMES[id], `${TITLES[id]}: ${operation}`, cx);
      else if (CONFIRMED.includes(id)) this.confirm(id, operation, cx);
      else this.run(id, operation, cx);
    }
    cx.notify();
  }
}
