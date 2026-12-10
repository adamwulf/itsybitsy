/**
 * This build's version, from package.json. The import is bundled into the
 * compiled `ib` binary, so it does not depend on a package.json beside it at
 * run time.
 */
import { statSync } from "node:fs";
import { basename } from "node:path";
import packageJson from "../package.json" with { type: "json" };

export const IB_VERSION: string = packageJson.version;

// Capture this once, while loading the entry point. Watchdogs can continue
// running after the executable at process.execPath has been replaced.
const buildIdentity = (() => {
  if (basename(process.execPath) !== "ib") return `${IB_VERSION} (source)`;
  try {
    const { mtime, ino } = statSync(process.execPath);
    return `${IB_VERSION} (${mtime.toISOString()}, inode ${ino})`;
  } catch {
    return IB_VERSION;
  }
})();

export function getIbBuildIdentity(): string {
  return buildIdentity;
}
