import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { InfoPanelComponent } from "./info-panel";
import { makeAgent, makeFlatAgent, makeFlatRepoHeader, setAgentState } from "../test-utils";
import { stripAnsi } from "../parse-state";
import type { FlatEntry, RemoteEntry } from "../agents";
import type { RemoteAgent } from "../peers/peer-link";
import { INFO_PANEL_MAX_CELLS, PATHS_LINE_LABELS, pathsProjection, type GitStatusProbe } from "../agent-probe";
import type { PathsConfig } from "../sandbox";
import { visibleWidth } from "@mariozechner/pi-tui";
import {
  CLAUDE_PID_START_MARGIN_SECONDS,
  isPidAliveCtx,
  isPidAliveSinceCtx,
  processStartEpochSecondsCtx,
  resetProcessStartEpochSecondsCache,
} from "../agents";
import { GREEN, RED, YELLOW, DIM, DIM_GRAY, RESET } from "./colors";

describe("InfoPanelComponent", () => {
  beforeEach(() => {
    resetProcessStartEpochSecondsCache();
    processStartEpochSecondsCtx.set(() => 0);
  });

  afterEach(() => {
    resetProcessStartEpochSecondsCache();
    isPidAliveCtx.reset();
    isPidAliveSinceCtx.reset();
    processStartEpochSecondsCtx.reset();
  });

  test("renders 'No selection' when nothing selected", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 5;
    const lines = panel.render(60);
    expect(lines.length).toBe(5);
    expect(stripAnsi(lines[0]!)).toContain("No selection");
  });

  test("renders agent info with stoplight indicators", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 11;
    const agent = makeAgent({ id: "agent-abc" });
    // Use current process PID so the "alive" check passes
    agent.meta.claude_pid = String(process.pid);
    agent.meta.watchdog_pid = 99999999; // non-existent PID
    agent.meta.model = "opus";
    agent.meta.summary = "Test summary text";
    panel.agent = agent;

    const lines = panel.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Claude");
    expect(text).toContain("Watchdog");
    expect(text).toContain("opus");
    expect(text).toContain("Test summary text");
    expect(lines.length).toBe(11);
  });

  describe("CLI process stoplight label", () => {
    function firstLine(model: string): string {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 10;
      const agent = makeAgent({ id: "agent-cli" });
      agent.meta.model = model;
      panel.agent = agent;
      return stripAnsi(panel.render(60)[0]!);
    }

    test.each([
      ["claude:opus", "● Claude"],
      ["codex:gpt-5.5", "● Codex"],
      ["fugu:fugu", "● Codex"],
      ["lmstudio:qwen/qwen4-35b-a3b", "● Codex"],
      ["agy:default", "● Antigravity"],
      // Legacy bare model names belong to Claude (metadataCli).
      ["sonnet", "● Claude"],
      // An unknown CLI has no name to show.
      ["gemini:pro", "● Agent"],
    ])("model %p labels the stoplight %p", (model, expected) => {
      expect(firstLine(model)).toBe(`${expected} (PID 12345)`);
    });

    test("coordinator stoplight in repo info follows the coordinator's CLI", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 10;
      panel.selectedRepoHeader = "my-repo";
      const coord = makeAgent({ id: "agent-coord", repoName: "my-repo" });
      coord.meta.model = "codex:gpt-5.5";
      panel.repoCoordinatorAgent = coord;
      const text = panel.render(60).map(stripAnsi).join("\n");
      expect(text).toContain("Coord Codex");
      expect(text).not.toContain("Coord Claude");
    });
  });

  describe("Git Status stoplight", () => {
    function agentPanel(): { panel: InfoPanelComponent; gitLine: () => string } {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 10;
      const agent = makeAgent({ id: "agent-git" });
      agent.meta.tmux_session = "ib-agent-git";
      panel.agent = agent;
      panel.liveTmuxSessions = new Set(["ib-agent-git"]);
      const gitLine = (): string => {
        const lines = panel.render(60);
        const idx = lines.findIndex((l) => stripAnsi(l).includes("Git Status"));
        expect(idx).toBeGreaterThanOrEqual(0);
        return lines[idx]!;
      };
      return { panel, gitLine };
    }

    test("sits directly below the Tmux stoplight, above Type and Sandbox", () => {
      const { panel } = agentPanel();
      const stripped = panel.render(60).map(stripAnsi);
      const tmuxIdx = stripped.findIndex((l) => l === "● Tmux");
      expect(tmuxIdx).toBeGreaterThanOrEqual(0);
      expect(stripped[tmuxIdx + 1]).toBe("● Git Status");
      expect(stripped[tmuxIdx + 2]).toStartWith("Full id:");
      expect(stripped[tmuxIdx + 3]).toStartWith("Type:");
      expect(stripped[tmuxIdx + 4]).toStartWith("Model:");
      expect(stripped[tmuxIdx + 5]).toStartWith("Sandbox:");
    });

    test("is green when the worktree is clean", () => {
      const { panel, gitLine } = agentPanel();
      panel.gitCleanliness = "clean";
      expect(gitLine()).toContain(GREEN);
      expect(gitLine()).not.toContain(YELLOW);
    });

    test("is yellow when the worktree has uncommitted work", () => {
      const { panel, gitLine } = agentPanel();
      panel.gitCleanliness = "dirty";
      expect(gitLine()).toContain(YELLOW);
      expect(gitLine()).not.toContain(GREEN);
    });

    test("is grey while cleanliness is unknown", () => {
      const { panel, gitLine } = agentPanel();
      panel.gitCleanliness = null;
      expect(gitLine()).toContain(DIM_GRAY);
      expect(gitLine()).not.toContain(GREEN);
      expect(gitLine()).not.toContain(YELLOW);
    });

    test("shows the commit count inside the HEAD parentheses", () => {
      const { panel, gitLine } = agentPanel();
      panel.gitHead = "abc1234";
      panel.gitCommitCount = 3;
      expect(stripAnsi(gitLine())).toBe("● Git Status (abc1234, 3 commits)");
      panel.gitCommitCount = 1;
      expect(stripAnsi(gitLine())).toBe("● Git Status (abc1234, 1 commit)");
      panel.gitCommitCount = 0;
      expect(stripAnsi(gitLine())).toBe("● Git Status (abc1234, 0 commits)");
    });

    test("omits the commit count while it is unknown", () => {
      const { panel, gitLine } = agentPanel();
      panel.gitHead = "abc1234";
      panel.gitCommitCount = null;
      expect(stripAnsi(gitLine())).toBe("● Git Status (abc1234)");
    });

    test("is not shown for the repo-info coordinator stoplights", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 10;
      panel.selectedRepoHeader = "my-repo";
      panel.selectedRepoPath = "/path/to/my-repo";
      const coord = makeAgent({ id: "agent-coord", repoName: "my-repo" });
      coord.meta.tmux_session = "ib-coord-my-repo";
      panel.repoCoordinatorAgent = coord;
      panel.gitCleanliness = "dirty";
      const text = panel.render(60).map(stripAnsi).join("\n");
      expect(text).toContain("Coord Tmux");
      expect(text).not.toContain("Git Status");
    });
  });

  describe("Type row", () => {
    function typeLine(mutate: (agent: ReturnType<typeof makeAgent>) => void): string {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 10;
      const agent = makeAgent({ id: "agent-type" });
      mutate(agent);
      panel.agent = agent;
      const line = panel.render(60).map(stripAnsi).find((l) => l.startsWith("Type:"));
      expect(line).toBeDefined();
      return line!;
    }

    test("shows the agent's type from meta.agentType", () => {
      expect(typeLine((a) => { a.meta.agentType = "researcher"; })).toBe("Type: researcher");
    });

    test("falls back to the worker flag for a legacy agent with no agentType", () => {
      expect(typeLine((a) => { delete a.meta.agentType; a.meta.worker = true; })).toBe("Type: worker");
      expect(typeLine((a) => { delete a.meta.agentType; a.meta.worker = false; })).toBe("Type: manager");
    });
  });

  test("a Full id row shows machine/repo registry name/agent, for two agents with one id in two repos", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 12;
    panel.machineName = "studio";
    const fullId = () => panel.render(60).map(stripAnsi).find((l) => l.startsWith("Full id:"));
    panel.agent = makeAgent({ id: "dup", repoPath: "/repos/alpha", repoName: "alpha" });
    expect(fullId()).toBe("Full id: studio/alpha/dup");
    // A nicknamed repo: the tree shows "Beta Repo", the id uses the registry name.
    panel.agent = makeAgent({ id: "dup", repoPath: "/repos/beta", repoName: "Beta Repo" });
    expect(fullId()).toBe("Full id: studio/beta/dup");
  });

  test("renders a red Claude dot when a live PID started after the agent", () => {
    const panel = new InfoPanelComponent();
    const agent = makeAgent({ id: "agent-recycled" });
    agent.meta.claude_pid = "18825";
    agent.meta.claude_pid_epoch = agent.meta.created_epoch;
    isPidAliveCtx.set(() => true);
    processStartEpochSecondsCtx.set(
      () => agent.meta.created_epoch + CLAUDE_PID_START_MARGIN_SECONDS + 1
    );
    panel.agent = agent;

    const claudeLine = panel.render(60)[0]!;
    expect(claudeLine.startsWith(`${RED}●`)).toBe(true);
  });

  test("shows the transient watchdog PID and checks that PID even when durable meta has a PID", () => {
    const panel = new InfoPanelComponent();
    const agent = makeAgent({ id: "agent-transient-watchdog" });
    agent.meta.watchdog_pid = 3131;
    agent.transient = {
      tmux_compacting: false,
      tmux_rate_limited: false,
      tmux_api_error: false,
      tmux_api_terms: false,
      tmux_api_safeguard: false,
      has_background_tasks: false,
      updated_at_ms: Date.now(),
      watchdog_pid: 4242,
    };
    isPidAliveCtx.set((pid) => pid === 4242);
    panel.agent = agent;

    expect(panel.render(60)[1]).toBe(`${GREEN}●${RESET} Watchdog ${DIM}(PID 4242)${RESET}`);

    const narrow = panel.render(16)[1]!;
    expect(stripAnsi(narrow)).toBe("● Watchdog (PID ");
    expect(visibleWidth(narrow)).toBe(16);

    const epoch = 1_700_000_000;
    agent.transient.watchdog_pid_epoch = epoch;
    processStartEpochSecondsCtx.set(() => epoch + CLAUDE_PID_START_MARGIN_SECONDS + 1);
    expect(panel.render(60)[1]).toBe(`${RED}●${RESET} Watchdog ${DIM}(PID 4242)${RESET}`);

    // A zeroed transient from an operation marker has no watchdog PID.
    agent.transient.watchdog_pid = 0;
    expect(panel.render(60)[1]).toBe(`${RED}●${RESET} Watchdog ${DIM}(PID 3131)${RESET}`);
    delete agent.meta.watchdog_pid;
    expect(panel.render(60)[1]).toBe(`${RED}●${RESET} Watchdog`);
  });

  test("dims only the PID suffixes, aligns them, and shows a proxy stoplight for kernel sandboxing", () => {
    const panel = new InfoPanelComponent();
    const agent = makeAgent({ id: "agent-pids" });
    agent.meta.model = "codex:gpt-6.2-sol";
    agent.meta.claude_pid = "4101";
    agent.meta.tmux_session = "agent-pane";
    agent.meta.sandbox = { enabled: true, rawAllow: [], domains: [] };
    agent.meta.sandbox_proxy_pid = 4103;
    panel.agent = agent;
    panel.liveTmuxSessions = new Set(["agent-pane"]);
    panel.tmuxPanePids = new Map([["agent-pane", 4102]]);

    // Every suffix starts one space after the widest label with a PID; Watchdog has none and stays bare.
    isPidAliveCtx.set((pid) => pid === 4101 || pid === 4103);
    expect(panel.render(60).slice(0, 4)).toEqual([
      `${GREEN}●${RESET} Codex         ${DIM}(PID 4101)${RESET}`,
      `${RED}●${RESET} Watchdog`,
      `${GREEN}●${RESET} Tmux          ${DIM}(PID 4102)${RESET}`,
      `${GREEN}●${RESET} Sandbox proxy ${DIM}(PID 4103)${RESET}`,
    ]);

    isPidAliveCtx.set(() => false);
    expect(panel.render(60)).toContain(`${RED}●${RESET} Sandbox proxy ${DIM}(PID 4103)${RESET}`);

    // Without the proxy row the column narrows to the widest remaining label.
    agent.meta.sandbox_proxy_pid = 0;
    expect(panel.render(60).join("\n")).not.toContain("Sandbox proxy");
    expect(panel.render(60).slice(0, 3).map(stripAnsi)).toEqual(["● Codex (PID 4101)", "● Watchdog", "● Tmux  (PID 4102)"]);

    agent.meta.sandbox.enabled = false;
    agent.meta.sandbox_proxy_pid = 4103;
    agent.meta.claude_pid = "4101bad";
    panel.tmuxPanePids = new Map();
    const rows = () => panel.render(60).map(stripAnsi);
    expect(rows()).toContain("● Codex");
    expect(rows()).toContain("● Tmux");
    expect(rows().join("\n")).not.toContain("Sandbox proxy");
  });

  test("renders model name from agent meta", () => {
    const panel = new InfoPanelComponent();
    // 4 stoplights + Full id + Type + Model + Sandbox + Paths + "Summary:" header + 1 body line
    panel.displayHeight = 11;
    const agent = makeAgent({ id: "agent-xyz" });
    agent.meta.model = "sonnet";
    agent.meta.prompt = "build a widget";
    panel.agent = agent;

    const lines = panel.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("sonnet");
    expect(text).toContain("build a widget");
  });

  test("renders the sandbox state explicitly, including disabled and legacy agents", () => {
    const renderAgent = (enabled: boolean | undefined): string => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 10;
      const agent = makeAgent({ id: `agent-sandbox-${String(enabled)}` });
      if (enabled !== undefined) {
        agent.meta.sandbox = {
          enabled,
          rawAllow: [],
          domains: [],
        };
      }
      panel.agent = agent;
      return panel.render(60).map(stripAnsi).join("\n");
    };

    expect(renderAgent(true)).toContain("Sandbox: enabled");
    expect(renderAgent(false)).toContain("Sandbox: disabled");
    expect(renderAgent(undefined)).toContain("Sandbox: enabled");
  });

  test.each([{}, { allowRead: ["/read"] }, { allowWrite: ["/write"] }, { deny: ["/secret"] }])(
    "renders partial metadata safely: %j", (paths) => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 12;
      const agent = makeAgent({ id: "agent-partial" });
      agent.meta.paths = paths as any;
      panel.agent = agent;
      const text = panel.render(80).map(stripAnsi).join("\n");
      expect(text).toContain("Paths");
      if ("allowRead" in paths) expect(text).toContain("Paths ro: /read");
      if ("allowWrite" in paths) expect(text).toContain("Paths rw: /write");
      if ("deny" in paths) expect(text).toContain("Paths deny: /secret");
    },
  );

  test("agy sandbox configuration reports the kernel wrapper state (mandatory sandbox)", () => {
    // Mandatory sandbox: agy is wrapped by the kernel like every CLI now, so the
    // panel shows the agent's frozen sandbox state instead of "unavailable (agy)".
    const panel = new InfoPanelComponent();
    panel.displayHeight = 12;
    const agent = makeAgent({ id: "agent-agy" });
    agent.meta.model = "agy:default";
    agent.meta.sandbox = { enabled: true, rawAllow: [], domains: [] };
    panel.agent = agent;
    expect(panel.render(80).map(stripAnsi).join("\n")).toContain("Sandbox: enabled");
  });

  test("renders the resolved path lists compactly, one line per non-empty list", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 12;
    const agent = makeAgent({ id: "agent-paths" });
    agent.meta.paths = {
      allowWrite: ["/shared/lib"],
      allowRead: ["/var/log"],
      deny: ["**/.env"],
    };
    panel.agent = agent;
    const text = panel.render(80).map(stripAnsi).join("\n");
    expect(text).toContain("Paths rw: /shared/lib");
    expect(text).toContain("Paths ro: /var/log");
    expect(text).toContain("Paths deny: **/.env");
  });

  test("renders the runtime-roots-only meaning for empty and absent paths", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 10;
    // Empty lists and a missing legacy block have the same strict meaning.
    const emptyAgent = makeAgent({ id: "agent-paths-empty" });
    emptyAgent.meta.paths = { allowRead: [], allowWrite: [], deny: [] };
    panel.agent = emptyAgent;
    expect(panel.render(80).map(stripAnsi).join("\n")).toContain("Paths: runtime roots only");

    const legacyAgent = makeAgent({ id: "agent-paths-legacy" });
    delete legacyAgent.meta.paths;
    panel.agent = legacyAgent;
    expect(panel.render(80).map(stripAnsi).join("\n")).toContain("Paths: runtime roots only");
  });

  test("styles the nickname row like the other fields directly below Full id", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 10;
    const agent = makeAgent({ id: "agent-longid", meta: { nickname: "pikachu" } as any });
    panel.agent = agent;
    const lines = panel.render(60);
    const fullId = lines.findIndex((line) => stripAnsi(line).startsWith("Full id:"));
    expect(lines[fullId + 1]).toBe(`${DIM}Nickname:${RESET} pikachu`);
  });

  test("keeps a long custom ID and nickname visible in a narrow panel", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 12;
    panel.machineName = "adam-wulfs-macbook-pro";
    panel.agent = makeAgent({ id: "migrate-legacy-billing-imports-v2", repoPath: "/repos/itsybitsy" });
    panel.agent.meta.nickname = "build-parser-for-legacy-formats";
    const lines = panel.render(30).map(stripAnsi);
    const id = lines.findIndex((line) => line.startsWith("Id:"));
    expect(lines.slice(id, id + 3)).toEqual([
      "Id: migrate-legacy-billing-im…", "Nickname: build-parser-for-leg", "Type: manager",
    ]);
  });

  test("omits the Nickname row when no nickname is set", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 10;
    const agent = makeAgent({ id: "agent-plain" });
    panel.agent = agent;
    const text = panel.render(60).map(stripAnsi).join("\n");
    expect(text).not.toContain("Nickname:");
  });

  test("renders repo info when repo header selected", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 8;
    panel.selectedRepoHeader = "my-repo";
    panel.selectedRepoPath = "/path/to/my-repo";

    const agent1 = makeAgent({ id: "agent-a", repoName: "my-repo" });
    setAgentState(agent1, "running");
    const agent2 = makeAgent({ id: "agent-b", repoName: "my-repo" });
    setAgentState(agent2, "waiting");

    panel.allAgents = [
      makeFlatAgent(agent1),
      makeFlatAgent(agent2),
    ];

    const lines = panel.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("/path/to/my-repo");
    expect(text).toContain("Agents: 2");
    expect(text).toContain("running: 1");
    expect(text).toContain("waiting: 1");
  });

  test("pads output to displayHeight", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 15;
    const agent = makeAgent({ id: "agent-short" });
    agent.meta.prompt = "short";
    panel.agent = agent;

    const lines = panel.render(60);
    expect(lines.length).toBe(15);
  });

  test("truncates output to displayHeight when content is long", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 3;
    const agent = makeAgent({ id: "agent-long" });
    agent.meta.prompt = "a very long prompt that spans multiple lines when wrapped within 60 columns or less";
    panel.agent = agent;

    const lines = panel.render(60);
    expect(lines.length).toBe(3);
  });

  test("claude PID alive shows green indicator (current PID)", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 5;
    const agent = makeAgent({ id: "agent-pid" });
    agent.meta.claude_pid = String(process.pid);
    panel.agent = agent;

    const lines = panel.render(60);
    // Green ANSI code \x1b[32m should appear for Claude
    expect(lines[0]!).toContain("\x1b[32m");
  });

  test("shows orphan warning with 'not found' when manager missing", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 10;
    const agent = makeAgent({ id: "agent-orphan" });
    agent.orphaned = true;
    agent.meta.manager = "agent-gone";
    panel.agent = agent;
    panel.allAgents = [makeFlatAgent(agent)];

    const lines = panel.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Manager not found: agent-gone");
    // Verify YELLOW ANSI color is used for the warning
    const rawText = lines.join("\n");
    expect(rawText).toContain("\x1b[33m");
  });

  test("shows orphan warning with 'archived' when manager is archived", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 10;
    const agent = makeAgent({ id: "agent-orphan2" });
    agent.orphaned = true;
    agent.meta.manager = "agent-old-mgr";
    const archivedManager = makeAgent({ id: "agent-old-mgr" });
    archivedManager.archived = true;
    panel.agent = agent;
    panel.allAgents = [makeFlatAgent(agent), makeFlatAgent(archivedManager)];

    const lines = panel.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Manager archived: agent-old-mgr");
    // Verify YELLOW ANSI color is used for the warning
    const rawText = lines.join("\n");
    expect(rawText).toContain("\x1b[33m");
  });

  test("no orphan warning for non-orphaned agent", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 10;
    const agent = makeAgent({ id: "agent-ok" });
    agent.orphaned = false;
    agent.meta.manager = "agent-mgr";
    panel.agent = agent;

    const lines = panel.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).not.toContain("Manager not found");
    expect(text).not.toContain("Manager archived");
  });

  test("orphan warning truncates gracefully at narrow width", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 10;
    const agent = makeAgent({ id: "agent-narrow" });
    agent.orphaned = true;
    agent.meta.manager = "agent-long-manager-id";
    panel.agent = agent;
    panel.allAgents = [];

    const lines = panel.render(15);
    const stripped = lines.map(stripAnsi);
    // Warning should be present but truncated — no crash
    expect(stripped.join("\n")).toContain("Manager");
    expect(lines.length).toBe(10);
    // Every visible line must fit within the requested width
    for (const line of stripped) {
      expect(line.length).toBeLessThanOrEqual(15);
    }
  });

  test("repo info shows coordinator stoplights when coordinator agent is set", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 10;
    panel.selectedRepoHeader = "my-repo";
    panel.selectedRepoPath = "/path/to/my-repo";

    const coord = makeAgent({ id: "agent-coord", repoName: "my-repo" });
    coord.meta.agentType = "repo-coordinator";
    coord.meta.claude_pid = String(process.pid); // alive
    coord.meta.watchdog_pid = 99999999; // dead
    coord.meta.tmux_session = "ib-coord-my-repo";
    coord.meta.sandbox = { enabled: true, rawAllow: [], domains: [] };
    coord.meta.sandbox_proxy_pid = 4321;
    isPidAliveCtx.set(pid => pid === process.pid || pid === 4321);
    panel.repoCoordinatorAgent = coord;
    panel.liveTmuxSessions = new Set(["ib-coord-my-repo"]);
    panel.tmuxPanePids = new Map([["ib-coord-my-repo", 1234]]);

    const lines = panel.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(lines.slice(0, 4)).toEqual([
      `${GREEN}●${RESET} Coord Claude        ${DIM}(PID ${process.pid})${RESET}`,
      `${RED}●${RESET} Coord Watchdog      ${DIM}(PID 99999999)${RESET}`,
      `${GREEN}●${RESET} Coord Tmux          ${DIM}(PID 1234)${RESET}`,
      `${GREEN}●${RESET} Coord Sandbox proxy ${DIM}(PID 4321)${RESET}`,
    ]);
    expect(text).toContain("/path/to/my-repo");
  });

  test("repo info omits coordinator stoplights when no coordinator agent", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 5;
    panel.selectedRepoHeader = "my-repo";
    panel.selectedRepoPath = "/path/to/my-repo";
    panel.repoCoordinatorAgent = null;

    const lines = panel.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).not.toContain("Coord Claude");
    expect(text).not.toContain("Coord Watchdog");
    expect(text).not.toContain("Coord Tmux");
    expect(text).toContain("/path/to/my-repo");
  });

  describe("Default Agent Type field", () => {
    test("renders '(default)' when not set", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 8;
      panel.selectedRepoHeader = "my-repo";
      panel.selectedRepoPath = "/path/to/my-repo";
      panel.availableAgentTypes = ["coordinator", "manager", "worker"];
      panel.selectedRepoDefaultAgentType = undefined;
      const lines = panel.render(80);
      const text = lines.map(stripAnsi).join("\n");
      expect(text).toContain("Default Agent Type:");
      expect(text).toContain("(default)");
    });

    test("renders saved value when valid", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 8;
      panel.selectedRepoHeader = "my-repo";
      panel.selectedRepoPath = "/path/to/my-repo";
      panel.availableAgentTypes = ["coordinator", "manager", "worker"];
      panel.selectedRepoDefaultAgentType = "worker";
      const lines = panel.render(80);
      const text = lines.map(stripAnsi).join("\n");
      const row = text.split("\n").find((l) => l.includes("Default Agent Type:"))!;
      expect(row).toContain("worker");
      expect(row).not.toContain("(default)");
    });

    test("renders '(default)' when saved value is missing from available list", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 8;
      panel.selectedRepoHeader = "my-repo";
      panel.selectedRepoPath = "/path/to/my-repo";
      panel.availableAgentTypes = ["manager", "worker"];
      panel.selectedRepoDefaultAgentType = "deleted-type";
      const lines = panel.render(80);
      const text = lines.map(stripAnsi).join("\n");
      const row = text.split("\n").find((l) => l.includes("Default Agent Type:"))!;
      expect(row).toContain("(default)");
      expect(row).not.toContain("deleted-type");
    });

    test("focused row shows BOLD GREEN with cycle hint", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 8;
      panel.selectedRepoHeader = "my-repo";
      panel.selectedRepoPath = "/path/to/my-repo";
      panel.availableAgentTypes = ["manager", "worker"];
      panel.selectedRepoDefaultAgentType = "worker";
      panel.focused = true;
      panel.subField = "default-type";
      const lines = panel.render(80);
      const row = lines.find((l) => stripAnsi(l).includes("Default Agent Type:"))!;
      // BOLD = \x1b[1m, GREEN = \x1b[32m
      expect(row).toContain("\x1b[1m");
      expect(row).toContain("\x1b[32m");
      expect(stripAnsi(row)).toContain("[Space to cycle, Del to reset]");
    });

    test("unfocused row uses DIM label without cycle hint", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 8;
      panel.selectedRepoHeader = "my-repo";
      panel.selectedRepoPath = "/path/to/my-repo";
      panel.availableAgentTypes = ["manager"];
      panel.selectedRepoDefaultAgentType = "manager";
      panel.focused = false;
      panel.subField = "default-type";
      const lines = panel.render(80);
      const row = lines.find((l) => stripAnsi(l).includes("Default Agent Type:"))!;
      expect(stripAnsi(row)).not.toContain("[Space to cycle, Del to reset]");
      // DIM = \x1b[2m
      expect(row).toContain("\x1b[2m");
    });

    test("notes sub-field focus does not enable default-type cycle hint", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 8;
      panel.selectedRepoHeader = "my-repo";
      panel.selectedRepoPath = "/path/to/my-repo";
      panel.availableAgentTypes = ["manager"];
      panel.focused = true;
      panel.subField = "notes";
      const lines = panel.render(80);
      const text = lines.map(stripAnsi).join("\n");
      expect(text).not.toContain("[Space to cycle, Del to reset]");
    });

    test("Notes section renders for repo header with editor content", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 12;
      panel.selectedRepoHeader = "my-repo";
      panel.selectedRepoPath = "/path/to/my-repo";
      panel.availableAgentTypes = ["manager"];
      panel.notesEditor.setText("remember to refactor X");
      const lines = panel.render(60);
      const text = lines.map(stripAnsi).join("\n");
      expect(text).toContain("Notes:");
      expect(text).toContain("remember to refactor X");
    });

    test("the end of a word-wrapped note stays visible in a short panel", () => {
      const panel = new InfoPanelComponent();
      panel.selectedRepoHeader = "my-repo";
      panel.displayHeight = 5;
      panel.focused = true;
      panel.subField = "notes";
      panel.notesEditor.setText("one two six");
      expect(panel.render(8).map(stripAnsi).at(-1)).toBe("│ six█");
    });

    test("Notes section shows BOLD GREEN label and Esc hint when sub-focused", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 12;
      panel.selectedRepoHeader = "my-repo";
      panel.selectedRepoPath = "/path/to/my-repo";
      panel.availableAgentTypes = ["manager"];
      panel.focused = true;
      panel.subField = "notes";
      const lines = panel.render(60);
      const labelRow = lines.find((l) => stripAnsi(l).includes("Notes:"))!;
      // BOLD = \x1b[1m, GREEN = \x1b[32m
      expect(labelRow).toContain("\x1b[1m");
      expect(labelRow).toContain("\x1b[32m");
      expect(stripAnsi(labelRow)).toContain("[Esc to cancel]");
    });

    test("Notes section not rendered for agent info", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 10;
      const agent = makeAgent({ id: "agent-x" });
      agent.meta.prompt = "do work";
      panel.agent = agent;
      const lines = panel.render(60);
      const text = lines.map(stripAnsi).join("\n");
      expect(text).not.toContain("Notes:");
    });

    test("Default Agent Type row not rendered for agent info", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 10;
      const agent = makeAgent({ id: "agent-x" });
      agent.meta.prompt = "do work";
      panel.agent = agent;
      panel.availableAgentTypes = ["manager", "worker"];
      const lines = panel.render(60);
      const text = lines.map(stripAnsi).join("\n");
      expect(text).not.toContain("Default Agent Type:");
    });

    test("computeNextAgentType cycles from saved value", () => {
      const panel = new InfoPanelComponent();
      panel.availableAgentTypes = ["coordinator", "manager", "worker"];
      panel.selectedRepoDefaultAgentType = "manager";
      expect(panel.computeNextAgentType()).toBe("worker");
    });

    test("computeNextAgentType wraps from last to first", () => {
      const panel = new InfoPanelComponent();
      panel.availableAgentTypes = ["coordinator", "manager", "worker"];
      panel.selectedRepoDefaultAgentType = "worker";
      expect(panel.computeNextAgentType()).toBe("coordinator");
    });

    test("computeNextAgentType from unset advances past resolved default", () => {
      const panel = new InfoPanelComponent();
      panel.availableAgentTypes = ["coordinator", "manager", "worker"];
      panel.selectedRepoDefaultAgentType = undefined;
      // resolved default = "manager", next = "worker"
      expect(panel.computeNextAgentType()).toBe("worker");
    });

    test("computeNextAgentType jumps to first when saved value is missing", () => {
      const panel = new InfoPanelComponent();
      panel.availableAgentTypes = ["coordinator", "manager", "worker"];
      panel.selectedRepoDefaultAgentType = "vanished";
      expect(panel.computeNextAgentType()).toBe("coordinator");
    });

    test("computeNextAgentType returns null with no available types", () => {
      const panel = new InfoPanelComponent();
      panel.availableAgentTypes = [];
      panel.selectedRepoDefaultAgentType = undefined;
      expect(panel.computeNextAgentType()).toBeNull();
    });
  });

  test("claude PID dead shows red indicator", () => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 5;
    const agent = makeAgent({ id: "agent-dead" });
    agent.meta.claude_pid = "99999999";
    panel.agent = agent;

    const lines = panel.render(60);
    // Red ANSI code \x1b[31m should appear for Claude
    expect(lines[0]!).toContain("\x1b[31m");
  });

  describe("team mode (§17.3c)", () => {
    test("renders team name, member count, created_by, and a formatted created date", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 8;
      // 2024-01-15 00:00:00 local — created_epoch is SECONDS (§16.2).
      const createdEpoch = Math.floor(new Date(2024, 0, 15, 9, 30, 0).getTime() / 1000);
      panel.selectedTeam = {
        name: "backend",
        createdEpoch,
        createdBy: "agent-creator",
        memberCount: 3,
      };
      const text = panel.render(60).map(stripAnsi).join("\n");
      expect(text).toContain("@backend");
      expect(text).toContain("Members: 3");
      expect(text).toContain("Created by: agent-creator");
      // Date formatted via _formatTimestamp (YYYY-MM-DD HH:MM:SS).
      expect(text).toContain("2024-01-15 09:30:00");
    });

    test("created_by of '' renders as 'user'", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 8;
      panel.selectedTeam = {
        name: "frontend",
        createdEpoch: 1700000000,
        createdBy: "",
        memberCount: 0,
      };
      const text = panel.render(60).map(stripAnsi).join("\n");
      expect(text).toContain("@frontend");
      expect(text).toContain("Created by: user");
      expect(text).toContain("Members: 0");
    });

    test("team branch takes precedence and does not break agent rendering", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 9;
      panel.selectedTeam = { name: "ops", createdEpoch: 1700000000, createdBy: "@system", memberCount: 1 };
      let text = panel.render(60).map(stripAnsi).join("\n");
      expect(text).toContain("@ops");
      expect(text).toContain("Created by: @system");

      // Clearing selectedTeam falls back to the agent branch unchanged.
      panel.selectedTeam = null;
      const agent = makeAgent({ id: "agent-fallback" });
      agent.meta.model = "opus";
      panel.agent = agent;
      text = panel.render(60).map(stripAnsi).join("\n");
      expect(text).not.toContain("@ops");
      expect(text).toContain("opus");
    });

    test("clearing selectedTeam (null) falls back to 'No selection'", () => {
      const panel = new InfoPanelComponent();
      panel.displayHeight = 5;
      panel.selectedTeam = { name: "x", createdEpoch: 1700000000, createdBy: "user", memberCount: 1 };
      expect(panel.render(60).map(stripAnsi).join("\n")).toContain("@x");
      panel.selectedTeam = null;
      const text = panel.render(60).map(stripAnsi).join("\n");
      expect(text).toContain("No selection");
    });
  });
});

// Phase 3 of docs/plans/local-remote-agent-sharing-plan.md: one agent panel
// renderer, fed plain fields by a local agent and by a peer's agent.
describe("agent panel, local and remote", () => {
  type RemoteRow = Extract<RemoteEntry, { kind: "remote-agent" }>;
  const remoteRow = (remote: Partial<RemoteAgent> = {}, row: Partial<RemoteRow> = {}): RemoteRow => ({
    kind: "remote-agent", peerId: "a1".repeat(32), peerName: "Laptop", connector: "", linkStatus: "connected", orphaned: false,
    remote: { id: "agent-1", nickname: null, repoName: "App", repoRegistryName: "app", repoPath: "/peer/app", state: "running",
      agentType: "worker", manager: null, createdEpoch: 1_700_000_000, model: "claude:sonnet", icon: "⚙", summary: "Builds the parser", sandbox: "disabled" as const, ...remote },
    ...row,
  });
  const lines = (panel: InfoPanelComponent, width = 60) => panel.render(width).map((line) => stripAnsi(line).trimEnd()).filter(Boolean);
  /** A probe's path lists for an agent with no paths block. */
  const NO_PATHS: PathsConfig = { allowRead: [], allowWrite: [], deny: [] };
  const panelFor = (setup: (panel: InfoPanelComponent) => void) => {
    const panel = new InfoPanelComponent();
    panel.displayHeight = 20;
    setup(panel);
    return panel;
  };
  /** A local agent with every field the shared part of the panel draws. */
  const localAgent = () => {
    const agent = makeAgent({ id: "agent-1", repoPath: "/repos/app", repoName: "app" });
    Object.assign(agent.meta, { agentType: "worker", nickname: "nick", manager: "gone", summary: "Builds\nthe parser",
      paths: { allowRead: ["/a"], allowWrite: ["/b"], deny: [] } });
    agent.orphaned = true;
    return agent;
  };

  afterEach(() => {
    isPidAliveCtx.reset();
    isPidAliveSinceCtx.reset();
  });

  test("a local agent's panel keeps its lines and their order", () => {
    isPidAliveCtx.set(() => false);
    isPidAliveSinceCtx.set(() => false);
    const agent = localAgent();
    const panel = panelFor((p) => {
      p.machineName = "studio";
      p.agent = agent;
      p.allAgents = [makeFlatAgent(agent)];
    });
    expect(lines(panel)).toEqual([
      "● Claude (PID 12345)", "● Watchdog", "● Tmux", "● Git Status",
      "Full id: studio/app/agent-1", "Nickname: nick", "Type: worker", "Model: claude:sonnet",
      "Sandbox: enabled", "Paths ro: /a", "Paths rw: /b",
      "⚠ Manager not found: gone", "Summary:", "Builds the parser",
    ]);
  });

  test("a remote agent shows every line of the local panel, colors included, under its Machine line", () => {
    isPidAliveCtx.set(() => false);
    isPidAliveSinceCtx.set(() => false);
    const agent = localAgent();
    agent.meta.tmux_session = "local-pane";
    agent.meta.sandbox_proxy_pid = 54321;
    const localPanel = panelFor((p) => {
      p.machineName = "laptop"; // A machine name is read in clean form.
      p.agent = agent;
      p.allAgents = [makeFlatAgent(agent)];
      p.liveTmuxSessions = new Set(["local-pane"]);
      p.tmuxPanePids = new Map([["local-pane", 9876]]);
      p.gitCleanliness = "dirty";
      p.gitHead = "abc1234";
      p.gitCommitCount = 2;
    });
    const remotePanel = panelFor((p) => {
      p.remote = remoteRow({ id: "agent-1", nickname: "nick", manager: "gone", sandbox: "enabled" }, { orphaned: true });
      p.remoteProbe = { lights: { cli: false, watchdog: false, tmux: true, cliPid: 12345, tmuxPanePid: 9876, proxyPid: 54321, proxy: false }, git: { cleanliness: "dirty", head: "abc1234", commits: 2 },
        paths: { allowRead: ["/a"], allowWrite: ["/b"], deny: [] } };
    });
    expect(lines(remotePanel)).toEqual([
      "Machine: Laptop · connected",
      "● Claude        (PID 12345)", "● Watchdog", "● Tmux          (PID 9876)", "● Sandbox proxy (PID 54321)", "● Git Status (abc1234, 2 commits)",
      "Full id: laptop/app/agent-1", "Nickname: nick", "Type: worker", "Model: claude:sonnet",
      "Sandbox: enabled", "Paths ro: /a", "Paths rw: /b",
      "⚠ Manager not found: gone", "Summary:", "Builds the parser",
    ]);
    // The local panel's lines drawn byte for byte, below the Machine line.
    const drawn = (panel: InfoPanelComponent) => panel.render(60).filter((line) => stripAnsi(line).trim() !== "");
    expect(drawn(remotePanel).slice(1)).toEqual(drawn(localPanel));

    // A peer that sends only the PID leaves the proxy's liveness unknown.
    delete remotePanel.remoteProbe!.lights.proxy;
    expect(drawn(remotePanel)).toContain(`${DIM_GRAY}●${RESET} Sandbox proxy ${DIM}(PID 54321)${RESET}`);
  });

  test("a narrow, short remote panel keeps the agent ID and paths visible", () => {
    const panel = panelFor((p) => {
      p.displayHeight = 11;
      p.remote = remoteRow({ id: "worker-abc", nickname: "abc-nick", repoRegistryName: "customer-billing" }, { peerName: "Laptop B" });
      p.remoteProbe = { lights: { cli: true, watchdog: true, tmux: true }, git: { cleanliness: "clean", head: null, commits: null },
        paths: { allowRead: ["/data"], allowWrite: [], deny: [] } };
    });
    const rendered = lines(panel, 30);
    const fullId = rendered.findIndex((line) => line.startsWith("Full id:"));
    expect(rendered.slice(fullId)).toEqual([
      "Full id: laptop-b/…/worker-abc", "Nickname: abc-nick", "Type: worker", "Model: claude:sonnet",
      "Sandbox: disabled", "Paths ro: /data",
    ]);
  });

  test("a remote agent's panel draws the Machine line's link word in color and leaves out lines it has no value for", () => {
    for (const [linkStatus, color] of [["connected", GREEN], ["connecting", YELLOW], ["offline", RED]] as const) {
      const panel = panelFor((p) => { p.remote = remoteRow({ agentType: null, model: null, summary: "" }, { linkStatus }); });
      expect(lines(panel)).toEqual([
        `Machine: Laptop · ${linkStatus}`, "● Claude", "● Watchdog", "● Tmux", "● Git Status",
        "Full id: laptop/app/agent-1", "Type: —", "Model: —", "Sandbox: disabled", "Paths: unknown",
      ]);
      expect(panel.render(60)[0]).toContain(`${color}${linkStatus}`);
    }
    // A manager its peer lists is not an orphan.
    const found = panelFor((p) => { p.remote = remoteRow({ manager: "mgr" }); });
    expect(lines(found).some((line) => line.includes("Manager"))).toBe(false);
  });

  test("a remote state named after an inherited property draws nothing inherited", () => {
    for (const state of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const text = panelFor((p) => { p.remote = remoteRow({ state }); }).render(60).join("\n");
      expect(text).not.toContain("function");
      expect(text).not.toContain("[object");
      expect(stripAnsi(text)).toContain("Full id: laptop/app/agent-1");
    }
  });

  test("every remote line is cut to the panel's width, the summary wrapped", () => {
    const long = (c: string) => c.repeat(200);
    const panel = panelFor((p) => {
      p.remote = remoteRow({ id: long("i"), nickname: long("n"), agentType: long("t"), manager: long("m"), model: long("x"), summary: long("s "),
        sandbox: "unavailable (unknown CLI)" }, { orphaned: true, peerName: long("P") });
      p.remoteProbe = { lights: { cli: true, watchdog: false, tmux: true }, git: { cleanliness: "dirty", head: "f".repeat(64), commits: 123456 },
        paths: { allowRead: [long("r")], allowWrite: [long("w")], deny: [long("d")] } };
    });
    for (const width of [10, 20, 40, 60]) {
      const drawn = panel.render(width);
      expect(drawn.filter((line) => visibleWidth(line) > width)).toEqual([]);
      expect(drawn.map(stripAnsi).filter((line) => line.startsWith("s s")).length).toBeGreaterThan(1);
      // Every field is drawn, each cut to the width.
      const text = drawn.map(stripAnsi);
      // A bare model name is a legacy Claude one.
      for (const head of ["Machine", "● Claude", "● Watchdog", "● Tmux", "● Git Status", "Id", "Type", "Model", "Sandbox", "Paths ro", "Paths rw", "Paths deny", "⚠ Manager", "Summary"]) {
        expect(text.some((line) => line.startsWith(head.slice(0, width)))).toBe(true);
      }
    }
  });

  describe("a remote agent's live and policy lines", () => {
    const colorOf = (line: string) => [GREEN, RED, YELLOW, DIM_GRAY].find((color) => line.startsWith(`${color}●`));
    /** The four light lines (CLI, Watchdog, Tmux, Git Status) as drawn, under the Machine line. */
    const lights = (panel: InfoPanelComponent) => panel.render(60).slice(1, 5);

    test("before a probe answers, every light and Git Status is grey, with no parentheses", () => {
      const panel = panelFor((p) => { p.remote = remoteRow(); });
      const drawn = lights(panel);
      expect(drawn.map(stripAnsi)).toEqual(["● Claude", "● Watchdog", "● Tmux", "● Git Status"]);
      expect(drawn.map(colorOf)).toEqual([DIM_GRAY, DIM_GRAY, DIM_GRAY, DIM_GRAY]);
    });

    test("after a probe, each light is green for true and red for false; a failed probe (null) is grey again", () => {
      const panel = panelFor((p) => {
        p.remote = remoteRow();
        p.remoteProbe = { lights: { cli: true, watchdog: false, tmux: true }, git: { cleanliness: null, head: null, commits: null }, paths: NO_PATHS };
      });
      expect(lights(panel).map(colorOf)).toEqual([GREEN, RED, GREEN, DIM_GRAY]);
      panel.remoteProbe = { lights: { cli: false, watchdog: true, tmux: false }, git: { cleanliness: "clean", head: null, commits: null }, paths: NO_PATHS };
      expect(lights(panel).map(colorOf)).toEqual([RED, GREEN, RED, GREEN]);
      panel.remoteProbe = null;
      expect(lights(panel).map(colorOf)).toEqual([DIM_GRAY, DIM_GRAY, DIM_GRAY, DIM_GRAY]);
      expect(lights(panel).map(stripAnsi)).toEqual(["● Claude", "● Watchdog", "● Tmux", "● Git Status"]);
    });

    test("a CLI light its machine could not read in time (null) is grey, the other lights as answered", () => {
      const panel = panelFor((p) => {
        p.remote = remoteRow();
        p.remoteProbe = { lights: { cli: null, watchdog: true, tmux: false }, git: { cleanliness: "clean", head: null, commits: null }, paths: NO_PATHS };
      });
      expect(lights(panel).map(colorOf)).toEqual([DIM_GRAY, GREEN, RED, GREEN]);
      expect(lights(panel).map(stripAnsi)).toEqual(["● Claude", "● Watchdog", "● Tmux", "● Git Status"]);
    });

    test("Git Status takes every local form", () => {
      const cases: [GitStatusProbe, string, string][] = [
        [{ cleanliness: "clean", head: "abc1234", commits: 3 }, "● Git Status (abc1234, 3 commits)", GREEN],
        [{ cleanliness: "dirty", head: "abc1234", commits: 1 }, "● Git Status (abc1234, 1 commit)", YELLOW],
        [{ cleanliness: "clean", head: "abc1234", commits: 0 }, "● Git Status (abc1234, 0 commits)", GREEN],
        [{ cleanliness: "dirty", head: "abc1234", commits: null }, "● Git Status (abc1234)", YELLOW],
        // No HEAD (an unborn branch): no parentheses, the count with it.
        [{ cleanliness: "clean", head: null, commits: 4 }, "● Git Status", GREEN],
        [{ cleanliness: null, head: "abc1234", commits: 2 }, "● Git Status (abc1234, 2 commits)", DIM_GRAY],
      ];
      for (const [git, text, color] of cases) {
        const remote = panelFor((p) => {
          p.remote = remoteRow();
          p.remoteProbe = { lights: { cli: true, watchdog: true, tmux: true }, git, paths: NO_PATHS };
        });
        const line = remote.render(60)[4]!;
        expect(stripAnsi(line)).toBe(text);
        expect(colorOf(line)).toBe(color);
        // The same line a local agent draws from the same values.
        const local = panelFor((p) => {
          p.agent = localAgent();
          p.gitCleanliness = git.cleanliness;
          p.gitHead = git.head;
          p.gitCommitCount = git.commits;
        });
        expect(local.render(60)[3]).toBe(line);
      }
    });

    test("Sandbox shows each of the host's three texts", () => {
      for (const sandbox of ["enabled", "disabled", "unavailable (unknown CLI)"] as const) {
        const panel = panelFor((p) => { p.remote = remoteRow({ sandbox }); });
        expect(lines(panel)).toContain(`Sandbox: ${sandbox}`);
        expect(lines(panel).indexOf(`Sandbox: ${sandbox}`)).toBe(lines(panel).indexOf("Model: claude:sonnet") + 1);
      }
    });

    test("Paths is one grey `Paths: unknown` line before a probe answers and after a failed one", () => {
      const panel = panelFor((p) => { p.remote = remoteRow(); });
      const pathsLines = () => panel.render(60).filter((line) => stripAnsi(line).startsWith("Paths"));
      expect(pathsLines().map(stripAnsi).map((line) => line.trimEnd())).toEqual(["Paths: unknown"]);
      expect(pathsLines()[0]).toContain(`${DIM_GRAY}unknown`);
      expect(lines(panel).indexOf("Paths: unknown")).toBe(lines(panel).indexOf("Sandbox: disabled") + 1);
      panel.remoteProbe = { lights: { cli: true, watchdog: true, tmux: true }, git: { cleanliness: "clean", head: null, commits: null }, paths: { allowRead: ["/a"], allowWrite: [], deny: [] } };
      expect(pathsLines().map(stripAnsi).map((line) => line.trimEnd())).toEqual(["Paths ro: /a"]);
      panel.remoteProbe = null;
      expect(pathsLines().map(stripAnsi).map((line) => line.trimEnd())).toEqual(["Paths: unknown"]);
    });

    test("Paths draws one line per non-empty list, else runtime roots only, as locally", () => {
      const cases: [PathsConfig, string[]][] = [
        [{ allowRead: [], allowWrite: [], deny: [] }, ["Paths: runtime roots only"]],
        [{ allowRead: ["/a", "/b"], allowWrite: [], deny: [] }, ["Paths ro: /a, /b"]],
        [{ allowRead: [], allowWrite: ["/w"], deny: ["/d", "/e"] }, ["Paths rw: /w", "Paths deny: /d, /e"]],
        [{ allowRead: ["/r"], allowWrite: ["/w"], deny: ["/d"] }, ["Paths ro: /r", "Paths rw: /w", "Paths deny: /d"]],
      ];
      for (const [paths, expected] of cases) {
        const remote = lines(panelFor((p) => {
          p.remote = remoteRow();
          p.remoteProbe = { lights: { cli: true, watchdog: true, tmux: true }, git: { cleanliness: "clean", head: null, commits: null }, paths };
        }));
        const sandboxAt = remote.indexOf("Sandbox: disabled");
        expect(remote.slice(sandboxAt + 1, sandboxAt + 1 + expected.length)).toEqual(expected);
        // The local panel draws the same lines from the same lists.
        const agent = localAgent();
        agent.meta.paths = paths;
        expect(lines(panelFor((p) => { p.agent = agent; })).filter((line) => line.startsWith("Paths"))).toEqual(expected);
      }
    });

    test("drawn from the probe's projection, each Paths line is the local line drawn from the whole lists, at every width up to the widest panel", () => {
      const cases: [string, PathsConfig][] = [
        ["ASCII", {
          allowRead: [`/${"a".repeat(108)}/SECRETTAIL`],
          allowWrite: ["/repos/one", "/repos/two", `/${"w".repeat(150)}`],
          deny: ["x".repeat(107), "y"],
        }],
        ["wide", { allowRead: [`x${"漢".repeat(100)}`], allowWrite: ["漢".repeat(54), "y"], deny: ["路径/".repeat(60)] }],
        ["combining", { allowRead: ["é".repeat(200)], allowWrite: ["x".repeat(108), "́abc"], deny: ["/café/".repeat(30)] }],
      ];
      /**
       * The Paths lines as drawn. A line truncateToWidth cut ends in the reset
       * it appends, which draws nothing: the label's own reset came before it.
       */
      const drawnPaths = (panel: InfoPanelComponent, width: number) => panel.render(width)
        .filter((line) => stripAnsi(line).startsWith("Paths")).map((line) => line.replace(/\x1b\[0m$/, ""));
      for (const [kind, paths] of cases) {
        const projected = pathsProjection(paths);
        const agent = localAgent();
        agent.meta.paths = paths;
        const local = panelFor((p) => { p.agent = agent; });
        const remote = panelFor((p) => {
          p.remote = remoteRow();
          p.remoteProbe = { lights: { cli: true, watchdog: true, tmux: true }, git: { cleanliness: "clean", head: null, commits: null }, paths: projected };
        });
        for (const width of [INFO_PANEL_MAX_CELLS, 110, 100, 80, 60, 45, 30, 20, 12, 8]) {
          const drawn = drawnPaths(local, width);
          expect(drawn).toHaveLength(3);
          expect(drawnPaths(remote, width), `${kind} at ${width}`).toEqual(drawn);
        }
        // At the widest panel the projection is exactly what shows after each label, and nothing past it.
        const widest = drawnPaths(local, INFO_PANEL_MAX_CELLS).map(stripAnsi);
        for (const [i, key] of (["allowRead", "allowWrite", "deny"] as const).entries()) {
          const head = `${PATHS_LINE_LABELS[key]}: `;
          expect(widest[i]!.startsWith(head)).toBe(true);
          expect(projected[key].join(", "), `${kind} ${key}`).toBe(widest[i]!.slice(head.length));
        }
        // Every case is cut somewhere, so it shows less than the whole lists.
        expect(JSON.stringify(projected)).not.toBe(JSON.stringify(paths));
      }
      expect(JSON.stringify(pathsProjection(cases[0]![1]))).not.toContain("SECRETTAIL");
      expect(pathsProjection(cases[0]![1]).allowRead).toEqual([`/${"a".repeat(108)}/`]);
    });

    test("the CLI light's label follows the remote model, as locally", () => {
      for (const [model, label] of [
        ["claude:opus", "Claude"], ["codex:gpt-5.5", "Codex"], ["fugu:fugu", "Codex"], ["agy:default", "Antigravity"],
        ["sonnet", "Claude"], ["gemini:pro", "Agent"], [null, "Claude"],
      ] as const) {
        const panel = panelFor((p) => { p.remote = remoteRow({ model }); });
        expect(stripAnsi(panel.render(60)[1]!)).toBe(`● ${label}`);
      }
    });
  });
});

describe("repo main hash", () => {
  const hash = "0123456789abcdef0123456789abcdef01234567";
  const draw = (width: number, head: string | null) => {
    const panel = new InfoPanelComponent();
    panel.selectedRepoHeader = "my-repo";
    panel.selectedRepoPath = "/repo";
    panel.repoMainHead = head;
    panel.displayHeight = 20;
    return panel.render(width).map(line => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());
  };

  test("shows the full hash on one line when it fits", () => {
    expect(draw(60, hash)).toContain(`Main: ${hash}`);
  });

  test("wraps under the label without cutting the hash", () => {
    const lines = draw(30, hash);
    const at = lines.indexOf("Main:");
    expect(at).toBeGreaterThan(-1);
    expect(lines[at + 1]! + lines[at + 2]!).toBe(hash);
  });

  test("labels the hash and the Merge Base row with the branch set", () => {
    const panel = new InfoPanelComponent();
    Object.assign(panel, { selectedRepoHeader: "my-repo", selectedRepoPath: "/repo", repoMainHead: hash, repoMergeBase: "muse", displayHeight: 20 });
    const lines = panel.render(60).map(line => stripAnsi(line).trimEnd());
    expect(lines).toContain(`muse: ${hash}`);
    expect(lines).toContain("Merge Base: muse");
    panel.focused = true;
    panel.subField = "merge-base";
    expect(panel.render(60).map(line => stripAnsi(line).trimEnd())).toContain("Merge Base: muse [Space to choose, Del to reset]");
  });

  test("draws no row without a hash", () => {
    expect(draw(60, null).join("\n")).not.toContain("Main:");
  });
});
