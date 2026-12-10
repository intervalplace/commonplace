// Getting a .csd name with the writing key in this page.
//
// The names are Cairn's (CNS: @inversealtruism/cairnx-core, CONVENTION.md §9 and §28), and so are
// the steps. A sealed registration is three records, each at its own time:
//   1. the commit: the name sealed with a salt, so nobody sees which name is wanted;
//   2. the reveal, in a later block and within 8 blocks of the commit;
//   3. the finalize, which pays the name's fee for a year: after the 8-block contest is over and
//      before the reservation lapses. Cairn's rules take it up to 28 blocks after the commit and
//      its own clients send it from 11 to 26; this one stops at 24 (see `windows`).
// About 25 minutes in all. Only the winner of a contest pays the fee: a finalize is built only when
// the network's own records say the reservation is ours (cairnx-core's finalizeWinnerCheck).
//
// A page can't act while it is closed, so `tick` does one thing and says when to call it again, and
// what has been done is kept (`Reg`) by whoever calls it: the next tick, a moment later or after the
// page was closed and opened again, goes on from there. Two things follow from a page being closed
// at any moment:
//   - a step is written down as sent before it is sent, with the signed transaction itself. If it
//     isn't in a block after a while, those same bytes are sent again, never a second transaction:
//     a node that has them says so, and two finalizes can't both be paid;
//   - a step whose time ran out starts the whole thing over once, with a new salt. The steps cost
//     a record's fee each; the name's fee is never part of what a miss costs.
import { EPOCH_LEN, buildAppTx, buildSplitTx, bytesToHex, deserializeTx, hexToBytes, serializeTx, txid, type AnyKey, type AppPayload, type Hex, type Node, type Rules, type Tx } from "./csd";
import { eventsFrom, type NodeSource } from "./cns";
import { KEEP_EPOCHS } from "./entries";

export type Reg = {
  name: string; owner: Hex; salt: string;
  step: "commit" | "committed" | "reveal" | "revealed" | "finalize" | "finalized";
  at: number;                // when this step began (ms)
  tries?: number;            // fresh starts so far
  commitTx?: Hex; commitH?: number; revealTx?: Hex; finalTx?: Hex;
  raw?: string;              // the step's signed transaction, as sent (hex)
  sentAt?: number;           // when it last went out
};
export type Ask = { app: AppPayload; fee: bigint; pay?: { to: Hex; value: bigint } };
// What `tick` needs of the world. `submit` answers "sent" when the node took the transaction,
// "held" when it already had it, and "refused" when it never will take it as it is (its coins are
// spent, say); it throws when the node couldn't be asked, which says nothing either way.
export type Io = {
  tip(): Promise<number>;
  fee(): bigint;                                              // what a record costs now
  build(ask: Ask): Promise<{ id: Hex; raw: string }>;         // signed with the key's coins, not sent
  submit(raw: string): Promise<"sent" | "held" | "refused">;
  heightOf(txid: Hex): Promise<number | null>;                // the block it is in, once it is
  reservation(name: string, commitH: number, tip: number): Promise<unknown>;
  now(): number;
  save(r: Reg | null): void;
};
// `state`: going (call again in `again` ms); done, the name is ours; lost, someone else claimed it
// first; stopped, a second miss; low, a step can't be paid for yet (it is tried again).
// `opens` and `closes`: about when the last step can be sent and when its time ends (ms), once the
// first step is in a block; the page has to be open in between.
export type Told = { name: string; state: "going" | "done" | "lost" | "stopped" | "low"; said: string; again: number; step?: 1 | 2 | 3; mins?: number; opens?: number; closes?: number };
type Said = Omit<Told, "name" | "opens" | "closes">;

const core = () => import("@inversealtruism/cairnx-core");
export const newSalt = (): string => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
export const begin = (name: string, owner: Hex, now: number): Reg => ({ name, owner: owner.toLowerCase() as Hex, salt: newSalt(), step: "commit", at: now });

// A name's fee for a year, at about this height; what getting it costs in all (the fee and the
// three records); and what has to be there to start (one record to spare, for a fresh start)
export async function nameFee(name: string, tip: number): Promise<bigint> { return (await core()).nameRegFee(name, tip + 30); }
export const costOf = (fee: bigint, record: bigint): bigint => fee + 3n * record;
export const needFor = (fee: bigint, record: bigint): bigint => fee + 4n * record;
export async function reserved(name: string): Promise<boolean> { return (await core()).RESERVED_NAMES.has(name); }

const record = (b: { payloadHash: string; uri: string }, domain: string, tip: number): AppPayload =>
  ({ kind: "propose", domain, payloadHash: hexToBytes(b.payloadHash as Hex), uri: b.uri, expiresEpoch: BigInt(Math.floor(tip / EPOCH_LEN)) + KEEP_EPOCHS });

// How long the steps may take, in blocks after the commit's. A finalize that lands after the
// reservation has lapsed pays the fee for nothing, and a payment can't be taken back, so the last
// moment one is sent here is LATE_MARGIN blocks before Cairn's own clients' last moment: four blocks
// to land in, not two.
const LATE_MARGIN = 2;
export async function windows() {
  const c = await core();
  return { revealBy: c.REG_COMMIT_MAX_BLOCKS, finalizeFrom: c.REG_COMMIT_MAX_BLOCKS + c.FINALIZE_TIP_MARGIN + 1,
    finalizeBy: c.REG_COMMIT_MAX_BLOCKS + c.REG_FINALIZE_GRACE_BLOCKS - c.FINALIZE_TIP_MARGIN - LATE_MARGIN };
}

const MINE = 120_000;        // a block, about
const AGAIN = 30_000;        // how often to look
const RESEND = 90_000;       // a step not in a block by then goes out again, the same bytes
const NEVER_LANDED = 40 * 60_000;
const GIVE_UP = 30;          // blocks past the last step's time after which a wait ends

export async function tick(r0: Reg, io: Io): Promise<Told> {
  const c = await core(), w = await windows();
  let r = r0, tipNow: number | null = null;
  const t = await steps();
  // while the last step is still to send: when it can be, and when its time ends
  const waiting = t.state !== "done" && t.state !== "lost" && t.state !== "stopped" && r.commitH != null && tipNow != null && r.step !== "finalized";
  const at = (blocks: number) => io.now() + Math.max(0, r.commitH! + blocks - tipNow!) * MINE;
  return { ...t, name: r0.name, ...(waiting ? { opens: at(w.finalizeFrom), closes: at(w.finalizeBy) } : {}) };

  async function steps(): Promise<Said> {
    const keep = (x: Partial<Reg>) => { r = { ...r, ...x }; io.save(r); };
    const n = `${r.name}.csd`;
    const going = (step: 1 | 2 | 3, said: string, again = AGAIN, mins?: number): Said => ({ state: "going", said, again, step, mins });
    const restart = (why: string): Said => {
      if ((r.tries ?? 0) >= 1) { io.save(null); return { state: "stopped", said: `${why} Getting ${n} stopped here, and nothing more is spent. You can try again.`, again: 0 }; }
      keep({ salt: newSalt(), step: "commit", at: io.now(), tries: (r.tries ?? 0) + 1, commitTx: undefined, commitH: undefined, revealTx: undefined, finalTx: undefined, raw: undefined, sentAt: undefined });
      return going(1, `${why} Starting over, once.`, 5_000);
    };
    // Sends a step: written down first, with the bytes that go out. A node that says no leaves the
    // step as it was; one that couldn't be asked leaves it written down as sent, and `nudge` below
    // sends the same bytes again.
    const send = async (ask: Ask, then: Reg["step"], id: "commitTx" | "revealTx" | "finalTx") => {
      const before = r, t = await io.build(ask);
      keep({ step: then, [id]: t.id, raw: t.raw, at: io.now(), sentAt: io.now() });
      let a: "sent" | "held" | "refused";
      try { a = await io.submit(t.raw); } catch { return; }
      if (a === "refused") { r = before; io.save(before); throw new Error("NODE_REFUSED"); }
    };
    // A step that is out and not in a block: now and then the same bytes go out again. If the node
    // will never take them (their coins went to something else), the step is made again; whatever
    // was made first can't be mined beside it, since both spend the same coins or the first's are gone.
    const nudge = async (id: Hex, back: Reg["step"]): Promise<boolean> => {
      if (!r.raw || io.now() - (r.sentAt ?? r.at) < RESEND) return false;
      let a: "sent" | "held" | "refused";
      try { a = await io.submit(r.raw); } catch { return false; }
      if (a !== "refused") { keep({ sentAt: io.now() }); return false; }
      if (await io.heightOf(id)) return false;       // it landed in between
      keep({ step: back, raw: undefined, sentAt: undefined, at: io.now() });
      return true;
    };

    try {
      const tip = tipNow = await io.tip();
      const left = (blocks: number) => Math.max(1, Math.round((blocks * MINE) / 60_000));
      if (r.step === "commit") {
        await send({ app: record(c.nameCommitRecord({ commit: c.nameCommit(r.name, r.salt, r.owner) }), c.DOMAIN, tip), fee: io.fee() }, "committed", "commitTx");
        return going(1, `Getting ${n}: step 1 of 3, a sealed claim.`, AGAIN, left(w.finalizeFrom + 2));
      }
      if (r.step === "committed") {
        const h = await io.heightOf(r.commitTx!);
        if (h) { keep({ step: "reveal", commitH: h, raw: undefined, sentAt: undefined, at: io.now() }); return going(2, `Getting ${n}: step 2 of 3.`, 1_000); }
        if (io.now() - r.at > NEVER_LANDED) return restart("The first step didn't go through.");
        if (await nudge(r.commitTx!, "commit")) return going(1, `Getting ${n}: step 1 of 3, sending it again.`, 1_000);
        return going(1, `Getting ${n}: step 1 of 3, waiting for the next block.`, AGAIN, left(w.finalizeFrom + 1));
      }
      const commitH = r.commitH!;
      if (r.step === "reveal") {
        if (tip + 1 > commitH + w.revealBy) return restart("Step 2 came too late.");
        await send({ app: record(c.nameClaim({ name: r.name, salt: r.salt }), c.DOMAIN, tip), fee: io.fee() }, "revealed", "revealTx");
        return going(2, `Getting ${n}: step 2 of 3, claiming it.`, AGAIN, left(commitH + w.finalizeFrom - tip));
      }
      if (r.step === "revealed") {
        const h = await io.heightOf(r.revealTx!);
        if (h && h > commitH + w.revealBy) return restart("Step 2 landed too late.");
        if (h) { keep({ step: "finalize", raw: undefined, sentAt: undefined, at: io.now() }); return going(3, `Getting ${n}: step 3 of 3.`, 1_000); }
        if (tip > commitH + w.revealBy) return restart("Step 2 didn't land in time.");
        if (await nudge(r.revealTx!, "reveal")) return going(2, `Getting ${n}: step 2 of 3, sending it again.`, 1_000);
        return going(2, `Getting ${n}: step 2 of 3, waiting for the next block.`, AGAIN, left(commitH + w.finalizeFrom - tip));
      }
      if (r.step === "finalize") {
        if (tip > commitH + w.finalizeBy) return restart("The last step's time ran out.");
        if (tip < commitH + w.finalizeFrom) {
          const mins = left(commitH + w.finalizeFrom - tip);
          return going(3, `Getting ${n}: step 3 of 3 in about ${mins} ${mins === 1 ? "minute" : "minutes"}, once nobody can claim it first.`, AGAIN, mins);
        }
        // the reservation as the network's own records say, read from a node: a name server may not
        // list a name until it is finished
        const st = await io.reservation(r.name, commitH, tip);
        const ok = c.finalizeWinnerCheck(st as any, r.owner, commitH, tip);
        if (!ok.safe) {
          const why = String(ok.reason ?? "");
          if (/earlier committer won/.test(why)) { io.save(null); return { state: "lost", said: `Someone else claimed ${n} a moment before you did, so it's theirs. Nothing was paid for the name. Try another one.`, again: 0 }; }
          if (/already registered to you/.test(why)) { keep({ step: "finalized", at: io.now() }); return going(3, `Getting ${n}: step 3 of 3.`, 1_000); }
          if (/window has closed/.test(why)) return restart("The last step's time ran out.");
          // not shown yet, or not as ours to pay for: nothing is paid until the records say it is
          return going(3, `Getting ${n}: step 3 of 3, waiting for the network to show step 2.`);
        }
        await send({ app: record(c.nameFinalize({ name: r.name, salt: r.salt }), c.DOMAIN, tip), fee: io.fee(), pay: { to: c.TREASURY_ADDR as Hex, value: c.nameRegFee(r.name, tip + 30) } }, "finalized", "finalTx");
        return going(3, `Getting ${n}: step 3 of 3, paying for the year.`, AGAIN, 2);
      }
      // finalized: ours once the network's records say so. A payment that is out can't be taken
      // back, so nothing starts over from here: it waits, and after a long while says how it stands.
      const st: any = await io.reservation(r.name, commitH, tip).catch(() => null);
      if (st && !st.pending && String(st.owner).toLowerCase() === r.owner) { io.save(null); return { state: "done", said: `${n} is yours, for a year.`, again: 0 }; }
      const landed = r.finalTx ? await io.heightOf(r.finalTx) : 1;
      if (tip > commitH + w.finalizeBy + GIVE_UP || (landed && tip > commitH + w.finalizeBy + 6)) {
        io.save(null);
        return { state: "stopped", said: landed ? `Getting ${n} didn't finish: the network's records don't show it as yours. Look the name up before trying again.`
          : `The last step for ${n} never made it into a block. Look the name up later before trying again.`, again: 0 };
      }
      if (!landed && await nudge(r.finalTx!, "finalize")) return going(3, `Getting ${n}: step 3 of 3, sending it again.`, 1_000);
      return going(3, `Getting ${n}: step 3 of 3, waiting for the next block.`, AGAIN, 2);
    } catch (e: any) {
      const m = String(e?.message ?? e);
      if (/NOT_ENOUGH_CSD|WAIT_FOR_BLOCK/.test(m)) return { state: "low", said: `Getting ${n} is waiting: there isn't enough left for the next step. If you just wrote something, it goes on by itself in a minute; otherwise top up.`, again: AGAIN };
      return { state: "going", said: `Getting ${n}: couldn't reach the network just now. It keeps trying.`, again: AGAIN };
    }
  }
}

// A reservation as the network's own records say: every CairnX record from a little before the
// commit up to now, from a node, replayed by Cairn's own resolver. Enough for a name that was
// free: any rival that could win had to commit within the contest's 8 blocks before ours.
// `events` is the node's `/events/cairnx:v1/<from>/<count>`, each event already checked to be the
// transaction it claims to be and turned into the resolver's event (cns.ts).
export async function reservationFrom(events: (from: number, count: number) => Promise<unknown[]>, name: string, commitH: number, tip: number): Promise<unknown> {
  const c = await core();
  const from = Math.max(0, commitH - c.REG_COMMIT_MAX_BLOCKS - 2);
  const names = c.resolve((await events(from, Math.min(2000, tip - from + 1))) as any, tip).names as Record<string, unknown>;
  return Object.prototype.hasOwnProperty.call(names, name) ? names[name] : undefined;
}

// `tick`'s world, for a key this page holds: its coins and the node it reads the network through.
// `sent`: told of each transaction as it goes out, for whoever keeps the balance shown.
export function ioOf(o: { api: Pick<Node, "tip" | "utxos" | "submit" | "activity">; node: NodeSource; key: AnyKey; fee: () => bigint; rules: () => Rules | null;
  save: (r: Reg | null) => void; sent?: (tx: Tx) => void; now?: () => number }): Io {
  return {
    tip: async () => (await o.api.tip()).height,
    fee: o.fee,
    now: o.now ?? (() => Date.now()),
    save: o.save,
    build: async ask => {
      const coins = await o.api.utxos(o.key.addr20);
      const tx = ask.pay ? buildSplitTx(coins, o.key, [ask.pay], ask.fee, ask.app, o.rules()) : buildAppTx(coins, o.key, ask.app, ask.fee, o.rules());
      return { id: txid(tx).toLowerCase() as Hex, raw: bytesToHex(serializeTx(tx)) };
    },
    submit: async raw => {
      const tx = deserializeTx(hexToBytes(raw));
      try { await o.api.submit(tx); o.sent?.(tx); return "sent"; }
      catch (e: any) {
        const m = String(e?.message ?? e);
        if (/already present/i.test(m)) return "held";
        // couldn't be asked, or couldn't answer: that says nothing about the transaction
        if (e instanceof TypeError || /^NODE_\d|fetch|network|timeout|timed out|abort|did not finish|busy/i.test(m)) throw e;
        return "refused";
      }
    },
    heightOf: async id => {
      const t = (await o.api.activity(o.key.addr20, 60)).find(a => String(a.txid).toLowerCase() === id.toLowerCase());
      return t && t.height > 0 ? t.height : null;
    },
    reservation: (name, commitH, tip) => reservationFrom((from, count) => eventsFrom(o.node, from, count), name, commitH, tip),
  };
}
