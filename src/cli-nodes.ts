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
