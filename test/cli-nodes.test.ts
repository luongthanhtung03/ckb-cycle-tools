/**
 * Which node(s) the CLI asks: without --rpc, the public nodes of the network in
 * order (a request one does not answer goes to the next); with --rpc, that node
 * only. Against local JSON-RPC servers standing in for the public list (no network).
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { cliNodes, cliRpc, cliTimeout, FALLBACK_TIMEOUT_MS, nodesText, vmText } from "../src/cli-nodes.js";
import { planReplay, PUBLIC_RPC_NODES, TYPE_ID_CODE_HASH } from "../src/replay.js";

const H = (c: string) => "0x" + c.repeat(64);

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

/** A node that answers with `handle(method, params)`: `null` never answers, `{ error }` is a JSON-RPC error. Logs each method. */
async function node(handle: (method: string, params: unknown[]) => unknown) {
  const seen: string[] = [];
  const s = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      seen.push(method);
      const answer = handle(method, params);
      if (answer === null) return;
      res.setHeader("content-type", "application/json");
      const error = (answer as { error?: unknown })?.error;
      res.end(JSON.stringify(error ? { id, jsonrpc: "2.0", error } : { id, jsonrpc: "2.0", result: answer }));
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/`, seen };
}

// A one-input transaction on testnet's schedule, as rpc.test.ts's planReplay tests.
const lock = { code_hash: H("1"), hash_type: "data1", args: "0x" };
const tx = { version: "0x0", cell_deps: [], header_deps: [], inputs: [{ since: "0x0", previous_output: { tx_hash: H("c"), index: "0x0" } }], outputs: [], outputs_data: [], witnesses: [] };
const testnetNode = (method: string, params: unknown[]) => {
  if (method === "get_consensus") {
    return { id: "ckb_testnet", hardfork_features: [{ rfc: "0028", epoch_number: "0x0" }, { rfc: "0032", epoch_number: "0x0" }, { rfc: "0049", epoch_number: "0x0" }] };
  }
  if (method === "get_header") return { epoch: "0x10" };
  if (params[0] === H("c")) {
    return { transaction: { outputs: [{ capacity: "0x0", lock, type: null }], outputs_data: ["0x"] }, cycles: null, tx_status: { status: "committed", block_hash: H("e") } };
  }
  return { transaction: tx, cycles: "0x2a", tx_status: { status: "committed", block_hash: H("b") } };
};
const notFound = () => ({ transaction: null, cycles: null, tx_status: { status: "unknown" } });

describe("CLI node choice", () => {
  it("without --rpc, asks the public nodes of the network in order: testnet, or mainnet with --mainnet", () => {
    expect(cliNodes({})).toEqual({ rpcUrls: PUBLIC_RPC_NODES.testnet });
    expect(cliNodes({})).toEqual({ rpcUrls: ["https://testnet.ckb.dev/", "https://testnet.ckbapp.dev/"] });
    expect(cliNodes({ mainnet: true })).toEqual({ rpcUrls: ["https://mainnet.ckb.dev/", "https://mainnet.ckbapp.dev/"] });
  });

  it("with --rpc, asks that node only, with no fallback list (also with --mainnet)", () => {
    expect(cliNodes({ rpc: "https://my.node/" })).toEqual({ rpcUrl: "https://my.node/" });
    expect(cliNodes({ rpc: "https://my.node/", mainnet: true })).toEqual({ rpcUrl: "https://my.node/" });
  });

  it("moves a request the first public node does not answer to the second", async () => {
    const down = await node(() => null);
    const up = await node(() => "0x7");
    const rpc = cliRpc({}, { timeoutMs: 200 }, { testnet: [down.url, up.url], mainnet: [] });
    expect(await rpc("get_tip_block_number", [])).toBe("0x7");
    expect(down.seen).toEqual(["get_tip_block_number"]);
  });

  it("plans the replay over the public list, and names the node that answered", async () => {
    const down = await node(() => null);
    const up = await node(testnetNode);
    const plan = await planReplay(H("a"), { ...cliNodes({}, { testnet: [down.url, up.url], mainnet: [] }), timeoutMs: 200 });
    expect(plan).toMatchObject({ network: "testnet", nodeCycles: 42n, rpcUrl: up.url, nodes: [up.url] });
    expect(nodesText(plan)).toBe(up.url);
  });

  it("with --rpc, does not fall back when that node does not answer", async () => {
    const down = await node(() => null);
    const up = await node(() => "0x7");
    const rpc = cliRpc({ rpc: down.url }, { timeoutMs: 200 }, { testnet: [up.url], mainnet: [up.url] });
    await expect(rpc("get_tip_block_number", [])).rejects.toThrow(`no answer from ${down.url}`);
    expect(up.seen).toEqual([]);
  });

  it("does not send an error the node returned to the next public node", async () => {
    const refuses = await node(() => ({ error: { code: -3, message: "invalid params" } }));
    const other = await node(() => "0x7");
    const rpc = cliRpc({}, { timeoutMs: 200 }, { testnet: [refuses.url, other.url], mainnet: [] });
    await expect(rpc("get_transaction", [])).rejects.toThrow("get_transaction: invalid params");
    expect(other.seen).toEqual([]);
  });

  it("takes a node's 'transaction not found' as its answer, as fallbackRpc does", async () => {
    const first = await node((method, params) => (method === "get_transaction" ? notFound() : testnetNode(method, params)));
    const second = await node(testnetNode);
    await expect(planReplay(H("a"), { ...cliNodes({}, { testnet: [first.url, second.url], mainnet: [] }), timeoutMs: 200 })).rejects.toThrow(/not found/);
    expect(second.seen).toEqual([]);
  });

  it("names every node that answered on the source line, or the one asked", () => {
    expect(nodesText({ rpcUrl: "https://a/", nodes: ["https://a/", "https://b/"] })).toBe("https://a/, https://b/");
    expect(nodesText({ rpcUrl: "https://a/" })).toBe("https://a/");
  });

  it("is what the transaction form, flame and mock use; report keeps its one node", () => {
    const cli = readFileSync("src/cli.ts", "utf8");
    expect(cli.match(/\.\.\.cliNodes\(values\)/g)).toHaveLength(2); // transaction form, flame
    expect(cli).toMatch(/const rpc = cliRpc\(values, /); // mock
    expect(cli).not.toMatch(/PUBLIC_RPC\b/);
    const report = /async function reportCommand[\s\S]*?\n\}/.exec(cli)![0];
    expect(report).toMatch(/values\.rpc && \{ rpcUrl: values\.rpc \}/);
  });
});

describe("cliTimeout", () => {
  it("is 15 s per node over the public nodes when --timeout is not given", () => {
    expect(cliTimeout({}, {})).toEqual({ timeoutMs: FALLBACK_TIMEOUT_MS });
    expect(cliTimeout({ mainnet: true }, {})).toEqual({ timeoutMs: 15_000 });
  });
  it("keeps an explicit --timeout, with or without --rpc", () => {
    expect(cliTimeout({}, { timeoutMs: 40_000 })).toEqual({ timeoutMs: 40_000 });
    expect(cliTimeout({ rpc: "https://example.invalid/" }, { timeoutMs: 5_000 })).toEqual({ timeoutMs: 5_000 });
  });
  it("leaves the default wait for --rpc: one node, nothing to fall back to", () => {
    expect(cliTimeout({ rpc: "https://example.invalid/" }, {})).toEqual({});
  });
});

describe("vmText", () => {
  const g = (hashType: string, codeHash = H("1")) => ({ hashType, codeHash });
  it("names the VM of the groups that ran, not of type scripts that did not (deadline session lock, 8 Dec)", () => {
    // Only data2 lock groups: their VM is fixed by the hash type, whatever the epoch.
    expect(vmText([g("data2"), g("data2")], 2, TYPE_ID_CODE_HASH)).toBe("CKB-VM v2 (hash_type data2)");
    expect(vmText([g("data2")], 1, TYPE_ID_CODE_HASH)).toBe("CKB-VM v2 (hash_type data2)");
    expect(vmText([g("type")], 2, TYPE_ID_CODE_HASH)).toBe("CKB-VM v2 (hash_type type)");
  });
  it("lists each version with its hash types, lowest version first", () => {
    expect(vmText([g("data2"), g("type")], 2, TYPE_ID_CODE_HASH)).toBe("CKB-VM v2 (hash_type type, data2)");
    expect(vmText([g("data2"), g("type"), g("data")], 1, TYPE_ID_CODE_HASH)).toBe(
      "CKB-VM v0 (hash_type data), v1 (hash_type type), v2 (hash_type data2)",
    );
  });
  it("leaves out Type ID, which runs in no VM", () => {
    expect(vmText([g("type", TYPE_ID_CODE_HASH), g("data1")], 2, TYPE_ID_CODE_HASH)).toBe("CKB-VM v1 (hash_type data1)");
    expect(vmText([g("type", TYPE_ID_CODE_HASH)], 2, TYPE_ID_CODE_HASH)).toBe("CKB-VM v2 (hash_type type)");
    expect(vmText([], 0, TYPE_ID_CODE_HASH)).toBe("CKB-VM v0 (hash_type type)");
  });
});
