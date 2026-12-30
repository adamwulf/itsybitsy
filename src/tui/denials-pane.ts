/**
 * The DENIALS pane's list (SPEC §8.10): one row per unique tool call, path or
 * domain, with its count, in a section for each kind. A row's mark says whether
 * it is still denied, selected for the next sandbox refresh, approved since (the
 * agent's current policy allows it), or cannot be approved here. The right pane
 * owns loading and scrolling; this holds the cursor and the selection.
 */
import { approvalLabel, approvalRefused, covers, groupDenials, isApproved, mergedApprovals, widerPath, withApprovals, type AgentPolicy, type Approval, type DenialGroup, type DenialSection } from "../denial-groups";
import type { Agent, DenialEntry } from "../agents";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { BOLD, CYAN, DIM, GREEN, RESET, YELLOW } from "./colors";
import { wordWrapLines, wrapLines } from "./wrap";

export interface DenialsView {
  /** Pinned above the list. */
  header: string[];
  /** Without the cursor, which shownRows draws. */
  rows: string[];
  entries: DenialsViewEntry[];
}

interface DenialsViewEntry {
  /** The entry's rows, `end` exclusive; `top` is its section's heading when it is the first in it. */
  top: number;
  start: number;
  end: number;
  /** Its state mark, 3 columns wide. */
  mark: string;
}

const CURSOR = ` ${BOLD}${CYAN}▸${RESET} `;

/** The agent's policy, or why nothing can be approved for it here: no row then shows as approved. */
export type DenialsPolicy = { policy: AgentPolicy; refusal: null } | { policy: null; refusal: string };

/** A remote agent's: its policy is on its own machine. */
export const REMOTE_DENIALS_POLICY: DenialsPolicy = { policy: null, refusal: "Approve a remote agent's denials on its own machine" };

/** A coordinator reset reuses the directory and id, but its new conversation
 * must never inherit pending approvals or cached log reads. */
export function localDenialsKey({ repoPath, id, meta }: Agent): string {
  const key = `${repoPath}\0${id}`;
  return meta.agentType === REPO_COORDINATOR_TYPE
    ? `${key}\0${meta.created_epoch}\0${meta.codex_session_id ?? meta.session_id}\0${meta.transcript?.sessionId ?? ""}`
    : key;
}

/** Tells approvals apart; two labels can look the same. */
const approvalKey = (approval: Approval): string => JSON.stringify(approval);

const LOADING: DenialsPolicy = { policy: null, refusal: "The denials are still loading" };

export class DenialsPane {
  /** j/k, Space and Enter act on this list. */
  focused = false;
  /** Agents (localDenialsKey) whose approvals are being applied: a held Enter must not restart one twice. */
  readonly applying = new Set<string>();
  private agentKey: string | null = null;
  private entries: readonly DenialEntry[] | null = null;
  private policy: DenialsPolicy = LOADING;
  private groups: DenialGroup[] = [];
  private approved = new Set<string>();
  private cursorKey: string | null = null;
  /** Each agent's selection, by group key, so that looking at another agent keeps it. */
  private readonly selections = new Map<string, Map<string, Approval>>();
  private cache: { key: string; view: DenialsView } | null = null;
  /** Counts the changes to what the rows show; the cursor is not one. */
  private version = 0;

  /** Show nothing until the selected agent's denials are read: the keys must not act on the last agent's. */
  clear(): void {
    if (this.agentKey === null) return;
    this.setDenials("", [], LOADING);
    this.agentKey = null;
  }

  setDenials(agentKey: string, entries: readonly DenialEntry[], policy: DenialsPolicy): void {
    if (agentKey === this.agentKey && entries === this.entries && policy === this.policy) return;
    if (agentKey !== this.agentKey) this.cursorKey = null;
    // A new denial goes on top: keep a focused cursor on the row the user sees it on.
    else if (this.focused) this.cursorKey ??= this.groups[0]?.key ?? null;
    this.agentKey = agentKey;
    this.entries = entries;
    this.policy = policy;
    this.groups = groupDenials(entries);
    const current = policy.policy;
    this.approved = new Set(current ? this.groups.filter(group => isApproved(group, current)).map(group => group.key) : []);
    if (current) this.groups = this.groups.map(group => this.approved.has(group.key) ? group : approvable(group, current));
    // Enter must approve nothing that no row shows as selected, or that no longer opens its row.
    const selectable = new Map(this.groups.filter(group => !this.approved.has(group.key) && group.approvals.length > 0).map(group => [group.key, group]));
    const selection = this.selections.get(agentKey);
    for (const [key, approval] of selection ?? []) {
      const group = selectable.get(key);
      if (!group || (current && !isApproved(group, withApprovals([approval], current)))) selection!.delete(key);
    }
    this.version++;
  }

  private get selection(): Map<string, Approval> {
    const key = this.agentKey ?? "";
    let selection = this.selections.get(key);
    if (!selection) this.selections.set(key, selection = new Map());
    return selection;
  }

  private get cursorIndex(): number {
    return Math.max(0, this.groups.findIndex(group => group.key === this.cursorKey));
  }

  /** Move the cursor by `delta` rows, ±Infinity to an end; false when there is no row to move to. */
  move(delta: number): boolean {
    if (this.groups.length === 0) return false;
    this.cursorKey = this.groups[Math.min(this.groups.length - 1, Math.max(0, this.cursorIndex + delta))]!.key;
    return true;
  }

  /** The cursor's entry in `view`, or null when there is none. */
  cursorEntry({ entries }: DenialsView): DenialsViewEntry | null {
    return entries[this.cursorIndex] ?? null;
  }

  /** After a scroll: bring a cursor that is out of the rows `from`..`to` (exclusive) to the nearest entry in them. */
  followScroll(view: DenialsView, from: number, to: number): void {
    const shows = ({ start, end }: DenialsViewEntry) => end > from && start < to;
    const at = this.cursorEntry(view);
    if (!at || shows(at)) return;
    const index = at.end <= from ? view.entries.findIndex(shows) : view.entries.findLastIndex(shows);
    this.cursorKey = this.groups[index]?.key ?? this.cursorKey;
  }

  /** The rows `from`..`to` (exclusive), with the cursor. An entry that starts above them has its mark on its first row here. */
  shownRows(view: DenialsView, from: number, to: number): string[] {
    const shown = view.rows.slice(from, to);
    // An entry's first row has 3 blank columns before its mark, the others 7.
    const cut = view.entries.find(({ start, end }) => start < from && end > from);
    if (cut && shown.length > 0) shown[0] = `   ${cut.mark} ${shown[0]!.slice(7)}`;
    const at = this.focused ? this.cursorEntry(view) : null;
    if (at && at.end > from && at.start < to) {
      const row = Math.max(at.start - from, 0);
      shown[row] = CURSOR + shown[row]!.slice(3);
    }
    return shown;
  }

  /**
   * Space: step the cursor's row through its approvals, narrowest first, then
   * back to none. A path goes up one folder at a time. Returns why the row
   * cannot be selected, or null.
   */
  cycle(): string | null {
    if (!this.policy.policy) return this.policy.refusal;
    const group = this.groups[this.cursorIndex];
    if (!group) return "No denial to select";
    this.cursorKey = group.key;
    if (this.approved.has(group.key)) return "Already approved for this agent";
    if (group.approvals.length === 0) return `Cannot be approved here: ${group.blocked}`;
    // By key: a reload parses the approvals anew.
    const current = this.selection.get(group.key);
    const index = current ? group.approvals.findIndex(approval => approvalKey(approval) === approvalKey(current)) : -1;
    const next = current?.kind === "path" ? widerPath(group, current, this.policy.policy) : group.approvals[index + 1];
    if (next) this.selection.set(group.key, next);
    else this.selection.delete(group.key);
    this.version++;
    return null;
  }

  /** Why nothing can be approved for the agent on screen, or null. */
  get refusal(): string | null {
    return this.policy.refusal;
  }

  /** What Confirm approves for an agent, without what another of its selections covers. */
  selectedFor(agentKey: string): Approval[] {
    return mergedApprovals([...this.selections.get(agentKey)?.values() ?? []]);
  }

  /** A widened pattern can represent multiple calls. Recheck each actual
   * selection against the coordinator's latest denies at confirmation. */
  selectedTools(agentKey: string) {
    if (agentKey !== this.agentKey) return [];
    return this.groups.flatMap(group =>
      group.subject.kind === "tool" && this.selection.has(group.key) ? [group.subject] : []);
  }

  /** Drop approvals that were made from an agent's selection, whichever agent shows now. */
  deselect(agentKey: string, approvals: readonly Approval[]): void {
    const selection = this.selections.get(agentKey);
    for (const [key, approval] of selection ?? []) if (approvals.some(done => covers(done, approval))) selection!.delete(key);
    this.version++;
  }

  view(width: number, counts: { total: number; alerts: number }): DenialsView {
    const key = `${this.version}:${width}:${this.focused}:${counts.total}:${counts.alerts}`;
    if (this.cache?.key !== key) this.cache = { key, view: this.build(width, counts) };
    return this.cache.view;
  }

  private build(width: number, { total, alerts }: { total: number; alerts: number }): DenialsView {
    const wrap = (line: string, indent: string, wrapper = wordWrapLines) =>
      wrapper(line, Math.max(1, width - 1 - indent.length)).map((row, i) => (i === 0 ? " " : ` ${indent}`) + row);
    const selected = this.selectedFor(this.agentKey ?? "");
    // The counts are of log lines, and one line can stand for several denials:
    // how many is known only for the lines listed here.
    const listed = this.entries?.length ?? 0;
    const repeats = this.groups.reduce((sum, group) => sum + group.count, 0) - listed;
    const denied = this.groups.filter(group => !this.approved.has(group.key));
    const refused = denied.filter(group => group.approvals.length === 0).length;
    const summary = [
      `${listed < total ? `${total - alerts} denial log line(s)` : `${total - alerts + repeats} denial(s)`}${alerts ? `, ${alerts} collector alert(s)` : ""}`,
      `${this.groups.length} unique`,
      ...(this.policy.policy ? [
        `${denied.length - refused} still denied`,
        `${this.approved.size} approved since`,
        ...(refused > 0 ? [`${refused} cannot be approved here`] : []),
        `${this.selection.size} selected for the next refresh`,
      ] : []),
    ].join(" · ");
    const header = wrap(`${DIM}${summary}${RESET}`, "");
    if (listed < total) header.push(...wrap(`${DIM}Showing the newest ${listed} of ${total} log lines${RESET}`, ""));
    if (this.groups.length === 0) return { header: [...header, ...wrap(`${DIM}No denials found${RESET}`, "")], rows: [], entries: [] };
    if (this.policy.refusal) header.push(...wrap(`${DIM}${this.policy.refusal}${RESET}`, ""));
    else {
      const button = `[ Confirm ${selected.length} approval(s) & refresh sandbox ]`;
      const hint = this.focused ? "j/k/J/K: move · Space: select, again to widen · Enter: confirm" : "Tab here to select";
      header.push(...wrap(`${selected.length > 0 ? `${BOLD}${GREEN}${button}${RESET}` : `${DIM}${button}${RESET}`}  ${DIM}${hint}${RESET}`, ""));
    }
    header.push(" ");

    const countWidth = this.groups.reduce((widest, group) => Math.max(widest, String(group.count).length), 1);
    const { policy } = this.policy;
    // All of them together: a more specific read-only path beats a wider one for writing.
    const refreshed = policy && withApprovals(selected, policy);
    const alone = policy ? selected.map(approval => ({ approval, policy: withApprovals([approval], policy) })) : [];
    /** What Confirm approves for a row: its own selection, or another one that covers it. */
    const approvalFor = (group: DenialGroup) => {
      const own = this.selection.get(group.key);
      if (own) return selected.find(approval => covers(approval, own));
      return refreshed && isApproved(group, refreshed) ? alone.find(({ policy }) => isApproved(group, policy))?.approval : undefined;
    };
    const rows: string[] = [];
    const entries: DenialsViewEntry[] = [];
    let section: DenialSection | null = null;
    for (const group of this.groups) {
      const top = rows.length;
      if (group.section !== section) {
        section = group.section;
        rows.push(` ${BOLD}${section}${RESET}`);
      }
      const { mark, label } = this.describe(group, approvalFor);
      const when = group.timestamp.slice(5, 16).replace("T", " ");
      const line = `${mark} ${String(group.count).padStart(countWidth)}× ${DIM}${when}${RESET} ${label}`;
      // Spaces in a command can matter; word-wrapping drops them at a row's end.
      const wrapper = group.subject.kind === "tool" ? wrapLines : wordWrapLines;
      const start = rows.length;
      wrapper(line, Math.max(1, width - 7)).forEach((row, n) => rows.push((n === 0 ? "   " : "       ") + row));
      entries.push({ top, start, end: rows.length, mark });
    }
    return { header, rows, entries };
  }

  /** `approvalFor` finds the selected approval that lets a row not yet approved through. */
  private describe(group: DenialGroup, approvalFor: (group: DenialGroup) => Approval | undefined): { mark: string; label: string } {
    if (this.approved.has(group.key)) return { mark: `${GREEN} ✓ ${RESET}`, label: `${GREEN}${group.label}${RESET}` };
    if (this.policy.refusal) return { mark: " · ", label: group.label };
    const approval = approvalFor(group);
    if (!approval && group.blocked) return { mark: `${DIM} – ${RESET}`, label: `${DIM}${group.label} (${group.blocked})${RESET}` };
    if (!approval) return { mark: "[ ]", label: group.label };
    // Its own selection too when another one covers it, so that each Space shows.
    const own = this.selection.get(group.key);
    const steps = new Set([...(own ? [own] : []), approval].map(approvalLabel));
    steps.delete(group.label);
    const wider = [...steps].map(step => ` → ${BOLD}${step}${RESET}`).join("");
    return { mark: `${YELLOW}[${own ? "x" : "+"}]${RESET}`, label: `${YELLOW}${group.label}${RESET}${wider}` };
  }
}

/** `group` with only the approvals that would work under `policy`. */
function approvable(group: DenialGroup, policy: AgentPolicy): DenialGroup {
  if (group.approvals.length === 0) return group;
  const approvals = group.approvals.filter(approval => isApproved(group, withApprovals([approval], policy)));
  return approvals.length > 0 ? { ...group, approvals } : { ...group, approvals, blocked: approvalRefused(group, policy) };
}
