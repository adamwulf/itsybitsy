import { join, resolve } from "node:path";
import { userHome } from "./home";
import { defaultScanOptions, scanUsage, type ScanOptions } from "./usage/scan";
import type { UsageReport } from "./usage/report";
import type { Harness, Tokens } from "./usage/types";
import { handoffUsageScan } from "./peers/peer-outbox";
import { readConnectedPeerSnapshot } from "./peers/remote-agents";
import { singleLine } from "./peers/single-line";
import { readPeers, shortPeerId } from "./peers/store";

export function parseUsageScanArgs(args: string[]): ScanOptions & { peers?: true } {
  const options: ScanOptions & { peers?: true } = defaultScanOptions();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--rescan") {
      options.rescan = true;
      continue;
    }
    if (arg === "--peers") {
      options.peers = true;
      continue;
    }
    if (arg !== "--repo" && arg !== "--since" && arg !== "--timezone" && arg !== "--session-root") {
      throw new Error(`Unknown usage scan argument ${arg}`);
    }
    const value = args[++i];
    if (!value?.trim() || value.startsWith("--")) throw new Error(`${arg} requires a value`);
    switch (arg) {
      case "--repo":
        options.repos.push(value);
        break;
      case "--since": {
        const date = new Date(`${value}T00:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000") || !Number.isFinite(date.valueOf()) ||
            date.toISOString().slice(0, 10) !== value) throw new Error("--since requires a valid YYYY-MM-DD date");
        options.since = value;
        break;
      }
      case "--timezone":
        try {
          if (/^[+-]/.test(value)) throw new Error("Offset");
          options.timezone = new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
        } catch {
          throw new Error(`Invalid IANA timezone ${value}`);
        }
        break;
      case "--session-root": {
        const match = /^(claude|codex|agy)=(.+)$/.exec(value);
        if (!match?.[2]?.trim()) throw new Error("--session-root requires claude=<path>, codex=<path>, or agy=<path>");
        const path = match[2].startsWith("~/") ? join(userHome(), match[2].slice(2)) : resolve(match[2]);
        options.roots.push({ harness: match[1] as Harness, path });
        break;
      }
    }
  }
  return options;
}

const harnessName = { claude: "Claude Code", codex: "Codex", agy: "agy" };
const providerName: Record<string, string> = {
  anthropic: "Anthropic", openai: "OpenAI", google: "Google", lmstudio: "LM Studio", "lm-studio": "LM Studio",
  fugu: "Fugu", unknown: "Unknown",
};
const count = new Intl.NumberFormat("en-US");

function formatTokens(tokens: Tokens): string {
  const value = (n: number | null) => n === null ? "—" : count.format(n);
  return `${value(tokens.input)} input · ${value(tokens.output)} output · ` +
    `${value(tokens.cacheRead)} cache read · ${value(tokens.cacheWrite)} cache write`;
}

export function formatUsageReport(report: UsageReport): string {
  const { window, files, attribution } = report;
  const lines = [
    `Usage scan · ${window.since ? `since ${window.since}` : "all dates"} · ${window.timezone}`,
    `Scope  ${report.scope.allRepos ? "All known local repos" : report.scope.repos.map(repo => repo.name).join(", ")}${report.scope.systemCoordinator ? " and system coordinator" : ""}`,
    `Index  ${report.indexPath}`,
    `Files  ${files.new} new · ${files.updated} updated · ${files.unchanged} unchanged · ${files.unreadable} unreadable · ${files.retained} retained`,
    "",
  ];
  const rows = [["Harness", "Provider", "Agents", "Session matched", "With tokens"]];
  for (const row of report.harnessCoverage) rows.push([
    harnessName[row.harness], providerName[row.provider] ?? row.provider,
    count.format(row.agents), count.format(row.matched), count.format(row.withTokens),
  ]);
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => row[column]!.length)));
  for (const row of rows) lines.push(row.map((cell, column) => column < 2
    ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!)).join("  "));
  const roles = ["coordinator", "manager", "worker", "unknown"].map(role => `${report.agents.effectiveRole[role] ?? 0} ${role}`);
  lines.push(
    "", `ib agent tokens    ${formatTokens(report.tokens.agent)}`,
    `Standalone tokens  ${formatTokens(report.tokens.standalone)}`,
    `Unresolved owner   ${formatTokens(report.tokens.unresolved)}`,
    `Agent roles        ${roles.join(" · ")}`,
    `Attribution (all indexed dates)  ${attribution.standalone} standalone sessions · ${attribution.unknownRepo} sessions with unknown repo · ${attribution.ambiguousOwner} ambiguous owners`,
  );
  const workloads = report.agents.reviewWorkloads.map(({ kind, source, count }) =>
    `${count} ${kind === "mixed" ? "mixed" : "review"} (${source === "declared_type" ? "declared" : "inferred"})`);
  if (workloads.length) lines.push(`Review workload    ${workloads.join(" · ")}`);
  const gaps = report.sessionCoverage.filter(row => row.sessions > row.withTokens || row.withMissingCounters);
  if (gaps.length) {
    lines.push("Session coverage gaps by first observed month");
    for (const row of gaps) lines.push(
      `  ${row.firstObservedMonth ?? "Unknown month"}  ${harnessName[row.harness]}  ` +
      `${row.sessions - row.withTokens}/${row.sessions} unmetered · ${row.withMissingCounters} with records missing counters`,
    );
  }
  const unbucketed = Object.entries(report.unbucketed).filter(([, tokens]) => Object.values(tokens).some(value => value !== null));
  if (unbucketed.length) lines.push(`Unbucketed usage   ${unbucketed.map(([owner, tokens]) => `${owner} ${formatTokens(tokens)}`).join(" · ")}`);
  const claudeEstimates = report.claudeCostEstimates.sessions.length;
  if (claudeEstimates) lines.push(`Claude cost estimates  ${count.format(claudeEstimates)} lifetime session estimates in --json`);
  const { conversations, serverLogs } = report.inventory.lmStudio;
  if (conversations || serverLogs) lines.push(`LM Studio files    ${count.format(conversations)} conversations · ${count.format(serverLogs)} server logs`);
  if (report.warnings.length) {
    const warnings = new Map<string, number>();
    const labels: Record<string, string> = {
      malformed: "malformed records", unsupported: "unsupported records", missingCounters: "records without counters",
      "missing-root": "missing roots", "unavailable-repo": "unavailable repos", "unreadable-root": "unreadable roots",
      "missing-meta": "missing agent metadata", "unreadable-session": "unreadable session files",
      "unverified-archive-session": "archives without verified session identity",
      "conflicting-transcript-copy": "conflicting transcript observations",
      "unverifiedFork": "unverified fork intervals", "unverified-fork-usage": "unverified fork records",
      "ambiguousLastUsage": "ambiguous Codex request counters",
    };
    for (const warning of report.warnings) warnings.set(warning.code, (warnings.get(warning.code) ?? 0) + (warning.count ?? 1));
    lines.push(`Warnings           ${Array.from(warnings, ([code, n]) => `${count.format(n)} ${labels[code] ?? code}`).join(" · ")}`);
    for (const warning of report.warnings.filter(warning => warning.count === undefined).slice(0, 10)) {
      lines.push(`  ${warning.code}  ${warning.path}`);
    }
  }
  return lines.join("\n");
}

type PeerScanResult = { id: string; name: string } & ({ ok: true } | { ok: false; error: string });

const errorText = (err: unknown) => singleLine(err instanceof Error ? err.message : String(err));

async function scanConnectedPeers(): Promise<{ peers: PeerScanResult[]; peerError?: string }> {
  let connected;
  try {
    connected = await readConnectedPeerSnapshot();
    if (connected.some(peer => typeof peer.id !== "string")) throw new Error("Connected-peer snapshot is missing peer IDs");
  } catch {
    // A fresh installation has no endpoint owner because watch sees no peers.
    const paired = await readPeers().catch(() => null);
    if (paired?.length === 0) return { peers: [] };
    return { peers: [], peerError: "Could not read connected peers from the endpoint-owning ib watch" };
  }
  const peers = await Promise.all(connected.map(async ({ id, name }): Promise<PeerScanResult> => {
    const result = await handoffUsageScan(id, name);
    return result.ok ? { id, name, ok: true } : { id, name, ok: false, error: singleLine(result.stderr) };
  }));
  return { peers };
}

export async function runUsageScan(args: string[]): Promise<number> {
  const { peers: scanPeers, ...options } = parseUsageScanArgs(args);
  const localScan = () => scanUsage(options, message => console.error(message));
  if (!scanPeers) {
    const report = await localScan();
    console.log(options.json ? JSON.stringify(report) : formatUsageReport(report));
    return 0;
  }

  const [remote, local] = await Promise.all([
    scanConnectedPeers(),
    localScan().then(report => ({ report }), err => ({ localError: errorText(err) })),
  ]);
  if (options.json) {
    console.log(JSON.stringify({ ...("report" in local ? local.report : local), ...remote }));
  } else {
    if ("report" in local) console.log(formatUsageReport(local.report));
    else console.error(`Usage scan failed: ${local.localError}`);
    if (remote.peerError) console.error(remote.peerError);
    else if (!remote.peers.length) console.log("No connected peers.");
    for (const peer of remote.peers) {
      const label = `${singleLine(peer.name)} (${shortPeerId(peer.id)})`;
      if (peer.ok) console.log(`${label}: usage scan committed`);
      else console.error(`${label}: ${peer.error}`);
    }
  }
  return "localError" in local || remote.peerError || remote.peers.some(peer => !peer.ok) ? 1 : 0;
}
