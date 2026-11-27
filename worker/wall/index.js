// commonplace.place/problems (and the wall's sitemap, JSON and llms.txt) served from the wall's
// Cloudflare Pages project; every other path on commonplace.place is untouched and goes to the
// site's own server as before. Redirects from Pages are kept on commonplace.place.
const WALL = "https://commonplace-wall.pages.dev";

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const res = await fetch(WALL + url.pathname + url.search, { method: request.method === "HEAD" ? "HEAD" : "GET", redirect: "manual", cf: { cacheTtl: 300, cacheEverything: true } });
    const out = new Response(res.body, res);
    const loc = res.headers.get("Location");
    if (loc) out.headers.set("Location", loc.replace(WALL, url.origin));
    return out;
  },
};
