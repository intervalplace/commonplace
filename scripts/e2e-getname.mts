// Gets a .csd name through the built site in a phone-sized browser, against the stand-in node of
// the tests (test/fakechain.mts): a look-up of a free name, one tap, the three steps as blocks are
// made, the page closed and opened again in the middle, a second tab open beside it, signed out
// and back in, and the name at the end by Cairn's own resolver. Nothing leaves this machine.
// The browser's clock is moved on two minutes with every block, so the bar and the time left are
// what a person would see over the 25 minutes.
//
//   npm run build
//   NODE_PATH=$(npm root -g) npx tsx scripts/e2e-getname.mts [out dir]
//
// It runs the build as released: the page is told to read through the stand-in the way a visitor
// chooses a node of their own (kept in the browser's storage).
//
// A real local test network can't stand in here: the names' rules for sealed registration start
// at heights no local network reaches, and the stand-in begins above them. It has no headers to
// prove anything by, so what the page shows of a name is "not checked" throughout; the steps and
// what they send are what this run is about.
import { createRequire } from "node:module";
import http from "node:http";
import { readFile, stat, mkdir } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import * as core from "@inversealtruism/cairnx-core";
import { COIN, bytesToHex, keyFromPrivate, type Hex } from "../src/csd";
import { eventsFrom } from "../src/cns";
import { fakeChain } from "../test/fakechain.mts";

const { chromium, devices } = createRequire(import.meta.url)("playwright");
const out = process.argv[2] ?? "e2e-shots";
await mkdir(out, { recursive: true });
const PORT = 3111, SITE = `http://localhost:${PORT}`;
const root = new URL("../out/", import.meta.url).pathname;
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2", ".txt": "text/plain" };
const check = (ok: unknown, what: string) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log("ok  " + what); };

const chain = fakeChain();
const priv = new Uint8Array(32).fill(41), key = keyFromPrivate(priv), me = key.addr20.toLowerCase() as Hex;
chain.fund(me, 3n * COIN);                        // not enough for a name yet
const TREASURY = core.TREASURY_ADDR as Hex;
// what a node answers that has nothing to list
const empty: [RegExp, unknown][] = [[/^\/proposals\//, { proposals: [] }], [/^\/top\//, { items: [] }], [/^\/domains$/, { domains: [] }], [/^\/(recent|attestations)\//, { items: [] }]];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url!, SITE);
  if (url.pathname.startsWith("/node/")) {
    let body = ""; for await (const c of req) body += c;
    const p = url.pathname.slice(5);
    let r = await chain.fetch(`http://node${p}${url.search}`, { method: req.method, body });
    if (r.status === 404) { const e = empty.find(([re]) => re.test(p)); if (e) r = new Response(JSON.stringify(e[1]), { status: 200 }); }
    res.writeHead(r.status, { "content-type": "application/json" }); res.end(await r.text());
    return;
  }
  let file = join(root, normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, ""));
  try { if ((await stat(file)).isDirectory()) file = join(file, "index.html"); } catch { file = join(root, "404.html"); }
  try { const b = await readFile(file); res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }); res.end(b); } catch { res.writeHead(404); res.end("not found"); }
}).listen(PORT);

const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices["iPhone 13"] });
await ctx.clock.install();
// a block, and the two minutes it takes
const block = async (n = 1) => { for (let i = 0; i < n; i++) { chain.mine(); await ctx.clock.runFor(120_000); } };
// signed in with a key this page holds, the way a tab that reloads finds it (a passkey or a wallet
// signature makes such a key; here it is put where the page keeps it for the tab)
// ("test.out" in the browser's storage: the next page opened has no key, as a new tab has none
// until the person signs in.) The screen lock is counted, not taken.
await ctx.addInitScript((k: string) => {
  localStorage.setItem("commonplace.node", "/node");
  if (localStorage.getItem("test.out")) sessionStorage.removeItem("commonplace.key1"); else sessionStorage.setItem("commonplace.key1", k);
  (window as any).__screen = 0;
  const W = (window as any).WakeLock;
  if (W) W.prototype.request = async () => { (window as any).__screen++; return { release: async () => {} }; };
}, bytesToHex(priv));
const errors: string[] = [], asked = new Set<string>();
async function open(hash: string) {
  const page = await ctx.newPage();
  // Cairn's server knows nothing of the name (its answer for a name nobody has registered);
  // everything else off this machine is refused
  await page.route((u: URL) => u.origin !== SITE, (route: any) => {
    const u = new URL(route.request().url());
    asked.add(`${route.request().method()} ${u.origin}`);
    return /cairn-substrate\.com$/.test(u.hostname) && /name-history/.test(u.pathname) ? route.fulfill({ status: 404, contentType: "application/json", body: "{}" }) : route.abort();
  });
  page.on("pageerror", (e: Error) => errors.push(e.message));
  await page.goto(`${SITE}/${hash}`);
  return page;
}
const poke = (page: any) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const card = (page: any) => page.locator(".cp-name-card").first();
const seen: string[] = [];             // every state of the card a person saw
const said = async (page: any) => { const t = (await card(page).innerText()).replace(/\s+/g, " "); seen.push(t); return t; };
const bar = async (page: any) => Number(await page.locator(".cp-name-bar").getAttribute("aria-valuenow"));
const until = async (what: string, pred: () => Promise<boolean> | boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return; await new Promise(r => setTimeout(r, 150)); }
  throw new Error(`timed out: ${what}`);
};
// (a moment on the browser's clock first, so the bar has finished moving to where it is)
const shot = async (page: any, name: string) => { await ctx.clock.runFor(1500); await page.screenshot({ path: join(out, name) }); };
const reg = (page: any) => page.evaluate(() => JSON.parse(localStorage.getItem("commonplace.getname1") ?? "null"));
const records = (t: string) => [...chain.mempool.values(), ...chain.mined.map(m => m.tx)].filter(tx => tx.app.kind === "propose" && tx.app.uri.includes(`"t":"${t}"`)).length;

// ── a free name, and too little to get it ──────────────────────────────────
let page = await open("#/n/alice");
await page.waitForSelector("text=Nobody holds");
await until("the fee and the balance", async () => /worth/.test(await said(page)) && /Top up/.test(await said(page)));
check(/for a year, for about 23 posts' worth \(5\.75 CSD\)/.test(await said(page)), `a free name says what a year costs: "${await said(page)}"`);
check(await page.locator("button:has-text('Get alice.csd')").isDisabled() && /Top up, and it can go ahead/.test(await said(page)), "with too little, it can't be started, and topping up is offered");
await shot(page, "name-1-short.png");
chain.fund(me, 17n * COIN);
await page.reload(); await page.waitForSelector("text=Nobody holds");
await until("the balance to show", async () => page.locator("button:has-text('Get alice.csd')").isEnabled());
check(/about 25 minutes/.test(await said(page)), "with enough, it says how long it takes and that the page has to be open");
await shot(page, "name-2-free.png");

// ── one tap ────────────────────────────────────────────────────────────────
await page.locator("button:has-text('Get alice.csd')").tap();
await until("step 1 to go out", () => chain.mempool.size === 1);
await until("the card to say so", async () => /About 26 minutes left\. Keep Commonplace open/.test(await said(page)));
check(records("ncommit") === 1, "one tap sends step 1");
const bar1 = await bar(page);
check(bar1 <= 5, `the card is a bar, just begun (${bar1}%), and how long is left: "${await said(page)}"`);
await shot(page, "name-3-step1.png");
check((await page.evaluate(() => (window as any).__screen)) >= 1, "and the page asks for the screen to stay on");

// a second tab open beside it, and the page left and come back to: still one of each step
const second = await open("#/");
await second.waitForSelector(".cp-welcome");
check(/Getting alice\.csd/.test(await second.locator(".cp-welcome").first().innerText()), `every other page says a name is being got: "${(await second.locator(".cp-welcome").first().innerText()).replace(/\s+/g, " ")}"`);
await shot(second, "name-4-elsewhere.png");
await block();
await Promise.all([poke(page), poke(second), poke(page), poke(second)]);
await until("step 2 to go out", () => chain.mempool.size === 1 && records("name") === 1);
await new Promise(r => setTimeout(r, 2500)); await Promise.all([poke(page), poke(second)]); await new Promise(r => setTimeout(r, 1500));
check(records("ncommit") === 1 && records("name") === 1 && chain.submitted.filter(s => s.said === "ok").length === 2, "with two tabs open and both prodded at once, each step went out once");
await second.close();

// ── the page is closed and opened again in the middle ──────────────────────
await page.close();
await block();
page = await open("#/n/alice");
await until("step 3 to be waited for", async () => (await reg(page))?.step === "finalize");
await until("the card", async () => /About 22 minutes left/.test(await said(page)));
const bar2 = await bar(page);
check(bar2 > bar1 && bar2 >= 10 && bar2 <= 25, `opened again, it goes on from where it was: the bar at ${bar2}%, "${await said(page)}"`);
await shot(page, "name-5-waiting.png");

// a new tab, with no key until the person signs in: it waits, and says so
const commitH = (await reg(page)).commitH as number;
await page.evaluate(() => localStorage.setItem("test.out", "1"));
await page.close();
const away = await open("#/n/alice");
await away.waitForSelector("text=It isn't finished");
check(/Sign in \(top right\) to go on/.test(await said(away)), "with nobody signed in, it says to sign in to go on");
await shot(away, "name-6-signed-out.png");
while (chain.height < commitH + 11) await block();
await poke(away); await new Promise(r => setTimeout(r, 1500));
check(records("nfinalize") === 0 && chain.submitted.length === 2, "and nothing is sent while nobody is signed in, though the last step's time has come");
await away.evaluate(() => localStorage.removeItem("test.out"));
await away.close();

// ── back in time: the payment, once, and the name ──────────────────────────
page = await open("#/n/alice");
await until("the payment to go out", () => records("nfinalize") === 1);
check([...chain.mempool.values()][0].outputs.some(o => o.addr20.toLowerCase() === TREASURY.toLowerCase() && o.value === 5n * COIN), "the last step pays the year's fee, 5 CSD, with its record");
await until("the card", async () => /About 2 minutes left/.test(await said(page)));
const bar3 = await bar(page);
check(bar3 > bar2 && bar3 >= 85 && bar3 < 100, `with the payment out the bar is nearly full (${bar3}%), and full only when the name is theirs`);
await shot(page, "name-7-paying.png");
chain.mine(); await ctx.clock.runFor(5_000);
await poke(page);
await until("the name", async () => /alice\.csd is yours, for a year/.test(await said(page)));
await shot(page, "name-8-yours.png");
const names = core.resolve((await eventsFrom({ base: "http://node", fetch: chain.fetch }, chain.height - 100, 101)) as any, chain.height).names;
const v = core.nameView(names as any, "alice");
check(v?.state === "held" && String(v.owner).toLowerCase() === me, "Cairn's own resolver says alice is held by the page's key");
check(chain.paid(TREASURY) === 5n * COIN && chain.balance(me) === 20n * COIN - 5n * COIN - 3n * 25_000_000n && records("nfinalize") === 1, "it cost the year's fee and three records");
check((await reg(page)) === null, "and nothing is kept of it any more");

// ── stopping one: nothing more goes out ────────────────────────────────────
await page.getByRole("button", { name: "OK", exact: true }).tap();
await page.goto(`${SITE}/#/n/bobby`);
await until("the next name", async () => page.locator("button:has-text('Get bobby.csd')").isEnabled().catch(() => false));
await page.locator("button:has-text('Get bobby.csd')").tap();
await until("its first step", () => records("ncommit") === 2);
await page.getByRole("button", { name: "Stop", exact: true }).tap();
check(/What it has cost so far isn't returned/.test(await said(page)), "stopping asks first, and says what it costs");
await shot(page, "name-9-stop.png");
await page.locator("button:has-text('Yes, stop')").tap();
await until("it to be forgotten", async () => (await reg(page)) === null);
await block(); await poke(page); await new Promise(r => setTimeout(r, 1500));
check(records("name") === 1 && chain.mempool.size === 0 && /Nobody holds bobby\.csd/.test(await said(page)), "stopped, its second step never goes out, and the name is as it was");
const odd = [...new Set(seen)].filter(x => /block|\bsteps?\b/i.test(x));
check(new Set(seen).size >= 8 && odd.length === 0, `nothing the card said, in ${new Set(seen).size} different states, speaks of blocks or steps${odd.length ? `: ${odd.join(" | ")}` : ""}`);
check(errors.length === 0, `no script errors (${errors.join(" | ") || "none"})`);
console.log("asked off this machine (all refused or stood in for):", [...asked].join(", ") || "nothing");

await browser.close(); server.close();
console.log("\nall passed");
