/**
 * The first import of test-preload.ts (jobs 0 and 1 in its header).
 *
 * It points userHome() and the ib-watch log at a throwaway directory before
 * any module under test loads. It is a separate module because test-preload.ts
 * imports those modules statically, and static imports are all evaluated
 * before the importing module's own body runs, in the order they are written.
 * As the first import, this file's body runs before any of them.
 *
 * `bun test --parallel` runs the preload again for each test file, so each
 * file gets its own home, and the afterAll below removes it when that file is
 * done. In a plain `bun test` it runs once, at the end of the run. The watch
 * log is set on every run, not only when unset: under --parallel the value
 * left by an earlier file in the same worker points into a removed home.
 */
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { setDefaultUserHome } from "./src/home";

const testHome = mkdtempSync(join(tmpdir(), "ib-test-home-"));
mkdirSync(join(testHome, ".itsybitsy"));
writeFileSync(join(testHome, ".itsybitsy", "machine-name"), "testbox");
setDefaultUserHome(testHome);
process.env.IB_WATCH_LOG_PATH = join(testHome, ".itsybitsy", "watch.log");

afterAll(() => rmSync(testHome, { recursive: true, force: true }));
