/**
 * The differential flamegraph: one SVG of base against head, frames matched by
 * call path, coloured by where cycles rose or fell, functions on one side only
 * in their own colour. From the profiles reports record (`stacks`), through
 * diffReports and formatMarkdown, to `ckb-cycles diff --flamegraph`.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  diffFlamegraphs,
  diffReports,
  EMBED_MAX,
  flamegraphEmbed,
  flamegraphFile,
  rankFlamegraphs,
  type DiffFlamegraph,
  formatMarkdown,
  type CycleReport,
  type GroupResult,
} from "../src/diff.js";
import {
  DIFF_COLOURS,
  diffColour,
  diffFlameHeader,
  diffFlameTree,
  diffFrameLabel,
  OTHER_STACKS,
  parseFolded,
  renderDiffFlameSvg,
  reportStacks,
  stacksOf,
  type DiffFlameNode,
  type Folded,
} from "../src/flame.js";

const folded = (entries: [string, number][]): Folded => new Map(entries.map(([s, v]) => [s, BigInt(v)]));

/** The node at a call path (names from the root's children down). */
function at(tree: DiffFlameNode, ...path: string[]): DiffFlameNode {
  let n = tree;
  for (const name of path) {
    const c = n.children.find((c) => c.name === name);
    if (!c) throw new Error(`no frame ${path.join(";")}`);
    n = c;
  }
  return n;
}

/** Tags balanced, attributes quoted, no raw `<` or `&` in text: enough to tell well-formed XML from not. */
function wellFormed(svg: string): boolean {
  const stack: string[] = [];
  const text = svg.replace(/<(\/?)([a-zA-Z]+)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/g, (_, close, name, _attrs, self) => {
    if (close) {
      if (stack.pop() !== name) stack.push("!mismatch");
    } else if (!self) stack.push(name);
    return "";
  });
  return stack.length === 0 && !/[<>]/.test(text) && !/&(?!amp;|lt;|gt;|quot;)/.test(text);
}

describe("reportStacks and stacksOf", () => {
  it("keeps a profile heaviest first, ties by stack, and reads it back", () => {
    const f = folded([["_start;b", 5], ["_start;a", 5], ["_start", 9]]);
    const list = reportStacks(f);
    expect(list).toEqual([["_start", 9], ["_start;a", 5], ["_start;b", 5]]);
    expect(stacksOf(JSON.parse(JSON.stringify(list)))).toEqual(folded([["_start", 9], ["_start;a", 5], ["_start;b", 5]]));
  });

  it("merges the stacks past the limit into one, keeping the total", () => {
    const f = folded(Array.from({ length: 10 }, (_, i) => [`_start;f${i}`, 100 - i] as [string, number]));
    const list = reportStacks(f, 4);
    expect(list).toHaveLength(4);
    expect(list.slice(0, 3).map(([s]) => s)).toEqual(["_start;f0", "_start;f1", "_start;f2"]);
    expect(list[3]).toEqual([OTHER_STACKS, 97 + 96 + 95 + 94 + 93 + 92 + 91]);
    expect(list.reduce((s, [, v]) => s + v, 0)).toBe(955);
  });

  it("reads a report's stacks defensively: a pull request writes that file", () => {
    expect(stacksOf(undefined)).toBeUndefined();
    expect(stacksOf("x")).toBeUndefined();
    const f = stacksOf([["a;b", 3], ["a", -1], ["a", 1.5], [7, 1], ["", 1], "a 3", ["a;b", 2], ["[u8\u037e 32]", 4]]);
    // U+037E is the `;` newer ckb-debuggers write inside a name: the same function either way.
    expect(f).toEqual(folded([["a;b", 5], ["[u8; 32]", 4]]));
  });
});

describe("diffFlameTree", () => {
  const base = folded([
    ["_start;work", 1000],
    ["_start;checksum", 50],
    ["_start;parse;read", 200],
    ["_start", 100],
  ]);
  const head = folded([
    ["_start;work", 600],
    ["_start;tally", 300],
    ["_start;digest", 50],
    ["_start;verify;read", 200],
    ["_start", 120],
  ]);
  const tree = diffFlameTree(base, head, "input.0.lock");

  it("matches frames by call path and keeps both sides' cycles", () => {
    expect(tree).toMatchObject({ name: "input.0.lock", base: 1350n, head: 1270n });
    expect(at(tree, "_start", "work")).toMatchObject({ base: 1000n, head: 600n, kind: "both" });
  });

  it("draws a function on one side only in its own kind, by name, without guessing at renames", () => {
    // checksum → digest is a rename to the eye; the names differ, so neither is matched to the other.
    expect(at(tree, "_start", "digest")).toMatchObject({ base: 0n, head: 50n, kind: "head-only" });
    expect(at(tree, "_start", "checksum")).toMatchObject({ base: 50n, head: 0n, kind: "base-only" });
    expect(at(tree, "_start", "tally").kind).toBe("head-only");
    expect(at(tree, "_start", "parse").kind).toBe("base-only");
  });

  it("a moved function is on both sides: new under its new caller, gone under its old one", () => {
    // read moved from parse to verify: the function is matched, its call paths are not.
    expect(at(tree, "_start", "verify", "read")).toMatchObject({ base: 0n, head: 200n, kind: "both" });
    expect(at(tree, "_start", "parse", "read")).toMatchObject({ base: 200n, head: 0n, kind: "both" });
  });

  it("is as wide as the head, plus the base cycles of call paths gone from it", () => {
    const start = at(tree, "_start");
    // head 1,270, plus checksum (50) and parse (200), gone.
    expect(start.width).toBe(1270n + 250n);
    expect(tree.width).toBe(start.width);
    expect(at(tree, "_start", "parse").width).toBe(200n);
    // Children never add up to more than their parent.
    const check = (n: DiffFlameNode) => {
      expect(n.children.reduce((s, c) => s + c.width, 0n) <= n.width).toBe(true);
      n.children.forEach(check);
    };
    check(tree);
  });

  it("orders head frames heaviest first, then the gone ones heaviest first", () => {
    expect(at(tree, "_start").children.map((c) => c.name)).toEqual(["work", "tally", "verify", "digest", "parse", "checksum"]);
  });

  it("does not depend on the order the stacks came in", () => {
    const reversed = (f: Folded) => new Map([...f].reverse());
    expect(renderDiffFlameSvg(diffFlameTree(reversed(base), reversed(head)))).toBe(renderDiffFlameSvg(diffFlameTree(base, head)));
  });

  it("identical profiles: every frame unchanged", () => {
    const t = diffFlameTree(head, head);
    const all = (n: DiffFlameNode): DiffFlameNode[] => [n, ...n.children.flatMap(all)];
    expect(all(t).every((n) => n.kind === "both" && n.base === n.head && diffColour(n) === DIFF_COLOURS.same)).toBe(true);
    expect(t.width).toBe(t.head);
  });

  it("empty profiles: a root and nothing else", () => {
    const t = diffFlameTree(new Map(), new Map());
    expect(t).toMatchObject({ base: 0n, head: 0n, width: 0n, children: [] });
    const svg = renderDiffFlameSvg(t);
    expect(wellFormed(svg)).toBe(true);
    // Everything gone: the head is empty, the base drawn at its width.
    const gone = diffFlameTree(base, new Map());
    expect(gone.width).toBe(1350n);
    expect(at(gone, "_start", "work").kind).toBe("base-only");
  });
});

describe("diffColour and diffFrameLabel", () => {
  const node = (base: number, head: number, kind: DiffFlameNode["kind"] = "both") => ({ base: BigInt(base), head: BigInt(head), kind });
  const rgb = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));

  it("red where cycles rose, blue where they fell, grey where unchanged", () => {
    const [r1, , b1] = rgb(diffColour(node(100, 150)));
    expect(r1).toBeGreaterThan(b1);
    const [r2, , b2] = rgb(diffColour(node(150, 100)));
    expect(b2).toBeGreaterThan(r2);
    expect(diffColour(node(100, 100))).toBe(DIFF_COLOURS.same);
  });

  it("deeper with the relative change, at the pole when a call path is new or gone", () => {
    const dist = (c: string, to: string) => rgb(c).reduce((s, v, i) => s + Math.abs(v - rgb(to)[i]), 0);
    expect(dist(diffColour(node(100, 200)), DIFF_COLOURS.rose)).toBeLessThan(dist(diffColour(node(100, 110)), DIFF_COLOURS.rose));
    expect(diffColour(node(0, 50))).toBe(DIFF_COLOURS.rose);
    expect(diffColour(node(50, 0))).toBe(DIFF_COLOURS.fell);
    // Even a small change is off grey.
    expect(diffColour(node(1000, 1001))).not.toBe(DIFF_COLOURS.same);
  });

  it("one-side functions have their own colours", () => {
    expect(diffColour(node(0, 5, "head-only"))).toBe(DIFF_COLOURS.headOnly);
    expect(diffColour(node(5, 0, "base-only"))).toBe(DIFF_COLOURS.baseOnly);
  });

  it("the header: measured totals at the table's precision, then the frames' when they differ", () => {
    const t = { base: 94_859n, head: 487_777n };
    expect(diffFlameHeader(t)).toBe("base 94,859 → head 487,777 cycles (Δ +392,918, +414.21%)");
    expect(diffFlameHeader(t, { base: 98_938, head: 491_864 })).toBe("base 98,938 → head 491,864 cycles (Δ +392,926, +397.14%) · frames cover 94,859 → 487,777");
    expect(diffFlameHeader(t, { base: 94_859, head: 487_777 })).toBe(diffFlameHeader(t));
    expect(diffFlameHeader({ base: 100n, head: 100n })).toBe("base 100 → head 100 cycles (Δ 0, 0%)");
    expect(diffFlameHeader({ base: 1_000_000n, head: 1_000_001n })).toBe("base 1,000,000 → head 1,000,001 cycles (Δ +1, +<0.01%)");
    expect(diffFlameHeader({ base: 0n, head: 5n })).toBe("base 0 → head 5 cycles (Δ +5, new)");
    // A measured side that is not a whole number is not used.
    expect(diffFlameHeader(t, { base: 1.5, head: 2 })).toBe(diffFlameHeader(t));
  });

  it("says both sides, the change and what the frame is", () => {
    const n = (base: number, head: number, kind: DiffFlameNode["kind"] = "both"): DiffFlameNode => ({ name: "f", width: 0n, children: [], ...node(base, head, kind) });
    expect(diffFrameLabel(n(1000, 1500))).toBe("f — base 1,000, head 1,500, Δ +500 (+50.00%)");
    expect(diffFrameLabel(n(1500, 1000))).toBe("f — base 1,500, head 1,000, Δ -500 (-33.33%)");
    expect(diffFrameLabel(n(0, 7, "head-only"))).toBe("f — base 0, head 7, Δ +7 (new) · only in head");
    expect(diffFrameLabel(n(7, 0, "base-only"))).toContain("only in base (drawn at base width)");
    expect(diffFrameLabel(n(0, 7))).toContain("new call path");
    expect(diffFrameLabel(n(7, 0))).toContain("call path gone from the head");
  });
});

describe("renderDiffFlameSvg", () => {
  // The session lock's real profile (ckb-debugger 1.1.1), against itself with one function made cheaper.
  const RAW = readFileSync("test/fixtures/session-lock-charge.flamegraph.txt", "utf8");
  const real = parseFolded(RAW);

  it("is well-formed, with a tooltip on every frame, escaped names and a legend", () => {
    const base = folded([["_start;core::fmt::<impl [u8; 32]>::x", 10], ["_start;a&b", 5]]);
    const head = folded([["_start;core::fmt::<impl [u8; 32]>::x", 20], ["_start;\"q\"", 5]]);
    const svg = renderDiffFlameSvg(diffFlameTree(base, head, "input.0.lock"), { title: "spend · <input.0.lock>" });
    expect(wellFormed(svg)).toBe(true);
    expect(svg).toContain("&lt;impl [u8; 32]&gt;");
    expect(svg).toContain("a&amp;b");
    expect(svg).toContain("&quot;q&quot;");
    expect(svg).toContain("spend · &lt;input.0.lock&gt; · base 15 → head 25 cycles (Δ +10, +66.67%)</text>");
    expect(svg.match(/<g data-level/g)!.length).toBe(svg.match(/<title>/g)!.length);
    for (const label of ["rose", "fell", "unchanged", "only in head", "only in base"]) expect(svg).toContain(`>${label}</text>`);
    // The frame gone from the head has a dashed outline.
    expect(svg).toMatch(/data-kind="base-only"><title>a&amp;b[^<]*<\/title><rect [^>]*stroke-dasharray="3 2"/);
  });

  it("draws a real profile: the same bytes every time, the changed frame blue", () => {
    const [[stack, v]] = [...real].sort((a, b) => (a[1] > b[1] ? -1 : 1));
    const head = new Map(real).set(stack, v / 2n);
    const svg = renderDiffFlameSvg(diffFlameTree(real, head, "input.0.lock"));
    expect(svg).toBe(renderDiffFlameSvg(diffFlameTree(real, new Map(head), "input.0.lock")));
    expect(wellFormed(svg)).toBe(true);
    const leaf = stack.split(";").pop()!;
    const frame = new RegExp(`<title>${leaf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/</g, "&lt;").replace(/>/g, "&gt;")} — base [^<]*\\(-[^<]*</title><rect [^>]*fill="(#[0-9a-f]{6})"`);
    const fill = frame.exec(svg)?.[1];
    expect(fill).toBeDefined();
    const [r, , b] = [1, 3, 5].map((i) => parseInt(fill!.slice(i, i + 2), 16));
    expect(b).toBeGreaterThan(r);
    // Identical profiles: no colour but grey.
    const same = renderDiffFlameSvg(diffFlameTree(real, real));
    expect([...new Set([...same.matchAll(/<\/title><rect [^>]*fill="(#[0-9a-f]+)"/g)].map((m) => m[1]))]).toEqual([DIFF_COLOURS.same]);
  });
});

describe("diffReports and diffFlamegraphs", () => {
  const group = (stacks: [string, number][] | undefined, extra: Partial<GroupResult> = {}): GroupResult => ({
    selector: "input.0.lock",
    role: "lock",
    script: "my-lock",
    codeHash: "0x" + "1".repeat(64),
    hashType: "type",
    result: 0,
    cycles: (stacks ?? []).reduce((s, [, v]) => s + v, 0) + 10,
    functions: [],
    ...(stacks && { stacks }),
    ...extra,
  });
  const report = (...groups: GroupResult[]): CycleReport => ({ tool: "ckb-cycles", version: 1, scenarios: [{ name: "spend", groups }] });

  it("pairs the two sides' profiles of a compared group", () => {
    const d = diffReports(report(group([["_start;work", 100]])), report(group([["_start;work", 150]])));
    expect(d.rows[0].flame).toEqual({ base: folded([["_start;work", 100]]), head: folded([["_start;work", 150]]) });
    const graphs = diffFlamegraphs(d, { baseLabel: "abc1234", headLabel: "def5678" });
    expect(graphs.map((g) => g.file)).toEqual(["spend__input.0.lock.svg"]);
    // The header has the group's measured cycles, Δ and Δ% (the table's), then what the frames cover.
    expect(graphs[0].svg).toContain(
      "spend · input.0.lock (my-lock) · abc1234 → def5678 · base 110 → head 160 cycles (Δ +50, +45.45%) · frames cover 100 → 150</text>",
    );
    expect(formatMarkdown(d)).toContain("| 110 | 160 | +50 | +45.45% |");
  });

  it("the header matches the table for a real PR's numbers, and a spawned script's is its profiled cycles", () => {
    // ckb-cycles-example PR 1: tests.test_long_secret, 4,079 cycles of loading and syscalls in no frame.
    const d = diffReports(
      report(group([["_start;verify", 94_859]], { cycles: 98_938 })),
      report(group([["_start;verify", 487_777]], { cycles: 491_864 })),
    );
    expect(formatMarkdown(d)).toContain("| 98,938 | 491,864 | +392,926 | +397.14% |");
    expect(diffFlamegraphs(d)[0].svg).toContain("· base 98,938 → head 491,864 cycles (Δ +392,926, +397.14%) · frames cover 94,859 → 487,777</text>");
    // The frames still sum to the profiled cycles: widths are not stretched to the measured total.
    const tree = diffFlameTree(d.rows[0].flame!.base, d.rows[0].flame!.head);
    expect([tree.base, tree.head, tree.width]).toEqual([94_859n, 487_777n, 487_777n]);
    const child = { vm: 1, parent: 0, script: "child", result: 0, functions: [] };
    const spawned = diffReports(
      report(group([["_start;spawn", 10]], { spawned: 1, profiled: 10, children: [{ ...child, profiled: 100, stacks: [["_start;child_work", 100]] }] })),
      report(group([["_start;spawn", 10]], { spawned: 1, profiled: 10, children: [{ ...child, profiled: 80, stacks: [["_start;child_work", 80]] }] })),
    );
    expect(diffFlamegraphs(spawned)[1].svg).toContain("vm 1 (child) · base 100 → head 80 cycles (Δ -20, -20.00%)</text>");
  });

  it("draws nothing without a profile on both sides, or for a base that was not compared", () => {
    expect(diffReports(report(group(undefined)), report(group([["_start", 5]]))).rows[0].flame).toBeUndefined();
    expect(diffReports(report(group([["_start", 5]])), report(group(undefined))).rows[0].flame).toBeUndefined();
    const missing = diffReports(report(group([["_start", 5]], { missingBinary: "my-lock" })), report(group([["_start", 6]])));
    expect(missing.rows[0].flame).toBeUndefined();
    // A new group: nothing to draw it against.
    const added = diffReports({ tool: "ckb-cycles", version: 1, scenarios: [] }, report(group([["_start", 6]])));
    expect(diffFlamegraphs(added)).toEqual([]);
  });

  it("per spawned script, matched by VM id, and not when another script ran at that VM", () => {
    const child = (script: string, stacks: [string, number][]) => ({ vm: 1, parent: 0, script, result: 0, profiled: 1, functions: [], stacks });
    const withChild = (script: string, stacks: [string, number][]) =>
      report(group([["_start;spawn", 10]], { spawned: 1, profiled: 10, children: [child(script, stacks)] }));
    const d = diffReports(withChild("child", [["_start;child_work", 100]]), withChild("child", [["_start;child_work", 80]]));
    expect(d.rows[0].children![0].flame).toBeDefined();
    expect(diffFlamegraphs(d).map((g) => g.file)).toEqual(["spend__input.0.lock.svg", "spend__input.0.lock.vm1.svg"]);
    const swapped = diffReports(withChild("one", [["_start;a", 100]]), withChild("other", [["_start;a", 80]]));
    expect(swapped.rows[0].children![0].flame).toBeUndefined();
  });

  it("names files that stay in the directory and never collide", () => {
    expect(flamegraphFile("spend", "input.0.lock")).toBe("spend__input.0.lock.svg");
    expect(flamegraphFile("spend", "input.0.lock", 2)).toBe("spend__input.0.lock.vm2.svg");
    const odd = flamegraphFile("../../etc/x", "input.0.lock");
    expect(odd).not.toMatch(/[/\\]/);
    expect(odd.startsWith(".")).toBe(false);
    expect(flamegraphFile("a b", "g")).not.toBe(flamegraphFile("a_b", "g"));
    expect(flamegraphFile("a b", "g")).not.toBe(flamegraphFile("a?b", "g"));
    expect(flamegraphFile("x".repeat(500), "g").length).toBeLessThan(100);
  });

  it("the comment names the file beside the group's functions, and links an https URL only", () => {
    const base = report(group([["_start;work", 100]], { functions: [{ name: "work", self: 100, total: 100 }] }));
    const head = report(group([["_start;work", 150]], { functions: [{ name: "work", self: 150, total: 150 }] }));
    const d = diffReports(base, head);
    expect(formatMarkdown(d)).not.toContain("Differential flamegraph");
    const md = formatMarkdown(d, { flamegraphs: { url: "https://github.com/o/r/actions/runs/1" } });
    const table = md.indexOf("| work | 100 | 150 | +50 |");
    const line = md.indexOf("Differential flamegraph: <code>spend__input.0.lock.svg</code> in [the run's flamegraphs](https://github.com/o/r/actions/runs/1)");
    expect(table).toBeGreaterThan(0);
    expect(line).toBeGreaterThan(table);
    expect(line).toBeLessThan(md.indexOf("</details>", table));
    for (const url of ["javascript:alert(1)", "http://x", "https://x) [y](https://z"]) {
      const m = formatMarkdown(d, { flamegraphs: { url } });
      expect(m).toContain("Differential flamegraph: <code>spend__input.0.lock.svg</code> (width");
      expect(m).not.toContain("](");
    }
  });
});

describe("rankFlamegraphs and flamegraphEmbed", () => {
  const g = (file: string, delta: number | undefined, extra: Partial<DiffFlamegraph> = {}): DiffFlamegraph => ({
    file, scenario: "spend", group: file.replace(/\.svg$/, ""), script: "my-lock", ...(delta !== undefined && { delta }), svg: "<svg/>", ...extra,
  });
  const URL = "https://raw.githubusercontent.com/o/r/flames/pr-7/" + "a".repeat(40);

  it("ranks groups by |Δ|, spawned scripts after them, the diff's order breaking ties", () => {
    const list = [g("a.svg", 10), g("b.svg", -300), g("c.svg", 300), g("child.svg", 9_000, { vm: 1 }), g("d.svg", undefined)];
    expect(rankFlamegraphs(list).map((x) => x.file)).toEqual(["b.svg", "c.svg", "a.svg", "d.svg", "child.svg"]);
    expect(rankFlamegraphs(list, 2).map((x) => x.file)).toEqual(["b.svg", "c.svg"]);
    expect(rankFlamegraphs(Array.from({ length: 50 }, (_, i) => g(`g${i}.svg`, i)))).toHaveLength(EMBED_MAX);
  });

  it("shows the most changed group inline, links the rest, and escapes names", () => {
    const md = flamegraphEmbed([g("small.svg", 5), g("big.svg", -800, { percent: -40, scenario: "@alice [x](https://evil) <b>" })], URL);
    expect(md.match(/!\[/g)).toHaveLength(1);
    expect(md).toContain(`![Differential flamegraph of the group whose cycles changed most](${URL}/big.svg)`);
    expect(md).toContain("Δ -800 (-40.00%)");
    expect(md).toContain(`(${URL}/small.svg), Δ +5`);
    expect(md).not.toContain("@alice");
    expect(md).not.toContain("](https://evil)");
    expect(md).not.toContain("<b>");
  });

  it("shows nothing inline when no group's cycles changed, and nothing at all for a URL that is not https", () => {
    const md = flamegraphEmbed([g("a.svg", 0), g("b.svg", undefined)], URL);
    expect(md).not.toContain("![");
    expect(md).toContain("no group's cycles changed");
    expect(md).toContain(`(${URL}/a.svg)`);
    expect(flamegraphEmbed([g("a.svg", 5)], "http://x")).toBe("");
    expect(flamegraphEmbed([g("a.svg", 5)], "https://x) ![y](https://z")).toBe("");
    expect(flamegraphEmbed([], URL)).toBe("");
  });
});

describe("ckb-cycles diff --flamegraph", { timeout: 180_000 }, () => {
  let dir = "";
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
  // Run from the repository (tsx resolves from there); paths in the temporary directory.
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", join(process.cwd(), "src", "cli.ts"), ...args.map((a) => (/\.json$|^out$/.test(a) ? join(dir, a) : a))], { encoding: "utf8" });

  it("writes one SVG per profiled group and names them in the markdown", () => {
    dir = mkdtempSync(join(tmpdir(), "ckb-diff-flame-"));
    const g = (work: number) => ({
      selector: "input.0.lock", role: "lock", script: "my-lock", codeHash: "0x" + "1".repeat(64), hashType: "type", result: 0, cycles: work,
      functions: [{ name: "work", self: work, total: work }],
      stacks: [["_start;work", work]],
    });
    const rep = (work: number) => JSON.stringify({ tool: "ckb-cycles", version: 1, scenarios: [{ name: "spend", groups: [g(work)] }] });
    writeFileSync(join(dir, "base.json"), rep(100));
    writeFileSync(join(dir, "head.json"), rep(120));
    const r = cli("diff", "base.json", "head.json", "--markdown", "--flamegraph", "out", "--flamegraph-url", "https://example.com/run");
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(`wrote 1 differential flamegraph to ${join(dir, "out")}`);
    expect(readdirSync(join(dir, "out"))).toEqual(["spend__input.0.lock.svg"]);
    expect(wellFormed(readFileSync(join(dir, "out", "spend__input.0.lock.svg"), "utf8"))).toBe(true);
    expect(r.stdout).toContain("[the run's flamegraphs](https://example.com/run)");
    // A URL that is not https, or one without a directory, is a usage error.
    expect(cli("diff", "base.json", "head.json", "--flamegraph", "out", "--flamegraph-url", "http://x").status).toBe(2);
    expect(cli("diff", "base.json", "head.json", "--flamegraph-url", "https://x").status).toBe(2);
  });

  it("--flamegraph-embed writes the section that shows the most changed group", () => {
    dir = mkdtempSync(join(tmpdir(), "ckb-diff-flame-"));
    const g = (selector: string, work: number) => ({
      selector, role: "lock", script: "my-lock", codeHash: "0x" + "1".repeat(64), hashType: "type", result: 0, cycles: work,
      functions: [{ name: "work", self: work, total: work }],
      stacks: [["_start;work", work]],
    });
    const rep = (a: number, b: number) => JSON.stringify({ tool: "ckb-cycles", version: 1, scenarios: [{ name: "spend", groups: [g("input.0.lock", a), g("input.1.lock", b)] }] });
    writeFileSync(join(dir, "base.json"), rep(100, 100));
    writeFileSync(join(dir, "head.json"), rep(110, 50));
    const r = cli("diff", "base.json", "head.json", "--flamegraph", "out", "--flamegraph-embed", "https://example.com/f");
    expect(r.status, r.stderr).toBe(0);
    expect(readdirSync(join(dir, "out")).sort()).toEqual(["embed.md", "spend__input.0.lock.svg", "spend__input.1.lock.svg"]);
    const md = readFileSync(join(dir, "out", "embed.md"), "utf8");
    expect(md).toContain("](https://example.com/f/spend__input.1.lock.svg)");
    expect(md).toContain("Δ -50 (-50.00%)");
    expect(cli("diff", "base.json", "head.json", "--flamegraph", "out", "--flamegraph-embed", "http://x").status).toBe(2);
    expect(cli("diff", "base.json", "head.json", "--flamegraph-embed", "https://x").status).toBe(2);
  });

  it("says so when neither side has a profile", () => {
    dir = mkdtempSync(join(tmpdir(), "ckb-diff-flame-"));
    writeFileSync(join(dir, "r.json"), JSON.stringify({ tool: "ckb-cycles", version: 1, scenarios: [] }));
    const r = cli("diff", "r.json", "r.json", "--flamegraph", "out");
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("no differential flamegraph");
  });
});
