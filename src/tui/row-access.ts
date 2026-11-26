/**
 * What the selected Agents-tree row allows (plan Phase 6, SPEC §20.5 "Read-only
 * guard"). Every action in the dashboard's action table names one capability;
 * the guard refuses an action unless the selected row's set has it. That keeps
 * the guard default-deny: an action whose capability a row does not list is
 * refused on it, so a new action reaches no remote row until that row's set
 * names its capability.
 *
 * A key that names no action is the pseudo-capability `input`. Local rows have
 * it, since such a key can be text for an editor further down the dispatch
 * (the coordinator inputs, the repo notes); remote rows do not, so they refuse
 * it with the read-only notice.
 *
 * Agent rows take their set from their AgentHandle (agent-handle.ts). This
 * module holds the vocabulary, the sets every row shares, and the sets of the
 * two remote rows that are not agents: a remote-only repo header and a peer's
 * system coordinator.
 */

/** The notice for a key refused on a remote row (SPEC §20.5). */
export const REMOTE_READ_ONLY_NOTICE = "Read-only remote agent";

export type Capability =
  // Moving around, and the views and dialogs that do not act on the selected row.
  | "navigate"          // j k J K, the arrows, Tab and Shift+Tab, Ctrl-C
  | "sidebar-tab"       // 1 2 3
  | "filter"            // V
  | "resize"            // [ ] { }
  | "pane-cycle"        // p n ← →
  | "mode-jump"         // d e g, and the palette's mode entries other than QUESTIONS
  | "jump"              // @
  | "help"              // ?
  | "palette"           // /
  | "peers"             // I
  | "new-agent"         // a
  | "setup"             // h
  | "add-repo"          // A
  | "create-team"       // T
  | "cross-repo-send"   // E
  | "health-recheck"    // H
  // Row actions that some remote rows have.
  | "scroll"            // ; l
  | "questions"         // q, and g, Enter and Esc on the questions list
  | "send"              // s
  | "merge"             // m
  | "retire"            // x
  | "pause"             // P
  | "resume"            // R
  | "permissions"       // b
  | "diff"              // o
  | "terminal"          // C
  | "mark"              // . (favorite an agent, pin a header)
  | "clone-here"        // c on a remote-only header
  // Row actions only local rows have today.
  | "nuke"              // !
  | "reassign"          // r
  | "nickname"          // N
  | "diff-vs-manager"   // O
  | "worktree"          // w
  | "ghostty"           // G
  | "snapshot"          // S
  | "team"              // t, and x on a team or a team member
  | "kill-coordinator"  // x on the system coordinator
  | "remove-repo"       // D, and x on a repo header
  | "rename-repo"       // r on a repo header
  | "fix-health"        // f
  | "clear-errors"      // c in ERRORS
  | "kill-orphans"      // Enter in ERRORS
  // A key that names no action (see the module comment).
  | "input";

/** Every capability, in the order above. A local row has all of them. */
export const ALL_CAPABILITIES: readonly Capability[] = [
  "navigate", "sidebar-tab", "filter", "resize", "pane-cycle", "mode-jump", "jump", "help", "palette", "peers",
  "new-agent", "setup", "add-repo", "create-team", "cross-repo-send", "health-recheck",
  "scroll", "questions", "send", "merge", "retire", "pause", "resume", "permissions", "diff", "terminal", "mark", "clone-here",
  "nuke", "reassign", "nickname", "diff-vs-manager", "worktree", "ghostty", "snapshot", "team", "kill-coordinator",
  "remove-repo", "rename-repo", "fix-health", "clear-errors", "kill-orphans",
  "input",
];

/** The capabilities every remote row has: moving around, the views, and the dialogs that do not act on the row. */
export const REMOTE_ROW_CAPABILITIES: readonly Capability[] = [
  "navigate", "sidebar-tab", "filter", "resize", "pane-cycle", "mode-jump", "jump", "help", "palette", "peers",
  "new-agent", "setup", "add-repo", "create-team", "cross-repo-send", "health-recheck",
];

/** A refusal's notice, as `setNotice` shows it. */
export interface RefusalNotice {
  text: string;
  kind: "info" | "error";
}

/** What a row allows. The guard reads it for the effective selection. */
export interface RowAccess {
  readonly capabilities: ReadonlySet<Capability>;
  /** The notice for an action this row lacks, or null to refuse it without one. */
  refusal(capability: Capability): RefusalNotice | null;
}

/** The refusal of every action a remote row lacks, except a peer coordinator's view keys. */
export const READ_ONLY: RefusalNotice = { text: REMOTE_READ_ONLY_NOTICE, kind: "error" };

/**
 * A local row: every capability. Each local handler still decides what its key
 * does on its row kind (a repo header's `m` does nothing, its `o` says
 * `No agent selected`), exactly as before the table existed.
 */
export const LOCAL_ROW_ACCESS: RowAccess = {
  capabilities: new Set(ALL_CAPABILITIES),
  refusal: () => null,
};

/** A remote row's access: the shared remote set plus `extra`, refused with the read-only notice. */
export function remoteRowAccess(extra: readonly Capability[], refusal: (capability: Capability) => RefusalNotice = () => READ_ONLY): RowAccess {
  return { capabilities: new Set([...REMOTE_ROW_CAPABILITIES, ...extra]), refusal };
}

/** A remote-only repo header (SPEC §20.5): its pin and Clone here. */
export const REMOTE_REPO_HEADER_ACCESS: RowAccess = remoteRowAccess(["mark", "clone-here"]);

/**
 * A peer's system coordinator (SPEC §20.5): send, scroll and `.`, and a fixed
 * view, so resizing and pane modes are refused with their own notices.
 */
export const PEER_COORDINATOR_ACCESS: RowAccess = (() => {
  const fixed = new Set<Capability>(["resize", "pane-cycle", "mode-jump"]);
  const capabilities = new Set<Capability>([...REMOTE_ROW_CAPABILITIES.filter((c) => !fixed.has(c)), "scroll", "send", "mark"]);
  return {
    capabilities,
    refusal: (capability: Capability): RefusalNotice => capability === "resize"
      ? { text: "resize from a local row", kind: "info" }
      : capability === "pane-cycle" || capability === "mode-jump"
        ? { text: "view mode is fixed for remote coordinators", kind: "info" }
        : READ_ONLY,
  };
})();
