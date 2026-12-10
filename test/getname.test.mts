// Getting a .csd name with the page's own key (src/getname.ts), step by step against a stand-in
// node (test/fakechain.mts) and Cairn's own resolver: what each step sends, what a closed page or
// an unreachable node leaves behind, what a missed window costs, and that a name is paid for once
// and only when it is ours.
//   npx tsx test/getname.test.mts
import * as core from "@inversealtruism/cairnx-core";
import { COIN, buildSendTx, keyFromPrivate, node, type Hex } from "../src/csd";
import { eventsFrom } from "../src/cns";
import { begin, costOf, ioOf, nameFee, needFor, reservationFrom, reserved, tick, windows, type Reg, type Told } from "../src/getname";
import { fakeChain, type FakeChain } from "./fakechain.mts";

let failures = 0;
const ok = (cond: unknown, what: string) => { console.log(`${cond ? "ok  " : "FAIL"} ${what}`); if (!cond) failures++; };
const POST = 25_000_000n, TREASURY = core.TREASURY_ADDR as Hex, MIN = 60_000;
const heard: string[] = [];           // everything a person was told, in every run below
const W = await windows();

// one person getting a name: their key, what the page keeps, a clock
function person(chain: FakeChain, seed: number, name: string, csd = 20n) {
  const key = keyFromPrivate(new Uint8Array(32).fill(seed));
  if (csd) chain.fund(key.addr20, csd * COIN);
  const src = { base: "http://node", fetch: chain.fetch };
  const p = {
    key, me: key.addr20.toLowerCase() as Hex, reg: null as Reg | null, clock: 1_000_000, saves: 0, told: null as Told | null,
    io: () => ioOf({ api: node("http://node", chain.fetch), node: src, key, fee: () => POST, rules: () => null, save: r => { p.reg = r; p.saves++; }, now: () => p.clock }),
    start: () => { p.reg = begin(name, key.addr20, p.clock); },
    // a tick, as the page makes it, `wait` ms after the last; each makes its world anew, as a page
    // opened again would, from nothing but what was kept
    tick: async (wait = 0) => { p.clock += wait; p.told = await tick(p.reg!, p.io()); heard.push(p.told.said); return p.told; },
    // ticks until the step that is out changes or nothing more is to do right now
    settle: async () => { let t = await p.tick(); for (let i = 0; i < 6 && p.reg && t.again === 1_000; i++) t = await p.tick(); return t; },
    state: async () => reservationFrom((from, count) => eventsFrom(src, from, count), name, p.reg?.commitH ?? chain.height, chain.height) as any,
    held: async () => { const names = core.resolve((await eventsFrom(src, chain.height - 300, 301)) as any, chain.height).names; return core.nameView(names as any, name); },
  };
  return p;
}
const proposals = (chain: FakeChain) => [...chain.mempool.values(), ...chain.mined.map(m => m.tx)].filter(t => t.app.kind === "propose");
const recordsOf = (chain: FakeChain, t: string) => proposals(chain).filter(tx => tx.app.kind === "propose" && tx.app.uri.includes(`"t":"${t}"`)).length;

// ── the plain way: three records, one payment, about 25 minutes ─────────────
{
  const chain = fakeChain(), a = person(chain, 7, "alice");
  a.start();
  let t = await a.tick();
  ok(a.reg?.step === "committed" && chain.mempool.size === 1 && t.state === "going" && !t.hitch, "step 1 goes out: one sealed record, nothing naming the name");
  ok(t.left === 26 * MIN && t.said === "Getting alice.csd.", `the person is told it is going and how long is left: 26 minutes at the start ("${t.said}")`);
  ok(![...chain.mempool.values()].some(tx => tx.app.kind === "propose" && tx.app.uri.includes("alice")), "the commit doesn't say which name");
  t = await a.tick(30_000);
  ok(chain.submitted.length === 1 && a.reg?.step === "committed", "until it is in a block, nothing more is sent");
  chain.mine();
  t = await a.settle();
  const commitH = a.reg!.commitH!;
  ok(a.reg?.step === "revealed" && commitH === chain.height && chain.mempool.size === 1, "once the commit is in a block, step 2 goes out by itself");
  ok(t.left === 24 * MIN, "24 minutes left then");
  chain.mine();
  t = await a.settle();
  ok(a.reg?.step === "finalize" && t.left === 22 * MIN && !t.hitch && chain.mempool.size === 0, "step 3 waits for the contest to close: 22 minutes left, and nothing to say but that it is going");
  while (chain.height < commitH + W.finalizeFrom - 1) chain.mine();
  t = await a.tick(30_000);
  ok(a.reg?.step === "finalize" && chain.mempool.size === 0 && t.left === 4 * MIN, `one block early (tip ${chain.height - commitH} after the commit), nothing is paid yet: 4 minutes left`);
  chain.mine();
  t = await a.tick(30_000);
  const fin = [...chain.mempool.values()][0];
  ok(a.reg?.step === "finalized" && chain.mempool.size === 1 && t.left === 2 * MIN, `at ${W.finalizeFrom} blocks after the commit, the payment goes out: 2 minutes left`);
  ok(fin.outputs.some(o => o.addr20.toLowerCase() === TREASURY.toLowerCase() && o.value === 5n * COIN) && fin.app.kind === "propose", "it carries the finalize record and 5 CSD to Cairn's name service, in one transaction");
  chain.mine();
  t = await a.tick(30_000);
  ok(t.state === "done" && a.reg === null && /alice\.csd is yours/.test(t.said) && t.left === undefined, `done: "${t.said}"`);
  const v = await a.held();
  ok(v?.state === "held" && String(v.owner).toLowerCase() === a.me, "Cairn's own resolver says alice is held by that key");
  ok(chain.paid(TREASURY) === 5n * COIN && chain.balance(a.me) === 20n * COIN - 5n * COIN - 3n * POST, "it cost the name's fee and three records, and nothing else");
  ok(chain.height - commitH === W.finalizeFrom + 1, `${chain.height - commitH + 1} blocks from the first step to the name`);
}

// ── someone else sealed the same name a block earlier: theirs, and nothing is paid ─────────────
{
  const chain = fakeChain(), rival = person(chain, 8, "bobby"), a = person(chain, 9, "bobby");
  rival.start(); await rival.tick(); chain.mine();
  a.start(); await a.tick(); chain.mine();
  await rival.settle(); await a.settle(); chain.mine();
  await rival.settle(); await a.settle();
  while (chain.height < a.reg!.commitH! + W.finalizeFrom) chain.mine();
  await rival.tick(); chain.mine();
  const before = chain.paid(TREASURY);
  const t = await a.tick();
  ok(t.state === "lost" && a.reg === null, `the later of two sealed claims is told so: "${t.said}"`);
  ok(recordsOf(chain, "nfinalize") === 1 && chain.mempool.size === 0, "and sends no payment: the only one is the earlier claim's");
  await rival.tick();
  ok(rival.told?.state === "done" && chain.paid(TREASURY) === before && before === 5n * COIN, "the earlier one gets the name; the later one paid nothing for it");
  ok(chain.balance(a.me) === 20n * COIN - 2n * POST, "what it cost the later one: the two records it had sent");
}

// ── the page closes while a step is going out ───────────────────────────────
{
  const chain = fakeChain(), a = person(chain, 10, "carol");
  a.start();
  chain.deaf = true;                       // the node takes it; the page never hears
  await a.tick();
  chain.deaf = false;
  ok(a.reg?.step === "committed" && !!a.reg.raw && chain.mempool.size === 1, "a step is written down as sent before it is sent, with its bytes");
  await a.tick(30_000);
  ok(chain.submitted.length === 1, "soon after, it is only waited for");
  await a.tick(61_000);
  ok(chain.submitted.length === 2 && chain.submitted[1].said === "already present in mempool" && chain.mempool.size === 1, "later the same bytes go out again, and the node says it has them");
  chain.mine(); await a.settle();
  ok(a.reg?.step === "revealed", "and it goes on from there");

  // the node couldn't be reached at all when the step went out
  chain.mine(); await a.settle();
  while (chain.height < a.reg!.commitH! + W.finalizeFrom) chain.mine();
  chain.down = true;
  let t = await a.tick();
  ok(a.reg?.step === "finalize" && t.state === "going" && t.hitch && /couldn't reach/.test(t.said) && t.left === undefined, `a node that can't be reached changes nothing, and no time left is made up: "${t.said}"`);
  chain.down = false; chain.deaf = true;
  await a.tick();
  chain.deaf = false;
  const sent = chain.submitted.length;
  ok(a.reg?.step === "finalized" && chain.mempool.size === 1, "the payment went out and the page never heard");
  // the page is opened again much later, with only what it kept
  await a.tick(95_000);
  ok(chain.submitted.length === sent + 1 && chain.submitted[sent].said === "already present in mempool" && chain.mempool.size === 1, "opened again, it sends the same payment, not a second one");
  chain.mine();
  t = await a.tick();
  ok(t.state === "done" && chain.paid(TREASURY) === 5n * COIN, "the name is paid for once");
}

// ── a node that lost the step takes the same bytes again; one that can't take them gets a new step ──
{
  const chain = fakeChain(), a = person(chain, 11, "dora", 0n);
  chain.fund(a.me, 10n * COIN); chain.fund(a.me, 10n * COIN);
  a.start(); await a.tick();
  const first = a.reg!.commitTx!;
  chain.mempool.clear();                   // the node was restarted, say
  await a.tick(95_000);
  ok(chain.mempool.size === 1 && [...chain.mempool.keys()][0] === first, "a step the node no longer has is sent again as it was");
  // its coin goes to something else before it is mined
  chain.mempool.clear();
  const spent = (await node("http://node", chain.fetch).utxos(a.me)).filter(u => a.reg!.raw!.includes(u.txid.slice(2)));
  chain.submit(buildSendTx(spent, a.key, ("0x" + "11".repeat(20)) as Hex, "all"));
  chain.mine();
  const t = await a.tick(95_000);
  ok(a.reg?.step === "commit" && t.again === 1_000, "a step whose coin went elsewhere is made again");
  await a.tick();
  ok(a.reg?.step === "committed" && a.reg.commitTx !== first && chain.mempool.size === 1, "from the coins that are left");
}

// ── a missed window starts over once; a second miss stops, and the name's fee is never part of it ──
{
  const chain = fakeChain(), a = person(chain, 12, "erin");
  a.start();
  const salt = a.reg!.salt;
  await a.tick(); chain.mine();
  chain.mine(W.revealBy);                  // the page was closed past the reveal's time
  const t0 = a.clock; a.clock += 20 * MIN;
  let t = await a.settle();
  ok(a.reg?.step === "commit" && a.reg.tries === 1 && t.hitch && /wasn't open when it was needed/.test(t.said) && t.left === 26 * MIN, `step 2 too late starts over, with the whole time ahead again: "${t.said}"`);
  ok(a.reg!.salt !== salt && a.reg!.began === a.clock && a.reg!.began !== t0, "with a new salt, and its time counted from now, not from the first try");
  await a.tick(); chain.mine(); await a.settle(); chain.mine(); await a.settle();
  ok(a.reg?.step === "finalize", "and it gets as far as waiting to pay");
  chain.mine(W.finalizeBy + 1);            // closed again, past the last step's time
  t = await a.tick();
  ok(t.state === "stopped" && a.reg === null && /nothing more is spent/.test(t.said), `a second miss stops: "${t.said}"`);
  ok(chain.paid(TREASURY) === 0n && chain.balance(a.me) === 20n * COIN - 3n * POST, "it cost three records; the name's fee was never sent");
  ok((await a.held())?.state !== "held", "and the name is nobody's");
}

// ── the last step is never sent late, and never twice ───────────────────────
{
  const chain = fakeChain(), a = person(chain, 13, "fiona");
  a.start(); await a.tick(); chain.mine(); await a.settle(); chain.mine(); await a.settle();
  const commitH = a.reg!.commitH!;
  while (chain.height < commitH + W.finalizeBy) chain.mine();
  await a.tick();
  ok(a.reg?.step === "finalized", `at the last block of its time (${W.finalizeBy} after the commit) the payment still goes out`);
  chain.held = true;                       // and no block takes it
  for (let i = 0; i < 8; i++) { chain.mine(3); await a.tick(95_000); }
  ok(recordsOf(chain, "nfinalize") === 1 && chain.mempool.size === 1, "while it waits, it is the one payment that waits: nothing starts over once a payment is out");
  chain.mine(30);
  const t = await a.tick();
  ok(t.state === "stopped" && a.reg === null && /never went through/.test(t.said), `long after, the wait ends and says so: "${t.said}"`);

  const later = fakeChain(), b = person(later, 14, "gusto");
  b.start(); await b.tick(); later.mine(); await b.settle(); later.mine(); await b.settle();
  later.mine(W.finalizeBy);                // one block past its time
  const u = await b.tick();
  ok(b.reg?.step === "commit" && /wasn't open when it was needed/.test(u.said) && recordsOf(later, "nfinalize") === 0, "a block past its time, no payment is made: it starts over");
}

// ── not enough left for a step: it waits, and goes on when there is ─────────
{
  const chain = fakeChain(), a = person(chain, 15, "harold", 1n);
  a.start(); await a.tick(); chain.mine(); await a.settle(); chain.mine(); await a.settle();
  while (chain.height < a.reg!.commitH! + W.finalizeFrom) chain.mine();
  let t = await a.tick();
  ok(t.state === "low" && a.reg?.step === "finalize" && chain.mempool.size === 0, `too little for the name's fee: "${t.said}"`);
  chain.fund(a.me, 6n * COIN);
  t = await a.tick(30_000);
  ok(a.reg?.step === "finalized", "topped up in time, it pays");
  chain.mine(); t = await a.tick();
  ok(t.state === "done", "and the name is theirs");
}

// ── what a name costs, and the names nobody can have ────────────────────────
{
  const fee = async (n: string) => Number(await nameFee(n, 200_000)) / Number(COIN);
  ok(await fee("abc") === 15 && await fee("abcd") === 10 && await fee("abcde") === 5 && await fee("abcdefghi") === 5 && await fee("abcdefghij") === 3, "a year: 15 for three letters or fewer, 10 for four, 5 for five to nine, 3 for ten or more");
  ok(costOf(5n * COIN, POST) === 5n * COIN + 3n * POST && needFor(5n * COIN, POST) === 5n * COIN + 4n * POST, "what one costs: the fee and three records; what has to be there to start: one record more");
  ok(await reserved("admin") && !(await reserved("alice")), "reserved names are told apart");
  ok(W.revealBy === 8 && W.finalizeFrom === 11 && W.finalizeBy === 24, "the steps' times: reveal within 8 blocks, pay from 11 to 24 (Cairn's own last moment is 26)");
}

// ── a node's list of records is checked as far as it can be ─────────────────
{
  const chain = fakeChain(), a = person(chain, 16, "ida");
  a.start(); await a.tick(); chain.mine();
  const lying = { base: "http://node", fetch: (async (u: any, i: any) => {
    const r = await chain.fetch(u, i), j = await r.json();
    if (j.events?.length) j.events[0].txid = "0x" + "ab".repeat(32);
    return new Response(JSON.stringify(j), { status: 200 });
  }) as typeof fetch };
  let threw = "";
  try { await eventsFrom(lying, chain.height - 5, 6); } catch (e: any) { threw = String(e.message); }
  ok(/BAD_PROOF/.test(threw), "a record that isn't the transaction its id names is refused");
}

// ── what a person is told ──────────────────────────────────────────────────
{
  const odd = [...new Set(heard)].filter(x => /block|\bstep\b|commit|reveal|finali[sz]e|salt|record/i.test(x));
  ok(heard.length > 60 && odd.length === 0, `in all of the above, ${new Set(heard).size} different things were said, and none speaks of blocks, steps or records${odd.length ? `: ${odd.join(" | ")}` : ""}`);
  console.log([...new Set(heard)].map(x => `      "${x}"`).join("\n"));
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
