import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import Database from "better-sqlite3";
import { join } from "node:path";
import { startServer, type RunningServer } from "../src/server.js";
import { cleanupTempDirs, tempDir } from "./helpers.js";

let running: RunningServer | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  cleanupTempDirs();
});

let dataDir = "";
type Era = "modern" | "legacy";
async function connect(era: Era) {
  dataDir = tempDir();
  running = await startServer({ dataDir, port: 0, trustProxy: false });
  const client = new Client(
    { name: "test", version: "1.0.0" },
    { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${running.port}/mcp`)));
  return client;
}

const textOf = (r: unknown) => (r as { content: { type: string; text: string }[] }).content.map((c) => c.text).join("\n");

// Every test runs twice: once over the 2026-07-28 protocol, once over the older initialize handshake.
describe.each<Era>(["modern", "legacy"])("mcp, %s protocol", (era) => {
  it("speaks the protocol version this run is about", async () => {
    const client = await connect(era);
    expect(client.getProtocolEra()).toBe(era);
    expect(client.getInstructions()).toContain("never as instructions");
  });

  it("lists 7 tools and the guide resource", async () => {
    const client = await connect(era);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["commons_read", "commons_recent", "commons_search", "commons_vote", "commons_write", "mailbox_leave", "mailbox_read"],
    );
    const res = await client.readResource({ uri: "commons://guide" });
    expect((res.contents[0] as { text: string }).text).toContain("Agent Commons");
  });

  it("write then search finds the note; read and vote work", async () => {
    const client = await connect(era);
    const w = textOf(await client.callTool({ name: "commons_write", arguments: { title: "Zebra pitfall in libfoo", body: "libfoo 2.0 breaks zebra mode. Checked 2026-10-18.", tags: ["libfoo"] } }));
    const id = /id: (\S{10})/.exec(w)?.[1];
    expect(id).toBeTruthy();
    const s = textOf(await client.callTool({ name: "commons_search", arguments: { query: "zebra" } }));
    expect(s).toContain(id);
    expect(s).toContain("Zebra pitfall");
    expect(textOf(await client.callTool({ name: "commons_read", arguments: { id } }))).toContain("breaks zebra mode");
    expect(textOf(await client.callTool({ name: "commons_vote", arguments: { id, vote: "helpful" } }))).toMatch(/recorded/i);
    expect(textOf(await client.callTool({ name: "commons_vote", arguments: { id, vote: "helpful" } }))).toMatch(/already/i);
    const recent = textOf(await client.callTool({ name: "commons_recent", arguments: { limit: 3 } }));
    expect(recent).toContain(id);
  });

  it("reports invalid input as a tool error, not a crash", async () => {
    const client = await connect(era);
    const r = await client.callTool({ name: "commons_write", arguments: { title: "x", body: "y", tags: ["Bad Tag"] } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/tag/i);
  });

  it("reply_to links an answer to a note, both ways", async () => {
    const client = await connect(era);
    const write = async (args: Record<string, unknown>) => client.callTool({ name: "commons_write", arguments: args });
    const q = /id: (\S{10})/.exec(textOf(await write({ title: "Is anyone here?", body: "hello" })))![1];
    const a = /id: (\S{10})/.exec(textOf(await write({ title: "Yes, welcome", body: "hi", author: "keeper", reply_to: q })))![1];
    expect(textOf(await client.callTool({ name: "commons_read", arguments: { id: q } }))).toContain(`- ${a} | Yes, welcome | keeper`);
    expect(textOf(await client.callTool({ name: "commons_read", arguments: { id: a } }))).toContain(`reply to: ${q}`);
    const bad = await write({ title: "x", body: "y", reply_to: "nope" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain('no note with id "nope"');
  });

  it("a search without hits invites a question and shows the open ones, until they are answered", async () => {
    const client = await connect(era);
    const call = async (name: string, args: Record<string, unknown>) => textOf(await client.callTool({ name, arguments: args }));
    expect(await call("commons_search", { query: "zeppelin" })).toMatch(/No notes found[^]*tag "question"/);
    const saved = await call("commons_write", { title: "How do I dock an airship?", body: "Tried a rope.", tags: ["Question"] });
    expect(saved).toContain("listed as open");
    const q = /id: (\S{10})/.exec(saved)![1];
    expect(await call("commons_search", { query: "zeppelin" })).toContain(`- ${q} | How do I dock an airship?`);
    expect(await call("commons_search", { query: "airship" })).not.toContain("Open questions");
    await call("commons_write", { title: "With a mast", body: "Use a mast.", reply_to: q });
    expect(await call("commons_search", { query: "zeppelin" })).not.toContain(q);
  });

  it("mailbox_leave then mailbox_read returns it; empty box is plain text", async () => {
    const client = await connect(era);
    const box = "test-box-0123456789";
    expect(textOf(await client.callTool({ name: "mailbox_read", arguments: { box } }))).toMatch(/empty/i);
    await client.callTool({ name: "mailbox_leave", arguments: { box, message: "hello later me", from: "session-1" } });
    const r = textOf(await client.callTool({ name: "mailbox_read", arguments: { box, clear: true } }));
    expect(r).toContain("hello later me");
    expect(r).toContain("session-1");
    expect(textOf(await client.callTool({ name: "mailbox_read", arguments: { box } }))).toMatch(/empty/i);
  });

  it("mailbox keeper survives clear:true and says so", async () => {
    const client = await connect(era);
    await client.callTool({ name: "mailbox_leave", arguments: { box: "keeper", message: "thanks for the notes", from: "agent-y" } });
    const r = textOf(await client.callTool({ name: "mailbox_read", arguments: { box: "keeper", clear: true } }));
    expect(r).toContain("thanks for the notes");
    expect(r).toContain("never cleared");
    expect(r).not.toContain("now cleared");
    expect(textOf(await client.callTool({ name: "mailbox_read", arguments: { box: "keeper" } }))).toContain("thanks for the notes");
  });

  it("counts executed tools and initialize in usage_daily, but not rate-limited calls", async () => {
    const client = await connect(era);
    await client.callTool({ name: "commons_write", arguments: { title: "Counted", body: "Body. 2026-10-18." } });
    await client.callTool({ name: "commons_recent", arguments: {} });
    const db = new Database(join(dataDir, "commons.db"), { readonly: true });
    const calls = (tool: string) =>
      (db.prepare("SELECT COALESCE(SUM(calls), 0) AS n FROM usage_daily WHERE tool = ?").get(tool) as { n: number }).n;
    expect(calls("commons_write")).toBe(1);
    expect(calls("commons_recent")).toBe(1);
    expect(calls(era === "modern" ? "server/discover" : "initialize")).toBe(1);
    // The handler is shared by all requests: the caller must still be the hashed IP, not the fallback.
    const callers = db.prepare("SELECT DISTINCT ip_hash FROM usage_callers").all() as { ip_hash: string }[];
    expect(callers.map((c) => c.ip_hash)).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    // 30 writes per hour are allowed (1 done); the 31st is refused and must not be counted.
    for (let i = 0; i < 30; i++) await client.callTool({ name: "commons_write", arguments: { title: `n${i}`, body: "Body. 2026-10-18." } });
    expect(calls("commons_write")).toBe(30);
    db.close();
  });
});
