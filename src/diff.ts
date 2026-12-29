/**
 * Compares two cycle reports — the base of a pull request and its head — group
 * by group, and formats the result for a terminal or a PR comment.
 *
 * Pure: no network, no file system.
 */

import { asciiFrame, diffFlameTree, renderDiffFlameSvg, stacksOf, type Folded } from "./flame.js";

/** What `ckb-cycles report` writes. */
export interface CycleReport {
  tool: "ckb-cycles";
  version: 1;
  /** ckb-debugger's `--version`, so two reports can be checked for comparability. */
  debugger?: string;
  scenarios: ScenarioResult[];
  /**
   * What made `report` exit 2, beyond the scenarios' own errors: a binary that
   * matched no cell dep in any scenario, so nothing measured it. A gated diff
   * fails on these, from either side.
   */
  errors?: string[];
  /**
   * What the numbers were measured with (1.3.0 and later). A diff checks the two
   * sides' manifests: changed scenario inputs, another debugger, another CKB-VM.
   */
  manifest?: ReportManifest;
}

/**
 * A reproducibility manifest. Every string in it can come from a pull request
 * (a path in its cycles.json, the toolchain its build printed): whatever shows
 * it cleans it as any other report text.
 */
export interface ReportManifest {
  /** This object's layout. */
  schema: 1;
  /** The package that wrote the report, e.g. `{ name: "ckb-cycle-tools", version: "1.3.0" }`. */
  tool: { name: string; version: string };
  debugger: {
    /** `--version`, as the report's `debugger`. */
    version: string;
    /** The native binary every scenario ran, and its sha256. */
    path?: string;
    sha256?: string;
    /** For a WebAssembly build: its id (the sha256 of the .wasm). */
    wasm?: string;
  };
  /** The commit checked out where the cycles.json is, and where the binaries came from with --binaries-from. */
  git?: { commit?: string; binaries?: string };
  /** Free text the caller gave (`--toolchain`): the compiler and build profile, e.g. `rustc -V`. */
  toolchain?: string;
  scenarios: ScenarioManifest[];
}

export interface ScenarioManifest {
  name: string;
  /** The CKB-VM version the scenario's `hash_type: "type"` scripts ran on. */
  scriptVersion?: number;
  /**
   * sha256 over what decides what the scenario runs: its cycles.json entry
   * (canonical, without its name or file path) and its mock or transaction file
   * as read. Two reports with the same scenario name and a different hash did
   * not measure the same thing.
   */
  inputs?: string;
  /** The binaries swapped in, as read: the path the config gives, sha256, size in bytes. */
  binaries?: { name: string; path: string; sha256: string; size: number }[];
}

export interface ScenarioResult {
  name: string;
  /** Set when the scenario could not be run at all (a missing file, a node that is down). */
  error?: string;
  groups: GroupResult[];
  /** Warnings from binary substitution, kept so a reader can tell why a result changed. */
  warnings?: string[];
  /** The binaries swapped into this scenario. */
  substituted?: string[];
  /** Binaries offered to this scenario (it lists none) that match none of its cell deps. */
  unmatched?: string[];
  /**
   * A binary the scenario was offered does not exist where `--binaries-from`
   * points (`missingBinaries` names them). The scenario ran with the others;
   * the groups whose code is a missing one carry `missingBinary` and are not
   * compared. (A report before 1.1.0 set this with `error` instead, and no
   * groups: then every head group of the scenario counts as new.)
   */
  binaryMissing?: boolean;
  missingBinaries?: string[];
  /**
   * Set when some group rejects (added after 1.2.0): the selector of the group the
   * node would stop at, the first failing one in its order (lock groups, then
   * type groups, each by script hash). The node reports no cycles for a
   * rejected transaction, so the groups' cycles, each run on its own, do not
   * add up to anything the node spends.
   */
  nodeStopsAt?: string;
  /**
   * Set only when the groups' cycles add up to more than the node's limit for
   * one transaction (added after 1.3.0): `limit` is the consensus
   * `max_block_cycles` (3,500,000,000 on mainnet and testnet), `sum` the groups'
   * cycles. ckb-debugger gives each group that limit on its own; the node gives
   * it to the whole transaction, so it would reject this one (exceeded max
   * cycles). `nodeStopsAt` names the group where the running sum passes it.
   */
  overTxLimit?: { limit: number; sum: number };
}

/**
 * A scenario's `overTxLimit`, read defensively (a report file is the PR's):
 * undefined unless both numbers are there and the sum is over the limit.
 */
export function overTxLimitOf(s: ScenarioResult): { limit: number; sum: number } | undefined {
  const o = (s as { overTxLimit?: unknown }).overTxLimit as Record<string, unknown> | undefined;
  if (!o || typeof o !== "object") return undefined;
  const { limit, sum } = o;
  if (typeof limit !== "number" || typeof sum !== "number" || !(sum > limit)) return undefined;
  return { limit, sum };
}

export interface GroupResult {
  /** ckb-debugger's selector, e.g. `input.0.lock`: the key a group is matched by across reports. */
  selector: string;
  role: "lock" | "type";
  /** A name for the script, or its short code hash. */
  script: string;
  codeHash: string;
  hashType: string;
  /** The script's exit code: 0 accepts. -1 with `error` when the VM stopped it. */
  result: number;
  error?: string;
  /** Cycles; 0 when the VM stopped the script (`error`), whose count is not a cost. */
  cycles: number;
  /**
   * Set on every group of a scenario where some group rejects (added after 1.2.0):
   * whether the node would run this group at all. It stops at the first failing
   * group in its order (the scenario's `nodeStopsAt`); every group is still run
   * on its own here, so the ones after it have a result and cycles the node
   * would never produce. Absent when every group accepts: the node runs them all.
   */
  nodeReaches?: boolean;
  /**
   * The binary this group's code stands for was not in the checkout (the base):
   * its numbers are the mock's code, not that build's, so it is not compared.
   */
  missingBinary?: string;
  /**
   * The costliest functions of the run, heaviest self first (at most
   * FUNCTION_LIMIT). Only for a group whose binary has a `symbols` build or a
   * linker `map`.
   */
  functions?: FunctionResult[];
  /**
   * The profile behind `functions` (added in 1.9.0): `[stack, cycles]`,
   * frames joined by `;`, heaviest first, at most REPORT_STACKS (the lighter
   * ones merged into one `…` stack). What a diff draws its differential
   * flamegraph from.
   */
  stacks?: [string, number][];
  /** Why `functions` were not recorded although asked for (the symbols build costs other cycles, the map is not this binary's…). */
  functionsWarning?: string;
  /**
   * `functions` were named from this linker map (the binary's `"map"` in the
   * config, as given there; added after 1.5.0): the binary itself ran, and
   * the map's functions were only read for where functions start. The map is
   * checked for the binary's `.text` and `_start`, not against its code.
   */
  map?: string;
  /** Why a map given for this binary was not used (a symbols build wins, an older ckb-debugger, another build's map; added after 1.5.0). */
  mapNote?: string;
  /**
   * `functions` were named from the binary's own `.symtab` (a map given for it
   * was not used: the binary already has a symbol table; added after 1.5.0).
   */
  ownSymbols?: boolean;
  /**
   * How many scripts this one spawned (CKB2023 `spawn`), seen by the run that
   * recorded `functions`. Their cycles are in `cycles`, but `functions` cover
   * only this script: ckb-debugger profiles the root VM alone.
   */
  spawned?: number;
  /** With `spawned`: the cycles the function profile covers (the root script's own run). */
  profiled?: number;
  /**
   * With `spawned` (added after 1.3.0, ckb-debugger 1.1.2 and later): each
   * spawned script's own profile, from a `--vm-id` replay of it. Its numbers
   * are profiled frames, not a split of `cycles`: they leave out loading the
   * binary and what the spawn costs the parent. `cycles` stays the total.
   */
  children?: ChildResult[];
  /** With `spawned`: why some or all spawned scripts have no profile of their own (an older ckb-debugger, a replay that failed). */
  childrenNote?: string;
}

/** A spawned script's own profile, in a report (added after 1.3.0). */
export interface ChildResult {
  /** Its VM id (ckb-debugger's `--vm-id`): what a child is matched by across reports. */
  vm: number;
  /** The VM that spawned it: 0 is the group's own script. */
  parent: number;
  /** A name for the binary it ran (the config's binary name), or its short data hash. */
  script: string;
  /** The data hash of the binary it ran. */
  codeHash?: string;
  /** The replay's exit code: -1 with `error` when the VM stopped it. Absent with `failed`. */
  result?: number;
  error?: string;
  /** The cycles in its profiled frames. Absent with `failed`. */
  profiled?: number;
  /**
   * Its costliest functions, heaviest self first (at most FUNCTION_LIMIT), when
   * its binary has a symbols build or kept its own `.symtab`.
   */
  functions?: FunctionResult[];
  /** Its profile, as a group's `stacks` (added in 1.9.0). */
  stacks?: [string, number][];
  functionsWarning?: string;
  /**
   * Its functions were named from the deployed binary's own `.symtab` (only
   * DWARF stripped): no symbols build was given for it.
   */
  ownSymbols?: boolean;
  /** Its functions were named from its binary's linker map (`"map"` in the config; added after 1.5.0). */
  map?: string;
  /** Why a map given for its binary was not used (added after 1.5.0). */
  mapNote?: string;
  /** Why it has no profile: the replay could not be run or read. */
  failed?: string;
}

export interface FunctionResult {
  name: string;
  /** Cycles spent in the function itself. */
  self: number;
  /** Cycles spent in it and everything it called. */
  total: number;
}

/** How many functions a report keeps per group. */
export const FUNCTION_LIMIT = 15;

/**
 * One function's self cycles on each side. A side is undefined when it is not
 * known: no functions were recorded there, or the function is not in a list
 * that was cut at FUNCTION_LIMIT. In a shorter list, absent means 0.
 */
export interface FunctionDelta {
  name: string;
  base?: number;
  head?: number;
  /** Set when both sides are known. */
  delta?: number;
}

/** A spawned script on both sides of a diff, matched by VM id. Its numbers are profiled frames. */
export interface ChildDelta {
  vm: number;
  /** The head's name for it (the base's when it is gone); `base → head` when the two sides ran different scripts. */
  script: string;
  /** Set when the base ran a different script at this VM id: its name. Nothing is compared then, no `delta`. */
  baseScript?: string;
  /** Each side's result (`ok`, `exit 9`, `not profiled`) and profiled cycles; a side is absent when it had no such VM. */
  base?: { result: string; profiled?: number };
  head?: { result: string; profiled?: number };
  /** Set when both sides have profiled cycles. */
  delta?: number;
  /** Its profiled cycles or result differ, or it is on one side only. */
  changed: boolean;
  /** Its functions whose self cycles changed, when the head recorded them. */
  functions?: FunctionDelta[];
  /** Why the head has no functions or no profile for it. */
  note?: string;
  /** Both sides' profiles, when both reports recorded `stacks` for the same script: what its differential flamegraph is drawn from. */
  flame?: { base: Folded; head: Folded };
}

/** `error`: the head could not run the scenario. `base-error`: the base could not, so nothing was compared. */
export type RowKind = "same" | "changed" | "result" | "new" | "removed" | "error" | "base-error";

export interface DiffRow {
  scenario: string;
  /** The group's selector, or "" for a row about the whole scenario. */
  group: string;
  script: string;
  base?: { result: string; cycles?: number };
  head?: { result: string; cycles?: number };
  delta?: number;
  /** Percentage change; undefined when the base cost nothing. */
  percent?: number;
  kind: RowKind;
  /** The increase is over the threshold. */
  overThreshold: boolean;
  /** Free text for an error row. */
  note?: string;
  /** Functions whose self cycles changed, largest change first (when the head recorded functions). */
  functions?: FunctionDelta[];
  /** The head's reason for not recording functions. */
  functionsWarning?: string;
  /** The head's script spawned this many others, whose cycles no function accounts for. */
  spawned?: number;
  /** With `spawned`: the cycles the head's function profile covers. */
  profiled?: number;
  /** With `spawned`: each spawned script's profile on both sides, by VM id (head reports from 1.1.2 debuggers, added after 1.3.0). */
  children?: ChildDelta[];
  /** The head's reason some spawned scripts have no profile of their own. */
  childrenNote?: string;
  /**
   * Both sides' profiles (`stacks`), when the group was compared and both
   * reports recorded them: what its differential flamegraph is drawn from.
   */
  flame?: { base: Folded; head: Folded };
  /** Why the base side of this group was not compared (its binary was not in the base checkout, its inputs changed). */
  notCompared?: string;
  /** Not compared because the scenario's inputs differ between the two reports' manifests. */
  inputsChanged?: boolean;
}

/** One side's manifest, as a comment shows it. */
export interface ManifestSummary {
  tool?: string;
  debugger?: string;
  debuggerSha256?: string;
  wasm?: string;
  commit?: string;
  binariesCommit?: string;
  toolchain?: string;
}

export interface CycleDiff {
  rows: DiffRow[];
  /**
   * Groups whose accept/reject outcome changed (ok → exit 12, exit 12 → ok,
   * exit 12 → exit 13), and new groups that do not accept: a new group is
   * compared with "did not run".
   */
  resultChanges: number;
  /** Groups whose cycles grew by more than the threshold. */
  overThreshold: number;
  /** Scenarios the base could not run: their head groups had nothing to be compared with. */
  baseErrors: number;
  /**
   * Base groups with nothing in the head to be compared with: removed, renamed
   * or moved (another scenario name or selector), or measured without their
   * binary (`notCompared`). A gated diff fails on them unless `allowRemoved`.
   */
  removed: number;
  /** Head groups with no base group. Reported, never a failure on their own. */
  newGroups: number;
  /** Either report's own errors (`base: ...`, `head: ...`): a gated diff fails on them. */
  reportErrors: string[];
  /** The head's scenario warnings, for the comment. */
  warnings: { scenario: string; text: string }[];
  /** Set when the two reports name different ckb-debugger versions. */
  debuggers?: { base: string; head: string };
  threshold?: number;
  /**
   * Groups not compared because their scenario's inputs (mock, transaction
   * file, cycles.json entry) differ between the manifests. A gated diff fails
   * on them unless `allowChangedInputs`.
   */
  inputsChanged?: number;
  /** The scenarios whose inputs changed. */
  changedScenarios?: string[];
  /**
   * Why the two reports did not run in the same environment, from their
   * manifests: another ckb-debugger (version or binary), another CKB-VM version
   * for a scenario. A gated diff fails on any.
   */
  environment?: string[];
  /** What could not be checked, or differs without failing: a report without a manifest, another toolchain. */
  notes?: string[];
  /** Each side's manifest, short, for the comment. */
  manifests?: { base?: ManifestSummary; head?: ManifestSummary };
  /**
   * Head scenarios whose groups add up to more than the node's per-transaction
   * limit while the base's did not (`newScenario`: no base scenario ran to
   * compare with). The node would reject them (exceeded max cycles) though every
   * group may accept: a gated diff fails on one the base ran under the limit, as
   * on a group that starts rejecting; `failOnResultChange` on any.
   */
  overTxLimit?: { scenario: string; limit: number; sum: number; newScenario?: boolean }[];
}

export interface DiffOptions {
  /** Percent. An increase above it is flagged, and makes `failed` true. */
  failAbove?: number;
  /** A changed outcome makes `failed` true. */
  failOnResultChange?: boolean;
  /** Removed, renamed or uncompared base groups do not fail a gated diff. */
  allowRemoved?: boolean;
  /** Scenarios whose inputs changed (manifest hashes differ) do not fail a gated diff; still not compared. */
  allowChangedInputs?: boolean;
}

/** The note on a group whose scenario's inputs differ between base and head. */
export const INPUTS_CHANGED = "inputs changed: the scenario's mock, transaction file or cycles.json entry differs from the base's";

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * A report's manifest, read defensively: a report file is the PR's, any field
 * may be missing or of another type. Undefined when there is none.
 */
function manifestOf(r: CycleReport): ReportManifest | undefined {
  const m = (r as { manifest?: unknown }).manifest as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object" || Array.isArray(m)) return undefined;
  const d = (m.debugger && typeof m.debugger === "object" ? m.debugger : {}) as Record<string, unknown>;
  const t = (m.tool && typeof m.tool === "object" ? m.tool : {}) as Record<string, unknown>;
  const g = (m.git && typeof m.git === "object" ? m.git : undefined) as Record<string, unknown> | undefined;
  const scenarios = (Array.isArray(m.scenarios) ? m.scenarios : [])
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object" && typeof (s as { name?: unknown }).name === "string")
    .map(
      (s): ScenarioManifest => ({
        name: s.name as string,
        ...(typeof s.scriptVersion === "number" && { scriptVersion: s.scriptVersion }),
        ...(str(s.inputs) && { inputs: str(s.inputs) }),
      }),
    );
  return {
    schema: 1,
    tool: { name: str(t.name) ?? "", version: str(t.version) ?? "" },
    debugger: {
      version: str(d.version) ?? "",
      ...(str(d.sha256) && { sha256: str(d.sha256) }),
      ...(str(d.wasm) && { wasm: str(d.wasm) }),
    },
    ...(g && { git: { ...(str(g.commit) && { commit: str(g.commit) }), ...(str(g.binaries) && { binaries: str(g.binaries) }) } }),
    ...(str(m.toolchain) && { toolchain: str(m.toolchain) }),
    scenarios,
  };
}

function summaryOf(m: ReportManifest): ManifestSummary {
  return {
    ...(m.tool.version && { tool: `${m.tool.name || "ckb-cycle-tools"} ${m.tool.version}` }),
    ...(m.debugger.version && { debugger: m.debugger.version }),
    ...(m.debugger.sha256 && { debuggerSha256: m.debugger.sha256 }),
    ...(m.debugger.wasm && { wasm: m.debugger.wasm }),
    ...(m.git?.commit && { commit: m.git.commit }),
    ...(m.git?.binaries && { binariesCommit: m.git.binaries }),
    ...(m.toolchain && { toolchain: m.toolchain }),
  };
}

/**
 * What the two manifests say about comparability: the scenarios whose inputs
 * changed, environment differences (a gated diff fails on them), and notes.
 * Text from the manifests goes in as is: the formatters clean it.
 */
function compareManifests(base: CycleReport, head: CycleReport) {
  const bm = manifestOf(base);
  const hm = manifestOf(head);
  const changed = new Set<string>();
  const environment: string[] = [];
  const notes: string[] = [];
  // A side with nothing measured (the Action's placeholder for a base without a
  // cycles.json, or whose build failed) has nothing to check: no note for it.
  const measured = (r: CycleReport) => r.scenarios.some((s) => !s.error);
  // Two reports without one (both before 1.3.0) diff as they always did.
  for (const [side, r, m] of [["base", base, bm], ["head", head, hm]] as const) {
    if (!m && (bm || hm) && measured(r)) {
      notes.push(`the ${side} report has no manifest (written before ckb-cycle-tools 1.3.0?): its inputs, debugger binary and CKB-VM versions were not checked`);
    }
  }
  if (bm && hm) {
    const bd = bm.debugger;
    const hd = hm.debugger;
    // "unknown": no scenario ran on that side, which is an error row of its own.
    const known = (v: string) => v && v !== "unknown";
    if (known(bd.version) && known(hd.version) && bd.version !== hd.version) environment.push(`ckb-debugger version: base ${bd.version}, head ${hd.version}`);
    if (bd.sha256 && hd.sha256 && bd.sha256 !== hd.sha256) {
      environment.push(`ckb-debugger binary: base sha256 ${bd.sha256}, head sha256 ${hd.sha256}`);
    }
    if (bd.wasm && hd.wasm && bd.wasm !== hd.wasm) environment.push(`ckb-debugger WebAssembly build: base ${bd.wasm}, head ${hd.wasm}`);
    if ((bd.wasm && hd.sha256 && !hd.wasm) || (hd.wasm && bd.sha256 && !bd.wasm)) {
      environment.push(`ckb-debugger: one side ran the native binary, the other the WebAssembly build`);
    }
    const bs = new Map(bm.scenarios.map((s) => [s.name, s]));
    for (const h of hm.scenarios) {
      const b = bs.get(h.name);
      if (!b) continue;
      if (b.inputs && h.inputs && b.inputs !== h.inputs) {
        changed.add(h.name);
        continue;
      }
      if (b.scriptVersion !== undefined && h.scriptVersion !== undefined && b.scriptVersion !== h.scriptVersion) {
        environment.push(`scenario ${h.name}: CKB-VM version ${b.scriptVersion} on the base, ${h.scriptVersion} on the head`);
      }
    }
    if ((bm.toolchain ?? "") !== (hm.toolchain ?? "") && bm.toolchain && hm.toolchain) {
      notes.push(`the toolchain differs: base ${bm.toolchain}; head ${hm.toolchain}`);
    }
  }
  const manifests =
    bm || hm ? { ...(bm && { base: summaryOf(bm) }), ...(hm && { head: summaryOf(hm) }) } : undefined;
  return { changed, environment, notes, manifests };
}

/** The message for a binary no scenario's cell deps match, in a report's `errors` and the diff. */
export const unmatchedError = (name: string) =>
  `binary "${name}" matched no cell dep in any scenario: check its outPoint / codeHash`;

/** The base side of a new group that does not accept: compared with "did not run". */
const NOT_RUN = "not run";

/**
 * `ok`, `exit 12`, or `error: <kind>` when the VM stopped the script: the
 * debugger's message without its `key=value` details (a pc, an instruction),
 * so "invalid instruction" and "max cycles exceeded" are different results.
 */
export function resultLabel(g: Pick<GroupResult, "result" | "error">): string {
  return g.error ? `error: ${errorKind(g.error)}` : g.result === 0 ? "ok" : `exit ${g.result}`;
}

function errorKind(error: string): string {
  const kind = error
    .replace(/\s*\b\w+=\S*/g, "")
    .replace(/\b0x[0-9a-fA-F]+\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return (kind || "vm").slice(0, 80);
}

export function diffReports(base: CycleReport, head: CycleReport, options: DiffOptions = {}): CycleDiff {
  const threshold = options.failAbove;
  const rows: DiffRow[] = [];
  const baseByName = new Map(base.scenarios.map((s) => [s.name, s]));
  const headNames = new Set(head.scenarios.map((s) => s.name));
  const manifests = compareManifests(base, head);

  const scenarioRows = (h: ScenarioResult | undefined, b: ScenarioResult | undefined) => {
    const name = (h ?? b)!.name;
    if (h?.error) {
      rows.push({ scenario: name, group: "", script: "", kind: "error", overThreshold: false, note: `head: ${h.error}` });
      return;
    }
    // A base that could not run the scenario has nothing to compare against, so
    // every group is new. That is the base being broken, and the gate must not
    // pass over it in silence. (Only a report before 1.1.0 records a missing
    // binary as a scenario error with binaryMissing; its groups count as new.)
    if (h && b?.error && !b.binaryMissing) {
      rows.push({ scenario: name, group: "", script: "", kind: "base-error", overThreshold: false, note: `base: ${b.error}` });
    }
    const baseGroups = new Map((b && !b.error ? b.groups : []).map((g) => [g.selector, g]));
    // Inputs that differ: the two sides did not run the same transaction, so no group is compared.
    const inputs = h && b && manifests.changed.has(name) ? INPUTS_CHANGED : undefined;
    for (const g of h?.groups ?? []) {
      rows.push(groupRow(name, baseGroups.get(g.selector), g, threshold, inputs));
      baseGroups.delete(g.selector);
    }
    for (const g of baseGroups.values()) rows.push(groupRow(name, g, undefined, threshold, inputs));
  };

  for (const h of head.scenarios) scenarioRows(h, baseByName.get(h.name));
  for (const b of base.scenarios) if (!headNames.has(b.name)) scenarioRows(undefined, b);

  // Over the node's per-transaction limit on the head, and not on the base: a rejection the groups do not show.
  const overTxLimit = head.scenarios.flatMap((h) => {
    const o = h.error ? undefined : overTxLimitOf(h);
    const b = baseByName.get(h.name);
    if (!o || (b && !b.error && overTxLimitOf(b))) return [];
    return [{ scenario: h.name, ...o, ...(!b || b.error ? { newScenario: true } : {}) }];
  });
  const groups = rows.filter((r) => r.kind !== "error" && r.kind !== "base-error");
  const unpaired = groups.filter((r) => r.inputsChanged);
  return {
    rows,
    resultChanges: rows.filter((r) => r.kind === "result").length,
    overThreshold: rows.filter((r) => r.overThreshold).length,
    baseErrors: rows.filter((r) => r.kind === "base-error").length,
    removed: groups.filter((r) => (r.kind === "removed" || r.notCompared) && !r.inputsChanged).length,
    newGroups: groups.filter((r) => r.kind !== "removed" && !r.inputsChanged && (!r.base || r.base.result === NOT_RUN)).length,
    reportErrors: [...reportErrors("base", base), ...reportErrors("head", head)],
    warnings: head.scenarios.flatMap((s) => (s.warnings ?? []).map((text) => ({ scenario: s.name, text }))),
    ...(base.debugger && head.debugger && base.debugger !== head.debugger && { debuggers: { base: base.debugger, head: head.debugger } }),
    ...(threshold !== undefined && { threshold }),
    ...(unpaired.length && { inputsChanged: unpaired.length, changedScenarios: [...new Set(unpaired.map((r) => r.scenario))] }),
    ...(manifests.environment.length && { environment: manifests.environment }),
    ...(manifests.notes.length && { notes: manifests.notes }),
    ...(manifests.manifests && { manifests: manifests.manifests }),
    ...(overTxLimit.length && { overTxLimit }),
  };
}

/**
 * A report's errors other than its scenarios' own (those are rows already),
 * and, from its scenarios, any binary offered but swapped in nowhere: a report
 * written without its `errors` still says that nothing measured that binary.
 */
function reportErrors(side: "base" | "head", r: CycleReport): string[] {
  const ofScenarios = new Set(r.scenarios.filter((s) => s.error).map((s) => `scenario "${s.name}": ${s.error}`));
  const out = new Set((Array.isArray(r.errors) ? r.errors : []).map(String).filter((e) => !ofScenarios.has(e)));
  // As the report does: only when every scenario ran (one that failed may be the one that uses it).
  if (!ofScenarios.size) {
    const swapped = new Set(r.scenarios.flatMap((s) => s.substituted ?? []));
    for (const name of new Set(r.scenarios.flatMap((s) => s.unmatched ?? []))) if (!swapped.has(name)) out.add(unmatchedError(name));
  }
  return [...out].map((e) => `${side}: ${e}`);
}

function groupRow(
  scenario: string,
  measured: GroupResult | undefined,
  h: GroupResult | undefined,
  threshold?: number,
  inputsChanged?: string,
): DiffRow {
  const side = (g: GroupResult) => ({ result: resultLabel(g), cycles: g.cycles });
  // Measured without its binary (not in the base checkout): the mock's code, not the base's build.
  // Or measured on other inputs: not the same transaction.
  const b = h && (measured?.missingBinary || inputsChanged) ? undefined : measured;
  const row: DiffRow = {
    scenario,
    group: (h ?? b)!.selector,
    script: (h ?? b)!.script,
    ...(b && { base: side(b) }),
    ...(h && { head: side(h) }),
    kind: !b ? "new" : !h ? "removed" : "same",
    overThreshold: false,
  };
  if (measured?.missingBinary) row.notCompared = `binary "${measured.missingBinary}" is not in the base checkout`;
  if (inputsChanged) {
    row.notCompared = inputsChanged;
    row.inputsChanged = true;
  }
  if (b && h) {
    row.delta = h.cycles - b.cycles;
    const changed = resultLabel(b) !== resultLabel(h);
    row.kind = changed ? "result" : row.delta !== 0 ? "changed" : "same";
    // A run the VM stopped has no cost to compare: no percentage, no growth.
    if (!b.error && !h.error) {
      if (b.cycles > 0) row.percent = (row.delta / b.cycles) * 100;
      row.overThreshold =
        threshold !== undefined && row.delta > 0 && (row.percent === undefined || row.percent > threshold);
    }
    // The VM stopped the head (past the cycle limit, a bad instruction): its 0
    // cycles are not a saving. Under --fail-above that is over any threshold.
    if (h.error && changed && threshold !== undefined) row.overThreshold = true;
  } else if (h && resultLabel(h) !== "ok") {
    // A new group that does not accept: against "did not run", its result changed.
    row.kind = "result";
    row.base = { result: NOT_RUN };
    if (h.error && threshold !== undefined) row.overThreshold = true;
  }
  if (h?.functions) row.functions = functionDeltas(b?.functions, h.functions);
  const flame = b && h && flamePair(b, h);
  if (flame) row.flame = flame;
  if (h?.functionsWarning) row.functionsWarning = h.functionsWarning;
  if (h?.spawned) {
    row.spawned = h.spawned;
    if (h.profiled !== undefined) row.profiled = h.profiled;
    const head = childrenOf(h);
    if (head) row.children = childDeltas(childrenOf(b), head);
    if (typeof h.childrenNote === "string" && h.childrenNote) row.childrenNote = h.childrenNote;
  }
  return row;
}

/** Both sides' `stacks`, read defensively, when both have a non-empty profile. */
function flamePair(b: { stacks?: unknown }, h: { stacks?: unknown }): { base: Folded; head: Folded } | undefined {
  const base = stacksOf(b.stacks);
  const head = stacksOf(h.stacks);
  return base?.size && head?.size ? { base, head } : undefined;
}

/** A group's `children`, read defensively (a report file is the PR's): entries without a VM id or a name are dropped. */
function childrenOf(g: GroupResult | undefined): ChildResult[] | undefined {
  const list = (g as { children?: unknown } | undefined)?.children;
  if (!Array.isArray(list)) return undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  return list
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object" && Number.isInteger(c.vm) && typeof c.script === "string")
    .map((c): ChildResult => ({
      vm: c.vm as number,
      parent: num(c.parent) ?? 0,
      script: c.script as string,
      ...(num(c.result) !== undefined && { result: num(c.result) }),
      ...(str(c.error) && { error: str(c.error) }),
      ...(num(c.profiled) !== undefined && { profiled: num(c.profiled) }),
      ...(Array.isArray(c.functions) && {
        functions: (c.functions as unknown[]).filter(
          (f): f is FunctionResult => !!f && typeof f === "object" && typeof (f as FunctionResult).name === "string" && num((f as FunctionResult).self) !== undefined,
        ),
      }),
      ...(Array.isArray(c.stacks) && { stacks: c.stacks as [string, number][] }),
      ...(str(c.functionsWarning) && { functionsWarning: str(c.functionsWarning) }),
      ...(c.ownSymbols === true && { ownSymbols: true }),
      ...(str(c.map) && { map: str(c.map) }),
      ...(str(c.mapNote) && { mapNote: str(c.mapNote) }),
      ...(str(c.failed) && { failed: str(c.failed) }),
    }));
}

const childLabel = (c: ChildResult) =>
  c.failed || c.result === undefined ? "not profiled" : resultLabel({ result: c.result, ...(c.error && { error: c.error }) });

/**
 * Each spawned script on both sides, by VM id, in VM order. Without base
 * children (an older report, an older debugger) every head child has no base
 * side: what it costs is shown, not a change.
 */
export function childDeltas(base: ChildResult[] | undefined, head: ChildResult[]): ChildDelta[] {
  const vms = [...new Set([...head.map((c) => c.vm), ...(base ?? []).map((c) => c.vm)])].sort((x, y) => x - y);
  // By VM id, the first of each as `find` would give: a report is the PR's, its lists as long as it likes.
  const byVm = (list: ChildResult[]) => list.reduce((m, c) => (m.has(c.vm) ? m : m.set(c.vm, c)), new Map<number, ChildResult>());
  const bs = base && byVm(base);
  const hs = byVm(head);
  return vms.map((vm): ChildDelta => {
    const b = bs?.get(vm);
    const h = hs.get(vm);
    const side = (c: ChildResult) => ({ result: childLabel(c), ...(c.profiled !== undefined && !c.failed && { profiled: c.profiled }) });
    // Another script at this VM id (the spawning script spawns in another order, or something
    // else): not one script's change. Matched by name, not by data hash, which every rebuild of
    // the same script changes (an unnamed binary's name is its short data hash anyway).
    const swapped = !!b && !!h && b.script !== h.script;
    const d: ChildDelta = {
      vm,
      script: swapped ? `${b.script} → ${h.script}` : (h ?? b)!.script,
      ...(swapped && { baseScript: b.script }),
      ...(b && { base: side(b) }),
      ...(h && { head: side(h) }),
      changed: false,
    };
    if (!swapped && d.base?.profiled !== undefined && d.head?.profiled !== undefined) d.delta = d.head.profiled - d.base.profiled;
    d.changed = base !== undefined && (!b || !h || swapped || d.base!.result !== d.head!.result || (d.delta ?? 0) !== 0);
    if (h?.functions) d.functions = functionDeltas(swapped ? undefined : b?.functions, h.functions);
    // Another script at this VM id: two profiles of different code, not drawn as one's change.
    const flame = !swapped && b && h && flamePair(b, h);
    if (flame) d.flame = flame;
    const note = h?.failed ?? h?.functionsWarning;
    if (note) d.note = note;
    return d;
  });
}

/**
 * The functions whose self cycles differ between two lists, largest change
 * first. One whose other side is not known (see FunctionDelta) is kept, ranked
 * by the side that is.
 */
export function functionDeltas(base: FunctionResult[] | undefined, head: FunctionResult[]): FunctionDelta[] {
  // A report written by an older ckb-cycle-tools with a newer ckb-debugger can
  // name `[u8; 32]` with a U+037E for the `;`: the same function either way.
  const ascii = (list: FunctionResult[]) => list.map((f) => ({ ...f, name: asciiFrame(f.name) }));
  base = base && ascii(base);
  head = ascii(head);
  // By name, the first of each as `find` would give: a report is the PR's, its lists as long as it likes.
  const byName = (list: FunctionResult[]) => list.reduce((m, f) => (m.has(f.name) ? m : m.set(f.name, f)), new Map<string, FunctionResult>());
  const bs = base && byName(base);
  const hs = byName(head);
  const side = (list: FunctionResult[] | undefined, found: Map<string, FunctionResult> | undefined, name: string) => {
    if (!list) return undefined;
    const f = found!.get(name);
    return f ? f.self : list.length < FUNCTION_LIMIT ? 0 : undefined;
  };
  const names = [...new Set([...head.map((f) => f.name), ...(base ?? []).map((f) => f.name)])];
  const size = (d: FunctionDelta) => Math.abs(d.delta ?? d.head ?? d.base ?? 0);
  return names
    .map((name): FunctionDelta => {
      const b = side(base, bs, name);
      const h = side(head, hs, name);
      return { name, ...(b !== undefined && { base: b }), ...(h !== undefined && { head: h }), ...(b !== undefined && h !== undefined && { delta: h - b }) };
    })
    .filter((d) => d.delta !== 0)
    .sort((x, y) => size(y) - size(x) || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}

/**
 * Whether the diff should fail a check, per the options it was made with. A
 * scenario the head could not run always fails. With a gate set (either
 * option), so does anything that was not checked: a scenario the base could not
 * run, an error in either report, and a base group with nothing to compare
 * against (removed, renamed, moved, or measured without its binary) unless
 * `allowRemoved`. A head group the VM stopped is a result change, and over any
 * `failAbove` threshold. With a gate set, a group that accepted on the base and
 * rejects on the head (`ok` → `exit N` or a VM error) always fails, whatever its
 * cycles: a cheaper rejection is not a saving. `failOnResultChange` fails on any
 * result change besides (reject → accept, one exit code or VM error to another,
 * a new group that does not accept). A new group has no base that accepted, so
 * this rule leaves it alone: with `failAbove` alone it fails only as before (a
 * new group the VM stopped is over the threshold). A scenario whose groups add
 * up to more than the node's per-transaction limit on the head, and not on the
 * base, counts as a group that starts rejecting (the node would reject it); a
 * new scenario over the limit, as a new group that does not accept.
 */
export function diffFailed(diff: CycleDiff, options: DiffOptions = {}): boolean {
  const gated = options.failAbove !== undefined || options.failOnResultChange === true;
  return (
    (options.failAbove !== undefined && diff.overThreshold > 0) ||
    (options.failOnResultChange === true && diff.resultChanges > 0) ||
    (gated && diff.rows.some(nowRejects)) ||
    (gated && (diff.overTxLimit ?? []).some((o) => !o.newScenario)) ||
    (options.failOnResultChange === true && (diff.overTxLimit?.length ?? 0) > 0) ||
    (gated && diff.baseErrors > 0) ||
    (gated && (diff.reportErrors?.length ?? 0) > 0) ||
    (gated && !options.allowRemoved && (diff.removed ?? 0) > 0) ||
    (gated && !options.allowChangedInputs && (diff.inputsChanged ?? 0) > 0) ||
    (gated && (diff.environment?.length ?? 0) > 0) ||
    diff.rows.some((r) => r.kind === "error")
  );
}

/** A group that accepted on the base and rejects (an exit code or a VM error) on the head. */
const nowRejects = (r: DiffRow) => r.kind === "result" && r.base?.result === "ok" && r.head !== undefined && r.head.result !== "ok";

const fmt = (n: number) => n.toLocaleString("en-US");
const signed = (n: number) => (n > 0 ? `+${fmt(n)}` : n < 0 ? `-${fmt(-n)}` : "0");
const pct = (p: number | undefined) =>
  p === undefined ? "" : p === 0 ? "0%" : `${p > 0 ? "+" : "-"}${Math.abs(p) < 0.01 ? "<0.01" : Math.abs(p).toFixed(2)}%`;
const cell = (s: { result: string; cycles?: number } | undefined) =>
  !s || s.result === NOT_RUN ? "—" : s.result === "ok" ? fmt(s.cycles ?? 0) : `${fmt(s.cycles ?? 0)} (${s.result})`;

function note(r: DiffRow, threshold?: number): string {
  const unpaired = r.notCompared ? ` (NOT COMPARED: ${r.notCompared})` : "";
  switch (r.kind) {
    case "result":
      return r.base!.result === NOT_RUN
        ? `NEW, DOES NOT ACCEPT: ${r.head!.result}${unpaired}`
        : `RESULT CHANGED: ${r.base!.result} → ${r.head!.result}${nowRejects(r) ? " (accepted on the base, rejects now)" : ""}`;
    case "new":
      return r.notCompared ? `NOT COMPARED: ${r.notCompared}` : "new";
    case "removed":
      return r.inputsChanged ? `NOT IN THE HEAD (NOT COMPARED: ${r.notCompared})` : "REMOVED: no head group to compare with";
    case "error":
      return r.note ?? "error";
    case "base-error":
      return `NOT COMPARED: ${r.note ?? "base: error"}`;
    default:
      return r.overThreshold ? `over ${threshold}%` : "";
  }
}

/**
 * One line saying what matters, for the top of a comment or terminal output.
 * Text from the reports in it (debugger versions) goes through `clean`:
 * termLine by default, the markdown escape in a comment.
 */
export function summarize(diff: CycleDiff, clean: (s: string) => string = termLine): string {
  const groups = diff.rows.filter((r) => r.kind !== "error" && r.kind !== "base-error");
  const changed = groups.filter((r) => r.kind !== "same").length;
  const errors = diff.rows.filter((r) => r.kind === "error").length;
  // A new group has no base, so no percentage: the threshold cannot apply to it.
  const unchecked =
    diff.threshold === undefined ? 0 : groups.filter((r) => !r.inputsChanged && (!r.base || r.base.result === NOT_RUN)).length;
  const s = (n: number) => (n > 1 ? "s" : "");
  const parts = [
    ...(diff.resultChanges ? [`${diff.resultChanges} result change${s(diff.resultChanges)}`] : []),
    ...(diff.overThreshold ? [`${diff.overThreshold} over the ${diff.threshold}% threshold`] : []),
    ...(diff.overTxLimit?.length
      ? [`${diff.overTxLimit.length} scenario${s(diff.overTxLimit.length)} over the node's per-transaction cycle limit (the node would reject)`]
      : []),
    ...(errors ? [`${errors} scenario${s(errors)} failed to run`] : []),
    ...(diff.baseErrors ? [`${diff.baseErrors} scenario${s(diff.baseErrors)} could not run on the base`] : []),
    `${changed} of ${groups.length} script group${groups.length === 1 ? "" : "s"} changed`,
    ...(unchecked
      ? [`${unchecked} new group${s(unchecked)} not checked against the ${diff.threshold}% threshold (no base to compare with)`]
      : diff.newGroups
        ? [`${diff.newGroups} new group${s(diff.newGroups)}`]
        : []),
    ...(diff.removed
      ? [`${diff.removed} base group${s(diff.removed)} with nothing in the head to compare with (removed, renamed, moved or not built on the base)`]
      : []),
    ...(diff.reportErrors?.length ? [`${diff.reportErrors.length} report error${s(diff.reportErrors.length)}`] : []),
    ...(diff.inputsChanged
      ? [`${diff.inputsChanged} group${s(diff.inputsChanged)} NOT COMPARED: the inputs of ${diff.changedScenarios?.length ?? 0} scenario${s(diff.changedScenarios?.length ?? 0)} changed`]
      : []),
    ...(diff.environment?.length ? [`the base and head ran in different environments (${diff.environment.length} difference${s(diff.environment.length)})`] : []),
    ...(diff.debuggers
      ? [`the reports come from different debuggers (base ${clean(diff.debuggers.base)}, head ${clean(diff.debuggers.head)}): cycles can differ for that alone`]
      : []),
  ];
  return parts.join(", ");
}

const MD_ESCAPE = /[|\\`*_<>[\]~&!]/g;
/**
 * Characters that never belong in a name: C0/C1 controls, and the bidi overrides
 * and isolates that make a name read differently from what it is (review, 27 Oct).
 */
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
/**
 * Applied after escaping. GitHub links @mentions and #refs after rendering, where a
 * backslash is gone, and turns a bare `https://\u2026` or `www.\u2026` into a link: a
 * zero-width space stops each of them.
 */
const unlink = (s: string) =>
  s
    .replace(/([@#])(?=\w)/g, "$1\u200b")
    .replace(/:\/\//g, ":\u200b//")
    .replace(/\b(www)\./gi, "$1\u200b.");

/**
 * The longest scenario name, script name or note a comment shows: one long
 * name repeated on every row would pass GitHub's size limit on its own.
 */
const TEXT_MAX = 300;
const oneLine = (s: string) => {
  const t = String(s).replace(/[\r\n]+/g, " ").replace(INVISIBLE, "");
  return t.length > TEXT_MAX ? `${t.slice(0, TEXT_MAX - 1)}\u2026` : t;
};

/**
 * Text from a config, a build or a node (scenario, script and function names,
 * warnings) for a terminal or a CI log: oneLine, and never `::` at the start of
 * a line, which GitHub Actions would run as a workflow command (`::error::`,
 * `::add-mask::`, `::stop-commands::`); a zero-width space breaks it.
 */
export const termLine = (s: string) => oneLine(s).replace(/^(\s*):(?=:)/, "$1:\u200b");

/** termLine for text that keeps its line breaks (a debugger's output in an error): each line cleaned the same way. */
export const termLines = (s: string) => String(s).split(/\r?\n|\r/).map(termLine).join("\n");

/**
 * Text from the PR's own files (scenario and script names, the title, error
 * messages) as inert markdown: one clipped line, no table breaks, no
 * formatting, no mentions, no links.
 */
const md = (s: string) => unlink(oneLine(s).replace(MD_ESCAPE, (c) => `\\${c}`));

/** Text for inside an HTML tag (a `<summary>`, which GitHub does not read as markdown). */
const html = (s: string) =>
  unlink(
    oneLine(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;"),
  );

/**
 * A code span. A selector or a commit label is plain (`input.0.lock`); anything
 * else (a hand-made report) goes in `<code>`, escaped like any text, where a
 * backtick cannot end it early.
 */
const code = (s: string) => (/^[\w.:-]+$/.test(s) ? `\`${s}\`` : `<code>${md(s)}</code>`);

/** How many changed functions a comment lists per group. */
export const FUNCTIONS_SHOWN = 10;

/** The longest function name a comment shows; Rust generics can run to kilobytes. */
const NAME_MAX = 120;
const clipName = (name: string) => (name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1)}…` : name);

/**
 * GitHub refuses a comment over 65,536 characters, and the Action would then
 * leave the previous push's comment in place (review, 27 Oct). Function blocks
 * are dropped first when the comment would not fit.
 */
const COMMENT_MAX = 60_000;

/** A folded block per group that recorded functions: which of them changed, or why none were recorded. */
function functionBlocks(rows: DiffRow[], flamegraphs?: { url?: string }): string[] {
  /** Where a row's (or spawned script's) differential flamegraph is, beside its function list. */
  const flameLine = (r: DiffRow, vm?: number): string[] => {
    if (!flamegraphs || !(vm === undefined ? r.flame : r.children?.find((c) => c.vm === vm)?.flame)) return [];
    const url = flamegraphs.url && /^https:\/\/[^\s()<>"'`\\]+$/.test(flamegraphs.url) ? flamegraphs.url : undefined;
    const where = url ? ` in [the run's flamegraphs](${url})` : "";
    return [`Differential flamegraph: <code>${html(flamegraphFile(r.scenario, r.group, vm))}</code>${where} (width: head cycles; red rose, blue fell, by call path).`, ""];
  };
  const out: string[] = [];
  for (const r of rows) {
    const where = `${html(r.scenario)} · <code>${html(r.group)}</code> (${html(r.script)})`;
    if (r.functionsWarning) {
      out.push(`<details><summary>Functions in ${where}: not recorded</summary>`, "", md(r.functionsWarning), "", "</details>", "");
      continue;
    }
    const spawn = r.spawned ? spawnNote(r) : undefined;
    if (!r.functions?.length) {
      // No function of the script itself changed: with spawned scripts, that is where the change is.
      if (spawn && r.functions && r.kind !== "same") {
        out.push(`<details><summary>Functions in ${where}: none of its own changed</summary>`, "", md(spawn), "", ...flameLine(r), "</details>", "");
      } else if (r.functions && r.kind !== "same" && flameLine(r).length) {
        // Its costliest functions kept their self cycles: the flamegraph still shows where the change is.
        out.push(`<details><summary>Functions in ${where}: none of the costliest changed</summary>`, "", ...flameLine(r), "</details>", "");
      }
      out.push(...childBlock(r, where, flameLine));
      continue;
    }
    const shown = r.functions.slice(0, FUNCTIONS_SHOWN);
    const more = r.functions.length - shown.length;
    const n = r.functions.length;
    out.push(
      `<details><summary>Functions in ${where}: ${n} function${n === 1 ? "" : "s"} changed</summary>`,
      "",
      "| Function | Base self | Head self | Δ |",
      "|---|---:|---:|---:|",
      ...shown.map((f) => `| ${md(clipName(f.name))} | ${fnCell(f.base)} | ${fnCell(f.head)} | ${f.delta === undefined ? "" : signed(f.delta)} |`),
      "",
      ...(more > 0 ? [`and ${more} more.`, ""] : []),
      ...(spawn ? [md(spawn), ""] : []),
      ...flameLine(r),
      `<sub>Self cycles, from ckb-debugger's profiler with the symbols build; — means not among the ${FUNCTION_LIMIT} costliest (or not recorded).</sub>`,
      "",
      "</details>",
      "",
    );
    out.push(...childBlock(r, where, flameLine));
  }
  return out;
}

/** A folded block per spawning group with child profiles: which spawned script changed, and its functions. */
function childBlock(r: DiffRow, where: string, flameLine: (r: DiffRow, vm?: number) => string[] = () => []): string[] {
  if (r.kind === "same" || (!r.children?.length && !r.childrenNote)) return [];
  const kids = r.children ?? [];
  const compared = kids.some((c) => c.base);
  const changed = kids.filter((c) => c.changed);
  const summary = !kids.length
    ? "not profiled"
    : !compared
      ? `${kids.length} profiled`
      : changed.length
        ? changed
            .slice(0, 3)
            .map((c) => `vm ${c.vm} ${html(c.script)} ${c.delta !== undefined && c.base && c.head ? signed(c.delta) : !c.base ? "new" : !c.head ? "gone" : html(c.head.result)}`)
            .join(", ") + (changed.length > 3 ? `, and ${changed.length - 3} more` : "")
        : "none changed";
  const out = [`<details><summary>Spawned scripts in ${where}: ${summary}</summary>`, ""];
  if (kids.length) {
    out.push("| VM | Script | Base profiled | Head profiled | Δ |", "|---|---|---:|---:|---:|");
    for (const c of kids) {
      out.push(`| ${c.vm} | ${md(clipName(c.script))} | ${md(childSide(c.base))} | ${md(childSide(c.head))} | ${c.delta === undefined ? "" : signed(c.delta)} |`);
    }
    out.push("");
  }
  for (const c of kids) {
    const fns = (c.functions ?? []).slice(0, FUNCTIONS_SHOWN);
    if (fns.length && (c.changed || !compared)) {
      out.push(
        `Functions of vm ${c.vm} (${md(clipName(c.script))}):`,
        "",
        "| Function | Base self | Head self | Δ |",
        "|---|---:|---:|---:|",
        ...fns.map((f) => `| ${md(clipName(f.name))} | ${fnCell(f.base)} | ${fnCell(f.head)} | ${f.delta === undefined ? "" : signed(f.delta)} |`),
        "",
        ...flameLine(r, c.vm),
      );
    }
    if (c.note) out.push(`vm ${c.vm}: ${md(c.note)}`, "");
  }
  if (r.childrenNote) out.push(md(r.childrenNote), "");
  out.push(`<sub>${md(CHILDREN_FOOTNOTE)}</sub>`, "", "</details>", "");
  return out;
}

const fnCell = (n: number | undefined) => (n === undefined ? "—" : fmt(n));

/** What a function list leaves out when the script spawned others: their cycles. */
export function spawnNote(r: { spawned?: number; profiled?: number; head?: { cycles?: number }; children?: unknown[] }): string {
  const n = r.spawned ?? 0;
  const covers =
    r.profiled !== undefined && r.head?.cycles !== undefined ? ` (the profile covers ${fmt(r.profiled)} of its ${fmt(r.head.cycles)} cycles)` : "";
  const own = r.children?.length ? ` ${n === 1 ? "Its" : "Their"} own profile${n === 1 ? " is" : "s are"} listed separately.` : "";
  return (
    `This script spawned ${n} other script${n === 1 ? "" : "s"}: ${n === 1 ? "its" : "their"} cycles are in the group's total, ` +
    `but not in these functions, which are the spawning script's own${covers}.${own}`
  );
}

/** What a spawned script's numbers are, under every list of them. */
export const CHILDREN_FOOTNOTE =
  "Profiled frames of each spawned script, from a ckb-debugger --vm-id replay of it: they leave out loading its binary and what the spawn costs the parent, so they do not add up to the group's cycles, which stay the total.";

const childSide = (s: { result: string; profiled?: number } | undefined) =>
  !s ? "—" : s.profiled === undefined ? s.result : s.result === "ok" ? fmt(s.profiled) : `${fmt(s.profiled)} (${s.result})`;

/** `vm 1 (spawn-child): profiled 19,093 → 635,605 (+616,512)`, plain text: the caller cleans it. */
function childLine(c: ChildDelta): string {
  const what = !c.base ? `new, profiled ${childSide(c.head)}` : !c.head ? `gone (was ${childSide(c.base)})` : `profiled ${childSide(c.base)} → ${childSide(c.head)}${c.delta ? ` (${signed(c.delta)})` : ""}`;
  return `vm ${c.vm} (${c.script}): ${what}`;
}

/** A spawned script's profile on the head alone (no base children to compare with). */
const childHeadLine = (c: ChildDelta) => `vm ${c.vm} (${c.script}): profiled ${childSide(c.head)}`;

/**
 * The file name of a differential flamegraph: `<scenario>__<selector>.svg`,
 * `.vm<N>.svg` for a spawned script. A scenario name or selector with other
 * characters than letters, digits, `.`, `_` and `-` has them replaced and a
 * short hash of the name added, so two names never share a file and none
 * leaves the directory.
 */
export function flamegraphFile(scenario: string, group: string, vm?: number): string {
  const safe = (s: string) => {
    const clean = s.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 60);
    if (clean === s && s) return s;
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    return `${clean}-${h.toString(16).padStart(8, "0")}`;
  };
  return `${safe(scenario)}__${safe(group)}${vm === undefined ? "" : `.vm${vm}`}.svg`;
}

/** A differential flamegraph a diff can write: its file name and the SVG. */
export interface DiffFlamegraph {
  file: string;
  scenario: string;
  group: string;
  /** Set for a spawned script's own profile. */
  vm?: number;
  /** The group's script name (the spawned script's, with `vm`). */
  script: string;
  /** Head minus base cycles: the group's (its row's `delta`), or the spawned script's profiled cycles. */
  delta?: number;
  /** The group's Δ% (its row's `percent`); not set for a spawned script. */
  percent?: number;
  svg: string;
}

/**
 * One differential flamegraph (renderDiffFlameSvg) per group compared with a
 * profile on both sides (`flame` on its row), and one per spawned script of
 * such a group that both sides profiled as the same script. Groups and
 * scripts are matched as the table and the per-function lists match them: by
 * scenario and selector, spawned scripts by VM id, functions by name.
 */
export function diffFlamegraphs(diff: CycleDiff, options: { baseLabel?: string; headLabel?: string } = {}): DiffFlamegraph[] {
  const vs = options.baseLabel && options.headLabel ? ` · ${options.baseLabel} → ${options.headLabel}` : "";
  const out: DiffFlamegraph[] = [];
  for (const r of diff.rows) {
    if (r.flame) {
      // The header has the group's measured cycles, the table's numbers; the frames cover what was profiled.
      const measured = r.base?.cycles !== undefined && r.head?.cycles !== undefined ? { base: r.base.cycles, head: r.head.cycles } : undefined;
      const svg = renderDiffFlameSvg(diffFlameTree(r.flame.base, r.flame.head, r.group), {
        title: `${oneLine(r.scenario)} · ${oneLine(r.group)} (${oneLine(r.script)})${vs}`,
        ...(measured && { measured }),
      });
      out.push({
        file: flamegraphFile(r.scenario, r.group),
        scenario: r.scenario,
        group: r.group,
        script: r.script,
        ...(r.delta !== undefined && { delta: r.delta }),
        ...(r.percent !== undefined && { percent: r.percent }),
        svg,
      });
    }
    for (const c of r.children ?? []) {
      if (!c.flame) continue;
      const svg = renderDiffFlameSvg(diffFlameTree(c.flame.base, c.flame.head, `vm ${c.vm}`), {
        title: `${oneLine(r.scenario)} · ${oneLine(r.group)} · vm ${c.vm} (${oneLine(c.script)})${vs}`,
        // The spawned-scripts table's numbers: each side's profiled cycles.
        ...(c.base?.profiled !== undefined && c.head?.profiled !== undefined && { measured: { base: c.base.profiled, head: c.head.profiled } }),
      });
      out.push({
        file: flamegraphFile(r.scenario, r.group, c.vm),
        scenario: r.scenario,
        group: r.group,
        vm: c.vm,
        script: c.script,
        ...(c.delta !== undefined && { delta: c.delta }),
        svg,
      });
    }
  }
  return out;
}

/** The most flamegraphs an embedded section names (the one shown inline included). */
export const EMBED_MAX = 40;

/**
 * The differential flamegraphs a PR comment can show, most changed first: the
 * groups' own by |Δ| (spawned scripts' after them, by |Δ| too), the order of
 * the diff's rows breaking ties. At most `max` (EMBED_MAX).
 */
export function rankFlamegraphs(graphs: DiffFlamegraph[], max = EMBED_MAX): DiffFlamegraph[] {
  const size = (g: DiffFlamegraph) => Math.abs(g.delta ?? 0);
  return graphs
    .map((g, i) => ({ g, i }))
    .sort((a, b) => Number(a.g.vm !== undefined) - Number(b.g.vm !== undefined) || size(b.g) - size(a.g) || a.i - b.i)
    .slice(0, Math.max(0, max))
    .map(({ g }) => g);
}

/**
 * A markdown section for a PR comment: the flamegraph of the group whose
 * cycles changed most (the first of rankFlamegraphs, when its |Δ| is not 0)
 * as an inline image, `<base>/<file>`, and links to the others. `base` is an
 * https URL where the files are served as images (the Action's
 * flamegraph-branch: raw.githubusercontent.com). Names are escaped as in the
 * rest of the comment. Empty for no graphs or a URL that is not https.
 */
export function flamegraphEmbed(graphs: DiffFlamegraph[], base: string): string {
  const ranked = rankFlamegraphs(graphs);
  if (!ranked.length || !/^https:\/\/[^\s()<>"'`\\]+$/.test(base)) return "";
  const url = (g: DiffFlamegraph) => `${base.replace(/\/+$/, "")}/${encodeURIComponent(g.file)}`;
  const name = (g: DiffFlamegraph) => `${md(g.scenario)} · ${code(g.group)}${g.vm === undefined ? "" : ` · vm ${g.vm}`} (${md(g.script)})`;
  const change = (g: DiffFlamegraph) => (g.delta === undefined ? "" : `, Δ ${signed(g.delta)}${g.percent === undefined ? "" : ` (${pct(g.percent)})`}`);
  const top = ranked[0].delta ? ranked[0] : undefined;
  const rest = ranked.filter((g) => g !== top);
  const out = top
    ? [
        `**Where the cycles changed**: ${name(top)}${change(top)}`,
        "",
        `![Differential flamegraph of the group whose cycles changed most](${url(top)})`,
        "",
        "<sub>Differential flamegraph, base against head: width is head cycles; red rose, blue fell (deeper with the relative change), grey unchanged, matched by call path; pink only in the head, yellow only in the base.</sub>",
        "",
      ]
    : ["**Differential flamegraphs** (no group's cycles changed):", ""];
  if (rest.length) {
    out.push(
      `<details><summary>${top ? "The other " : ""}${rest.length} differential flamegraph${rest.length === 1 ? "" : "s"}</summary>`,
      "",
      ...rest.map((g) => `- [${name(g)}](${url(g)})${change(g)}`),
      ...(graphs.length > ranked.length ? [`- and ${graphs.length - ranked.length} more, in the workflow run's artifact`] : []),
      "",
      "</details>",
      "",
    );
  }
  return out.join("\n");
}

/** The hidden marker that identifies the sticky comment, so it is updated instead of duplicated. */
export const COMMENT_MARKER = "<!-- ckb-cycles-report -->";

export interface MarkdownOptions {
  title?: string;
  /** e.g. a short commit hash, shown in the header line. */
  baseLabel?: string;
  headLabel?: string;
  /**
   * The differential flamegraphs were written (diffFlamegraphs): each group's
   * function list names its file. `url` (https only) is where they can be
   * fetched, e.g. the workflow run whose artifact holds them.
   */
  flamegraphs?: { url?: string };
}

/**
 * A markdown comment: what changed in a table, unchanged groups folded away.
 * Result changes come first, since an accept turning into a reject (or the
 * reverse) matters more than any cycle count.
 */
export function formatMarkdown(diff: CycleDiff, options: MarkdownOptions = {}): string {
  const order: Record<RowKind, number> = { error: 0, "base-error": 0.5, result: 1, changed: 2, new: 3, removed: 4, same: 5 };
  const rank = (r: DiffRow) => order[r.kind] - (r.overThreshold ? 0.5 : 0);
  const rows = [...diff.rows].sort((a, b) => rank(a) - rank(b));
  const shown = rows.filter((r) => r.kind !== "same");
  const same = rows.filter((r) => r.kind === "same");

  const head = "| Scenario | Group | Script | Base | Head | Δ | Δ% | |\n|---|---|---|---:|---:|---:|---:|---|";
  const line = (r: DiffRow) => {
    const flag = note(r, diff.threshold);
    const strong =
      r.kind === "result" || r.kind === "error" || r.kind === "base-error" || r.kind === "removed" || r.overThreshold || !!r.notCompared;
    return (
      `| ${md(r.scenario)} | ${r.group ? code(r.group) : ""} | ${md(r.script)} | ${md(cell(r.base))} | ${md(cell(r.head))}` +
      ` | ${r.delta === undefined ? "" : signed(r.delta)} | ${pct(r.percent)} | ${flag ? (strong ? `**${md(flag)}**` : md(flag)) : ""} |`
    );
  };

  const vs = options.baseLabel && options.headLabel ? ` (${code(options.baseLabel)} → ${code(options.headLabel)})` : "";
  const top = [COMMENT_MARKER, `### ${md(options.title ?? "Cycle report")}`, "", `${summarize(diff, md)}${vs}.`, ""];
  // A report's own errors fail a gated check: they go right under the summary.
  const errors = diff.reportErrors?.length
    ? [`**Report errors** (nothing measured what they name):`, "", ...diff.reportErrors.slice(0, 20).map((e) => `- ${md(e)}`), ...(diff.reportErrors.length > 20 ? [`- and ${diff.reportErrors.length - 20} more`] : []), ""]
    : [];
  top.push(...errors);
  if (diff.overTxLimit?.length) top.push(...overTxLimitBlock(diff.overTxLimit, md, "**"), "");
  // Not the same environment: a gated check fails on it. Then what could not be checked.
  if (diff.environment?.length) {
    top.push(
      `**The base and head ran in different environments**: cycles can differ for that alone (a diff with fail-above or fail-on-result-change fails on it):`,
      "",
      ...diff.environment.slice(0, 20).map((e) => `- ${md(e)}`),
      ...(diff.environment.length > 20 ? [`- and ${diff.environment.length - 20} more`] : []),
      "",
    );
  }
  if (diff.notes?.length) top.push(...diff.notes.slice(0, 10).map((n) => `**Note:** ${md(n)}`), "");
  const footer = [
    ...manifestLines(diff).map((l) => `<sub>${md(l)}</sub>`),
    "<sub>Generated by ckb-cycles (ckb-cycle-tools): each scenario replayed in ckb-debugger, one run per script group.</sub>",
  ];
  let table = shown.length ? [head, ...shown.map(line), ""] : ["No script group changed its cycles or its result.", ""];
  let blocks = functionBlocks(shown, options.flamegraphs);
  let warnings = diff.warnings?.length ? warningBlock(diff.warnings) : [];
  let unchanged = same.length
    ? [
        `<details><summary>${same.length} unchanged group${same.length === 1 ? "" : "s"}</summary>`,
        "",
        "| Scenario | Group | Script | Cycles | Result |",
        "|---|---|---|---:|---|",
        ...same.map((r) => `| ${md(r.scenario)} | ${code(r.group)} | ${md(r.script)} | ${fmt(r.head!.cycles ?? 0)} | ${md(r.head!.result)} |`),
        "",
        "</details>",
        "",
      ]
    : [];
  // Over GitHub's limit the comment is refused, and the previous push's comment
  // would stay up with old numbers. Least useful first: the function details,
  // the unchanged groups, then the last (least important) changed rows.
  const size = () => [...top, ...table, ...blocks, ...warnings, ...unchanged, ...footer].join("\n").length;
  const s = (n: number) => (n === 1 ? "" : "s");
  if (size() >= COMMENT_MAX && warnings.length) {
    warnings = [`<sub>${diff.warnings.length} scenario warning${s(diff.warnings.length)} left out: the comment would pass GitHub's size limit.</sub>`, ""];
  }
  if (size() >= COMMENT_MAX && blocks.length) {
    blocks = ["<sub>Function details left out: the comment would pass GitHub's size limit.</sub>", ""];
  }
  if (size() >= COMMENT_MAX && same.length) {
    unchanged = [`<sub>${same.length} unchanged group${s(same.length)} left out: the comment would pass GitHub's size limit.</sub>`, ""];
  }
  if (size() >= COMMENT_MAX && shown.length) {
    const rows = table.slice(2, -1);
    const room = COMMENT_MAX - size() + rows.join("\n").length - 200;
    let kept = 0;
    for (let used = 0; kept < rows.length && used + rows[kept].length + 1 < room; kept++) used += rows[kept].length + 1;
    const cut = rows.length - kept;
    table = [...table.slice(0, 2), ...rows.slice(0, kept), "", `<sub>${cut} more changed row${s(cut)} left out: the comment would pass GitHub's size limit.</sub>`, ""];
  }
  return [...top, ...table, ...blocks, ...warnings, ...unchanged, ...footer].join("\n");
}

const shortHash = (h: string) => (/^[0-9a-f]{12,}$/i.test(h) ? h.slice(0, 12) : h);

/**
 * One line per side that has a manifest: tool, debugger (and its binary's
 * hash), commit, toolchain. Plain text: the caller cleans it (md or termLine).
 */
export function manifestLines(diff: CycleDiff): string[] {
  const out: string[] = [];
  for (const side of ["base", "head"] as const) {
    const m = diff.manifests?.[side];
    if (!m) continue;
    const parts = [
      ...(m.debugger ? [`${m.debugger}${m.debuggerSha256 ? ` (sha256 ${shortHash(m.debuggerSha256)})` : m.wasm ? ` (wasm ${shortHash(m.wasm)})` : ""}`] : []),
      ...(m.commit ? [`commit ${shortHash(m.commit)}`] : []),
      ...(m.binariesCommit && m.binariesCommit !== m.commit ? [`binaries from ${shortHash(m.binariesCommit)}`] : []),
      ...(m.toolchain ? [`toolchain: ${m.toolchain}`] : []),
      ...(m.tool ? [m.tool] : []),
    ];
    if (parts.length) out.push(`${side}: ${parts.join(" · ")}`);
  }
  return out;
}

/**
 * The head scenarios newly over the node's per-transaction limit, one line each.
 * `clean` cleans the scenario name (md or termLine); `strong` wraps the heading.
 */
function overTxLimitBlock(over: NonNullable<CycleDiff["overTxLimit"]>, clean: (s: string) => string, strong: string): string[] {
  const shown = over.slice(0, 20).map(
    (o) =>
      `- ${clean(o.scenario)}: ${fmt(o.sum)} cycles over the node's per-transaction limit of ${fmt(o.limit)}: ` +
      `the node would reject this transaction (exceeded max cycles)${o.newScenario ? " (new scenario)" : " (under it on the base)"}`,
  );
  return [
    `${strong}Over the node's per-transaction limit${strong}: ckb-debugger gives each group the whole limit, the node gives it to the whole transaction:`,
    ...(strong ? [""] : []),
    ...shown,
    ...(over.length > shown.length ? [`- and ${over.length - shown.length} more`] : []),
  ];
}

/** How many scenario warnings a comment lists. */
const WARNINGS_SHOWN = 50;

/** The head's scenario warnings, folded: why a number may not be the build's (a binary no cell dep matched). */
function warningBlock(warnings: { scenario: string; text: string }[]): string[] {
  const n = warnings.length;
  const shown = warnings.slice(0, WARNINGS_SHOWN);
  return [
    `<details><summary>${n} scenario warning${n === 1 ? "" : "s"}</summary>`,
    "",
    ...shown.map((w) => `- ${md(w.scenario)}: ${md(w.text)}`),
    ...(n > shown.length ? [`- and ${n - shown.length} more`] : []),
    "",
    "</details>",
    "",
  ];
}

/** The same table for a terminal. */
export function formatText(diff: CycleDiff): string {
  const header = ["SCENARIO", "GROUP", "SCRIPT", "BASE", "HEAD", "Δ", "Δ%", ""];
  const rows = diff.rows.map((r) =>
    [
      r.scenario,
      r.group,
      r.script,
      cell(r.base),
      cell(r.head),
      r.delta === undefined ? "" : signed(r.delta),
      pct(r.percent),
      note(r, diff.threshold),
    ].map(termLine),
  );
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const right = new Set([3, 4, 5, 6]);
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (right.has(i) ? c.padStart(widths[i]) : c.padEnd(widths[i])))
      .join("  ")
      .trimEnd();
  // Under the table, one line per group that recorded functions: the largest changes.
  const functions: string[] = [];
  for (const r of diff.rows.filter((r) => r.kind !== "same")) {
    const where = `${termLine(r.scenario)} ${termLine(r.group)}`;
    if (r.functionsWarning) functions.push(`functions in ${where} not recorded: ${termLine(r.functionsWarning)}`);
    else if (r.functions?.length) {
      const top = r.functions
        .slice(0, 5)
        .map((f) => `${termLine(f.name)} ${f.delta !== undefined ? signed(f.delta) : `${fnText(f.base)} → ${fnText(f.head)}`}`);
      const more = r.functions.length - top.length;
      functions.push(`functions in ${where}: ${top.join(", ")}${more > 0 ? `, and ${more} more` : ""}`);
      if (r.spawned) functions.push(`  ${spawnNote(r)}`);
    } else if (r.functions && r.spawned) functions.push(`functions in ${where}: none of its own changed. ${spawnNote(r)}`);
    if (r.children?.length) {
      const compared = r.children.some((c) => c.base);
      const kids = compared ? r.children.filter((c) => c.changed) : r.children;
      if (!kids.length) functions.push(`  spawned scripts: none changed (profiled frames)`);
      for (const c of kids) {
        const fns = (c.functions ?? [])
          .filter((f) => f.delta !== undefined)
          .slice(0, 3)
          .map((f) => `${termLine(f.name)} ${signed(f.delta!)}`);
        functions.push(`  spawned ${termLine(compared ? childLine(c) : childHeadLine(c))}${fns.length ? `; ${fns.join(", ")}` : ""}`);
        if (c.note) functions.push(`    ${termLine(c.note)}`);
      }
    }
    if (r.childrenNote) functions.push(`  spawned scripts: ${termLine(r.childrenNote)}`);
  }
  const errors = [
    ...(diff.overTxLimit?.length ? overTxLimitBlock(diff.overTxLimit, termLine, "") : []),
    ...(diff.reportErrors ?? []).map((e) => `error: ${termLine(e)}`),
  ];
  const environment = (diff.environment ?? []).map((e) => `environment differs: ${termLine(e)}`);
  const notes = (diff.notes ?? []).map((n) => `note: ${termLine(n)}`);
  const warnings = (diff.warnings ?? []).map((w) => `${termLine(w.scenario)}: warning: ${termLine(w.text)}`);
  const manifest = manifestLines(diff).map((l) => termLine(`manifest ${l}`));
  return [
    summarize(diff),
    ...(errors.length ? ["", ...errors] : []),
    ...(environment.length || notes.length ? ["", ...environment, ...notes] : []),
    "",
    line(header),
    ...rows.map(line),
    ...(functions.length ? ["", ...functions] : []),
    ...(warnings.length ? ["", ...warnings] : []),
    ...(manifest.length ? ["", ...manifest] : []),
  ].join("\n");
}

const fnText = (n: number | undefined) => (n === undefined ? "?" : fmt(n));
