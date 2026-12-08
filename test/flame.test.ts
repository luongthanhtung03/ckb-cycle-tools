import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  flameTree,
  foldedTotal,
  formatFolded,
  frameName,
  functionCosts,
  MAX_DEPTH,
  parseFolded,
  profiledCycles,
  renderFlameSvg,
  splitStack,
} from "../src/flame.js";

// ckb-debugger 1.1.1 --enable-flamegraph on input.0.lock of a subscription charge
// on testnet (0x50ae6df4…), run with an unstripped build of the session lock.
const RAW = readFileSync("test/fixtures/session-lock-charge.flamegraph.txt", "utf8");

describe("frameName", () => {
  it("drops the source path, Windows or Unix, and keeps the function", () => {
    expect(frameName(String.raw` E:\src\ckb-session-kit\contracts\session-lock\src\main.rs:session_lock::lock_hash`)).toBe(
      "session_lock::lock_hash",
    );
    expect(frameName("/rustc/b940084d/library/compiler-builtins/src/mem/impls.rs:memset")).toBe("memset");
  });

  it("keeps the address of a frame without symbols", () => {
    expect(frameName("??:func_0x114e4")).toBe("func_0x114e4");
  });

  it("demangles a Rust v0 name ckb-debugger left mangled (session lock, 8 Dec)", () => {
    expect(frameName(String.raw`E:\w\session-lock\src\main.rs:_RNCNvCs4G3ZgW4C6uG_12session_lock11return_modes2_0B3_`)).toBe(
      "session_lock::return_mode::{closure#4}",
    );
    expect(frameName("??:_RINvCs4G3ZgW4C6uG_12session_lock4eachyNCNvB2_3runs1_0NCBC_s2_0EB2_")).toBe(
      "session_lock::each::<u64, session_lock::run::{closure#3}, session_lock::run::{closure#4}>",
    );
    // The `; ` in `[u8; 32]` stays inside the frame when the stack is split again.
    const f = parseFolded(
      "_start;__ckb_std_main;_RINvCs4G3ZgW4C6uG_12session_lock4eachAhj20_NCNvB2_3runs5_0NCBH_s6_0EB2_;session_lock::lock_hash 2245\n",
    );
    expect(splitStack([...f.keys()][0])).toEqual([
      "_start",
      "__ckb_std_main",
      "session_lock::each::<[u8; 32], session_lock::run::{closure#7}, session_lock::run::{closure#8}>",
      "session_lock::lock_hash",
    ]);
  });
});

describe("splitStack", () => {
  it("does not split inside a Rust type: [u8; 32] is one name", () => {
    expect(splitStack("main;session_lock::each::<[u8; 32], f>;lock_hash")).toEqual([
      "main",
      "session_lock::each::<[u8; 32], f>",
      "lock_hash",
    ]);
  });
});

describe("a ';' inside a name written as U+037E (ckb-standalone-debugger#212)", () => {
  // Newer ckb-debugger writes `[u8\u037e 32]` where older ones write `[u8; 32]`; frames are still joined by "; ".
  const frames = (semi: string) => [
    String.raw`??:func_0x114e4`,
    String.raw`E:\src\session-lock\src\main.rs:session_lock::each::<[u8` + semi + String.raw` 32], F>`,
    String.raw`E:\src\session-lock\src\main.rs:session_lock::lock_hash`,
  ];
  const folded = (semi: string) => `${frames(semi).join("; ")} 300\n${frames(semi).slice(0, 2).join("; ")} 70`;
  const OLD = folded(";");
  const NEW = folded("\u037e");

  it("reads it as ';', so both debuggers give the same frames, names and costs", () => {
    expect(NEW).toContain("\u037e");
    expect(frameName("main.rs:sum::<[u8\u037e 32]>")).toBe("sum::<[u8; 32]>");
    const old = parseFolded(OLD);
    const now = parseFolded(NEW);
    expect([...now]).toEqual([...old]);
    expect(splitStack([...now.keys()][0])).toEqual(["func_0x114e4", "session_lock::each::<[u8; 32], F>", "session_lock::lock_hash"]);
    expect(functionCosts(now)).toEqual(functionCosts(old));
    expect(functionCosts(now).find((c) => c.name === "session_lock::each::<[u8; 32], F>")).toMatchObject({ self: 70n, total: 370n });
    expect(formatFolded(now)).not.toContain("\u037e");
    expect(renderFlameSvg(flameTree(now))).toBe(renderFlameSvg(flameTree(old)));
  });
});

describe("parseFolded on real ckb-debugger output", () => {
  const folded = parseFolded(RAW);

  it("merges the repeated stacks and keeps every cycle", () => {
    const raw = RAW.split(/\r?\n/).filter(Boolean);
    expect(folded.size).toBeLessThan(raw.length);
    expect(foldedTotal(folded)).toBe(19_187n); // what ckb-debugger printed as "All cycles"
  });

  it("names the session lock's own functions", () => {
    const costs = functionCosts(folded);
    expect(costs[0]).toMatchObject({ name: "session_lock::lock_hash", self: 4_490n, total: 5_972n });
    const main = costs.find((c) => c.name === "__ckb_std_main");
    expect(main?.total).toBe(18_678n);
    expect(costs.find((c) => c.name.startsWith("session_lock::each::<[u8; 32]"))).toBeDefined();
  });

  it("writes merged folded text that parses back to the same stacks", () => {
    expect(parseFolded(formatFolded(folded))).toEqual(folded);
  });
});

describe("hostile input (review, 27 Oct)", () => {
  it("folds frames past MAX_DEPTH into one, so a deep file cannot overflow the stack", () => {
    const deep = Array.from({ length: 50_000 }, (_, i) => `f${i}`).join(";") + " 7";
    const folded = parseFolded(deep);
    const [stack] = [...folded.keys()];
    expect(splitStack(stack)).toHaveLength(MAX_DEPTH);
    expect(stack.endsWith(";…")).toBe(true);
    expect(renderFlameSvg(flameTree(folded)).startsWith("<svg")).toBe(true);
  });

  it("builds a wide tree without a quadratic scan", () => {
    const wide = Array.from({ length: 50_000 }, (_, i) => `main;fn${i} 1`).join("\n");
    const t0 = Date.now();
    const tree = flameTree(parseFolded(wide));
    expect(tree.children[0].children).toHaveLength(50_000);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

describe("flameTree and renderFlameSvg", () => {
  const folded = parseFolded("a;b 30\na;c 10\nd 60\n");

  it("sums every stack through a node, heaviest child first", () => {
    const t = flameTree(folded);
    expect(t.value).toBe(100n);
    expect(t.children.map((c) => [c.name, c.value])).toEqual([
      ["d", 60n],
      ["a", 40n],
    ]);
    expect(t.children[1].children.map((c) => c.name)).toEqual(["b", "c"]);
  });

  it("counts a recursive function's total once per stack", () => {
    expect(functionCosts(parseFolded("f;f;f 10")).find((c) => c.name === "f")).toEqual({ name: "f", self: 10n, total: 10n });
  });

  it("draws one frame per node, with escaped names and the cycles in each tooltip", () => {
    const svg = renderFlameSvg(flameTree(parseFolded("main;each::<[u8; 32], F> 75\nmain 25")), { title: "a<b>" });
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("a&lt;b&gt;");
    expect(svg).toContain("each::&lt;[u8; 32], F&gt; — 75 cycles (75.0%)");
    expect(svg.match(/<rect x=/g)).toHaveLength(3); // all, main, each
  });
});

describe("profiledCycles", () => {
  it("reads the All cycles line of a flamegraph run", () => {
    expect(profiledCycles("Run result: 0\nAll cycles: 19187(18.7K)\n")).toBe(19_187n);
    expect(profiledCycles("Run result: 0\n")).toBeUndefined();
  });
});
