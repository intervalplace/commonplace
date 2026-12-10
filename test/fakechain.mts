// A stand-in node for tests: coins, a mempool and blocks kept in memory, answering the routes the
// page uses the way a real node does (src/api/mod.rs in compute-substrate): /tip, /utxos, /tx/submit
// with its three refusals, /address/<addr>/activity (mined transactions only) and /events. Blocks
// are made when the test says so. Nothing here checks proof-of-work; it starts at a height past
// every height the names' rules changed at, which no local test network reaches.
import { bytesToHex, deserializeTx, hexToBytes, serializeTx, signerOf, txid as txidOf, type Hex, type Tx } from "../src/csd";

type Coin = { txid: Hex; vout: number; value: bigint; addr: Hex };
const low = (h: string) => h.toLowerCase() as Hex;
const key = (t: string, v: number) => `${t.toLowerCase()}:${v}`;

export function txFromJson(j: any): Tx {
  const hex = (a: number[]) => bytesToHex(Uint8Array.from(a));
  return {
    version: j.version, locktime: j.locktime,
    inputs: j.inputs.map((i: any) => ({ txid: hex(i.prevout.txid), vout: i.prevout.vout, scriptSig: Uint8Array.from(i.script_sig) })),
    outputs: j.outputs.map((o: any) => ({ value: BigInt(o.value), addr20: hex(o.script_pubkey) })),
    app: j.app === "None" ? { kind: "none" }
      : j.app.Propose ? { kind: "propose", domain: j.app.Propose.domain, payloadHash: Uint8Array.from(j.app.Propose.payload_hash), uri: j.app.Propose.uri, expiresEpoch: BigInt(j.app.Propose.expires_epoch) }
      : { kind: "attest", proposalId: hex(j.app.Attest.proposal_id), score: j.app.Attest.score, confidence: j.app.Attest.confidence },
  };
}

export function fakeChain(start = 200_000) {
  let height = start, seed = 0;
  const coins = new Map<string, Coin>();                       // unspent, in a block
  const mempool = new Map<string, Tx>();
  const mined: { txid: Hex; height: number; pos: number; tx: Tx; time: number }[] = [];
  const submitted: { txid: Hex; said: string }[] = [];
  let down = false;                                            // the node can't be reached
  let deaf = false;                                            // it takes a submit and the answer is lost
  let held = false;                                            // blocks are made, and take nothing from the mempool
  const spentInPool = () => new Set([...mempool.values()].flatMap(t => t.inputs.map(i => key(i.txid, i.vout))));

  const fund = (addr: Hex, value: bigint) => {
    const txid = low("0x" + (++seed).toString(16).padStart(64, "f"));
    coins.set(key(txid, 0), { txid, vout: 0, value, addr: low(addr) });
  };
  const mine = (n = 1) => {
    for (let k = 0; k < n; k++) {
      height++;
      if (held) continue;
      let pos = 1;
      for (const [id, tx] of [...mempool]) {
        for (const i of tx.inputs) coins.delete(key(i.txid, i.vout));
        tx.outputs.forEach((o, v) => { if (o.value > 0n) coins.set(key(id, v), { txid: id as Hex, vout: v, value: o.value, addr: low(o.addr20) }); });
        mined.push({ txid: id as Hex, height, pos: pos++, tx, time: 1_800_000_000 + height * 120 });
        mempool.delete(id);
      }
    }
  };
  const submit = (tx: Tx): { ok: boolean; err?: string } => {
    const id = txidOf(tx).toLowerCase();
    if (mempool.has(id)) return { ok: false, err: "already present in mempool" };
    const pool = spentInPool();
    let inSum = 0n;
    for (const i of tx.inputs) {
      const c = coins.get(key(i.txid, i.vout));
      if (!c) return { ok: false, err: "missing utxo" };
      if (c.addr !== (signerOf(tx) ?? "").toLowerCase()) return { ok: false, err: "bad signature" };
      inSum += c.value;
    }
    if (tx.inputs.some(i => pool.has(key(i.txid, i.vout)))) return { ok: false, err: "mempool conflict: a different pending transaction spends these coins" };
    const fee = inSum - tx.outputs.reduce((s, o) => s + o.value, 0n);
    if (fee < 0n) return { ok: false, err: "negative fee (in_sum < out_sum)" };
    if (fee < (tx.app.kind === "propose" ? 25_000_000n : tx.app.kind === "attest" ? 5_000_000n : 1n)) return { ok: false, err: "fee below the minimum" };
    mempool.set(id, tx);
    return { ok: true };
  };

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  // the node's routes, as a `fetch`
  const fetchLike = async (input: any, init?: any): Promise<Response> => {
    if (down) throw new TypeError("Failed to fetch");
    const u = new URL(String(input), "http://node"), p = u.pathname.replace(/^\/node/, "");
    let m: RegExpExecArray | null;
    if (p === "/tip") return json({ height });
    if ((m = /^\/utxos\/([0-9a-fx]+)$/i.exec(p))) {
      const a = low("0x" + m[1].replace(/^0x/, "")), pool = u.searchParams.get("available") === "true" ? spentInPool() : new Set<string>();
      return json({ utxos: [...coins.values()].filter(c => c.addr === a && !pool.has(key(c.txid, c.vout))).map(c => ({ txid: c.txid, vout: c.vout, value: Number(c.value) })) });
    }
    if (p === "/tx/submit" && init?.method === "POST") {
      const tx = txFromJson(JSON.parse(init.body).tx), id = txidOf(tx).toLowerCase() as Hex;
      const r = submit(tx);
      submitted.push({ txid: id, said: r.err ?? "ok" });
      if (deaf) throw new TypeError("Failed to fetch");
      return json({ ok: r.ok, txid: id, err: r.err });
    }
    if ((m = /^\/address\/([0-9a-fx]+)\/activity$/i.exec(p))) {
      const a = low("0x" + m[1].replace(/^0x/, ""));
      const acts = mined.filter(x => (signerOf(x.tx) ?? "").toLowerCase() === a || x.tx.outputs.some(o => o.addr20.toLowerCase() === a)).reverse().slice(0, Number(u.searchParams.get("limit") ?? 200))
        .map(x => ({ kind: x.tx.app.kind === "propose" ? "proposal" : x.tx.app.kind === "attest" ? "attestation" : "transfer", txid: x.txid, height: x.height, time: x.time,
          ...(x.tx.app.kind === "propose" ? { domain: x.tx.app.domain, proposal_id: x.txid, uri: x.tx.app.uri } : {}) }));
      return json({ ok: true, activity: acts });
    }
    if ((m = /^\/events\/([^/]+)\/(\d+)\/(\d+)$/.exec(p))) {
      const domain = decodeURIComponent(m[1]), from = Number(m[2]), to = Math.min(height, from + Number(m[3]) - 1);
      const evs = mined.filter(x => x.height >= from && x.height <= to && x.tx.app.kind === "propose" && x.tx.app.domain === domain)
        .map(x => ({ txid: x.txid, height: x.height, pos: x.pos, tx_raw: bytesToHex(serializeTx(x.tx)) }));
      return json({ ok: true, domain, from, to, tip_height: height, events: evs });
    }
    if (p === "/mempool/txids") return json({ txids: [...mempool.keys()].map(txid => ({ txid })) });
    return json({ ok: false, err: "not found" }, 404);
  };

  return {
    fetch: fetchLike as typeof fetch, fund, mine, submit, mempool, mined, submitted,
    get height() { return height; },
    set down(v: boolean) { down = v; }, set deaf(v: boolean) { deaf = v; }, set held(v: boolean) { held = v; },
    balance: (addr: Hex) => [...coins.values()].filter(c => c.addr === low(addr)).reduce((s, c) => s + c.value, 0n),
    paid: (to: Hex) => mined.reduce((s, x) => s + x.tx.outputs.filter(o => o.addr20.toLowerCase() === to.toLowerCase()).reduce((t, o) => t + o.value, 0n), 0n),
    raw: (id: Hex) => { const x = mined.find(t => t.txid === id.toLowerCase()); return x ? deserializeTx(hexToBytes(bytesToHex(serializeTx(x.tx)))) : null; },
  };
}
export type FakeChain = ReturnType<typeof fakeChain>;
