/**
 * The `agent-probe` reply's path lists (plan Phase 9, SPEC §20.4 "Agent
 * probe"): pathsProjection's rule. That a remote panel drawn from the
 * projection matches the local panel drawn from the whole lists is in
 * src/tui/info-panel.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import {
  INFO_PANEL_MAX_CELLS, PATHS_ENTRY_SEPARATOR, PATHS_LINE_LABELS, PEER_PATHS_MAX_CODE_POINTS, PEER_PATHS_MAX_ENTRIES,
  pathsProjection, projectPathList,
} from "./agent-probe";
import type { PathsConfig } from "./sandbox";
import { MAX_SIDEBAR } from "./tui/sidebar";

/** `list` as the read-only Paths line's projection: `Paths ro: ` leaves 110 cells. */
const ro = (list: string[]) => pathsProjection({ allowRead: list, allowWrite: [], deny: [] }).allowRead;
const points = (text: string) => Array.from(text).length;

describe("pathsProjection", () => {
  test("its bounds: the widest panel is the widest sidebar, 32 entries, 1024 code points; the panel's labels and separator", () => {
    expect(INFO_PANEL_MAX_CELLS).toBe(MAX_SIDEBAR);
    expect(PEER_PATHS_MAX_ENTRIES).toBe(32);
    expect(PEER_PATHS_MAX_CODE_POINTS).toBe(1024);
    expect(PATHS_LINE_LABELS).toEqual({ allowRead: "Paths ro", allowWrite: "Paths rw", deny: "Paths deny" });
    expect(PATHS_ENTRY_SEPARATOR).toBe(", ");
  });

  test("a list that fits is kept whole, an empty one stays empty", () => {
    expect(ro([])).toEqual([]);
    expect(ro(["/a", "/b"])).toEqual(["/a", "/b"]);
    // 10 cells of label and 110 of entries: exactly the widest line.
    expect(ro(["x".repeat(110)])).toEqual(["x".repeat(110)]);
  });

  test("the cut is where the widest line ends, its label included: nothing past it crosses", () => {
    // `Paths ro: ` leaves 110 cells, so the path's tail never shows on any panel.
    expect(ro([`/${"a".repeat(108)}/SECRETTAIL`])).toEqual([`/${"a".repeat(108)}/`]);
    // Each label leaves its own room.
    const tail = `/${"b".repeat(200)}`;
    const cut = pathsProjection({ allowRead: [tail], allowWrite: [tail], deny: [tail] });
    expect(cut.allowRead[0]).toHaveLength(110);
    expect(cut.allowWrite[0]).toHaveLength(110);
    expect(cut.deny[0]).toHaveLength(108);
  });

  test("an entry the cut falls in keeps its shown part, and the walk stops there", () => {
    expect(ro(["x".repeat(50), "y".repeat(100), "z"])).toEqual(["x".repeat(50), "y".repeat(58)]);
  });

  test("a cut inside a separator ends the previous entry with what shows of it; one right after it keeps the next entry as empty", () => {
    expect(ro(["x".repeat(109), "y"])).toEqual([`${"x".repeat(109)},`]);
    expect(ro(["x".repeat(108), "y"])).toEqual(["x".repeat(108), ""]);
    expect(ro(["x".repeat(110), "y"])).toEqual(["x".repeat(110)]);
  });

  test("wide characters are measured in cells: one that would cross the edge is left out whole", () => {
    expect(ro(["漢".repeat(100)])).toEqual(["漢".repeat(55)]);
    // 1 + 54 * 2 = 109 cells: the next character needs two.
    expect(ro([`x${"漢".repeat(100)}`])).toEqual([`x${"漢".repeat(54)}`]);
    expect(ro(["漢".repeat(54), "y"])).toEqual(["漢".repeat(54), ""]);
    expect(pathsProjection({ allowRead: [], allowWrite: [], deny: ["漢".repeat(100)] }).deny).toEqual(["漢".repeat(54)]);
  });

  test("combining marks draw in no cell: a decomposed path keeps every character the panel shows", () => {
    const accented = "é".repeat(200);
    // 110 graphemes of one cell each, 220 code points.
    expect(ro([accented])).toEqual(["é".repeat(110)]);
    // A mark at the start of an entry joins the separator's space, so it shows with it.
    expect(ro(["x".repeat(108), "́abc"])).toEqual(["x".repeat(108), "́"]);
  });

  test("control and format characters are dropped before it measures", () => {
    expect(pathsProjection({ allowRead: [`/a\x1b[31m\n${"x".repeat(200)}`], allowWrite: ["/b‮​"], deny: ["\x07/c"] }))
      .toEqual({ allowRead: [`/a[31m${"x".repeat(104)}`], allowWrite: ["/b"], deny: ["/c"] });
    // An entry of nothing but those is kept as empty: the list still draws its line.
    expect(ro(["\u0000​"])).toEqual([""]);
  });

  test("at most 32 entries are measured", () => {
    const many = Array.from({ length: 50 }, (_, i) => String.fromCharCode(97 + (i % 26)));
    // 32 one-character entries are 94 cells: the count bound cuts first.
    expect(ro(many)).toEqual(many.slice(0, 32));
  });

  test("at most 1024 code points of entries are measured, the entry that crosses cut to fit", () => {
    // Marks alone draw in one cell however many there are, so only this bound holds them.
    expect(ro(["́".repeat(5_000)])).toEqual(["́".repeat(1024)]);
    expect(ro(["́".repeat(1_000), "́".repeat(1_000), "/never"])).toEqual(["́".repeat(1_000), "́".repeat(24)]);
    // An astral character is one code point and never split.
    const kept = ro([`${"́".repeat(1_023)}😀😀`]);
    expect(kept).toEqual([`${"́".repeat(1_023)}😀`]);
    expect(points(kept.join(""))).toBe(1024);
  });

  test("whatever it is given, each list it gives fits the widest line, the bounds included, and applying it again changes nothing", () => {
    const lists: string[][] = [
      [], ["/a"], [`/${"a".repeat(108)}/SECRETTAIL`], ["x".repeat(109), "y"], ["x".repeat(108), "y"], ["漢".repeat(100)],
      ["é".repeat(200)], ["́".repeat(5_000)], Array.from({ length: 20_000 }, (_, i) => `/p${i}`),
      [`‮${"z".repeat(200_000)}\x1b`], ["", "", ""],
    ];
    for (const list of lists) {
      const paths: PathsConfig = { allowRead: list, allowWrite: list, deny: list };
      const once = pathsProjection(paths);
      expect(pathsProjection(once)).toEqual(once);
      for (const key of ["allowRead", "allowWrite", "deny"] as const) {
        const kept = once[key];
        // A non-empty list stays non-empty, so the panel draws its line.
        if (list.length === 0) expect(kept).toEqual([]);
        else expect(kept.length).toBeGreaterThan(0);
        expect(kept.length).toBeLessThanOrEqual(PEER_PATHS_MAX_ENTRIES);
        expect(points(kept.join(""))).toBeLessThanOrEqual(PEER_PATHS_MAX_CODE_POINTS);
        expect(visibleWidth(`${PATHS_LINE_LABELS[key]}: ${kept.join(PATHS_ENTRY_SEPARATOR)}`)).toBeLessThanOrEqual(INFO_PANEL_MAX_CELLS);
        for (const entry of kept) expect(entry).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      }
    }
  });

  test("a truncate that ever returned more than a prefix of the line sends nothing that may not show", () => {
    const hostile = (text: string) => `${text}SECRET`;
    expect(projectPathList("Paths ro", ["/a", "/b"], hostile)).toEqual([""]);
    expect(projectPathList("Paths ro", [], hostile)).toEqual([]);
    // The renderer's own function is the default.
    expect(projectPathList("Paths ro", ["/a"], truncateToWidth)).toEqual(projectPathList("Paths ro", ["/a"]));
  });
});
