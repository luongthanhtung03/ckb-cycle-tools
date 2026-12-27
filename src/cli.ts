#!/usr/bin/env node
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, normalize } from "node:path";
import { parseArgs } from "node:util";
import { diffFailed, diffFlamegraphs, diffReports, flamegraphEmbed, rankFlamegraphs, formatMarkdown, formatText, termLine, termLines, type CycleReport } from "./diff.js";
import { buildMockTransaction, mockFromTransaction } from "./mock.js";
import { cliNodes, cliRpc, cliTimeout, nodesText, vmText } from "./cli-nodes.js";
import { checkDebuggerPath, findDebugger } from "./debugger.js";
import { toolIdentity } from "./manifest.js";
import { CHILD_PROFILE_DEBUGGER, flameTree, foldedTotal, formatFolded, functionCosts, profilesChildren, renderFlameSvg } from "./flame.js";
import { flameTransaction, mapTooLarge, MAX_LINKER_MAP, parseNames, profileTransaction, readTransactionJson, type FlameChild, type Profile } from "./profile.js";
import { selectorFor, sumLines, TYPE_ID_CODE_HASH } from "./replay.js";
import { serverExit, SERVER_EXIT_NOTE } from "./children.js";
import { formatReport, runReport } from "./report.js";
import { formatScan, scanTestMocks } from "./scan.js";
import { runBench } from "./bench.js";

const USAGE = `usage: ckb-cycles <tx-hash> [--mainnet] [--rpc <url>] [--timeout <s>] [--debugger <path>]
                  [--json] [--name <code-hash>[:<hash-type>]=<label> ...]
       ckb-cycles --file <tx.json> [same options]
       ckb-cycles report <cycles.json> [--json <out.json>] [--binaries-from <dir>]
                  [--root <dir> ...] [--rpc <url>] [--timeout <s>] [--debugger <path>]
                  [--toolchain <text>]
       ckb-cycles diff <base.json> <head.json> [--markdown] [--fail-above <percent>]
                  [--fail-on-result-change] [--allow-removed] [--allow-changed-inputs] [--title <s>]
                  [--base-label <s>] [--head-label <s>] [--flamegraph <dir>]
                  [--flamegraph-url <url>] [--flamegraph-embed <url>]
       ckb-cycles mock <tx-hash> | --file <tx.json>  [-o <mock.json>] [--mainnet] [--rpc <url>]
                  [--timeout <s>]
       ckb-cycles scan <mocks-dir> [--binaries <dir>] [-o <cycles.json>] [--functions]
       ckb-cycles bench [--save-baseline <name> | --baseline <name>] [--build <cmd> | --no-build]
                  [--test <cmd>] [--mocks <dir>] [--binaries <dir>] [-o <cycles.json>] [--dir <dir>]
                  [--functions | --no-functions] [--fail-above <percent>] [--fail-on-result-change]
                  [--allow-removed] [--allow-changed-inputs] [--debugger <path>] [--toolchain <text>]
       ckb-cycles flame <tx-hash> | --file <tx.json>  [-o <dir>] [--script <selector> ...]
                  [--bin <code-hash>=<elf> ...] [--map <code-hash>=<linker map> ...] [--top <n>]
                  [--mainnet] [--rpc <url>] [--timeout <s>] [--debugger <path>]
                  [--name <code-hash>[:<hash-type>]=<label> ...]
       ckb-cycles --version

Replays a CKB transaction in ckb-debugger, one run per script group, and prints
the cycles each group cost.

  <tx-hash>    a committed transaction; the sum is checked against the node
  --file       a transaction that is not on chain: one about to be sent, or one
               the node rejected. Shows which script refuses it and why. JSON in
               the node's RPC shape, a get_transaction result, or ccc.stringify(tx)
  --rpc        the node to ask, and only that one. Its chain and hardfork epochs
               (get_consensus) decide the CKB-VM version, whatever the flags say;
               --mainnet with a node that serves another chain stops with an error.
               Without it: the public nodes, in order (testnet.ckb.dev, then
               testnet.ckbapp.dev; mainnet.* with --mainnet); a request one does
               not answer goes to the next. The last line names the node(s) that
               answered. report keeps one node: --rpc, the config's "rpc", or
               the network's ckb.dev node
  --timeout    seconds to wait for each RPC answer, per node (default 30;
               15 over the public nodes, where the next one can take over)
  --name       a label for your own script, shown instead of its code hash;
               repeat for several. Without :<hash-type> it applies to all of them

Exit codes: 0 every script accepts (and the sum matches the node's)
            1 a script rejects, the sum differs from the node's, or the sum is
              over the node's per-transaction limit (max_block_cycles)
            2 usage or environment error: bad arguments, node unreachable,
              transaction not found, ckb-debugger missing or unreadable output

  report       runs every scenario in a cycles.json (see README) and records each
               script group's result and cycles; --json writes them for diff.
               --binaries-from <dir> reads the binaries from another checkout
               (the PR's base). A binary with "symbols" in a scenario with
               "functions" also records the group's costliest functions; with
               "map" (its build's linker map) instead, they are named from the
               map as flame --map does (the binary itself runs).
               --root <dir> (repeatable) refuses any file the config names
               outside those directories, symlinks resolved: for CI, where
               the cycles.json comes from a pull request;
               its "rpc" is then ignored (--rpc still applies)
               Exits 2 if a scenario could not run, or a binary matched no
               cell dep in any scenario (both also in the JSON's "errors"):
               a rejection is a result, not an error. A binary missing from
               --binaries-from is left as the mock has it: only the groups
               whose code it is are marked, and not compared.
               The JSON's "manifest" records what the numbers were measured
               with: tool version, ckb-debugger version and the sha256 of its
               binary, the git commit, per scenario the CKB-VM version, a hash
               of its inputs and the swapped-in binaries' hashes. --toolchain
               adds free text to it (e.g. the output of rustc -V)
  diff         compares two reports group by group: Δ cycles, Δ%, and any group
               whose result changed (ok → exit 12, or back). --fail-above exits 1
               when a group grows by more than that percentage (a new group
               has no base, so no percentage: it is never over the threshold),
               or a group that accepted on the base rejects on the head
               (whatever its cycles; also with --fail-on-result-change),
               --fail-on-result-change when a result changed, including a new
               group that does not accept, or a group the VM stopped (also
               over any --fail-above). A scenario the head could not run
               always exits 1. With either flag set, so does anything left
               unchecked: a scenario the base could not run, an error in
               either report, a base group with nothing in the head to
               compare with (removed, renamed, moved, or its binary not built
               on the base); --allow-removed accepts the last. With both
               reports' manifests: a scenario whose inputs (mock, transaction
               file, cycles.json entry) changed is NOT COMPARED, and fails a
               gated diff unless --allow-changed-inputs; another ckb-debugger
               (version or binary) or CKB-VM version fails a gated diff, and
               is a note otherwise. A report without a manifest is a note.
               --flamegraph <dir> writes a differential flamegraph per group
               that both reports profiled (a symbols build or map; reports
               written by 1.9.0 or later), and per spawned script both profiled as
               the same script: <dir>/<scenario>__<selector>.svg (.vm<N>.svg), one SVG
               of base against head. Width is head cycles; a frame is red
               where its cycles rose, blue where they fell (deeper with the
               relative change), grey where unchanged, matched by call path.
               A function on one side only (new, removed or renamed: matched
               by name, as the function table is) has its own colour, pink
               on the head, yellow on the base; call paths gone from the head
               are drawn at base width with a dashed outline. --markdown then
               names each file beside the group's functions;
               --flamegraph-url <https url> links them (the Action passes
               the workflow run). --flamegraph-embed <https url> writes
               the most changed first, at most 40, and <dir>/embed.md: a
               markdown section showing the flamegraph of the group whose
               cycles changed most as an image, <url>/<file>, and linking
               the others (the comment Action's flamegraph-branch)
  mock         saves a transaction as a ckb-debugger mock transaction, every cell
               it touches included, so a scenario can replay it with no node
  scan         writes a cycles.json from the mock transactions a test suite wrote
               (ckb-testtool with CKB_CYCLES_MOCKS set, see integrations/ckb-testtool):
               one scenario per file, and each file in --binaries (default
               build/release) that a test deployed, matched by its data hash, with
               <name>.debug as its symbols build. --functions records each group's
               costliest functions. -o defaults to cycles.json
  bench        cargo-bench style, in a ckb-script-templates project whose tests
               call integrations/ckb-testtool: --build (default make build), the
               --test command (default cargo test -p tests) with CKB_CYCLES_MOCKS
               set to --mocks (default target/ckb-cycles; its *.json are deleted
               first), scan into -o (default cycles.json), report. Then, when the
               baseline was saved before, the same tests' transactions run again
               with the baseline's binaries, and the two reports are diffed, as a
               pull request's base and head are. --save-baseline <name> compares
               with <name> if it is there, then saves this run as <name>;
               --baseline <name> compares and saves nothing; neither means
               --save-baseline base. A baseline is the binaries (and .debug
               builds) the run used, in <dir>/baselines/<name> (default dir
               target/ckb-cycles-bench, so cargo clean removes it); the reports
               go to <dir>/head.json, base.json, diff.md. The gates are diff's;
               a run that fails one is not saved. Exit 0, 1 a gate failed, 2 the
               build, the tests or a report did not complete
  flame        where inside each script the cycles go: ckb-debugger's flamegraph
               mode per script group. Prints the costliest functions and writes
               <dir>/<selector>.svg and .folded (for speedscope or inferno), in
               ./flame by default. A deployed binary is usually stripped, so it is
               one frame: --bin gives an unstripped build of the same code (its
               cycles are checked against the deployed binary's). The profile
               leaves out loading the binary, so it is a little under the group's
               cycles. A script that spawns others: with ckb-debugger 1.1.2 or
               later, each spawned script is profiled on its own (--vm-id) into
               <dir>/<selector>.vm<N>.svg and .folded; --bin with the spawned
               binary's data hash names its functions (--vm-symbols).
               --map <hash>=<file> instead of --bin: the linker map (-Map, GNU ld
               or lld) of a byte-identical build of the deployed binary. The
               deployed binary runs; the map's functions are written into a
               copy of it as a symbol table, which ckb-debugger only reads for
               where functions start (--vm-symbols; needs ckb-debugger 1.1.2 or
               later). A map whose .text or _start is not the binary's is
               refused; beyond that it is not checked against the code: frames
               sit where it says. A --bin for the same hash wins`;

const fmt = (n: bigint) => n.toLocaleString("en-US");
const short = (h: string, n = 6) => (h.length > 2 * n + 2 ? `${h.slice(0, n + 2)}…${h.slice(-n)}` : h);

/** A path as printed: one separator style (the platform's), so `E:/a` given and `E:\b` joined do not mix on Windows. */
const shownPath = (p: string) => normalize(p);

const SOURCES = { CKB_DEBUGGER_PATH: "from CKB_DEBUGGER_PATH", PATH: "found on PATH", offckb: "offckb's copy" } as const;

/**
 * Which ckb-debugger a command runs, for a stderr line: the --debugger path,
 * else the first match of the search (debugger.ts). Undefined when there is
 * none: the command then fails as it always did, with what it searched.
 */
function debuggerChoice(flag: string | undefined): string | undefined {
  try {
    if (flag) return `${termLine(shownPath(checkDebuggerPath(flag)))} (--debugger)`;
    const { path, source } = findDebugger();
    return `${termLine(shownPath(path))} (${SOURCES[source]})`;
  } catch {
    return undefined;
  }
}

/** `using ckb-debugger 1.1.2 at <path> (found on PATH)` on stderr. */
function sayDebugger(version: string, choice: string | undefined): void {
  if (choice) console.error(`using ${termLine(version)} at ${choice}`);
}

function table(p: Profile): string {
  const total = p.measuredCycles || 1n;
  const rows = p.groups.map((g) => [
    g.role,
    termLine(g.name ?? short(g.codeHash)),
    g.selector,
    g.error ? "error" : g.result === 0 ? "ok" : `exit ${g.result}`,
    fmt(g.cycles),
    `${((Number(g.cycles) / Number(total)) * 100).toFixed(1)}%`,
  ]);
  const head = ["GROUP", "SCRIPT", "RUN AT", "RESULT", "CYCLES", "SHARE"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) =>
    cells.map((c, i) => (i >= 4 ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ");

  const title = p.nodeCycles === undefined && p.status === "not on chain" ? "tx not on chain" : `tx ${p.hash}  (${p.status})`;
  const out = [title, "", line(head), ...rows.map(line), ""];
  out.push(...sumLines(p, termLine));
  if (p.nodeCycles !== undefined) {
    const match = p.nodeCycles === p.measuredCycles;
    out.push(`reported by node          ${fmt(p.nodeCycles)}  ${match ? "✓ match" : "✗ MISMATCH"}`);
  } else if (p.status === "committed") {
    out.push("reported by node          not recorded by this node (try another with --rpc)");
  }
  out.push(`${termLine(p.env.debugger)} · ${vmText(p.groups, p.env.scriptVersion, TYPE_ID_CODE_HASH)} · ${p.env.network} · ${nodesText(p.env)}`);
  for (const g of p.groups.filter((g) => g.error)) out.push("", `${g.selector} stopped: ${termLine(g.error!)}`);
  for (const g of p.groups.filter((g) => g.logs.length)) {
    out.push("", `${g.selector} logged:`, ...g.logs.map((l) => `  ${termLine(l)}`));
  }
  return out.join("\n");
}

/** `--timeout <seconds>` → milliseconds; usage error (exit 2) for anything but a positive number. */
function timeoutOf(value: string | undefined): { timeoutMs?: number } {
  if (value === undefined) return {};
  const seconds = Number(value);
  if (!(seconds > 0)) throw new Error("--timeout expects a number of seconds, e.g. 30");
  return { timeoutMs: seconds * 1000 };
}


const toJson = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);

async function reportCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "string" },
      rpc: { type: "string" },
      timeout: { type: "string" },
      debugger: { type: "string" },
      "binaries-from": { type: "string" },
      root: { type: "string", multiple: true },
      toolchain: { type: "string" },
    },
  });
  if (positionals.length !== 1) {
    console.log(USAGE);
    return 2;
  }
  const report = await runReport(positionals[0], {
    ...(values.rpc && { rpcUrl: values.rpc }),
    ...timeoutOf(values.timeout),
    ...(values.debugger && { debuggerPath: values.debugger }),
    ...(values["binaries-from"] && { binariesRoot: values["binaries-from"] }),
    ...(values.root && { roots: values.root }),
    ...(values.toolchain && { toolchain: values.toolchain }),
    onScenario: (s) => console.error(`${s.error ? "✗" : "·"} ${termLine(s.name)}`),
  });
  const { errors, notices, ...data } = report;
  if (data.debugger) sayDebugger(data.debugger, debuggerChoice(values.debugger));
  // The errors go in the JSON too: a gated diff fails on them, so a CI step that
  // ignores this exit code (the Action's `|| true`) still gets the verdict.
  if (values.json) await writeFile(values.json, toJson({ ...data, ...(errors.length && { errors }) }) + "\n");
  console.log(formatReport(data));
  for (const n of notices ?? []) console.error(`warning: ${termLine(n)}`);
  for (const e of errors) console.error(`error: ${termLines(e)}`);
  return errors.length ? 2 : 0;
}

async function readReport(path: string): Promise<CycleReport> {
  const r = JSON.parse(await readFile(path, "utf8"));
  if (r?.tool !== "ckb-cycles" || !Array.isArray(r.scenarios)) throw new Error(`${path} is not a ckb-cycles report`);
  return r;
}

async function diffCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      markdown: { type: "boolean" },
      "fail-above": { type: "string" },
      "fail-on-result-change": { type: "boolean" },
      "allow-removed": { type: "boolean" },
      "allow-changed-inputs": { type: "boolean" },
      "base-label": { type: "string" },
      "head-label": { type: "string" },
      title: { type: "string" },
      flamegraph: { type: "string" },
      "flamegraph-url": { type: "string" },
      "flamegraph-embed": { type: "string" },
    },
  });
  if (positionals.length !== 2) {
    console.log(USAGE);
    return 2;
  }
  const failAbove = values["fail-above"] === undefined ? undefined : Number(values["fail-above"]);
  if (failAbove !== undefined && !(failAbove >= 0)) {
    console.error("error: --fail-above expects a percentage, e.g. 5");
    return 2;
  }
  const options = {
    ...(failAbove !== undefined && { failAbove }),
    failOnResultChange: values["fail-on-result-change"],
    allowRemoved: values["allow-removed"],
    allowChangedInputs: values["allow-changed-inputs"],
  };
  const url = values["flamegraph-url"];
  if (url !== undefined && !/^https:\/\/[^\s()<>"'`\\]+$/.test(url)) {
    console.error("error: --flamegraph-url expects an https URL");
    return 2;
  }
  if (url !== undefined && values.flamegraph === undefined) {
    console.error("error: --flamegraph-url needs --flamegraph <dir>");
    return 2;
  }
  const embed = values["flamegraph-embed"];
  if (embed !== undefined && !/^https:\/\/[^\s()<>"'`\\]+$/.test(embed)) {
    console.error("error: --flamegraph-embed expects an https URL");
    return 2;
  }
  if (embed !== undefined && values.flamegraph === undefined) {
    console.error("error: --flamegraph-embed needs --flamegraph <dir>");
    return 2;
  }
  const diff = diffReports(await readReport(positionals[0]), await readReport(positionals[1]), options);
  const labels = {
    ...(values["base-label"] && { baseLabel: values["base-label"] }),
    ...(values["head-label"] && { headLabel: values["head-label"] }),
  };
  let flamegraphs = 0;
  if (values.flamegraph !== undefined) {
    const dir = shownPath(values.flamegraph);
    const all = diffFlamegraphs(diff, labels);
    // Embedded: the most changed first, at most EMBED_MAX, and the section that shows them.
    const graphs = embed === undefined ? all : rankFlamegraphs(all);
    if (graphs.length) await mkdir(dir, { recursive: true });
    for (const g of graphs) await writeFile(join(dir, g.file), g.svg + "\n");
    if (embed !== undefined && graphs.length) await writeFile(join(dir, "embed.md"), flamegraphEmbed(all, embed) + "\n");
    flamegraphs = graphs.length;
    // On stderr: stdout is the report (the Action writes it to the comment).
    console.error(
      graphs.length
        ? `wrote ${graphs.length} differential flamegraph${graphs.length === 1 ? "" : "s"} to ${dir}`
        : "no differential flamegraph: no group has a profile (stacks: a report written by 1.9.0 or later, with a symbols build or map) on both sides",
    );
  }
  console.log(
    values.markdown
      ? formatMarkdown(diff, {
          ...(values.title && { title: values.title }),
          ...labels,
          ...(flamegraphs > 0 && { flamegraphs: { ...(url && { url }) } }),
        })
      : formatText(diff),
  );
  return diffFailed(diff, options) ? 1 : 0;
}

async function mockCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      file: { type: "string" },
      out: { type: "string", short: "o" },
      mainnet: { type: "boolean" },
      rpc: { type: "string" },
      timeout: { type: "string" },
    },
  });
  const [hash] = positionals;
  if (positionals.length > 1 || !hash === !values.file || (hash && !/^0x[0-9a-fA-F]{64}$/.test(hash))) {
    console.log(USAGE);
    return 2;
  }
  const rpc = cliRpc(values, cliTimeout(values, timeoutOf(values.timeout)));
  const mock = values.file
    ? await mockFromTransaction(rpc, readTransactionJson(await readFile(values.file, "utf8")))
    : (await buildMockTransaction(rpc, hash)).mock;
  if (values.out) await writeFile(values.out, toJson(mock) + "\n");
  else console.log(toJson(mock));
  return 0;
}

async function benchCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      baseline: { type: "string" },
      "save-baseline": { type: "string" },
      build: { type: "string" },
      "no-build": { type: "boolean" },
      test: { type: "string" },
      mocks: { type: "string" },
      binaries: { type: "string" },
      out: { type: "string", short: "o" },
      dir: { type: "string" },
      functions: { type: "boolean" },
      "no-functions": { type: "boolean" },
      "fail-above": { type: "string" },
      "fail-on-result-change": { type: "boolean" },
      "allow-removed": { type: "boolean" },
      "allow-changed-inputs": { type: "boolean" },
      debugger: { type: "string" },
      toolchain: { type: "string" },
    },
  });
  if (positionals.length || (values.build !== undefined && values["no-build"]) || (values.functions && values["no-functions"])) {
    console.log(USAGE);
    return 2;
  }
  const failAbove = values["fail-above"] === undefined ? undefined : Number(values["fail-above"]);
  if (failAbove !== undefined && !(failAbove >= 0)) {
    console.error("error: --fail-above expects a percentage, e.g. 5");
    return 2;
  }
  const r = await runBench({
    ...(values.baseline !== undefined && { baseline: values.baseline }),
    ...(values["save-baseline"] !== undefined && { saveBaseline: values["save-baseline"] }),
    ...(values["no-build"] ? { build: false as const } : values.build !== undefined && { build: values.build }),
    ...(values.test !== undefined && { test: values.test }),
    ...(values.mocks && { mocksDir: values.mocks }),
    ...(values.binaries && { binariesDir: values.binaries }),
    ...(values.out && { out: values.out }),
    ...(values.dir && { benchDir: values.dir }),
    ...(values.functions ? { functions: true } : values["no-functions"] && { functions: false }),
    diff: {
      ...(failAbove !== undefined && { failAbove }),
      failOnResultChange: values["fail-on-result-change"],
      allowRemoved: values["allow-removed"],
      allowChangedInputs: values["allow-changed-inputs"],
    },
    report: {
      ...(values.debugger && { debuggerPath: values.debugger }),
      ...(values.toolchain && { toolchain: values.toolchain }),
    },
    log: (text, stream) => (stream === "out" ? console.log(text) : console.error(termLines(text))),
  });
  return r.code;
}

async function scanCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      binaries: { type: "string" },
      out: { type: "string", short: "o" },
      functions: { type: "boolean" },
    },
  });
  if (positionals.length !== 1) {
    console.log(USAGE);
    return 2;
  }
  const binariesDir = values.binaries ?? "build/release";
  const r = await scanTestMocks(positionals[0], {
    binariesDir,
    ...(values.out && { out: values.out }),
    ...(values.functions && { functions: true }),
  });
  console.error(formatScan(r, binariesDir));
  return 0;
}

/** `--bin 0xabc…=target/release/my-script` → flameTransaction's bins (and `--map` → maps). */
function parseBins(flags: string[], flag = "--bin", what = "an ELF"): Record<string, string> {
  const bins: Record<string, string> = {};
  for (const f of flags) {
    const m = /^(0x[0-9a-fA-F]{64})=(.+)$/.exec(f);
    if (!m) throw new Error(`${flag} expects <code-hash>=<path to ${what}>, got "${f}"`);
    bins[m[1].toLowerCase()] = m[2];
  }
  return bins;
}

async function flameCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      file: { type: "string" },
      out: { type: "string", short: "o" },
      script: { type: "string", multiple: true },
      bin: { type: "string", multiple: true },
      map: { type: "string", multiple: true },
      top: { type: "string" },
      mainnet: { type: "boolean" },
      rpc: { type: "string" },
      timeout: { type: "string" },
      debugger: { type: "string" },
      name: { type: "string", multiple: true },
    },
  });
  const [hash] = positionals;
  if (positionals.length > 1 || !hash === !values.file || (hash && !/^0x[0-9a-fA-F]{64}$/.test(hash))) {
    console.log(USAGE);
    return 2;
  }
  const top = values.top === undefined ? 8 : Number(values.top);
  if (!(Number.isInteger(top) && top > 0)) throw new Error("--top expects a positive whole number");
  const maps = parseBins(values.map ?? [], "--map", "a linker map");
  // A map that is not there, or cannot be one, is a usage error before anything runs.
  for (const m of Object.values(maps)) {
    const s = await stat(m).catch(() => undefined);
    if (!s) throw new Error(`--map ${m}: no such file`);
    if (s.isDirectory()) throw new Error(`--map ${m}: a directory, not a linker map file`);
    if (!s.isFile()) throw new Error(`--map ${m}: not a regular file`);
    if (s.size > MAX_LINKER_MAP) throw new Error(`--map ${m}: ${mapTooLarge(s.size)}`);
  }
  const target = values.file ? readTransactionJson(await readFile(values.file, "utf8")) : hash;
  const { plan, groups, debugger: version, notes } = await flameTransaction(target, {
    ...(values.mainnet && { network: "mainnet" as const }),
    // Without --rpc, the public nodes of the network in order; --rpc is that node only.
    ...cliNodes(values),
    ...cliTimeout(values, timeoutOf(values.timeout)),
    ...(values.debugger && { debuggerPath: values.debugger }),
    scriptNames: parseNames(values.name ?? []),
    bins: parseBins(values.bin ?? []),
    maps,
    ...(values.script && { scripts: values.script }),
    readFile: (path) => readFile(path, "utf8"),
  });
  if (!groups.length) {
    console.error("error: no script group to profile (check --script)");
    return 2;
  }
  const dir = shownPath(values.out ?? "flame");
  await mkdir(dir, { recursive: true });
  const out: string[] = [`tx ${plan.hash}  (${plan.status})`, ""];
  let bad = false;
  for (const g of groups) {
    const label = termLine(g.name ?? short(g.codeHash));
    const profiled = foldedTotal(g.folded);
    out.push(`${g.selector}  ${label}  ${g.error ? "error" : g.result === 0 ? "ok" : `exit ${g.result}`}  ${fmt(g.cycles)} cycles`);
    if (g.bin) {
      // Same cycles and the same verdict, and neither run stopped by the VM: two stopped
      // runs both report 0 cycles, which proves nothing (review, 27 Oct).
      const same = g.deployedCycles === g.cycles && g.deployedResult === g.result && !g.error && !g.deployedError;
      out.push(`  --bin ${termLine(shownPath(g.bin))}: ${same ? "same cycles as the deployed binary" : `✗ ${fmt(g.deployedCycles ?? 0n)} cycles, result ${g.deployedError ? "vm error" : g.deployedResult} with the deployed binary: this build is not that code`}`);
      bad ||= !same;
    }
    if (g.map) out.push(`  ${mapNamesNote(g.map)}`);
    if (g.mapNote) out.push(`  ${termLine(g.mapNote)}`);
    if (g.ownSymbols) out.push(`  ${OWN_SYMBOLS_NOTE}`);
    if (!g.folded.size) {
      out.push("  no profile written (the run stopped before it could be profiled?)", "");
      continue;
    }
    const costs = functionCosts(g.folded);
    if (costs.length === 1) out.push("  one frame: the binary has no symbols. Pass an unstripped build with --bin <code-hash>=<elf>, or its linker map with --map <code-hash>=<map>");
    out.push(`  profiled ${fmt(profiled)} cycles (loading the binary is not profiled)`);
    if (g.spawned) {
      const n = g.spawned;
      out.push(
        `  spawned ${n} other script${n === 1 ? "" : "s"}: ${n === 1 ? "its" : "their"} cycles are in the ${fmt(g.cycles)}, not in this profile`,
        g.children?.length
          ? "  (this profile is the spawning script's own; each spawned script's follows, from a --vm-id replay)"
          : "  (ckb-debugger profiles only the spawning script; --bin replaces only its binary)",
      );
    }
    out.push("  SELF        TOTAL       FUNCTION");
    for (const c of costs.slice(0, top)) out.push(`  ${fmt(c.self).padStart(10)}  ${fmt(c.total).padStart(10)}  ${termLine(c.name)}`);
    const base = join(dir, g.selector);
    await writeFile(`${base}.folded`, formatFolded(g.folded) + "\n");
    await writeFile(`${base}.svg`, renderFlameSvg(flameTree(g.folded, g.selector), { title: `${g.selector} · ${label}` }));
    out.push(`  → ${base}.svg, ${base}.folded`, "");
    for (const c of g.children ?? []) out.push(...(await childOutput(g.selector, c, dir, top, g.result === 0 && !g.error)));
    if (g.childrenNote) out.push(`  spawned scripts: ${termLine(g.childrenNote)}`, "");
  }
  for (const n of notes ?? []) out.push(termLine(n));
  if (notes?.length) out.push("");
  const ran = new Set(groups.map((g) => g.selector));
  out.push(`${termLine(version)} · ${vmText(plan.groups.filter((g) => ran.has(selectorFor(g))), plan.scriptVersion, TYPE_ID_CODE_HASH)} · ${plan.network} · ${nodesText(plan)}`);
  sayDebugger(version, debuggerChoice(values.debugger));
  if (/\d+\.\d+\.\d+/.test(version) && !profilesChildren(version)) {
    console.error(
      `note: ${termLine(version)} is older than ${CHILD_PROFILE_DEBUGGER}, which flame needs to profile spawned scripts on their own and to use --map; ` +
        `point CKB_DEBUGGER_PATH or --debugger at ckb-debugger ${CHILD_PROFILE_DEBUGGER} or later`,
    );
  }
  console.log(out.join("\n"));
  return bad || groups.some((g) => g.result !== 0) ? 1 : 0;
}

/** Said wherever a map named the frames: nothing ties a map to the code it claims to describe. */
const mapNamesNote = (map: string) =>
  `names from ${termLine(shownPath(map))} (the deployed binary ran): the map is not checked against the code; frames sit where the map says`;

/** Said where frames were named from the deployed binary's own symbol table (no --bin or --map needed). */
const OWN_SYMBOLS_NOTE = "names from the deployed binary's own symbol table (it ran; only DWARF is stripped)";

/** One spawned script's profile under its group in `flame`, and its own .folded and .svg (`<selector>.vm<N>`). */
async function childOutput(selector: string, c: FlameChild, dir: string, top: number, groupOk: boolean): Promise<string[]> {
  const label = termLine(c.name ?? (c.codeHash ? short(c.codeHash) : c.locator));
  const head = `  spawned vm ${c.vm}  ${label}  (${termLine(c.locator)}${c.parent ? `, spawned by vm ${c.parent}` : ""})`;
  if (c.failed) return [`${head}  not profiled`, `    ${termLine(c.failed)}`, ""];
  const out = [`${head}  ${c.error ? "error" : c.result === 0 ? "ok" : `exit ${c.result}`}`];
  if (serverExit(c, groupOk)) out.push(`    ${SERVER_EXIT_NOTE}`);
  if (c.symbolsWarning) out.push(`    ${termLine(c.symbolsWarning)}`);
  if (c.map) out.push(`    ${mapNamesNote(c.map)}`);
  if (c.mapNote) out.push(`    ${termLine(c.mapNote)}`);
  if (c.ownSymbols) out.push(`    ${OWN_SYMBOLS_NOTE}`);
  if (!c.folded.size) return [...out, "    no profile written", ""];
  const costs = functionCosts(c.folded);
  if (!c.symbols && !c.map && !c.ownSymbols) out.push(`    no symbols build for it: pass --bin ${c.codeHash ?? "<data-hash>"}=<unstripped build> (or --map ${c.codeHash ?? "<data-hash>"}=<linker map>) to name its functions`);
  out.push(`    profiled ${fmt(foldedTotal(c.folded))} cycles in its own frames (inside the group's total; loading it and the spawn are not profiled)`);
  out.push("    SELF        TOTAL       FUNCTION");
  for (const f of costs.slice(0, top)) out.push(`    ${fmt(f.self).padStart(10)}  ${fmt(f.total).padStart(10)}  ${termLine(f.name)}`);
  const base = join(dir, `${selector}.vm${c.vm}`);
  await writeFile(`${base}.folded`, formatFolded(c.folded) + "\n");
  await writeFile(`${base}.svg`, renderFlameSvg(flameTree(c.folded, `vm ${c.vm}`), { title: `${selector} · vm ${c.vm} · ${label}` }));
  out.push(`    → ${base}.svg, ${base}.folded`, "");
  return out;
}

const COMMANDS = ["report", "diff", "mock", "flame", "scan", "bench"];

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "--version" && !rest.length) {
    const { name, version } = await toolIdentity();
    console.log(`${name} ${version}`);
    return 0;
  }
  // `ckb-cycles <command> --help` (or -h) prints the usage, as `ckb-cycles --help` does,
  // instead of failing on an unknown option. Arguments after `--` are positionals.
  const own = rest.indexOf("--") === -1 ? rest : rest.slice(0, rest.indexOf("--"));
  if (COMMANDS.includes(command) && own.some((a) => a === "--help" || a === "-h")) {
    console.log(USAGE);
    return 0;
  }
  if (command === "report") return reportCommand(rest);
  if (command === "diff") return diffCommand(rest);
  if (command === "mock") return mockCommand(rest);
  if (command === "flame") return flameCommand(rest);
  if (command === "scan") return scanCommand(rest);
  if (command === "bench") return benchCommand(rest);

  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      mainnet: { type: "boolean" },
      rpc: { type: "string" },
      timeout: { type: "string" },
      debugger: { type: "string" },
      json: { type: "boolean" },
      file: { type: "string" },
      name: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
  const [hash] = positionals;
  if (values.help || (!hash && !values.file) || (hash && values.file)) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  if (hash && !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    console.error("error: expected a transaction hash: 0x followed by 64 hex characters");
    return 2;
  }
  const target = values.file ? readTransactionJson(await readFile(values.file, "utf8")) : hash;

  const p = await profileTransaction(target, {
    // Only an explicit --mainnet is passed on, and checked against the node;
    // without it, the node itself says which chain it serves.
    ...(values.mainnet && { network: "mainnet" as const }),
    // Without --rpc, the public nodes of the network in order; --rpc is that node only.
    ...cliNodes(values),
    ...cliTimeout(values, timeoutOf(values.timeout)),
    ...(values.debugger && { debuggerPath: values.debugger }),
    scriptNames: parseNames(values.name ?? []),
  });

  sayDebugger(p.env.debugger, debuggerChoice(values.debugger));
  if (values.json) {
    console.log(JSON.stringify(p, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  } else {
    console.log(table(p));
  }
  const mismatch = p.nodeCycles !== undefined && p.nodeCycles !== p.measuredCycles;
  // Over the node's per-transaction limit: the node would reject it, so a verdict too.
  return mismatch || p.groups.some((g) => g.result !== 0) || p.overTxLimit !== undefined ? 1 : 0;
}

// 1 is a verdict (a script rejects, a sum differs, a diff over its thresholds);
// anything thrown is the tool not getting that far: 2, so a CI job asserting a
// rejection with `test $? = 1` does not pass when the node is down.
main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`error: ${termLines(e instanceof Error ? e.message : String(e))}`);
    process.exit(2);
  },
);
