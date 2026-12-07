// The desktop app's write pipe (server/desktop.ts serveWritePipe), run for real in a child process:
// a write with images is one long line (#308), and lines may come split across chunks or several in one.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pipe308-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SERVER = `
import { Hono } from "hono";
import { serveWritePipe } from ${JSON.stringify(join(import.meta.dir, "..", "server", "desktop.ts"))};
const app = new Hono();
app.post("/api/echo", async (c) => { const b = await c.req.json(); return c.json({ n: b.n, size: String(b.data ?? "").length }); });
await serveWritePipe(app, { port: 1, onClose: () => setTimeout(() => process.exit(0), 1000) });
`;

test("a 15 MB line, lines split across writes and lines sharing one write each get their own answer", async () => {
  const script = join(dir, "server.ts");
  writeFileSync(script, SERVER);
  const child = Bun.spawn(["bun", script], { cwd: join(import.meta.dir, ".."), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const big = "A".repeat(15_000_000);
  const line = (id: number, n: number, data = "") => JSON.stringify({ id, method: "POST", path: "/api/echo", body: { n, data } }) + "\n";
  const t0 = performance.now();
  // The big one, written in pieces as a pipe would deliver it; then two small ones in one write, one cut in half.
  const first = line(1, 1, big);
  for (let i = 0; i < first.length; i += 65_536) child.stdin.write(first.slice(i, i + 65_536));
  const rest = line(2, 2) + line(3, 3);
  child.stdin.write(rest.slice(0, rest.length - 20));
  await child.stdin.flush();
  child.stdin.write(rest.slice(rest.length - 20));
  child.stdin.end();
  const out = await new Response(child.stdout).text();
  const ms = performance.now() - t0; // includes the 1 s the test server waits before it exits
  await child.exited;
  const replies = out.split("\n").filter((l) => l.startsWith("\u001eANVIDECK-REPLY ")).map((l) => JSON.parse(l.slice("\u001eANVIDECK-REPLY ".length)));
  expect(replies.sort((a, b) => a.id - b.id)).toEqual([
    { id: 1, status: 200, body: { n: 1, size: 15_000_000 } },
    { id: 2, status: 200, body: { n: 2, size: 0 } },
    { id: 3, status: 200, body: { n: 3, size: 0 } },
  ]);
  console.log(`15 MB line answered in ${Math.round(ms)} ms`);
}, 30_000);
