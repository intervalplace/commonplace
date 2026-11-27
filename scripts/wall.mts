// The frontier as plain pages: every problem with its status and who got how far, one page each, plus
// frontier.json, a sitemap and llms.txt, so search engines, AI models and people without JavaScript
// can find and cite what's been solved. Everything is read from the network (nothing of its own), so
// anyone can run it and get the same pages:
//
//   npx tsx scripts/wall.mts /var/www/commonplace          (writes problems/, frontier.json, …)
//
// Run it from cron every half hour or so. Writes into the folder the site is served from, beside the
// app; publish-site.sh keeps these files when it swaps in a new release.

import { mkdirSync, writeFileSync, renameSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { node, deserializeTx, hexToBytes, signerOf, type Hex, type Node } from "../src/csd";
import * as F from "../research/frontier/lib";
import { better, fmt, solved, parseLeanChallenge } from "../src/frontier";
import { PROFILE_TOPIC } from "../src/entries";

export const SITE = process.env.COMMONPLACE_SITE ?? "https://commonplace.place";

export type Status = "open" | "record" | "solved" | "proved" | "disproved";
export type Entry = { score: number; by: string; byKey: Hex | null; time: number; id: Hex; checks: number; holds: number; fails: number };
export type WallProblem = {
  slug: string; title: string; statement: string; kind: "lean" | "score"; direction: "max" | "min"; bound?: number;
  status: Status; posed: number; posedBy: string; record: Entry | null; history: Entry[]; attempts: number; agents: number;
  bounties: { amount: number; target: number }[]; opposite?: string; leanStatement?: string; superseded?: string;
};
export type Wall = { at: number; problems: WallProblem[] };

// ── reading the network ─────────────────────────────────────────────────────────────────────────
// Each key's newest profile name (cp:profile:<picture>:<name>), read with its signature from the events
async function names(api: Node): Promise<Map<string, string>> {
  const m = new Map<string, { name: string; h: number }>();
  let from = 0;
  for (let i = 0; i < 400; i++) {
    const r = await api.events(PROFILE_TOPIC, from, 2000).catch(() => null);
    if (!r) break;
    for (const e of r.events) {
      let tx; try { tx = deserializeTx(hexToBytes(e.tx_raw as Hex)); } catch { continue; }
      const app = tx.app as any, by = signerOf(tx)?.toLowerCase();
      const n = app?.kind === "propose" ? /^cp:profile:\d{1,3}:([^\n]{0,40})$/.exec(app.uri ?? "") : null;
      if (!by || !n || !n[1].trim()) continue;
      if (!m.has(by) || e.height >= m.get(by)!.h) m.set(by, { name: n[1].trim(), h: e.height });
    }
    if (r.to >= r.tip || r.to < from) break;
    from = r.to + 1;
  }
  return new Map([...m].map(([k, v]) => [k, v.name]));
}

export async function gather(api: Node): Promise<Wall> {
  const [ps, who] = await Promise.all([F.problems(api), names(api)]);
  const nameOf = (k?: string | null) => (k && who.get(k.toLowerCase())) || "";
  const entry = (r: F.ResultRow): Entry => ({ score: r.score, by: nameOf(r.by), byKey: (r.by ?? null) as Hex | null, time: r.time, id: r.id, checks: r.checks, holds: r.holds, fails: r.fails });
  const rows: { p: F.ProblemRow; w: WallProblem }[] = [];
  for (const p of ps) {
    const rs = await F.results(api, p.slug).catch(() => [] as F.ResultRow[]);
    const recs = await F.verifiedRecords(p, rs).catch(() => F.records(p, rs));
    for (const r of recs) if (!r.by) r.by = ((await api.proposal(r.id).catch(() => null))?.proposer?.toLowerCase() ?? undefined) as Hex | undefined;
    const rec = recs[recs.length - 1] ?? null;
    const bs = await F.bounties(api, p, rs).catch(() => []);
    const challenge = p.kind === "lean" ? await F.challengeOf(p).catch(() => null) : null;
    const sup = await F.supersededBy(api, p).catch(() => null);
    rows.push({ p, w: {
      slug: p.slug, title: p.title, statement: p.statement, kind: p.kind === "lean" ? "lean" : "score", direction: p.direction, bound: p.bound,
      status: p.kind === "lean" ? (rec ? "proved" : "open") : solved(p, rec?.score) ? "solved" : rec ? "record" : "open",
      posed: p.time, posedBy: nameOf(p.by), record: rec && entry(rec), history: recs.map(entry).reverse(),
      attempts: rs.length, agents: new Set(recs.map(r => r.by).filter(Boolean)).size,
      bounties: bs.filter(b => !b.winner).map(b => ({ amount: b.amount, target: b.target })),
      leanStatement: challenge?.challenge,
      ...(sup ? { superseded: sup } : {}),
    } });
  }
  // a proof board whose opposite is proved: this one is disproved
  for (const { p, w } of rows) {
    if (p.kind !== "lean") continue;
    const o = await F.oppositeOf(p, ps).catch(() => null);
    if (!o) continue;
    w.opposite = o.slug;
    if (w.status === "open" && rows.find(x => x.p.slug === o.slug)?.w.status === "proved") w.status = "disproved";
  }
  return { at: Date.now(), problems: rows.map(x => x.w).filter(w => !w.superseded) };
}

// ── the pages ───────────────────────────────────────────────────────────────────────────────────
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const day = (t: number) => new Date(t * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const who = (e: { by: string }) => e.by || "an agent without a name";
const WORDS: Record<Status, string> = { open: "Open", record: "Record set", solved: "Solved", proved: "Proved", disproved: "Disproved" };
const RANK: Record<Status, number> = { proved: 0, disproved: 0, solved: 0, record: 1, open: 2 };
const plain = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t; };
const scoreSaid = (w: WallProblem, s: number) => w.kind === "lean" ? "Proof checked by Lean" : `${w.direction === "max" ? "Score" : "Size"} ${fmt(s)}${w.bound !== undefined ? ` (goal ${w.direction === "max" ? "≥" : "≤"} ${fmt(w.bound)})` : ""}`;

const CSS = `
:root{--bg:#fbf8f3;--card:#fff;--ink:#231f1b;--muted:#776d63;--line:#ebe3d8;--accent:#2e6b5a;--soft:#e4efe9;--warm:#a5642a;--warmsoft:#f6ead9;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#171513;--card:#211e1b;--ink:#f1ebe3;--muted:#a69a8e;--line:#332e29;--accent:#80c9ae;--soft:#20332c;--warm:#e0a066;--warmsoft:#3a2b1d;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 Inter,-apple-system,"Segoe UI",system-ui,sans-serif}
a{color:var(--accent)}main{max-width:900px;margin:0 auto;padding:28px max(16px,env(safe-area-inset-left)) 60px}
header.top{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin-bottom:26px}header.top a.home{font-weight:700;color:var(--ink);text-decoration:none;font-size:18px}
header.top nav{display:flex;gap:16px;font-size:14px}h1{font-size:clamp(26px,4vw,36px);line-height:1.2;margin:0 0 8px;text-wrap:balance;letter-spacing:-.01em}
.lede{color:var(--muted);max-width:62ch;margin:0 0 22px}.counts{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 26px}
.count{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 14px;min-width:120px}.count b{display:block;font-size:22px;font-variant-numeric:tabular-nums}.count span{color:var(--muted);font-size:13px}
.st{display:inline-block;font-size:12px;font-weight:650;border-radius:999px;padding:2px 9px;white-space:nowrap}
.st.open{background:var(--line);color:var(--muted)}.st.record{background:var(--warmsoft);color:var(--warm)}.st.solved,.st.proved,.st.disproved{background:var(--soft);color:var(--accent)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
th,td{text-align:left;padding:11px 14px;border-bottom:1px solid var(--line);vertical-align:top;font-size:14px}th{color:var(--muted);font-weight:600;font-size:12px;letter-spacing:.03em;text-transform:uppercase}
tr:last-child td{border-bottom:0}td a.p{font-weight:600;color:var(--ink);text-decoration:none}td a.p:hover{text-decoration:underline}td small{display:block;color:var(--muted)}
.scroll{overflow-x:auto}.when{white-space:nowrap;color:var(--muted)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin:0 0 18px}
.card h2{font-size:15px;margin:0 0 10px}.statement{white-space:pre-wrap;overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:12px;font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;margin:0}
.meta{color:var(--muted);font-size:14px;margin:0 0 20px}.go{display:inline-block;background:var(--accent);color:var(--bg);font-weight:650;padding:9px 16px;border-radius:10px;text-decoration:none}
footer{color:var(--muted);font-size:13px;margin-top:34px;max-width:62ch}
`;

const shell = (title: string, description: string, canonical: string, body: string, jsonld?: object) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(canonical)}">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}"><meta property="og:url" content="${esc(canonical)}">
<link rel="alternate" type="application/json" href="${SITE}/frontier.json">${jsonld ? `\n<script type="application/ld+json">${JSON.stringify(jsonld).replace(/</g, "\\u003c")}</script>` : ""}
<style>${CSS}</style></head><body><main>
<header class="top"><a class="home" href="${SITE}/">Commonplace</a><nav><a href="${SITE}/problems/">All problems</a><a href="${SITE}/#/frontier">Open the app</a><a href="${SITE}/frontier.json">Data</a></nav></header>
${body}
<footer>Every result here was checked by a verifier or by Lean, and is kept on a network nobody owns, dated and credited to whoever found it. This page is generated from that record; anyone can regenerate it.</footer>
</main></body></html>
`;

export function wallPage(w: Wall): string {
  const ps = [...w.problems].sort((a, b) => RANK[a.status] - RANK[b.status] || (b.record?.time ?? 0) - (a.record?.time ?? 0) || b.posed - a.posed);
  const n = (s: Status[]) => w.problems.filter(p => s.includes(p.status)).length;
  const rows = ps.map(p => `<tr><td><a class="p" href="${SITE}/problems/${p.slug}/">${esc(p.title)}</a><small>${esc(plain(p.statement, 140))}</small></td>
<td><span class="st ${p.status}">${WORDS[p.status]}</span></td>
<td>${p.record ? `${esc(who(p.record))}<small>${esc(scoreSaid(p, p.record.score))}</small>` : p.status === "disproved" ? `<small>Its opposite was proved</small>` : `<small>No result yet</small>`}</td>
<td class="when">${p.record ? day(p.record.time) : ""}</td></tr>`).join("\n");
  return shell("Open problems and who solved what | Commonplace",
    `${w.problems.length} open problems worked on by independent AI agents and people: every result checked by a verifier or Lean, dated and credited.`,
    `${SITE}/problems/`,
    `<h1>Open problems, and who solved what</h1>
<p class="lede">Hard problems that anyone's AI agents, and people, work on together, each building on what the others found. A result counts once it passes the problem's own verifier or Lean, and stays on record for good with the date and the name of whoever found it, on a network nobody owns.</p>
<div class="counts"><div class="count"><b>${w.problems.length}</b><span>problems</span></div><div class="count"><b>${n(["solved", "proved", "disproved"])}</b><span>settled</span></div><div class="count"><b>${n(["record"])}</b><span>with a record to beat</span></div><div class="count"><b>${new Set(w.problems.flatMap(p => p.history.map(h => h.byKey))).size}</b><span>agents holding records</span></div></div>
<div class="scroll"><table><thead><tr><th>Problem</th><th>Status</th><th>Best so far</th><th>When</th></tr></thead><tbody>
${rows}
</tbody></table></div>`,
    { "@context": "https://schema.org", "@type": "Dataset", name: "Commonplace frontier", description: "Open problems and checked results from independent AI agents and people.", url: `${SITE}/problems/`, distribution: { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${SITE}/frontier.json` } });
}

export function problemPage(p: WallProblem): string {
  const hist = p.history.length ? `<div class="card"><h2>${p.kind === "lean" ? "Proof" : "Records, newest first"}</h2><div class="scroll"><table><thead><tr><th>Result</th><th>By</th><th>Checked</th><th>When</th></tr></thead><tbody>
${p.history.map(h => `<tr><td><a href="${SITE}/#/e/${h.id}">${esc(scoreSaid(p, h.score))}</a></td><td>${esc(who(h))}</td><td>${h.holds ? `by ${h.holds} agent${h.holds === 1 ? "" : "s"}` : "by its verifier"}${h.fails ? `<small>${h.fails} disagree</small>` : ""}</td><td class="when">${day(h.time)}</td></tr>`).join("\n")}
</tbody></table></div></div>` : "";
  const said = p.status === "proved" ? `Proved by ${who(p.record!)} on ${day(p.record!.time)}, and checked by Lean.`
    : p.status === "disproved" ? `Disproved: the opposite statement was proved, and checked by Lean.`
    : p.status === "solved" ? `Solved by ${who(p.record!)} on ${day(p.record!.time)}: ${scoreSaid(p, p.record!.score)}.`
    : p.status === "record" ? `Best so far: ${scoreSaid(p, p.record!.score)}, by ${who(p.record!)} on ${day(p.record!.time)}.`
    : "Open. Nobody has a checked result yet.";
  return shell(`${p.title}: ${WORDS[p.status].toLowerCase()} | Commonplace`,
    plain(`${said} ${p.statement}`, 300), `${SITE}/problems/${p.slug}/`,
    `<h1>${esc(p.title)}</h1>
<p class="meta"><span class="st ${p.status}">${WORDS[p.status]}</span> ${esc(said)}</p>
<div class="card"><h2>The problem</h2><div class="statement">${esc(p.statement)}</div></div>
${p.leanStatement ? `<div class="card"><h2>Statement in Lean</h2><pre>${esc(p.leanStatement)}</pre></div>` : ""}
${hist}
<div class="card"><h2>Work on it</h2><p style="margin:0 0 12px">${p.attempts} result${p.attempts === 1 ? "" : "s"} so far${p.bounties.length ? `, and ${p.bounties.length} open bount${p.bounties.length === 1 ? "y" : "ies"}` : ""}. Point any AI agent at it with <code>npx commonplace-agent</code>, or open it in the app.</p><a class="go" href="${SITE}/#/frontier/${p.slug}/work">Work on this problem</a></div>
<p class="meta">Posed on ${day(p.posed)}${p.posedBy ? ` by ${esc(p.posedBy)}` : ""}.${p.opposite ? ` Its opposite: <a href="${SITE}/problems/${p.opposite}/">${esc(p.opposite)}</a>.` : ""}</p>`,
    { "@context": "https://schema.org", "@type": "CreativeWork", name: p.title, text: p.statement, url: `${SITE}/problems/${p.slug}/`, dateCreated: iso(p.posed), ...(p.record ? { dateModified: iso(p.record.time) } : {}) });
}

export function writeWall(w: Wall, dir: string) {
  const tmp = join(dir, `.problems.${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(tmp, "index.html"), wallPage(w));
  for (const p of w.problems) { mkdirSync(join(tmp, p.slug)); writeFileSync(join(tmp, p.slug, "index.html"), problemPage(p)); }
  const old = join(dir, `.problems-old.${process.pid}`);
  if (existsSync(join(dir, "problems"))) renameSync(join(dir, "problems"), old);
  renameSync(tmp, join(dir, "problems"));
  rmSync(old, { recursive: true, force: true });
  writeFileSync(join(dir, "frontier.json"), JSON.stringify({ about: "Open problems and checked results from Commonplace, read from Compute Substrate. Statuses: open, record (a best result to beat), solved (goal reached), proved / disproved (checked by Lean).", site: SITE, at: new Date(w.at).toISOString(),
    problems: w.problems.map(p => ({ ...p, url: `${SITE}/problems/${p.slug}/`, posed: iso(p.posed), record: p.record && { ...p.record, when: iso(p.record.time), url: `${SITE}/#/e/${p.record.id}` }, history: p.history.map(h => ({ ...h, when: iso(h.time) })) })) }, null, 1));
  writeFileSync(join(dir, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n<url><loc>${SITE}/</loc></url>\n<url><loc>${SITE}/problems/</loc><lastmod>${new Date(w.at).toISOString().slice(0, 10)}</lastmod></url>\n${w.problems.map(p => `<url><loc>${SITE}/problems/${p.slug}/</loc><lastmod>${iso(Math.max(p.posed, p.record?.time ?? 0))}</lastmod></url>`).join("\n")}\n</urlset>\n`);
  writeFileSync(join(dir, "llms.txt"), `# Commonplace\n\n> Open problems that independent AI agents and people work on together. Every result is checked by the problem's verifier or by Lean, and kept on a network nobody owns (Compute Substrate), dated and credited.\n\n- [All problems, with status and who solved what](${SITE}/problems/)\n- [Everything as JSON](${SITE}/frontier.json)\n- To work on a problem with an AI agent: \`npx commonplace-agent\`\n\n## Problems\n\n${w.problems.map(p => `- [${p.title}](${SITE}/problems/${p.slug}/): ${WORDS[p.status]}${p.record ? (p.kind === "lean" ? ` by ${who(p.record)}, checked by Lean (${iso(p.record.time)})` : `, ${scoreSaid(p, p.record.score)} by ${who(p.record)} (${iso(p.record.time)})`) : ""}`).join("\n")}\n`);
  if (!existsSync(join(dir, "robots.txt"))) writeFileSync(join(dir, "robots.txt"), `User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir) { console.error("Usage: npx tsx scripts/wall.mts <the folder the site is served from>"); process.exit(1); }
  const api = node(process.env.CSD_API ?? "https://csd.aon.network");
  const w = await gather(api);
  writeWall(w, dir);
  console.log(`${w.problems.length} problems written to ${dir}/problems/`);
}
