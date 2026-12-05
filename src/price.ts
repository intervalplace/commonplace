// What things cost, under the rules the next block is under.
//
// Today a record costs 0.25 and a resonance 0.05, fixed by the network. From the height its rules
// change those fixed fees are gone: either costs what the node asks, 0.001 unless its operator set
// it otherwise. The page asks the node which rules apply (`node().rules()`), keeps the answer
// here, and everything that pays or counts reads it from here, so nothing has 0.25 written into it.
import { MIN_FEE_ATTEST, MIN_FEE_PROPOSE, type Rules } from "./csd";

let rules: Rules | null = null;
export const setRules = (r: Rules | null) => { rules = r; };
// the rules the next block is under, for the transaction builders (null: today's)
export const rulesNow = (): Rules | null => rules;
export const newRules = (): boolean => !!rules?.newRules;
// a record: an entry, a profile, a result
export const postFee = (): bigint => (rules?.newRules ? rules.minFeeTx : MIN_FEE_PROPOSE);
// an attestation: a resonance, a reaction, a check. Its fee is its weight.
export const likeFee = (): bigint => (rules?.newRules ? rules.minFeeTx : MIN_FEE_ATTEST);
// What an invite link can hold: enough for 2, 4, 8 and 20 posts today, and for 20, 50, 100 and
// 250 from that height. The second is what is offered first.
export const gifts = (): bigint[] => (rules?.newRules ? [2_000_000n, 5_000_000n, 10_000_000n, 25_000_000n] : [50_000_000n, 100_000_000n, 200_000_000n, 500_000_000n]);
