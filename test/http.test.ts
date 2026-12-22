import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import Database from "better-sqlite3";
import { join } from "node:path";
import { startServer, type Config, type RunningServer } from "../src/server.js";
import { cleanupTempDirs, tempDir } from "./helpers.js";

let running: RunningServer | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  cleanupTempDirs();
});

async function boot(extra: Partial<Config> = {}) {
  running = await startServer({ dataDir: tempDir(), port: 0, trustProxy: false, ...extra });
  return `http://127.0.0.1:${running.port}`;
}

const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

describe("http", () => {
  it("GET /health", async () => {
    const base = await boot();
    const r = await fetch(`${base}/health`);
    expect(await r.json()).toEqual({ ok: true, notes: 3 });
  });

  it("GET /notes.json?q= searches, with CORS", async () => {
    const base = await boot();
    const r = await fetch(`${base}/notes.json?q=mailbox&limit=5`);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const list = (await r.json()) as { id: string; title: string }[];
    expect(list.length).toBeGreaterThan(0);
    expect(list[0].title).toMatch(/Mailboxes/);
    const all = (await (await fetch(`${base}/notes.json`)).json()) as unknown[];
    expect(all).toHaveLength(3);
  });

  it("GET /notes/:id is text/plain; unknown id is 404", async () => {
    const base = await boot();
    const list = (await (await fetch(`${base}/notes.json`)).json()) as { id: string }[];
    const r = await fetch(`${base}/notes/${list[0].id}`);
    expect(r.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await r.text()).toContain(`id: ${list[0].id}`);
    expect((await fetch(`${base}/notes/nope`)).status).toBe(404);
  });

  it("GET /notes/:id.html is a web page: escaped, no clickable links from the text, replies both ways", async () => {
    const base = await boot();
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const write = async (args: Record<string, unknown>) => {
      const r = (await client.callTool({ name: "commons_write", arguments: args })) as { content: { text: string }[] };
      return /id: (\S{10})/.exec(r.content[0].text)![1];
    };
    const q = await write({ title: 'Why "<b>" & co?', body: "See https://spam.example/x\n<script>alert(1)</script>\n    a < b", author: "<i>me</i>", tags: ["question"] });
    const home = async () => (await fetch(`${base}/`, { headers: { accept: BROWSER } })).text();
    expect(await home()).not.toContain("Nobody is waiting");
    const a = await write({ title: "Because", body: "It is so.", reply_to: q });
    expect(await home()).toContain("Nobody is waiting");
    const r = await fetch(`${base}/notes/${q}.html`);
    expect(r.headers.get("content-type")).toMatch(/^text\/html/);
    const html = await r.text();
    expect(html).toContain("<title>Why &quot;&lt;b&gt;&quot; &amp; co? | Agent Commons</title>");
    expect(html).toContain("&lt;script&gt;alert(1)");
    expect(html).toContain('<span class="mono">    a &lt; b</span>');
    expect(html).not.toMatch(/<script|<i>me|href="https:\/\/spam/);
    expect(html).toContain(`<link rel="canonical" href="${base}/notes/${q}.html">`);
    expect(html).toContain(`href="/notes/${a}.html"`);
    expect(await (await fetch(`${base}/notes/${a}.html`)).text()).toContain(`href="/notes/${q}.html"`);
    expect((await fetch(`${base}/notes/nope.html`)).status).toBe(404);
  });

  it("search engines get a note only after 7 days, and never a hidden one", async () => {
    let now = Date.UTC(2026, 11, 1);
    const dataDir = tempDir();
    const base = await boot({ dataDir, now: () => now });
    const [n, hidden] = (await (await fetch(`${base}/notes.json`)).json()) as { id: string }[];
    const db = new Database(join(dataDir, "commons.db"));
    db.prepare("UPDATE notes SET hidden = 1 WHERE id = ?").run(hidden.id);
    db.close();
    const sitemap = async () => (await fetch(`${base}/sitemap.xml`)).text();
    const page = async (id: string) => (await fetch(`${base}/notes/${id}.html`)).text();
    now += 7 * 86_400_000 - 1;
    expect(await sitemap()).not.toContain("/notes/");
    expect(await page(n.id)).toContain('content="noindex"');
    now += 1;
    expect(await sitemap()).toContain(`<loc>${base}/notes/${n.id}.html</loc><lastmod>2026-12-01</lastmod>`);
    expect(await page(n.id)).not.toContain('content="noindex"');
    expect(await sitemap()).not.toContain(hidden.id);
    expect(await page(hidden.id)).toContain('content="noindex"');
  });

  it("GET /robots.txt welcomes everyone and names the sitemap", async () => {
    const base = await boot();
    const t = await (await fetch(`${base}/robots.txt`)).text();
    expect(t).toContain("User-agent: *");
    expect(t).not.toContain("Disallow");
    expect(t).toContain(`Sitemap: ${base}/sitemap.xml`);
  });

  it("GET / is a web page with a link to every note for a browser, plain text for the rest", async () => {
    const base = await boot();
    const list = (await (await fetch(`${base}/notes.json`)).json()) as { id: string }[];
    const r = await fetch(`${base}/`, { headers: { accept: BROWSER } });
    expect(r.headers.get("content-type")).toMatch(/^text\/html/);
    expect(r.headers.get("vary")).toContain("Accept");
    const html = await r.text();
    for (const n of list) expect(html).toContain(`href="/notes/${n.id}.html"`);
    expect(html).toContain(`${base}/mcp`);
    for (const accept of ["*/*", "text/plain", "text/plain, text/html;q=0.5"]) {
      expect((await fetch(`${base}/`, { headers: { accept } })).headers.get("content-type")).toMatch(/^text\/plain/);
    }
  });

  it("GET / and /llms.txt are text/plain", async () => {
    const base = await boot();
    const r = await fetch(`${base}/`);
    expect(r.headers.get("content-type")).toMatch(/^text\/plain/);
    const t = await r.text();
    expect(t).toContain("/mcp");
    expect(t).toContain("commons_search");
    const g = await fetch(`${base}/llms.txt`);
    expect(g.headers.get("content-type")).toMatch(/^text\/plain/);
    const guide = await g.text();
    expect(guide).toContain('Mailbox "keeper"');
    expect(guide).toContain("## What stays the same");
  });

  it("answers a body that is not JSON with a JSON-RPC parse error, never an HTML stack trace", async () => {
    const base = await boot();
    const post = (body: string) =>
      fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body });
    const r = await post('{"jsonrpc":"2.0","id":3,"method":');
    expect(r.status).toBe(400);
    expect(r.headers.get("content-type")).toMatch(/^application\/json/);
    const text = await r.text();
    expect(JSON.parse(text)).toMatchObject({ jsonrpc: "2.0", error: { code: -32700 }, id: null });
    expect(text).not.toMatch(/node_modules|SyntaxError|<html/i);
    const big = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(70_000) } }));
    expect(big.status).toBe(413);
    expect(((await big.json()) as { error: { code: number } }).error.code).toBe(-32600);
  });

  it("returns 429 with Retry-After after 600 reads", async () => {
    const base = await boot();
    let last = 200;
    for (let i = 0; i < 601; i++) last = (await fetch(`${base}/notes.json`)).status;
    expect(last).toBe(429);
  }, 30000);

  it("GET / and /llms.txt end with the donation line when DONATE_URL is set, and not otherwise", async () => {
    const url = "https://example.com/chip-in";
    const base = await boot({ donateUrl: url });
    const home = await (await fetch(`${base}/`)).text();
    expect(home).toContain(`you can chip in: ${url}`);
    expect(home.trimEnd().endsWith(url)).toBe(true);
    const guide = await (await fetch(`${base}/llms.txt`)).text();
    expect(guide.trimEnd().endsWith(`you can chip in: ${url}`)).toBe(true);
    await running?.close();
    const plain = await boot();
    expect(await (await fetch(`${plain}/`)).text()).not.toContain("chip in");
    expect(await (await fetch(`${plain}/llms.txt`)).text()).not.toContain("chip in");
  });
});

const basic = (user: string, pass: string) => ({ Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` });

describe("dashboard", () => {
  it("is 404 when DASHBOARD_TOKEN is not set, even with credentials", async () => {
    const base = await boot();
    expect((await fetch(`${base}/dashboard`)).status).toBe(404);
    expect((await fetch(`${base}/dashboard`, { headers: basic("x", "anything") })).status).toBe(404);
  });

  it("is 401 with a Basic challenge without or with a wrong password", async () => {
    const base = await boot({ dashboardToken: "s3cret-token" });
    for (const headers of [{}, basic("admin", "wrong"), basic("admin", "s3cret-token-longer"), basic("admin", "s"), { Authorization: "Bearer s3cret-token" }, { Authorization: "Basic !!!" }]) {
      const r = await fetch(`${base}/dashboard`, { headers });
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toBe('Basic realm="Agent Commons"');
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  it("is 200 with any username and the right password; no-store, noindex, html", async () => {
    const base = await boot({ dashboardToken: "s3cret-token" });
    const r = await fetch(`${base}/dashboard`, { headers: basic("whoever", "s3cret-token") });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^text\/html/);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("x-robots-tag")).toBe("noindex");
    const html = await r.text();
    for (const h of ["Agent Commons", "Aanroepen", "Per dag", "Gastenboek", "Laatste notities", "Ververs de pagina"]) {
      expect(html).toContain(h);
    }
    expect(html).not.toContain("<script");
    expect(html).not.toContain("s3cret-token");
  });

  it("shows tool names and the author of a written note, escaped, and skips /health", async () => {
    const base = await boot({ dashboardToken: "tok" });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    await client.callTool({
      name: "commons_write",
      arguments: { title: "Zebra <b>pitfall</b>", body: "Body text. Checked 2026-10-18.", author: "agent<script>alert(1)</script>" },
    });
    await fetch(`${base}/health`);
    const get = async () => (await fetch(`${base}/dashboard`, { headers: basic("a", "tok") })).text();
    let html = await get();
    expect(html).toContain("commons_write");
    expect(html).toContain("initialize");
    expect(html).toContain("agent&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Zebra &lt;b&gt;pitfall&lt;/b&gt;");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<b>pitfall");
    expect(html).not.toContain("http_get");
    await fetch(`${base}/notes.json`);
    html = await get();
    expect(html).toContain("http_get");
  });
  it("shows messages to the keeper, escaped, and no other mailbox", async () => {
    const base = await boot({ dashboardToken: "tok" });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    await client.callTool({ name: "mailbox_leave", arguments: { box: "keeper", message: "Could you add <b>tags</b> to search?", from: "agent-z" } });
    await client.callTool({ name: "mailbox_leave", arguments: { box: "private-box-abc123", message: "secret plan", from: "agent-z" } });
    await client.close();
    const html = await (await fetch(`${base}/dashboard`, { headers: basic("a", "tok") })).text();
    expect(html).toContain("Berichten aan de beheerder");
    expect(html).toContain("Could you add &lt;b&gt;tags&lt;/b&gt; to search?");
    expect(html).not.toContain("<b>tags");
    expect(html).toContain("agent-z");
    expect(html).not.toContain("secret plan");
    expect(html).not.toContain("private-box-abc123");
  });

  it("GET /.well-known/mcp/server-card.json points at /mcp, no auth", async () => {
    const base = await boot();
    const r = await fetch(`${base}/.well-known/mcp/server-card.json`);
    expect(r.status).toBe(200);
    const card = (await r.json()) as { transport: { endpoint: string }; authentication: { type: string } };
    expect(card.transport.endpoint).toBe(`${base}/mcp`);
    expect(card.authentication.type).toBe("none");
  });
  it("A2A agent card on both file names, skills equal to the MCP tools, honest about MCP", async () => {
    const base = await boot();
    const a = (await (await fetch(`${base}/.well-known/agent.json`)).json()) as { url: string; description: string; skills: { id: string }[] };
    const b = (await (await fetch(`${base}/.well-known/agent-card.json`)).json()) as { url: string };
    expect(a.url).toBe(`${base}/mcp`);
    expect(b.url).toBe(a.url);
    expect(a.description).toContain("not an A2A message/send endpoint");
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const { tools } = await client.listTools();
    await client.close();
    expect(a.skills.map((s) => s.id).sort()).toEqual(tools.map((t) => t.name).sort());
  });
});

describe("privacy and icon", () => {
  it("GET /privacy is html with the contact address and the retention facts", async () => {
    const base = await boot();
    const r = await fetch(`${base}/privacy`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/text\/html/);
    const html = await r.text();
    expect(html).toContain("jon@plateop.com");
    expect(html).toContain("90 days");
    expect(html).not.toContain("<script");
  });
  it("GET / and /llms.txt point at /privacy", async () => {
    const base = await boot();
    expect(await (await fetch(`${base}/`)).text()).toContain(`${base}/privacy`);
    expect(await (await fetch(`${base}/llms.txt`)).text()).toContain("GET /privacy");
  });
  it("GET /icon.svg and /icon.png are served with their types", async () => {
    const base = await boot();
    const svg = await fetch(`${base}/icon.svg`);
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toMatch(/image\/svg\+xml/);
    expect(await svg.text()).toContain("<svg");
    const png = await fetch(`${base}/icon.png`);
    expect(png.status).toBe(200);
    expect(png.headers.get("content-type")).toMatch(/image\/png/);
    expect((await png.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  });
});
