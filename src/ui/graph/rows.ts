import { Button, h_flex, v_flex } from "gpui-base";
import { type Context, div, type Element } from "gpui-kit";
import { authorRelative, type Commit, type CommitRef, type CommitRefKind } from "../../git/history.ts";
import type { IconName } from "../icons.ts";
import { shortCommit } from "../shell.ts";
import type { Color, Look, Palette } from "../theme.ts";
import { type CellSpan, displayWidth, spanElements, spansWidth, truncateToWidth } from "../widgets.ts";

const TIME_MIN_WIDTH = 56;
const TIME_WIDTH = 14;
const MIN_GRAPH_WIDTH = 3;
const MIN_SUBJECT_WIDTH = 12;
const REF_ACTIONS = {
  local: ["rename", "delete"],
  tag: ["rename", "delete"],
  remote: ["checkout", "rename", "delete"],
  stash: ["apply", "pop", "drop"],
  head: [],
  "remote-head": [],
  other: [],
} as const;

export type CommitRefAction = (typeof REF_ACTIONS)[CommitRefKind][number];

export function graphViewWidth(width: number): number {
  return Math.min(Math.max(Math.floor((width * 2) / 5), MIN_GRAPH_WIDTH), Math.max(0, width - 1));
}

function badgeStyle(
  kind: CommitRefKind,
  t: Palette,
): { icon?: IconName; symbol?: string; bg: Color; border: Color; color: Color } {
  const styles: Record<CommitRefKind, { icon?: IconName; symbol?: string; bg: Color; border: Color; color: Color }> = {
    head: { symbol: "●", bg: t.badgeHead, border: t.badgeHeadBorder, color: t.error },
    local: { icon: "branch", bg: t.badgeLocal, border: t.badgeLocalBorder, color: t.success },
    remote: { icon: "remote", bg: t.badgeRemote, border: t.badgeRemoteBorder, color: t.info },
    "remote-head": { icon: "remote", bg: t.badgeRemoteHead, border: t.badgeRemoteHeadBorder, color: t.azure },
    tag: { icon: "tag", bg: t.badgeTag, border: t.badgeTagBorder, color: t.warning },
    stash: { symbol: "◆", bg: t.badgeOther, border: t.badgeOtherBorder, color: t.accentText },
    other: { symbol: "◆", bg: t.badgeOther, border: t.badgeOtherBorder, color: t.accentText },
  };
  return styles[kind];
}

function badgeSpan(reference: CommitRef, t: Palette, name = reference.name): CellSpan {
  const { icon, symbol, bg, border, color } = badgeStyle(reference.kind, t);
  return icon ? { text: ` ${name} `, icon, bg, border, color } : { text: ` ${symbol} ${name} `, bg, border, color };
}

const BADGE_GAP: CellSpan = { text: " " };

function badgeSpans(references: readonly CommitRef[], width: number, t: Palette): CellSpan[] {
  const visible: CellSpan[] = [];
  let remaining = width;
  for (const reference of references) {
    const badge = badgeSpan(reference, t);
    const cost = spansWidth([badge, BADGE_GAP]);
    if (cost > remaining) {
      const nameWidth = remaining - spansWidth([badgeSpan(reference, t, ""), BADGE_GAP]);
      if (nameWidth > 1) visible.push(badgeSpan(reference, t, truncateToWidth(reference.name, nameWidth)), BADGE_GAP);
      break;
    }
    visible.push(badge, BADGE_GAP);
    remaining -= cost;
  }
  return visible;
}

export function commitRefList(
  look: Look,
  references: readonly CommitRef[],
  edit: (action: CommitRefAction, reference: CommitRef, cx: Context) => void,
): Element {
  return v_flex()
    .id("git-graph-ref-list")
    .min_w(0)
    .min_h(0)
    .flex_1()
    .gap(4)
    .overflow_y_scroll()
    .whitespace_nowrap()
    .children(
      references.map((reference, index) => {
        const available = REF_ACTIONS[reference.kind];
        return h_flex()
          .flex_none()
          .min_w(0)
          .gap(6)
          .items_center()
          .child(
            h_flex()
              .id(`git-graph-ref-name-${index}`)
              .flex_1()
              .min_w(0)
              .overflow_x_scroll()
              .children(spanElements(look, [badgeSpan(reference, look.t)])),
          )
          .children(
            available.map((action) =>
              Button.new(`git-graph-ref-${action}-${index}`)
                .flex_none()
                .px(6)
                .text_color(action === "delete" || action === "drop" ? look.t.error : look.t.accentText)
                .hover((style) => style.bg(look.t.hover))
                .child(action.charAt(0).toUpperCase() + action.slice(1))
                .on_click((_, cx) => {
                  cx.stop_propagation();
                  edit(action, reference, cx);
                }),
            ),
          );
      }),
    );
}

function subjectSpans(prose: string, t: Palette): CellSpan[] {
  const spans: CellSpan[] = [];
  let cursor = 0;
  for (const match of prose.matchAll(/#\d+/g)) {
    const start = match.index ?? 0;
    if (cursor < start) spans.push({ text: prose.slice(cursor, start) });
    spans.push({ text: match[0], color: t.reference, bold: true });
    cursor = start + match[0].length;
  }
  if (cursor < prose.length) spans.push({ text: prose.slice(cursor) });
  return spans;
}

export interface CommitText {
  width: number;
  gutter: number;
  nowSeconds: number;
  bold: boolean;
}

function line(
  look: Look,
  left: CellSpan[],
  right: CellSpan | null,
  bold: boolean,
  refMenu?: { index: number; open: (cx: Context) => void },
): Element {
  const elements = spanElements(look, left);
  if (refMenu) {
    elements[refMenu.index]
      ?.id("git-graph-ref-menu")
      .accessibility_label("Open commit refs")
      .cursor_pointer()
      .hover((style) => style.bg(look.t.hover))
      .on_click((_, cx) => {
        cx.stop_propagation();
        refMenu.open(cx);
      });
  }
  return h_flex()
    .h(look.row)
    .min_w(0)
    .flex_1()
    .overflow_hidden()
    .whitespace_nowrap()
    .when(bold, (el) => el.font_weight(700))
    .child(h_flex().flex_1().min_w(0).overflow_hidden().children(elements))
    .when(!!right, (el) => el.children(spanElements(look, right ? [right] : [])).child(div().flex_none().w(look.cell)));
}

export function commitTitle(look: Look, commit: Commit, text: CommitText, openRefs: (cx: Context) => void): Element {
  const textWidth = Math.max(0, text.width - text.gutter);
  const time =
    commit.sha && text.width >= TIME_MIN_WIDTH
      ? truncateToWidth(authorRelative(commit, text.nowSeconds), TIME_WIDTH)
      : "";
  const timeWidth = time ? displayWidth(time) + 2 : 0;
  const subjectWidth = Math.max(0, textWidth - timeWidth);
  if (!commit.sha)
    return line(
      look,
      [{ text: truncateToWidth("Uncommitted changes", subjectWidth), color: look.t.hint, bold: true }],
      null,
      text.bold,
    );

  const menu: CellSpan = {
    text: "[...]",
    bg: look.t.badgeOther,
    border: look.t.badgeOtherBorder,
    color: look.t.accentText,
  };
  const hasRefs = commit.refs.length > 0;
  const menuWidth = hasRefs ? spansWidth([menu, BADGE_GAP]) : 0;
  const badgeBudget = Math.min(subjectWidth - MIN_SUBJECT_WIDTH, Math.floor(subjectWidth / 2));
  const badges = badgeSpans(commit.refs, Math.max(0, badgeBudget - menuWidth), look.t);
  const prefix = hasRefs ? [...badges, menu, BADGE_GAP] : badges;
  return line(
    look,
    [...prefix, ...subjectSpans(truncateToWidth(commit.subject, subjectWidth - spansWidth(prefix)), look.t)],
    time ? { text: time, color: look.t.hint } : null,
    text.bold,
    hasRefs ? { index: badges.length, open: openRefs } : undefined,
  );
}

export function commitDetail(look: Look, commit: Commit, text: CommitText): Element {
  const textWidth = Math.max(0, text.width - text.gutter);
  if (!commit.sha)
    return line(look, [{ text: truncateToWidth("Working tree", textWidth), color: look.t.muted }], null, false);
  const sha = truncateToWidth(shortCommit(commit.sha), textWidth);
  const author = truncateToWidth(commit.authorName, Math.max(0, textWidth - displayWidth(sha) - 2));
  return line(
    look,
    [{ text: sha, color: look.t.accentText }],
    author ? { text: author, color: look.t.secondary } : null,
    false,
  );
}
