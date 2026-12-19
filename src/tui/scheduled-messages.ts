import { Key, matchesKey, truncateToWidth } from "@mariozechner/pi-tui";
import { rm } from "node:fs/promises";
import type { Agent } from "../agents";
import { BOUNCE_COMMAND, getCoordinatorHome, isCoordinatorRestartCommand } from "../coordinator";
import { agentOutboxDir, mutateScheduledMessage, readOutbox, type OutboxMessage } from "../outbox";
import { sanitizeTmuxInput } from "../validation";
import { BOLD, CYAN, DIM, RED, RESET, REVERSE } from "./colors";
import type { DashboardComponent } from "./dashboard";
import type { DialogState } from "./dialog-handler";
import { localAgentKey } from "./row-keys";
import { TextBuffer } from "./text-buffer";
import { SYSTEM_COORDINATOR_ID } from "./agent-tree";
import { wordWrapLines } from "./wrap";
import { promptAndStageAttachmentsIfNeeded, startsWithAttachment } from "./attachment-prompt";

type Scheduled = OutboxMessage & { deliverAtMs: number };
type Queue = { dir: string; messages: Scheduled[]; error?: string };
type Editor = Extract<DialogState, { type: "textarea" }>;

function previewText(row: Scheduled): string {
  return sanitizeTmuxInput(row.message.replace(/\s+/g, " "));
}

const time = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
});

/** Only read outboxes on dashboard refresh. Rendering and key handling use
 * the same snapshot, including when the selected record is due for delivery. */
export class ScheduledMessages {
  private queues = new Map<string, Queue>();
  private generation = 0;
  private key: string | null = null;
  private index = 0;
  private saving = false;
  keys = new Set<string>();

  select(key: string | null) {
    if (key !== this.key) this.index = 0;
    this.key = key;
  }

  private get queue() { return this.key ? this.queues.get(this.key) : undefined; }
  get available() { return !!this.queue; }

  async refresh(agents: Agent[], machine: string, system: boolean): Promise<boolean> {
    const generation = ++this.generation;
    const queues = new Map<string, Queue>();
    const read = async (key: string, agent?: Agent) => {
      try {
        const dir = agent ? agentOutboxDir(agent) : getCoordinatorHome();
        const messages = (await readOutbox(dir))
          .filter((m): m is Scheduled => m.deliverAtMs !== undefined)
          .sort((a, b) => a.deliverAtMs - b.deliverAtMs);
        if (messages.length) queues.set(key, { dir, messages });
      } catch (err) {
        queues.set(key, { dir: "", messages: [], error: String(err) });
      }
    };
    const reads = agents.filter(a => !a.archived).map(a => read(localAgentKey(machine, a), a));
    if (system) reads.push(read(SYSTEM_COORDINATOR_ID));
    await Promise.all(reads);
    if (generation !== this.generation) return false;
    const selected = this.queue?.messages[this.index]?.id;
    this.queues = queues;
    this.keys = new Set([...queues].filter(([, q]) => q.messages.length).map(([key]) => key));
    const rows = this.queue?.messages ?? [];
    const next = rows.findIndex(m => m.id === selected);
    this.index = next >= 0 ? next : Math.max(0, Math.min(this.index, rows.length - 1));
    return true;
  }

  render(width: number, height: number, focused: boolean): string[] {
    const queue = this.queue;
    const rows = queue?.messages ?? [];
    const lines: string[] = [];
    if (queue?.error) lines.push(`${RED}Cannot read outbox: ${sanitizeTmuxInput(queue.error)}${RESET}`);
    else if (!rows.length) lines.push(`${DIM}No scheduled messages${RESET}`);
    else {
      const count = Math.max(1, Math.floor((height - 1) / 2));
      const start = Math.max(0, Math.min(this.index - Math.floor(count / 2), rows.length - count));
      for (let i = start; i < Math.min(start + count, rows.length); i++) {
        const row = rows[i]!;
        const selected = i === this.index;
        const marker = selected ? "▶" : " ";
        const style = selected && focused ? REVERSE + BOLD : CYAN;
        lines.push(`${marker} ${style}${time.format(row.deliverAtMs)}${RESET}${row.deliverAtMs <= Date.now() ? " · due" : ""}`);
        const preview = previewText(row);
        // Use spare rows for the selected draft without pushing another
        // message or the keyboard hints out of view.
        const extra = selected ? Math.max(0, height - 1 - 2 * Math.min(count, rows.length)) : 0;
        if (!extra) lines.push("  " + preview);
        else {
          const wrapped = wordWrapLines(preview, Math.max(1, width - 3));
          for (const line of wrapped.slice(0, extra + 1)) lines.push("  " + line);
          if (wrapped.length > extra + 1) lines[lines.length - 1] += "…";
        }
      }
      lines.push(`${DIM}${this.index + 1}/${rows.length}  ${focused ? "j/k move · Enter edit · Del delete" : "Tab to focus"}${RESET}`);
    }
    return Array.from({ length: height }, (_, i) => truncateToWidth(" " + (lines[i] ?? ""), width, "…"));
  }

  handleInput(ctx: DashboardComponent, data: string): boolean {
    const queue = this.queue;
    const row = queue?.messages[this.index];
    const delta = data === "j" || matchesKey(data, Key.down) ? 1 : data === "k" || matchesKey(data, Key.up) ? -1 : 0;
    const remove = matchesKey(data, Key.delete) || matchesKey(data, Key.backspace);
    if (!delta && !remove && !matchesKey(data, Key.enter)) return false;
    if (!queue || !row || this.saving) return true;
    if (delta) {
      this.index = Math.max(0, Math.min(queue.messages.length - 1, this.index + delta));
      ctx.tui?.requestRender();
      return true;
    }

    // Capture the queue and record displayed when the dialog opened. A
    // refresh may move the cursor while the user is editing or confirming.
    const system = this.key === SYSTEM_COORDINATOR_ID;
    const when = time.format(row.deliverAtMs);
    const agent = ctx.rightPane.agent ?? ctx.rightPane.repoCoordinatorAgent;
    const apply = (edit?: { message: string; minutes?: number; editor: Editor }) => {
      const editor = edit?.editor;
      this.saving = true;
      if (editor) editor.inFlight = true;
      void ctx.executeAndRefresh(async () => {
        let stagedDir: string | undefined;
        try {
          let message = edit?.message ?? "";
          if (message && message !== row.message && agent && editor) {
            const ready = await promptAndStageAttachmentsIfNeeded({
              text: message, baseDir: agent.repoPath,
              showDialog: dialog => ctx.showDialog(dialog),
              closeDialog: () => { ctx.closeDialog(); ctx.showDialog(editor); },
              setNotice: (text, kind) => ctx.setNotice(text, kind),
              onConfirm: (text, directory) => { message = text; stagedDir = directory; },
            });
            if (!ready) return;
          }
          const change = edit ? {
            message,
            noPassthrough: !system && message !== row.message ? await startsWithAttachment(message) : undefined,
            deliverAtMs: edit.minutes ? Date.now() + edit.minutes * 60_000 : row.deliverAtMs,
          } : null;
          const changed = await mutateScheduledMessage(queue.dir, row, change);
          if (changed) {
            stagedDir = undefined;
            if (editor) ctx.closeDialog();
            ctx.setNotice(change ? "Scheduled message updated" : "Scheduled message deleted", "info");
          } else {
            ctx.setNotice("Message already sent, deleted or changed", "error");
          }
          await ctx.refreshScheduledMessages();
        } finally {
          this.saving = false;
          if (editor) editor.inFlight = false;
          if (stagedDir) await rm(stagedDir, { recursive: true, force: true });
        }
      });
    };
    if (remove) {
      ctx.showDialog({
        type: "confirm", prompt: `Delete scheduled message for ${when}?\n\n${truncateToWidth(previewText(row), 100, "…")}`,
        focusedButton: "cancel", confirmLabel: "Delete", confirmColor: RED,
        onYes: () => { ctx.closeDialog(); apply(); },
      });
      return true;
    }
    const editor: Editor = {
      type: "textarea", prompt: `Edit scheduled message · ${when}`,
      buffer: new TextBuffer(row.message.split("\n")), focusedButton: "text",
      submitLabel: "Save", allowSchedule: true,
      onSubmit: (text, minutes) => {
        const message = system ? sanitizeTmuxInput(text.trim()) : text.trim();
        if (!message) { ctx.setNotice("Enter a message to save", "error"); return; }
        if (message === BOUNCE_COMMAND || (system && isCoordinatorRestartCommand(message))) {
          ctx.setNotice("Cannot schedule a restart", "error");
          return;
        }
        apply({ message, minutes, editor });
      },
    };
    ctx.showDialog(editor);
    return true;
  }
}
