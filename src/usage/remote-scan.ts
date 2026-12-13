export async function runLocalUsageScanProcess(): Promise<void> {
  // Re-enter the same ib with its ordinary local defaults. SQLite work runs
  // outside the dashboard's event loop, and exit zero follows the commit.
  const standalone = "isStandaloneExecutable" in Bun && Bun.isStandaloneExecutable === true;
  const entry = standalone ? [] : ["--no-env-file", Bun.main];
  const scan = Bun.spawn([process.execPath, ...entry, "usage", "scan"], {
    stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([scan.exited, new Response(scan.stderr).text()]);
  if (code !== 0) throw new Error(stderr.trimEnd().split("\n").at(-1) || `Usage scan subprocess exited with status ${code}`);
}
