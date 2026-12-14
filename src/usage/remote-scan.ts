const COMMITTED = "usage scan committed";

/** A peer-requested scan publishes its result, so the requester can fetch it next. */
export async function runUsageScanWorker(args: string[]): Promise<void> {
  if (args.length) throw new Error("The usage scan worker takes no arguments");
  const [{ defaultScanOptions, scanUsage }, { publishUsageSnapshot }] = await Promise.all([import("./scan"), import("./snapshot")]);
  await scanUsage(defaultScanOptions());
  if (!await publishUsageSnapshot()) throw new Error("No committed usage scan to publish");
  console.log(COMMITTED);
}

export async function runLocalUsageScanProcess(): Promise<void> {
  // Compiled Bun entry points live in bunfs, including on Bun releases
  // without isStandaloneExecutable. A child needs the script only in source runs.
  const entry = Bun.main.startsWith("/$bunfs/") ? [] : ["--no-env-file", Bun.main];
  const scan = Bun.spawn([process.execPath, ...entry, "usage", "scan-worker"], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const [code, receipt] = await Promise.all([scan.exited, new Response(scan.stdout).text()]);
  if (code !== 0 || receipt.trim() !== COMMITTED) throw new Error("Usage scan subprocess failed");
}
