// Commonplace on each side of the height the network's rules change: who made a reaction
// (src/frontier.ts with the reader's rule, src/authors.ts) and what things cost (src/price.ts).
import { bytesToHex, hexToBytes, keyCommitment, keyFromPrivate, keyRecord, newKeyFromSeed, serializeTx, signTx, txid, MIN_FEE_ATTEST, MIN_FEE_PROPOSE, type AnyKey, type AppPayload, type Hex, type Rules, type Tx } from "../src/csd";
import { pageReactions, reactionArgs, resultsTopic } from "../src/frontier";
import { gifts, likeFee, postFee, rulesNow, setRules } from "../src/price";

let failures = 0;
const ok = (c: unknown, what: string) => { console.log(`${c ? "ok  " : "FAIL"} ${what}`); if (!c) failures++; };

// ── what things cost ────────────────────────────────────────────────────────
ok(postFee() === MIN_FEE_PROPOSE && likeFee() === MIN_FEE_ATTEST && rulesNow() === null && gifts()[1] === 100_000_000n, "today an entry is 0.25, a resonance 0.05, and the invite offered first holds 1");
const asked: Rules = { newRules: true, minFeeTx: 100_000n, minFeePerByte: 10n, minOutput: 10_000n };
setRules({ ...asked, newRules: false });
ok(postFee() === MIN_FEE_PROPOSE, "a node that says the new rules do not apply yet changes nothing");
setRules(asked);
ok(postFee() === 100_000n && likeFee() === 100_000n && gifts()[1] === 5_000_000n && gifts().every(g => g % postFee() === 0n), "from the height both cost what the node asks, and the invite offered first holds 0.05: fifty posts");
setRules(null);

// ── who made a reaction ─────────────────────────────────────────────────────
// Three people react to one page after the height: one with an old key and no key record, one
// whose address is bound to a new key, and someone signing in the new form for an address that is
// bound to another key (which the network would refuse, and a reader must not count).
const H = 200_000, PAGE = ("0x" + "9a".repeat(32)) as Hex, slug = "a-problem", topic = resultsTopic(slug);
const coin = (n: number) => ({ txid: ("0x" + n.toString(16).padStart(2, "0").repeat(32)) as Hex, vout: 0, scriptSig: new Uint8Array(0) });
const tx = (n: number, app: AppPayload, key: AnyKey): Tx => signTx({ version: 1, inputs: [coin(n)], outputs: [{ value: 1_000_000n, addr20: key.addr20 }], locktime: 0, app }, key);
const raw = (t: Tx) => bytesToHex(serializeTx(t));
const anna = keyFromPrivate(hexToBytes(("0x" + "00".repeat(31) + "0a") as Hex)), bo = keyFromPrivate(hexToBytes(("0x" + "00".repeat(31) + "0b") as Hex));
const boNew = newKeyFromSeed(Uint8Array.from({ length: 48 }, (_, i) => i), bo.addr20), other = newKeyFromSeed(Uint8Array.from({ length: 48 }, (_, i) => 200 - i), bo.addr20);
const record = tx(1, keyRecord(boNew.pub32, 10_000_000n), bo);                       // bo binds to the new key, before the height
const useful = reactionArgs(PAGE, "useful");
const events: Record<string, any[]> = {
  "csd.key": [{ txid: txid(record), height: 190_000, pos: 1, tx_raw: raw(record), author: bo.addr20 }],
  [topic]: [
    { ...ev(tx(2, useful, anna)), height: H + 5, pos: 1, author: anna.addr20 },
    { ...ev(tx(3, useful, boNew)), height: H + 6, pos: 1, author: bo.addr20 },
    { ...ev(tx(4, reactionArgs(PAGE, "dead_end"), other)), height: H + 7, pos: 1, author: bo.addr20 },
    { ...ev(tx(5, reactionArgs(PAGE, "dead_end"), bo)), height: H + 8, pos: 1, author: bo.addr20 },   // bo's old key, after the height
  ],
};
function ev(t: Tx) { return { txid: txid(t), tx_raw: raw(t) }; }
const TIP = H + 20;
const api = {
  rules: async () => ({ nextHeight: TIP + 1, newRules: true, switchOnHeight: H, minFeeTx: 100_000n, minFeePerByte: 10n, minOutput: 10_000n }),
  tip: async () => ({ height: TIP }),
  proposalsIn: async () => [{ height: H + 1 }],
  events: async (d: string, from: number) => ({ to: TIP, tip: TIP, events: (events[d] ?? []).filter(e => e.height >= from) }),
};
const got = await pageReactions(api as any, slug);
const page = got?.byPage[PAGE.toLowerCase()];
ok(page?.useful === 2, "a reaction signed with an old key and one signed with the new key its address is bound to both count");
ok(page?.dead_end === 0, "one signed by a key the address is not bound to does not, and neither does the bound address's old key");
ok(bytesToHex(keyCommitment(boNew.pub32)).length === 66, "(the key record names the new key by its commitment)");

// ── what a keep record keeps ────────────────────────────────────────────────
{
  const { keptYears, keptSites, PER_YEAR, BURN_ADDRESS } = await import("../src/keep");
  ok(keptYears(0n, H - 1, H) === 1 && keptYears(0n, H, H) === 0 && keptYears(2n * PER_YEAR, H, H) === 2 && keptYears(0n, H, null) === 1, "below the height a keep record's fee is a year; from it only what is burned counts");
  const site = "bafybeih4sszbxx3lao542tqhzwa37uk2clof5vxddvtbpqqp5nyaidsh24";
  const keepTx = (n: number, burn: bigint): Tx => ({ version: 1, inputs: [coin(n)], outputs: [...(burn ? [{ value: burn, addr20: BURN_ADDRESS as Hex }] : []), { value: 20_000n, addr20: anna.addr20 }], locktime: 0,
    app: { kind: "propose", domain: "csd.keep", payloadHash: new Uint8Array(32), uri: `ipfs://${site}`, expiresEpoch: 1n } });
  const keeps = [{ height: H - 100, tx_raw: raw(keepTx(6, 0n)) }, { height: H + 1, tx_raw: raw(keepTx(7, 0n)) }, { height: H + 2, tx_raw: raw(keepTx(8, PER_YEAR)) }];
  const kapi = { rules: async () => ({ switchOnHeight: H }), tip: async () => ({ height: TIP }), events: async (_d: string, from: number) => ({ to: TIP, tip: TIP, events: keeps.filter(e => e.height >= from) }) };
  const kept = await keptSites(kapi as any);
  ok(kept.until.get(site) === H - 100 + 2 * 365 * 24 * 30, "a year from before the height, none for a record that burns nothing after it, and a year for one that burns 0.25");
}

console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
