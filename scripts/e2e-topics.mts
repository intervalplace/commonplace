// "Other topics", the column beside a topic: it lists Commonplace's other topics and leaves out the
// frontier's, which have a place of their own (as the Topics page does). With a topic to every
// frontier problem they would fill the column. The node is stood in for here (the stand-in node of
// the tests); nothing leaves this machine.
//
//   npm run build
//   NODE_PATH=$(npm root -g) npx tsx scripts/e2e-topics.mts
import { createRequire } from "node:module";
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fakeChain } from "../test/fakechain.mts";

const { chromium } = createRequire(import.meta.url)("playwright");
const PORT = 3113, SITE = `http://localhost:${PORT}`;
const root = new URL("../out/", import.meta.url).pathname;
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2" };
const check = (ok: unknown, what: string) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log("ok  " + what); };

// what the node holds: two topics of people's own, and the frontier with three problems
const chain = fakeChain();
const now = Math.floor(Date.now() / 1000);
const id = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const note = (n: number, domain: string, text: string) => ({ proposal_id: id(n), height: 199_000 + n, time: now - 3600 * (40 - n), domain, payload_hash: id(1000 + n), uri: `cp:${text}` });
const proposals = [
  note(1, "gardening", "Tomatoes want more sun than I gave them."),
  note(2, "gardening", "Second sowing of beans is in."),
  note(3, "bread", "A wetter dough, a hotter oven."),
  note(4, "frontier", "A note on the frontier itself."),
  note(5, "frontier.sum-of-three-cubes", "Searching up to 10^16."),
  note(6, "frontier.busy-beaver-6", "A new machine that runs long."),
  note(7, "frontier.costas-arrays-33", "Nothing found at order 33 yet."),
];
const topics = [...new Set(proposals.map(p => p.domain))];
const answers: [RegExp, (m: RegExpExecArray) => unknown][] = [
  [/^\/proposals\/(\d+)$/, () => ({ proposals })],
  [/^\/proposals\/([^/]+)\/(\d+)$/, m => ({ proposals: proposals.filter(p => p.domain === decodeURIComponent(m[1])) })],
  [/^\/domains$/, () => ({ domains: topics.map(d => ({ domain: d, proposals: proposals.filter(p => p.domain === d).length, attestations: 0 })) })],
  [/^\/top\//, () => ({ items: [] })],
  [/^\/(recent|attestations)\//, () => ({ items: [] })],
];

const server = http.createServer(async (req, res) => {
  let file = join(root, normalize(decodeURIComponent(new URL(req.url!, SITE).pathname)).replace(/^(\.\.[/\\])+/, ""));
  try { if ((await stat(file)).isDirectory()) file = join(file, "index.html"); } catch { file = join(root, "404.html"); }
  try { const b = await readFile(file); res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }); res.end(b); } catch { res.writeHead(404); res.end("not found"); }
}).listen(PORT);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
const page = await ctx.newPage();
const errors: string[] = [];
page.on("pageerror", (e: Error) => errors.push(e.message));
// every address but the site's own is answered here, by the stand-in node, or not at all
await page.route((u: URL) => u.origin !== SITE, async (route: any) => {
  const u = new URL(route.request().url());
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET, POST, OPTIONS" };
  if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
  if (route.request().method() !== "GET") return route.abort("connectionrefused");
  for (const [re, make] of answers) { const m = re.exec(u.pathname); if (m) return route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(make(m)) }); }
  const r = await chain.fetch(`http://node${u.pathname}${u.search}`);
  if (r.status === 404 && !/^\/(tip|utxos|address|tx|block|events|headers)/.test(u.pathname)) return route.abort("connectionrefused");
  return route.fulfill({ status: r.status, headers: { ...cors, "content-type": "application/json" }, body: await r.text() });
});

const column = async () => (await page.locator('aside[aria-labelledby="near"] a.cp-topiclink').allInnerTexts()).map((t: string) => t.replace(/\s*\d+\s*$/, "").trim());
const wait = async (what: () => Promise<boolean>, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await what()) return true; await new Promise(r => setTimeout(r, 250)); } return false; };

await page.goto(`${SITE}/#/t/gardening`);
check(await wait(async () => (await page.locator("text=Tomatoes want more sun").count()) > 0), "the topic's page shows its entries");
check(await wait(async () => (await column()).includes("bread")), "the column beside it lists another topic of people's own (bread)");
const beside = await column();
console.log("    the column: " + beside.join(", "));
check(!beside.some(t => t === "frontier" || t.startsWith("frontier.")), "and none of the frontier's topics");
check(!beside.includes("gardening"), "nor the topic being read");

await page.goto(`${SITE}/#/topics`);
check(await wait(async () => (await page.locator("text=gardening").count()) > 0), "the Topics page lists gardening");
const listed = (await page.locator("a.cp-topiclink, a[href^='#/t/']").allInnerTexts()).join(" | ");
check(!/frontier\./.test(listed), "and leaves the frontier's problems out too, as before");

await page.goto(`${SITE}/#/t/${encodeURIComponent("frontier.busy-beaver-6")}`);
check(await wait(async () => (await page.locator("text=A new machine that runs long").count()) > 0), "a frontier topic still opens by its address");
check(errors.length === 0, `no script errors${errors.length ? ": " + errors.join("; ") : ""}`);

await browser.close(); server.close();
console.log("\nall passed");
