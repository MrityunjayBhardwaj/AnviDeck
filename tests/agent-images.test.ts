// Images sent to an agent (#308). The fixtures are real files written by PIL (tests/fixtures/images):
// PNG, baseline and progressive JPEG, GIF, and WebP in its three header kinds (VP8, VP8L, VP8X).
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, HostError, type QueryFn } from "../server/agents/host";
import { AgentRegistry } from "../server/agents/registry";
import { loginOnlyEnv } from "../server/agents/login";
import { agentRoutes } from "../server/routes/agents";
import { checkImages } from "../server/agents/images";
import { modeCapFrom } from "../shared/agent-modes";
import { imageRefusal, MAX_IMAGE_BYTES, MAX_IMAGES, scaledSize, sniffImage } from "../shared/agent-images";
import { messagesIn } from "../shared/agent-messages";
import { buildTimeline } from "../ui/components/agents-model";

const FIX = join(import.meta.dir, "fixtures", "images");
const bytes = (f: string) => new Uint8Array(readFileSync(join(FIX, f)));
const b64 = (f: string) => Buffer.from(readFileSync(join(FIX, f))).toString("base64");
const upload = (f: string, mediaType: string, name?: string) => ({ mediaType, data: b64(f), ...(name ? { name } : {}) });

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "img308-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await tick();
  }
}

describe("reading an image's format and size from its bytes", () => {
  const cases: [string, string, number, number][] = [
    ["a-37x23.png", "image/png", 37, 23],
    ["a-37x23.jpg", "image/jpeg", 37, 23],
    ["a-41x19-progressive.jpg", "image/jpeg", 41, 19],
    ["a-37x23.gif", "image/gif", 37, 23],
    ["a-37x23-lossy.webp", "image/webp", 37, 23],
    ["a-37x23-lossless.webp", "image/webp", 37, 23],
    ["a-37x23-alpha.webp", "image/webp", 37, 23],
    ["wide-3001x10.png", "image/png", 3001, 10],
  ];
  for (const [f, mediaType, width, height] of cases) {
    test(f, () => expect(sniffImage(bytes(f))).toEqual({ mediaType: mediaType as never, width, height }));
  }

  test("not an image, an SVG, or a header cut short: null", () => {
    expect(sniffImage(new TextEncoder().encode("hello, this is plainly text and not any image"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'))).toBeNull();
    expect(sniffImage(bytes("a-37x23.png").subarray(0, 20))).toBeNull();
    expect(sniffImage(bytes("a-37x23.jpg").subarray(0, 12))).toBeNull();
  });

  test("the refusals say why, and the limits sit at their edges", () => {
    expect(imageRefusal(100, null, "x.svg")).toContain("not a PNG, JPEG, GIF or WebP");
    expect(imageRefusal(MAX_IMAGE_BYTES, { width: 10, height: 10 })).toBeNull();
    expect(imageRefusal(MAX_IMAGE_BYTES + 1, { width: 10, height: 10 })).toContain("at most 7.5 MB");
    expect(imageRefusal(10, { width: 3000, height: 3000 })).toBeNull();
    expect(imageRefusal(10, { width: 10, height: 3001 })).toContain("10×3001 px");
  });

  test("the window scales a long side over 2576 px down to 2576, keeping the shape", () => {
    expect(scaledSize(2576, 100)).toBeNull();
    expect(scaledSize(3024, 1964)).toEqual({ width: 2576, height: 1673 });
    expect(scaledSize(1000, 5152)).toEqual({ width: 500, height: 2576 });
  });
});

describe("checking a request's images", () => {
  test("each is named from its bytes and given a content id", () => {
    const r = checkImages([upload("a-37x23.png", "image/png", "shot.png"), upload("a-37x23-lossless.webp", "image/webp")]);
    if ("error" in r) throw new Error(r.error);
    expect(r.map((i) => i.ref)).toEqual([
      { id: expect.stringMatching(/^[0-9a-f]{32}\.png$/), mediaType: "image/png", bytes: 134, width: 37, height: 23, name: "shot.png" },
      { id: expect.stringMatching(/^[0-9a-f]{32}\.webp$/), mediaType: "image/webp", bytes: 60, width: 37, height: 23 },
    ]);
  });

  test("refused, with why: not base64, not an image, a type that lies, too wide, too many", () => {
    const err = (raw: unknown) => (checkImages(raw) as { error: string }).error;
    expect(err("nope")).toContain("must be a list");
    expect(err([{ mediaType: "image/png", data: "%%%%" }])).toBe("image 1 is not base64 data");
    expect(err([{ mediaType: "image/png", data: Buffer.from("plain words, no picture").toString("base64") }])).toContain("not a PNG, JPEG, GIF or WebP");
    expect(err([upload("a-37x23.jpg", "image/png", "photo")])).toBe("photo says it is image/png but its bytes are image/jpeg");
    expect(err([upload("wide-3001x10.png", "image/png")])).toContain("3001×10 px");
    expect(checkImages([upload("wide-3000x10.png", "image/png")])).toHaveLength(1);
    expect(err(Array.from({ length: MAX_IMAGES + 1 }, () => upload("a-37x23.png", "image/png")))).toContain(`at most ${MAX_IMAGES}`);
    expect(checkImages(undefined)).toEqual([]);
  });

  test("each may be up to 7.5 MB, but a message's together at most 20 MB", () => {
    // A real PNG header padded to 7 MB: each passes alone (the format and size are in the header).
    const fat = new Uint8Array(7_000_000);
    fat.set(bytes("a-37x23.png"));
    const one = { mediaType: "image/png", data: Buffer.from(fat).toString("base64") };
    expect(checkImages([one, one])).toHaveLength(2);
    expect((checkImages([one, one, one]) as { error: string }).error).toContain("over 20 MB");
  });
});

/**
 * A fake Claude Code that keeps every user message it is given and answers each with a turn. Its
 * first turn lasts until `release()`, so a test can send a message while the agent is in its turn.
 */
function fakeClaude() {
  const got: SDKUserMessage[] = [];
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const query: QueryFn = ({ prompt, options }) => {
    const out = (async function* () {
      yield { type: "system", subtype: "init", apiKeySource: "none", session_id: "s1", uuid: "i", model: "m", cwd: options.cwd, tools: [], mcp_servers: [], permissionMode: options.permissionMode ?? "default", slash_commands: [], output_style: "default" } as unknown as SDKMessage;
      for await (const m of prompt) {
        got.push(m);
        if (m.uuid) yield { type: "command_lifecycle", command_uuid: m.uuid, state: "started" } as unknown as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, session_id: "s1", uuid: "a", message: { role: "assistant", content: [{ type: "text", text: "seen" }] } } as unknown as SDKMessage;
        if (got.length === 1) await held;
        yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: "s1", uuid: "r", total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} } as unknown as SDKMessage;
      }
    })();
    return out;
  };
  return { query, got, release: () => release() };
}

function makeHost(f: ReturnType<typeof fakeClaude>, dir = scratch()) {
  return new AgentHost({
    registry: new AgentRegistry(dir),
    query: f.query,
    resolveClaude: () => ({ path: "/fake/claude", realPath: "/fake/claude-2", fileId: "1:1:1" }),
    env: () => loginOnlyEnv({ PATH: "/usr/bin" }),
    emit: () => {},
    modeCap: modeCapFrom("acceptEdits"),
    messageWaitMs: 5000,
    exitGraceMs: 60_000,
    checkpoints: null,
  });
}
const content = (m: SDKUserMessage) => m.message.content as { type: string; text?: string; source?: { type: string; media_type: string; data: string } }[] | string;
const hostEvents = (host: AgentHost, id: string) => host.transcript(id).lines.filter((l) => l.from === "host").map((l) => l.message as Record<string, unknown>);

describe("an agent is sent images (#308)", () => {
  test("a message's images reach Claude Code as image blocks before its text; the transcript keeps references, AnviDeck's folder the bytes", async () => {
    const f = fakeClaude();
    const dir = scratch();
    const host = makeHost(f, dir);
    // A message sent at the end of a turn keeps the input open for it, so wait in the turn.
    const a = host.start({ cwd: scratch(), prompt: "look when I send it" });
    await until(() => f.got.length === 1);
    const sent = host.message(a.id, { text: "what is wrong on this page?", images: [upload("a-37x23.png", "image/png", "page.png"), upload("a-37x23.jpg", "image/jpeg")] });
    f.release();
    await until(() => f.got.length === 2);
    const c = content(f.got[1]!) as Exclude<ReturnType<typeof content>, string>;
    expect(c.map((b) => b.type)).toEqual(["image", "image", "text"]);
    expect(c[0]!.source).toEqual({ type: "base64", media_type: "image/png", data: b64("a-37x23.png") });
    expect(c[1]!.source?.media_type).toBe("image/jpeg");
    expect(c[2]!.text).toBe("what is wrong on this page?");
    // The answer and the transcript carry references only.
    expect(sent.message.images?.map((i) => i.name ?? i.mediaType)).toEqual(["page.png", "image/jpeg"]);
    const raw = readFileSync(host.registry.transcriptPath(a.id), "utf8");
    expect(raw).not.toContain(b64("a-37x23.png").slice(0, 60));
    const ev = hostEvents(host, a.id).find((m) => m.event === "message-sent")!;
    expect((ev.images as { id: string }[]).length).toBe(2);
    // Kept in AnviDeck's folder, which ignores everything in it.
    const folder = join(dir, "images", a.id);
    expect(readdirSync(folder).sort()).toEqual(sent.message.images!.map((i) => i.id).sort());
    expect(readFileSync(join(dir, "images", ".gitignore"), "utf8")).toContain("\n*\n");
    expect(new Uint8Array(readFileSync(join(folder, sent.message.images![0]!.id)))).toEqual(bytes("a-37x23.png"));
    // The log reads them back from the transcript, under the message.
    const lines = host.transcript(a.id).lines;
    expect(messagesIn(lines.map((l) => ({ at: l.at, from: l.from, message: l.message })))[0]!.images).toHaveLength(2);
    const you = buildTimeline({ lines, cwd: "/x" } as never).items.filter((i) => i.kind === "you");
    expect(you.map((i) => (i as { images?: unknown[] }).images?.length ?? 0)).toEqual([0, 2]);
    host.stopAll("test over");
  });

  test("images alone are a message; a slash command or a line comment carries none", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "wait" });
    await until(() => f.got.length === 1);
    const refused = (body: Record<string, unknown>) => {
      try {
        host.message(a.id, body);
      } catch (e) {
        return `${(e as HostError).status} ${(e as Error).message}`;
      }
      return "sent";
    };
    expect(refused({ text: "/compact", images: [upload("a-37x23.png", "image/png")] })).toStartWith("400 a slash command carries no images");
    expect(refused({ comment: { file: "a.ts", line: 1, lineText: "x", text: "see" }, images: [upload("a-37x23.png", "image/png")] })).toStartWith("400 a line comment carries no images");
    expect(refused({ text: "too wide", images: [upload("wide-3001x10.png", "image/png")] })).toContain("400 the images were not sent: image 1 is 3001×10 px");
    // Images alone go, as image blocks with no text; nothing refused reached Claude Code.
    expect(refused({ images: [upload("a-37x23.gif", "image/gif")] })).toBe("sent");
    f.release();
    await until(() => f.got.length === 2);
    expect((content(f.got[1]!) as { type: string }[]).map((b) => b.type)).toEqual(["image"]);
    await tick(50);
    expect(f.got).toHaveLength(2);
    host.stopAll("test over");
  });

  test("a start carries images in its first turn; a resume with images alone sends no 'Continue.'", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "fix what this shows", images: [upload("a-37x23-alpha.webp", "image/webp")] });
    await until(() => f.got.length === 1);
    expect((content(f.got[0]!) as { type: string }[]).map((b) => b.type)).toEqual(["image", "text"]);
    expect((hostEvents(host, a.id).find((m) => m.event === "started")!.images as unknown[]).length).toBe(1);
    // Refused before anything is made: a bad image starts no agent.
    expect(() => host.start({ cwd: scratch(), prompt: "x", images: [{ mediaType: "image/png", data: "QUJD" }] })).toThrow("not a PNG, JPEG, GIF or WebP");
    expect(host.list().length).toBe(1);
    // Done, then resumed with images and no words.
    f.release();
    await until(() => host.get(a.id).status === "done");
    host.stopAll("test over");
    await until(() => !host.get(a.id).running);
    (host as unknown as { agents: Map<string, { sessionId?: string }> }).agents.get(a.id)!.sessionId = "s1";
    host.resume(a.id, "", { images: [upload("a-37x23.png", "image/png")] });
    await until(() => f.got.length === 2);
    expect((content(f.got[1]!) as { type: string }[]).map((b) => b.type)).toEqual(["image"]);
    const resumed = hostEvents(host, a.id).find((m) => m.event === "resumed")!;
    expect(resumed.prompt).toBe("");
    expect((resumed.images as unknown[]).length).toBe(1);
    host.stopAll("test over");
  });

  test("images that cannot be kept start nothing: 503, and no agent is left behind", () => {
    const f = fakeClaude();
    const dir = scratch();
    const host = makeHost(f, dir);
    writeFileSync(join(dir, "images"), "a file where the images folder should be");
    let status = 0;
    try {
      host.start({ cwd: scratch(), prompt: "see", images: [upload("a-37x23.png", "image/png")] });
    } catch (e) {
      status = (e as HostError).status;
      expect((e as Error).message).toContain("could not be kept");
    }
    expect(status).toBe(503);
    expect(host.list()).toEqual([]);
    expect(f.got).toHaveLength(0);
  });

  test("the GET serves an agent's own copy, typed, and nothing else", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const app = new Hono().route("/api/agents", agentRoutes(host, async () => ({ state: "ok" }) as never));
    const a = host.start({ cwd: scratch(), prompt: "see", images: [upload("a-37x23.jpg", "image/jpeg")] });
    const id = (hostEvents(host, a.id).find((m) => m.event === "started")!.images as { id: string }[])[0]!.id;
    const get = (p: string) => app.request(`http://127.0.0.1:4000/api/agents/${p}`, { headers: { host: "127.0.0.1:4000" } });
    const r = await get(`${a.id}/images/${id}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/jpeg");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    // Not kept in the browser's cache, so a cleared image does not live on there (#325).
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(bytes("a-37x23.jpg"));
    // Another agent's name for it, a made-up one, and a path out of the folder: 404.
    expect((await get(`other/images/${id}`)).status).toBe(404);
    expect((await get(`${a.id}/images/${"0".repeat(32)}.png`)).status).toBe(404);
    expect((await get(`${a.id}/images/..%2F..%2Fagents.json`)).status).toBe(404);
    expect((await get(`${a.id}/images/.gitignore`)).status).toBe(404);
    host.stopAll("test over");
  });

  test("the message route takes images and the action log gets a summary, never their bytes", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const audits: unknown[] = [];
    const app = new Hono();
    app.use("*", async (c, next) => {
      await next();
      audits.push((c.get as (k: string) => unknown)("anvideckAudit"));
    });
    app.route("/api/agents", agentRoutes(host, async () => ({ state: "ok" }) as never));
    const a = host.start({ cwd: scratch(), prompt: "wait" });
    await until(() => f.got.length === 1);
    const r = await app.request(`http://127.0.0.1:4000/api/agents/${a.id}/message`, {
      method: "POST",
      headers: { host: "127.0.0.1:4000", origin: "http://127.0.0.1:4000", "content-type": "application/json" },
      body: JSON.stringify({ text: "here", images: [upload("a-37x23.png", "image/png")] }),
    });
    expect(r.status).toBe(202);
    f.release();
    await until(() => f.got.length === 2);
    expect(audits.at(-1)).toEqual({ images: "1: png 0.1 kB", text: "here" });
    expect(JSON.stringify(await r.json())).not.toContain(b64("a-37x23.png").slice(0, 40));
    host.stopAll("test over");
  });
});

test("the fixtures are on disk (a missing one would make the sniff cases vacuous)", () => {
  expect(readdirSync(FIX).length).toBe(9);
  expect(existsSync(join(FIX, "a-37x23-alpha.webp"))).toBe(true);
});
