/**
 * Which node(s) a `ckb-cycles` command asks. Internal to the CLI: not in the
 * package's `exports`.
 *
 * Without --rpc, the public nodes of the network (PUBLIC_RPC_NODES), in order:
 * a request one does not answer goes to the next (fallbackRpc). An error a
 * node returns (JSON-RPC `error`, e.g. a rejected transaction) is an answer and
 * is not sent to the next one. --rpc is one node of your choice, with no
 * fallback: an explicit choice wins.
 */
import { fallbackRpc, httpRpc, type HttpRpcOptions, type Rpc } from "./mock.js";
import { PUBLIC_RPC_NODES } from "./replay.js";

export interface NodeFlags {
  rpc?: string;
  mainnet?: boolean;
}

type PublicNodes = { readonly testnet: readonly string[]; readonly mainnet: readonly string[] };

/** The replay options for the node(s) to ask: `{ rpcUrl }` with --rpc, `{ rpcUrls }` (the public list) without. */
export function cliNodes(flags: NodeFlags, publicNodes: PublicNodes = PUBLIC_RPC_NODES): { rpcUrl: string } | { rpcUrls: readonly string[] } {
  return flags.rpc ? { rpcUrl: flags.rpc } : { rpcUrls: publicNodes[flags.mainnet ? "mainnet" : "testnet"] };
}

/** An Rpc over the same node(s), for the commands that call the node directly (`mock`). */
export function cliRpc(flags: NodeFlags, http: HttpRpcOptions = {}, publicNodes: PublicNodes = PUBLIC_RPC_NODES): Rpc {
  const nodes = cliNodes(flags, publicNodes);
  return "rpcUrl" in nodes ? httpRpc(nodes.rpcUrl, http) : fallbackRpc(nodes.rpcUrls, http);
}

/** The node part of the source line: every node that answered, or the one asked. */
export function nodesText(source: { rpcUrl: string; nodes?: readonly string[] }): string {
  return source.nodes?.length ? source.nodes.join(", ") : source.rpcUrl;
}

/**
 * Seconds per node when another public node can take over: the web page's
 * 15 s. A slow first node then costs 15 s once, not 30. An explicit --timeout,
 * or --rpc (one node, nothing to fall back to), keeps the given or default wait.
 */
export const FALLBACK_TIMEOUT_MS = 15_000;

/** The per-node wait: `explicit` (from --timeout) if given; 15 s over the public nodes; else the default. */
export function cliTimeout(flags: NodeFlags, explicit: { timeoutMs?: number }): { timeoutMs?: number } {
  if (explicit.timeoutMs !== undefined || flags.rpc) return explicit;
  return { timeoutMs: FALLBACK_TIMEOUT_MS };
}

/** The VM a `data`, `data1` or `data2` script runs on: its hash type names it, whatever the epoch. */
const DATA_VM: Record<string, number> = { data: 0, data1: 1, data2: 2 };

/**
 * The CKB-VM part of the source line, from the groups that ran: each version
 * with the hash types that ran on it, `CKB-VM v2 (hash_type data2)` or
 * `CKB-VM v1 (hash_type type), v2 (hash_type data2)`. A `type` script runs on the version of its
 * block's epoch (`scriptVersion`); `data*` scripts name theirs. Type ID (the
 * node's built-in check, no VM) is left out; with nothing else run, it is the
 * version a `type` script would have had.
 */
export function vmText(groups: readonly { hashType: string; codeHash: string }[], scriptVersion: number, typeIdCodeHash: string): string {
  const byVersion = new Map<number, Set<string>>();
  for (const g of groups) {
    if (g.hashType === "type" && g.codeHash.toLowerCase() === typeIdCodeHash) continue;
    const v = g.hashType === "type" ? scriptVersion : DATA_VM[g.hashType];
    if (v === undefined) continue;
    byVersion.set(v, (byVersion.get(v) ?? new Set()).add(g.hashType));
  }
  if (!byVersion.size) return `CKB-VM v${scriptVersion} (hash_type type)`;
  const order = ["type", "data", "data1", "data2"];
  const parts = [...byVersion.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([v, types]) => `v${v} (hash_type ${order.filter((t) => types.has(t)).join(", ")})`);
  return `CKB-VM ${parts.join(", ")}`;
}
