# API

ckb-cycle-tools 1.9.1. The [README](../README.md) explains what each tool
measures and why; this page lists what the package exports and where to import
it from. `test/docs.test.ts` checks that every public name is on this page.

## Entry points

The package's `exports` (package.json) are the public surface:

| Import from | What it holds | Node built-ins |
|---|---|---|
| `ckb-cycle-tools` | Everything below except the few names marked "subpath only" | Yes (spawns ckb-debugger, reads files) |
| `ckb-cycle-tools/replay` | Building a replay and reading ckb-debugger's output; the public node lists | No |
| `ckb-cycle-tools/analyze` | Script groups of a transaction, from a CCC client | No |
| `ckb-cycle-tools/flame` | Folded stacks, function costs, flamegraph SVG | No |
| `ckb-cycle-tools/children` | Profiling the scripts a script spawns | No |
| `ckb-cycle-tools/wasm` | ckb-debugger's WebAssembly build as a runner | No |

The subpath entries are what the web demo uses in the browser. The CLI is the
`ckb-cycles` command (package.json `bin`).

Internal, not importable: `src/cli.ts` (the command), `src/cli-nodes.ts` (which
node(s) a command asks), `src/elf.ts` (ELF symbol reading, Rust demangling),
`src/demangle.ts` (Rust v0 symbol names), and any name a
module exports that no entry point above re-exports (for example `confine` and
`termLine`). They can change in any release.

## CLI: `ckb-cycles`

`ckb-cycles --help` lists every command and option; `ckb-cycles <command> --help`
shows one command; `ckb-cycles --version` prints the package's name and version.
The README has a section for each. The transaction form, `flame` and `report`
print on stderr which ckb-debugger ran: its version, path and how it was found
(`--debugger`, `CKB_DEBUGGER_PATH`, PATH or offckb's copy; the first match of
`resolveDebugger`'s order, not the newest).

| Command | Does |
|---|---|
| `ckb-cycles <tx-hash>` / `--file <tx.json>` | Replays a transaction in ckb-debugger, one run per script group, and prints each group's result and cycles; for a committed transaction, checks the sum against the node |
| `ckb-cycles mock` | Saves a transaction as a ckb-debugger mock transaction, every cell it touches included |
| `ckb-cycles flame` | ckb-debugger's flamegraph mode per script group: costliest functions, `.svg` and `.folded` files |
| `ckb-cycles report` | Runs every scenario of a `cycles.json` and records each group's result and cycles (`--json` for `diff`) |
| `ckb-cycles diff` | Compares two reports group by group, with optional gates (`--fail-above`, `--fail-on-result-change`) |
| `ckb-cycles scan` | Writes a `cycles.json` from the mock transactions a ckb-testtool suite wrote |
| `ckb-cycles bench` | cargo-bench style baselines in a ckb-script-templates project |

Exit codes: 0 every script accepts (and the sum matches the node's); 1 a script
rejects, the sum differs from the node's or is over the node's per-transaction
limit, or a `diff` gate failed; 2 a usage or environment error.

**Which node.** Without `--rpc`, the transaction form, `mock` and `flame` ask
the public nodes of the network in the order of `PUBLIC_RPC_NODES`
(`https://testnet.ckb.dev/`, then `https://testnet.ckbapp.dev/`; the `mainnet.*`
pair with `--mainnet`), 15 s per node unless `--timeout` is given. A request one
node does not answer goes to the next. `--rpc <url>` asks that one node, with
no fallback, and the default wait of 30 s. `report` keeps one node (`--rpc`, the
config's `rpc`, or the network's `*.ckb.dev` node).

## Replaying a transaction (`ckb-cycle-tools`)

### `profileTransaction(target, options?) → Promise<Profile>`

Profiles a transaction per script group with the native ckb-debugger. `target`
is a committed transaction's hash (the node's total is checked), any
transaction in RPC shape (`RpcTransaction`: one about to be sent, or one the
node rejected), or a ready `MockTransaction` (no node needed). What the CLI's
transaction form prints.

`ProfileOptions` extends `ReplayOptions` with `debuggerPath` (default: found
by `resolveDebugger`) and `runDebugger` (runs ckb-debugger another way, for
tests). The result, `Profile`: `hash`, `status`, `nodeCycles` (the node's
total, when known), `measuredCycles`, `groups` (`ProfiledGroup[]`: each a
`ScriptGroup` plus its `GroupRun`: `selector`, `result` exit code, `error`
when the VM stopped the script, `cycles`, `logs`), `nodeStopsAt` and
`overTxLimit` when they apply, and `env` (`debugger`, `network`, `rpcUrl`,
`nodes` over the public nodes, `scriptVersion`).

`ReplayOptions`:

- `network`: `"testnet"` (default) or `"mainnet"`. The node's own chain (from
  `get_consensus`) must agree with it.
- `rpcUrl`: one node of your choice.
- `rpcUrls`: several nodes of the same chain, tried in order through
  `fallbackRpc`, e.g. `PUBLIC_RPC_NODES.testnet`. Ignored when `rpcUrl` is
  given. With neither, the replay asks `PUBLIC_RPC[network]` alone.
- `timeoutMs`: per RPC request, default 30 s.
- `scriptNames`: `codeHash:hashType` (lowercase hex) → name, for your own scripts.
- `scriptVersion`: the CKB-VM version for `hash_type: "type"` scripts; by
  default that of the transaction's block.
- `txCycleLimit`: the node's limit for one transaction; by default the node's
  `max_block_cycles`, else `DEFAULT_TX_CYCLE_LIMIT`.

### `flameTransaction(target, options) → Promise<{ plan, groups: FlameGroup[], debugger, notes? }>`

ckb-debugger's flamegraph mode per script group, as `ckb-cycles flame`.
Options: `ProfileOptions` plus `readFile` (required: reads the folded stacks
the debugger wrote), `bins` (code hash → unstripped build), `scripts`
(selectors to limit the run), `vmSymbols`, `children` (default true), `maps`
(code hash → linker map), `readBinary`, `readMap`. A `FlameGroup` carries the
group's `result`, `cycles` and `folded` stacks, and when they apply `bin`,
`deployedCycles`, `map`, `mapNote`, `ownSymbols`, `spawned`, `children`
(`FlameChild[]`) and `childrenNote`.

### `runNativeDebugger(debuggerPath, args, maxBuffer?) → Promise<DebuggerOutput>`

Runs the native ckb-debugger once and returns its output and exit code. A
debugger that cannot be started is thrown, not returned as a result.

### `readTransactionJson(json) → RpcTransaction`

Reads a transaction from JSON in the node's RPC shape, a `get_transaction`
result (`{ transaction }`), or a CCC transaction saved with `ccc.stringify`.
What `--file` accepts.

### `resolveDebugger(options?) → string`, `checkDebuggerPath(path, exists?)`, `DebuggerNotFoundError`

Finds the native ckb-debugger: `CKB_DEBUGGER_PATH`, then PATH (executables
only, never a `.cmd` shim), then offckb's tools directory on Windows. Throws
`DebuggerNotFoundError` (with `searched`) when there is none.
`checkDebuggerPath` checks a path given explicitly: it must exist and must not
be a `.cmd`/`.bat` shim. `ResolveOptions`: `env`, `platform`, `exists`.

## Talking to a node (`ckb-cycle-tools`)

### `fallbackRpc(urls, options?) → Rpc`

One `Rpc` over several nodes of the same chain, tried in order. A request a
node does not answer (an `RpcTransportError`: no answer within the timeout,
unreachable, an HTTP error, not JSON-RPC) goes to the next node. Each request
starts at the node that answered last, so a slow node costs its timeout once.
An error the node returned (JSON-RPC `error`) is an answer and is not sent
elsewhere. When no node answers, it throws `RpcTransportError`; with no URL, it
throws at once. `FallbackRpcOptions` is `HttpRpcOptions` plus `onAnswer`, a
function called with the URL of the node that answered each request.

```ts
import { fallbackRpc } from "ckb-cycle-tools";
import { PUBLIC_RPC_NODES } from "ckb-cycle-tools/replay";

const rpc = fallbackRpc(PUBLIC_RPC_NODES.testnet, { timeoutMs: 15_000 });
const tip = await rpc<string>("get_tip_block_number", []);
```

### `httpRpc(url, options?) → Rpc`

One node over HTTP. `HttpRpcOptions`: `timeoutMs` (default 30 s, per request)
and `concurrency` (requests in flight, default 16). `Rpc` is
`<T>(method, params) => Promise<T>`. Transport failures are thrown as
`RpcTransportError`.

### `PUBLIC_RPC_NODES`, `PUBLIC_RPC` (subpath only: `ckb-cycle-tools/replay`)

`PUBLIC_RPC_NODES`: the public nodes of each network in the order to try them,
the same ones as CCC's public clients over HTTP:
`{ testnet: ["https://testnet.ckb.dev/", "https://testnet.ckbapp.dev/"], mainnet: ["https://mainnet.ckb.dev/", "https://mainnet.ckbapp.dev/"] }`.
`PUBLIC_RPC`: the first of each (`*.ckb.dev`), the node a replay asks when it
is given neither `rpcUrl` nor `rpcUrls`.

### Mock transactions

- `buildMockTransaction(rpc, txHash) → Promise<{ mock, cycles?, status, epoch? }>`:
  a committed (or pending) transaction as a ckb-debugger mock transaction,
  every input cell, cell dep (dep groups expanded) and header dep fetched from
  the node.
- `mockFromTransaction(rpc, tx) → Promise<MockTransaction>`: the same for any
  transaction in RPC shape whose cells exist.
- `nodeConsensus(rpc) → Promise<NodeConsensus>`: the node's `chain`, `network`,
  `vmEpochs` and `maxBlockCycles`, from `get_consensus`.
- `scriptVersionAt(chain, epoch) → 0 | 1 | 2`: the CKB-VM version at an epoch,
  for `"mainnet"`, `"testnet"` or a `VmEpochs` pair.
- `isCellbase(tx)`, `parseOutPointVec(data)`.
- Types: `MockTransaction`, `RpcTransaction`, `RpcOutPoint`, `NodeConsensus`,
  `VmEpochs`.

## Reports, diffs and benchmarks (`ckb-cycle-tools`)

### `runReport(configPath, options?) → Promise<CycleReport & { errors, notices?, manifest }>`

What `ckb-cycles report` runs: every scenario of a `cycles.json`. A scenario
that cannot run is recorded with its error and the others still run.
`ReportOptions`: `debuggerPath`, `rpcUrl`, `timeoutMs`, `binariesRoot`
(`--binaries-from`), `roots` (`--root`), `onScenario`, `runDebugger`,
`debuggerBuild`, `toolchain`. `parseCyclesConfig(json)` parses and checks a
`cycles.json` (`CyclesConfig`, `ScenarioConfig`, `BinaryConfig`; the format is
in the [Action's README](../action/README.md#cyclesjson)). `formatReport(report)`
is the terminal output; `groupResults(profile)` and `childResult(child)` turn a
profile into report rows.

### `diffReports(base, head, options?) → CycleDiff`

What `ckb-cycles diff` computes. `DiffOptions`: `failAbove` (percent),
`failOnResultChange`, `allowRemoved`, `allowChangedInputs`. Then:

- `diffFailed(diff, options?)`: whether the diff fails a check.
- `formatMarkdown(diff, options?)` (`MarkdownOptions`: `title`, `baseLabel`,
  `headLabel`): the pull request comment, starting with `COMMENT_MARKER`.
- `formatText(diff)`: the same table for a terminal; `summarize(diff)`: its
  one-line summary.

### `scanTestMocks(mocksDir, options?)`, `configFromMocks(mocks, binaries, options?)`, `formatScan(result, binariesDir)`

What `ckb-cycles scan` runs: a `cycles.json` from the mock transactions a
ckb-testtool suite wrote. `ScanOptions`: `binariesDir`, `out`, `functions`.
`configFromMocks` is the pure part (the caller reads the files). Each scenario
it writes has `binaries`: the binaries its own mock deploys, possibly none.
Types:
`ScanResult`, `ScannedMock`, `ScannedBinary`.

### `runBench(options?) → Promise<BenchResult>`

What `ckb-cycles bench` runs. `BenchOptions`: `cwd`, `build` (or `false`),
`test`, `mocksDir`, `binariesDir`, `out`, `benchDir`, `baseline`,
`saveBaseline`, `functions`, `diff`, `report`, `runCommand`, `log`; defaults in
`BENCH_DEFAULTS`. `BenchResult`: `code` (the exit code), `head`, `base`,
`diff`, `compared`, `saved`, `files`. `checkBaselineName(name)` refuses a
baseline name other than letters, digits, `.`, `_` and `-` (up to 64,
starting with a letter or digit). `RunCommand` is the type of
`runCommand`.

### `substituteBinaries(mock, substitutions, options?) → { mock, applied }`

Swaps the code in a mock transaction's cell deps for other builds
(`BinarySubstitution`: `data`, and `outPoint` or `codeHash`); returns a new
mock and what was applied (`AppliedSubstitution[]`). Throws when a
substitution matches no code dep, unless `skipUnmatched`.

## Lower-level exports

Building blocks the CLI, the Action and the web page are made of. Most users
need only the functions above.

**`ckb-cycle-tools/replay`** (all also in `ckb-cycle-tools`, except those
marked subpath only):

- `planReplay(target, options?) → Promise<ReplayPlan>`: fetches what a replay
  needs (the mock transaction, its groups, the VM version, the node's total)
  without running anything. `ReplayPlan`: `hash`, `status`, `nodeCycles`,
  `mock`, `groups`, `scriptVersion`, `network`, `rpcUrl`, `nodes`,
  `txCycleLimit`.
- `replayGroups(plan, run, { txFile, debugger, onGroup? }) → Promise<Profile>`:
  runs every group through `run` (a `RunDebugger`: `(args) => Promise<DebuggerOutput | string>`),
  with the mock transaction already at `txFile` for that debugger.
- `debuggerArgs(txFile, selector, scriptVersion)`, `selectorFor(group)`: the
  ckb-debugger arguments for one group.
- `parseDebuggerOutput(out)`, `parseDebuggerRun(run)`: read a run's final
  result lines (the second also checks them against the exit code).
  `DebuggerOutput` is one run's output and exit code.
- `groupsOf(mock)`, `checkMockTransaction(mock)` (refuses ckb-debugger template
  directives in a mock), `checkTypeId(group, tx)`.
- `nodeOrder(groups)`, `nodeStop(groups, limit?)`, `nodeVerdict(profile)`,
  `sumLines(profile)`, `overTxLimitLines({ limit, sum })`: the order the node verifies
  groups in, where it would stop, and the lines the CLI and the page print.
- `DEFAULT_TX_CYCLE_LIMIT` (3,500,000,000).
- Subpath only: `TYPE_ID_CODE_HASH`, `TYPE_ID_CYCLES` (Type ID's fixed
  1,000,000), `PUBLIC_RPC`, `PUBLIC_RPC_NODES`, `consensusOf`, `outputTail`,
  `parseNames` (`--name` flags → `scriptNames`), `rejects`.
- Types: `GroupRun`, `ProfiledGroup`, `Profile`, `ReplayOptions`,
  `ReplayPlan`, `RunDebugger`, `DebuggerOutput`.

**`ckb-cycle-tools/analyze`**: `analyzeTransaction(client, hash) → Promise<TxAnalysis>`
(a CCC client; the node's total cycles and the script groups, no
ckb-debugger: what the web page's inspect step shows), `groupScripts(inputs, outputs)`
(pure grouping), `knownScriptNames(client)`, `TransactionNotFoundError`.
Types: `ScriptGroup`, `TxAnalysis`.

**`ckb-cycle-tools/flame`**: `parseFolded`, `formatFolded`, `foldedTotal`,
`frameName` (drops the source path; demangles a Rust name ckb-debugger left
mangled), `splitStack`, `functionCosts` (`FunctionCost`: self and total
cycles per function), `flameTree` (`FlameNode`), `renderFlameSvg`,
`profiledCycles`, `spawnedScripts`, `spawnTree` (`SpawnedVm`),
`profilesChildren(version)`, `CHILD_PROFILE_DEBUGGER` ("1.1.2"). Type
`Folded` (stack → cycles). Subpath only: `asciiFrame`, `nameAddresses`,
`MAX_DEPTH`, `OTHER_STACKS`.

Differential flamegraphs (also in `ckb-cycle-tools/flame`):
`reportStacks(folded, limit?)` (a profile as a report's `stacks`, at most
`REPORT_STACKS` (400), the lighter ones merged into one `…` stack),
`stacksOf(list)` (a report's `stacks` back as `Folded`, read
defensively), `diffFlameTree(base, head, rootName?)` (`DiffFlameNode`: both
profiles in one tree, frames matched by call path; width is head cycles plus
the base cycles of call paths gone from the head), `diffColour(node)` (red
rose, blue fell, deeper with the relative change, grey unchanged;
`DIFF_COLOURS`), `diffFrameLabel(node)` (the tooltip),
`renderDiffFlameSvg(tree, opts?)` (`opts.measured`: the group's measured
cycles on each side for the header), `diffFlameHeader(tree, measured?)` (that
header: the measured totals, Δ and Δ% as the diff table gives them, then
"frames cover" the profiled totals when they differ). Type `DiffFrameKind`: `both`,
`head-only` or `base-only`, by function name across the whole profile, as
the per-function table matches functions.

**`ckb-cycle-tools/children`**: `profileSpawns(ctx)` (splits a group by
script: the spawning script's frames and one `--vm-id` replay per spawned VM),
`profileChildren(rootOutput, ctx)`, `MAX_CHILD_PROFILES` (16), `serverExit`,
`SERVER_EXIT_NOTE`, `olderDebuggerNote`. Types: `ChildContext`, `FlameChild`,
`SpawnSplit`.

**`ckb-cycle-tools/wasm`**: `wasmRunner(module, tx)` (a `RunDebugger` for
`replayGroups`, with the mock at `WASM_TX_FILE`), `runWasmDebugger(module, args, files?)`,
`wasmDebuggerVersion(module)`, `wasmOutput(run)`, `wasmFiles(run)` (for
`profileSpawns`). Types: `WasmRun`; subpath only: `RunWithFiles`.

**`ckb-cycle-tools` only**:

- Spawned binaries: `groupBinary`, `spawnedBinary`, `resolvedCellDeps`; type
  `SpawnedBinary`.
- Linker maps and symbols: `readLinkerMap` (`LinkerMap`),
  `linkerMapFunctionNames`, `addSymbolTable` (`MapClaims`),
  `MAX_SYMBOLIZED_ELF`.
- Report manifest: `canonicalJson`, `fileDigest`, `gitCommit`, `inputsHash`,
  `scenarioInputs`, `toolchainOf`.
- Diff flamegraphs from a `CycleDiff`: `diffFlamegraphs(diff, labels?)`
  (`DiffFlamegraph`: one SVG per group both reports profiled, and per spawned
  script both profiled as the same script), `flamegraphFile(scenario, group, vm?)`
  (its file name). `formatMarkdown`'s `flamegraphs: { url? }` names each
  file beside the group's functions. `rankFlamegraphs(graphs, max?)` orders
  them most changed first (groups by |Δ|, then spawned scripts; at most
  `EMBED_MAX`, 40), and `flamegraphEmbed(graphs, baseUrl)` writes the
  markdown section that shows the first as an image (`<baseUrl>/<file>`)
  and links the rest, what the comment Action's `flamegraph-branch` adds.
- Diff pieces: `childDeltas`, `functionDeltas`, `resultLabel`,
  `manifestLines`, `CHILDREN_FOOTNOTE`, `COMMENT_MARKER`, `FUNCTION_LIMIT`
  (15), `FUNCTIONS_SHOWN` (10), `INPUTS_CHANGED`.
- Report and diff types: `CycleReport`, `ReportManifest`, `ScenarioManifest`,
  `ScenarioResult`, `GroupResult`, `ChildResult`, `FunctionResult`,
  `CycleDiff`, `DiffRow`, `ChildDelta`, `FunctionDelta`, `ManifestSummary`.
