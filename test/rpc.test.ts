/**
 * The node side, against a local JSON-RPC server (no network): timeouts,
 * the request limit, clear errors, and the hardfork epochs taken from the node
 * that was asked rather than from a network flag.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildMockTransaction, fallbackRpc, httpRpc, nodeConsensus, RpcTransportError, scriptVersionAt, type Rpc } from "../src/mock.js";
import { planReplay, PUBLIC_RPC_NODES } from "../src/replay.js";

const H = (c: string) => "0x" + c.repeat(64);

let server: Server | undefined;
/** Every server a test started (fallbackRpc tests start several). */
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
  server = undefined;
});

/** A JSON-RPC server that answers with `handle(method, params)`; `null` means never answer. */
async function serve(handle: (method: string, params: unknown[]) => unknown | Promise<unknown>): Promise<string> {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const { id, method, params } = JSON.parse(body);
      const result = await handle(method, params);
      if (result === null) return;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id, jsonrpc: "2.0", result }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/`;
}

/** A server that answers every request with `body` as it is (not JSON-RPC unless it says so). */
async function serveRaw(body: string, status = 200): Promise<string> {
  const s = createServer((_, res) => {
    res.statusCode = status;
    res.end(body);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/`;
}

const consensus = (id: string, v1: number, v2: number) => ({
  id,
  hardfork_features: [
    { rfc: "0028", epoch_number: "0x" + v1.toString(16) },
    { rfc: "0032", epoch_number: "0x" + v1.toString(16) },
    { rfc: "0049", epoch_number: "0x" + v2.toString(16) },
  ],
});

describe("httpRpc", () => {
  it("gives up on a node that never answers, and says which one", async () => {
    const url = await serve(() => null);
    await expect(httpRpc(url, { timeoutMs: 200 })("get_tip_header", [])).rejects.toThrow(
      `get_tip_header: no answer from ${url} within 0.2 s`,
    );
  });

  it("names the URL and the reason when the node cannot be reached", async () => {
    const url = await serve(() => 1);
    server!.close();
    server!.closeAllConnections();
    await new Promise((r) => setTimeout(r, 50));
    await expect(httpRpc(url)("get_tip_header", [])).rejects.toThrow(new RegExp(`cannot reach ${url} \\(ECONNREFUSED\\)`));
  });

  it("keeps at most `concurrency` requests in flight", async () => {
    let active = 0;
    let peak = 0;
    const url = await serve(async () => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return "0x0";
    });
    const rpc = httpRpc(url, { concurrency: 4 });
    await Promise.all(Array.from({ length: 30 }, () => rpc("get_tip_block_number", [])));
    expect(peak).toBe(4);
  });

  it("says when the answer is not JSON-RPC", async () => {
    const url = await serveRaw("<html>");
    await expect(httpRpc(url)("get_consensus", [])).rejects.toThrow(`get_consensus: ${url} did not answer with JSON-RPC`);
  });

  it("calls an answer whose body is still arriving at the timeout no answer, not a bad answer", async () => {
    // Found on the live demo: a 562 KB transaction took one public node longer than the timeout to send,
    // and the page said "did not answer with JSON-RPC".
    server = createServer((_, res) => {
      res.setHeader("content-type", "application/json");
      res.write('{"id":1,"jsonrpc":"2.0","result":"0x');
    });
    servers.push(server);
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const err = await httpRpc(url, { timeoutMs: 200 })("get_transaction", []).catch((e: Error) => e);
    expect(err).toBeInstanceOf(RpcTransportError);
    expect((err as Error).message).toBe(`get_transaction: no answer from ${url} within 0.2 s`);
  });

  it("marks what another node could answer as a transport error, and what the node said as not", async () => {
    const http = await serveRaw("busy", 500);
    await expect(httpRpc(http)("get_tip_block_number", [])).rejects.toBeInstanceOf(RpcTransportError);
    const said = await serveRaw(JSON.stringify({ id: 1, jsonrpc: "2.0", error: { code: -1, message: "nope" } }));
    const err = await httpRpc(said)("get_tip_block_number", []).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RpcTransportError);
  });
});

describe("fallbackRpc", () => {
  const counting = async (answer: string) => {
    const seen: string[] = [];
    const url = await serve((method) => (seen.push(method), answer));
    return { url, seen };
  };

  it("sends a request the first node does not answer in time to the next", async () => {
    const slow = await serve(() => null);
    const fast = await counting("0x1");
    const answered: string[] = [];
    const rpc = fallbackRpc([slow, fast.url], { timeoutMs: 200, onAnswer: (u) => answered.push(u) });
    expect(await rpc("get_transaction", [])).toBe("0x1");
    expect(answered).toEqual([fast.url]);
  });

  it("moves on from a node that answers with something other than JSON-RPC, or an HTTP error", async () => {
    const html = await serveRaw("<html>gateway</html>");
    const busy = await serveRaw("", 500);
    const good = await counting("0x2");
    expect(await fallbackRpc([html, busy, good.url])("get_tip_block_number", [])).toBe("0x2");
  });

  it("starts the next request at the node that answered last, so a slow node costs its timeout once", async () => {
    let slowAsked = 0;
    const slow = await serve(() => (slowAsked++, null));
    const fast = await counting("0x3");
    const rpc = fallbackRpc([slow, fast.url], { timeoutMs: 200 });
    await rpc("a", []);
    await rpc("b", []);
    await rpc("c", []);
    expect(slowAsked).toBe(1);
    expect(fast.seen).toEqual(["a", "b", "c"]);
  });

  it("asks only the first node while it answers", async () => {
    const first = await counting("0x4");
    const second = await counting("0x5");
    const rpc = fallbackRpc([first.url, second.url]);
    expect(await rpc("a", [])).toBe("0x4");
    expect(await rpc("b", [])).toBe("0x4");
    expect(second.seen).toEqual([]);
  });

  it("does not send an error the node returned to another node", async () => {
    const refuses = await serveRaw(JSON.stringify({ id: 1, jsonrpc: "2.0", error: { code: -3, message: "invalid params" } }));
    const other = await counting("0x6");
    await expect(fallbackRpc([refuses, other.url])("get_transaction", [])).rejects.toThrow("get_transaction: invalid params");
    expect(other.seen).toEqual([]);
  });

  it("says what each node did when none answered", async () => {
    const slow = await serve(() => null);
    const html = await serveRaw("<html>");
    const err = await fallbackRpc([slow, html], { timeoutMs: 200 })("get_transaction", []).catch((e: Error) => e);
    expect(err).toBeInstanceOf(RpcTransportError);
    expect((err as Error).message).toBe(
      `no node answered: get_transaction: no answer from ${slow} within 0.2 s; get_transaction: ${html} did not answer with JSON-RPC`,
    );
  });

  it("needs at least one node", () => {
    expect(() => fallbackRpc([])).toThrow(/no node URL/);
  });

  it("lists the public nodes of each network, the default one first", () => {
    expect(PUBLIC_RPC_NODES.testnet).toEqual(["https://testnet.ckb.dev/", "https://testnet.ckbapp.dev/"]);
    expect(PUBLIC_RPC_NODES.mainnet).toEqual(["https://mainnet.ckb.dev/", "https://mainnet.ckbapp.dev/"]);
  });
});

describe("nodeConsensus", () => {
  it("reads the chain and the CKB-VM v1 (RFC 0032) and v2 (RFC 0049) epochs", async () => {
    const rpc: Rpc = async <T>() => consensus("ckb", 5414, 12293) as T;
    expect(await nodeConsensus(rpc)).toEqual({ chain: "ckb", network: "mainnet", vmEpochs: [5414, 12293] });
  });

  it("reads max_block_cycles, the node's cycle limit for one transaction, when the node gives it", async () => {
    const c = { ...consensus("ckb_testnet", 3113, 9690), max_block_cycles: "0xd09dc300" };
    expect((await nodeConsensus(async <T>() => c as T)).maxBlockCycles).toBe(3_500_000_000n);
    const bad = { ...c, max_block_cycles: "lots" };
    expect("maxBlockCycles" in (await nodeConsensus(async <T>() => bad as T))).toBe(false);
  });

  it("treats a hardfork the node has not scheduled as never active", async () => {
    const c = consensus("ckb_dev", 0, 0);
    c.hardfork_features[2].epoch_number = null as unknown as string;
    const { network, vmEpochs } = await nodeConsensus(async <T>() => c as T);
    expect(network).toBe("ckb_dev");
    expect(scriptVersionAt(vmEpochs, 1_000_000)).toBe(1);
  });
});

describe("buildMockTransaction", () => {
  it("says a transaction was rejected, with the node's reason, instead of 'not found'", async () => {
    const rpc: Rpc = async <T>() =>
      ({ transaction: null, cycles: null, tx_status: { status: "rejected", reason: "Resolve failed Dead(...)" } }) as T;
    await expect(buildMockTransaction(rpc, H("a"))).rejects.toThrow(/transaction rejected by the node: .* \(Resolve failed Dead/);
  });
});

describe("planReplay", () => {
  // Found in review: --rpc <mainnet node> without --mainnet used testnet's epochs,
  // and a mainnet tx from epoch 11000 (v1 there, v2 on testnet) was replayed on v2.
  const lock = { code_hash: H("1"), hash_type: "data1", args: "0x" };
  const tx = {
    version: "0x0",
    cell_deps: [],
    header_deps: [],
    inputs: [{ since: "0x0", previous_output: { tx_hash: H("c"), index: "0x0" } }],
    outputs: [],
    outputs_data: [],
    witnesses: [],
  };
  const node = (chain: ReturnType<typeof consensus> | undefined) =>
    serve((method, params) => {
      if (method === "get_consensus") return chain ?? null;
      if (method === "get_header") return { epoch: "0x" + (11000).toString(16) };
      if (params[0] === H("c")) {
        return { transaction: { outputs: [{ capacity: "0x0", lock, type: null }], outputs_data: ["0x"] }, cycles: null, tx_status: { status: "committed", block_hash: H("e") } };
      }
      return { transaction: tx, cycles: "0x0", tx_status: { status: "committed", block_hash: H("b") } };
    });

  it("takes the CKB-VM version from the hardfork epochs of the node it asked", async () => {
    const url = await node(consensus("ckb", 5414, 12293));
    const plan = await planReplay(H("a"), { rpcUrl: url });
    expect(plan).toMatchObject({ scriptVersion: 1, network: "mainnet" });
  });

  it("stops when the node serves another chain than the flag says", async () => {
    const url = await node(consensus("ckb", 5414, 12293));
    await expect(planReplay(H("a"), { rpcUrl: url, network: "testnet" })).rejects.toThrow(/serves mainnet .* not testnet/);
  });

  it("stops rather than guess when a node given by URL cannot say", async () => {
    const url = await node(undefined);
    await expect(planReplay(H("a"), { rpcUrl: url, timeoutMs: 300 })).rejects.toThrow(/cannot read the hardfork epochs/);
  });

  it("with rpcUrls, fetches from the next node when one does not answer, and plans the same replay", async () => {
    const down = await serve(() => null);
    const up = await node(consensus("ckb", 5414, 12293));
    const direct = await planReplay(H("a"), { rpcUrl: up, network: "mainnet" });
    const viaFallback = await planReplay(H("a"), { rpcUrls: [down, up], network: "mainnet", timeoutMs: 200 });
    expect(viaFallback).toMatchObject({ rpcUrl: up, nodes: [up] });
    // Which node answered is reported, but changes nothing else.
    const { nodes: _, ...rest } = viaFallback;
    expect(rest).toEqual(direct);
  });

  it("ignores rpcUrls when a node is given by URL", async () => {
    const down = await serve(() => null);
    const url = await node(consensus("ckb", 5414, 12293));
    const plan = await planReplay(H("a"), { rpcUrl: url, rpcUrls: [down] });
    expect(plan.rpcUrl).toBe(url);
    expect("nodes" in plan).toBe(false);
  });
});
