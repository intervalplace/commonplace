// The public nodes, one after another: the built site with its first node out of reach has to read
// through the next, and say so only when none answers. Each node is stood in for here (the stand-in
// node of the tests); nothing leaves this machine.
//
//   npm run build
//   NODE_PATH=$(npm root -g) npx tsx scripts/e2e-nodes.mts
import { createRequire } from "node:module";
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fakeChain } from "../test/fakechain.mts";

const { chromium } = createRequire(import.meta.url)("playwright");
const PORT = 3112, SITE = `http://localhost:${PORT}`;
const root = new URL("../out/", import.meta.url).pathname;
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2" };
const check = (ok: unknown, what: string) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log("ok  " + what); };
const LIST = (process.env.NEXT_PUBLIC_CSD_APIS ?? (await readFile(new URL("../.env.production", import.meta.url), "utf8")).split("\n").find(l => l.startsWith("NEXT_PUBLIC_CSD_APIS="))!.split("=")[1]).split(",");
const web = LIST.filter(n => n.startsWith("https://"));
check(web.length >= 3 && new Set(web.map(n => new URL(n).hostname.split(".").slice(-2).join("."))).size >= 2, `the release lists ${web.length} nodes by web address: ${web.map(n => new URL(n).host).join(", ")}`);

const chain = fakeChain();
const empty: [RegExp, unknown][] = [[/^\/proposals\//, { proposals: [] }], [/^\/top\//, { items: [] }], [/^\/domains$/, { domains: [] }], [/^\/(recent|attestations)\//, { items: [] }]];
const server = http.createServer(async (req, res) => {
  let file = join(root, normalize(decodeURIComponent(new URL(req.url!, SITE).pathname)).replace(/^(\.\.[/\\])+/, ""));
  try { if ((await stat(file)).isDirectory()) file = join(file, "index.html"); } catch { file = join(root, "404.html"); }
  try { const b = await readFile(file); res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }); res.end(b); } catch { res.writeHead(404); res.end("not found"); }
}).listen(PORT);

const browser = await chromium.launch();
// a visit with these nodes answering (by host) and every other address out of reach
async function visit(up: string[]) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const page = await ctx.newPage();
  const asked: string[] = [];
  await page.route((u: URL) => u.origin !== SITE, async (route: any) => {
    const u = new URL(route.request().url());
    if (web.some(n => new URL(n).host === u.host)) asked.push(u.host);
    if (!up.includes(u.host)) return route.abort("connectionrefused");
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET, POST, OPTIONS" };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    let r = await chain.fetch(`http://node${u.pathname}${u.search}`, { method: route.request().method(), body: route.request().postData() ?? undefined });
    if (r.status === 404) { const e = empty.find(([re]) => re.test(u.pathname)); if (e) r = new Response(JSON.stringify(e[1]), { status: 200 }); }
    return route.fulfill({ status: r.status, headers: { ...cors, "content-type": "application/json" }, body: await r.text() });
  });
  await page.goto(`${SITE}/#/topics`);
  return { page, asked, close: () => ctx.close() };
}
const reading = async (page: any) => { await page.getByRole("button", { name: "Details" }).click().catch(() => {}); return (await page.locator(".cp-nodebtn").innerText().catch(() => "")).trim(); };
const out = (page: any) => page.locator("text=Can't reach the network just now").count();
const settle = async (page: any, ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { if ((await page.locator("text=No topics yet").count()) && !(await out(page))) return true; await new Promise(r => setTimeout(r, 250)); } return false; };

const [first, second, third] = web.map(n => new URL(n).host);
{
  const v = await visit([first, second, third]);
  check(await settle(v.page, 15_000) && (await reading(v.page)) === first, `with every node up, the page reads through the first (${first})`);
  check(!v.asked.includes(second) && !v.asked.includes(third), "and asks nothing of the others");
  await v.close();
}
{
  const v = await visit([second, third]);
  check(await settle(v.page, 20_000), `with ${first} out of reach, the page still reads`);
  check((await reading(v.page)) === second, `through the next on the list (${second})`);
  await v.close();
}
{
  const v = await visit([third]);
  check(await settle(v.page, 25_000) && (await reading(v.page)) === third, `with the first two out of reach, through the third (${third})`);
  await v.close();
}
{
  const v = await visit([]);
  const end = Date.now() + 45_000; let said = 0;
  while (Date.now() < end && !(said = await out(v.page))) await new Promise(r => setTimeout(r, 500));
  check(said > 0, "with none answering, it says it can't reach the network, and only then");
  await v.close();
}
await browser.close(); server.close();
console.log("\nall passed");
