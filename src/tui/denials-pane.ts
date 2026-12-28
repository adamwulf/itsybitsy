/**
 * The DENIALS pane's list (SPEC §8.10): one row per unique tool call, path or
 * domain, with its count and one of three states: denied, approved (the agent's
 * current policy allows it) or selected for the next sandbox refresh. The right
 * pane owns loading and scrolling; this holds the cursor and the selection.
 */
import { approvalLabel, covers, groupDenials, isApproved, type AgentPolicy, type Approval, type DenialGroup } from "../denial-groups";
import type { Agent, DenialEntry } from "../agents";
import { BOLD, CYAN, DIM, GREEN, RESET, YELLOW } from "./colors";
import { wordWrapLines, wrapLines } from "./wrap";

export interface DenialsView {
  /** Pinned above the list. */
  header: string[];
  rows: string[];
  /** The rows of the cursor's entry, end exclusive. */
  cursor: { start: number; end: number } | null;
}

/** What the pane knows of the agent beyond its log. */
export interface DenialsPolicy {
  /** Null when it is not known: no row then shows as approved. */
  policy: AgentPolicy | null;
  /** Why nothing can be approved for this agent here, or null. */
  refusal: string | null;
}

/** A remote agent's: its policy is on its own machine. */
export const REMOTE_DENIALS_POLICY: DenialsPolicy = { policy: null, refusal: "Approve a remote agent's denials on its own machine" };

/** The key a local agent's selection is held under. */
export const localDenialsKey = (agent: Agent): string => `${agent.repoPath}\0${agent.id}`;

export class DenialsPane {
  /** j/k, Space and Enter act on this list. */
  focused = false;
  /** Agents (localDenialsKey) whose approvals are being applied: a held Enter must not restart one twice. */
  readonly applying = new Set<string>();
  private agentKey: string | null = null;
  private entries: readonly DenialEntry[] | null = null;
  private policy: DenialsPolicy = REMOTE_DENIALS_POLICY;
  private groups: DenialGroup[] = [];
  private approved = new Set<string>();
  private cursorKey: string | null = null;
  /** Each agent's selection, by group key, so that looking at another agent keeps it. */
  private readonly selections = new Map<string, Map<string, Approval>>();
  private cache: { key: string; view: DenialsView } | null = null;
  private version = 0;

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
    const selection = this.selections.get(agentKey);
    for (const key of this.approved) selection?.delete(key);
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

  /** Move the cursor; false when there is no row to move to. */
  move(delta: 1 | -1): boolean {
    if (this.groups.length === 0) return false;
    this.cursorKey = this.groups[Math.min(this.groups.length - 1, Math.max(0, this.cursorIndex + delta))]!.key;
    this.version++;
    return true;
  }

  /**
   * Space: step the cursor's row through its approvals, narrowest first, then
   * back to none. Returns why the row cannot be selected, or null.
   */
  cycle(): string | null {
    const group = this.groups[this.cursorIndex];
    if (!group) return "No denial to select";
    this.cursorKey = group.key;
    if (this.policy.refusal) return this.policy.refusal;
    if (this.approved.has(group.key)) return "Already approved for this agent";
    if (group.approvals.length === 0) return `Cannot be approved here: ${group.blocked}`;
    // By label: a reload parses the approvals anew.
    const current = this.selection.get(group.key);
    const index = current ? group.approvals.findIndex(approval => approvalLabel(approval) === approvalLabel(current)) : -1;
    const next = group.approvals[index + 1];
    if (next) this.selection.set(group.key, next);
    else this.selection.delete(group.key);
    this.version++;
    return null;
  }

  /** Why nothing can be approved for the agent on screen, or null. */
  get refusal(): string | null {
    return this.policy.refusal;
  }

  /** What Confirm approves, without repeats. */
  get selected(): Approval[] {
    return [...new Map([...this.selection.values()].map(approval => [approvalLabel(approval), approval])).values()];
  }

  /** Drop approvals that were made from an agent's selection, whichever agent shows now. */
  deselect(agentKey: string, approvals: readonly Approval[]): void {
    const done = new Set(approvals.map(approvalLabel));
    const selection = this.selections.get(agentKey);
    for (const [key, approval] of selection ?? []) if (done.has(approvalLabel(approval))) selection!.delete(key);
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
    const selected = this.selected;
    const summary = [
      `${total - alerts} denial(s)${alerts ? `, ${alerts} collector alert(s)` : ""}`,
      `${this.groups.length} unique`,
      ...(this.policy.policy ? [`${this.approved.size} approved`] : []),
      ...(this.policy.refusal ? [] : [`${selected.length} selected`]),
    ].join(" · ");
    const header = wrap(`${DIM}${summary}${RESET}`, "");
    if ((this.entries?.length ?? 0) < total) header.push(...wrap(`${DIM}Showing the newest ${this.entries!.length} of ${total}${RESET}`, ""));
    if (this.groups.length === 0) return { header: [...header, ...wrap(`${DIM}No denials found${RESET}`, "")], rows: [], cursor: null };
    if (!this.policy.refusal) {
      const button = `[ Confirm ${selected.length} & refresh sandbox ]`;
      const hint = this.focused ? "j/k: move · Space: select, again to widen · Enter: confirm" : "Tab here to select";
      header.push(...wrap(`${selected.length > 0 ? `${BOLD}${GREEN}${button}${RESET}` : `${DIM}${button}${RESET}`}  ${DIM}${hint}${RESET}`, ""));
    }
    header.push(" ");

    const countWidth = Math.max(...this.groups.map(group => String(group.count).length));
    const rows: string[] = [];
    let cursor: DenialsView["cursor"] = null;
    this.groups.forEach((group, i) => {
      const atCursor = this.focused && i === this.cursorIndex;
      const { mark, label } = this.describe(group, selected);
      const pointer = atCursor ? `${BOLD}${CYAN}▸${RESET}` : " ";
      const when = group.timestamp.slice(5, 16).replace("T", " ");
      const line = `${pointer} ${mark} ${String(group.count).padStart(countWidth)}× ${DIM}${when}${RESET} ${label}`;
      const start = rows.length;
      // Spaces in a command can matter; word-wrapping drops them at a row's end.
      rows.push(...wrap(line, "      ", group.subject.kind === "tool" ? wrapLines : wordWrapLines));
      if (atCursor) cursor = { start, end: rows.length };
    });
    return { header, rows, cursor };
  }

  private describe(group: DenialGroup, selected: readonly Approval[]): { mark: string; label: string } {
    if (this.approved.has(group.key)) return { mark: `${GREEN} ✓ ${RESET}`, label: `${GREEN}${group.label}${RESET}` };
    if (this.policy.refusal) return { mark: " · ", label: group.label };
    const own = this.selection.get(group.key);
    const approval = own ?? selected.find(candidate => covers(candidate, group));
    if (approval) {
      const wider = approvalLabel(approval) === group.label ? "" : ` → ${BOLD}${approvalLabel(approval)}${RESET}`;
      return { mark: `${YELLOW}[${own ? "x" : "+"}]${RESET}`, label: `${YELLOW}${group.label}${RESET}${wider}` };
    }
    if (group.blocked) return { mark: `${DIM} – ${RESET}`, label: `${DIM}${group.label} (${group.blocked})${RESET}` };
    return { mark: "[ ]", label: group.label };
  }
}
