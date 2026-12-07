// Carrying a terminal session on as an AnviDeck agent (#311): Resume here and Fork here, refused
// while a terminal runs the session (resume only), and the record naming where the agent came from.
// The transcript is a file shaped as Claude Code writes them; the live sessions are given, as
// `~/.claude/sessions` would list them; Claude Code is a fake that records the options it got.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, HostError, type QueryFn } from "../server/agents/host";
import { AgentRegistry } from "../server/agents/registry";
import { loginOnlyEnv } from "../server/agents/login";
import { agentRoutes } from "../server/routes/agents";
import { planAdopt, transcriptCwd, type AdoptDeps } from "../server/agents/adopt";
import { modeCapFrom } from "../shared/agent-modes";
import type { LiveSession, ReadReport } from "../shared/types";
import { buildTimeline } from "../ui/components/agents-model";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "adopt311-"));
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

const SID = "3f2b8c1e-7d4a-4e2b-9c1d-5a6b7c8d9e0f";
const NEW_SID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

/** A terminal session's transcript, shaped as Claude Code writes one: a summary line, then turns with their cwd. */
function terminalSession(cwd: string): string {
  const d = scratch();
  const p = join(d, `${SID}.jsonl`);
  writeFileSync(p, [
    JSON.stringify({ type: "summary", summary: "Fixing the widget" }),
    JSON.stringify({ type: "user", cwd, sessionId: SID, uuid: "u1", timestamp: "2026-12-07T09:00:00Z", message: { role: "user", content: "fix the widget" } }),
    JSON.stringify({ type: "assistant", cwd, sessionId: SID, uuid: "a1", timestamp: "2026-12-07T09:00:05Z", message: { role: "assistant", content: [{ type: "text", text: "on it" }] } }),
    // Later turns can record another folder (the session cd'd); it was launched, and is filed, under the first.
    JSON.stringify({ type: "user", cwd: join(cwd, "sub"), sessionId: SID, uuid: "u2", timestamp: "2026-12-07T09:01:00Z", message: { role: "user", content: "and here" } }),
  ].join("\n") + "\n");
  return p;
}

const ok: ReadReport = { status: "ok" } as ReadReport;
const liveRead = (sessions: Partial<LiveSession>[], report: ReadReport = ok) => () => ({ sessions: sessions as LiveSession[], report });
const running = (sessionId: string) => ({ sessionId, pid: 4242, status: "busy", cwd: "/x" });

function deps(cwd: string, live: AdoptDeps["liveSessions"] = liveRead([])): AdoptDeps & { transcript: string } {
  const transcript = terminalSession(cwd);
  return {
    transcript,
    findSession: (sid) => (sid === SID ? { transcript, cwd: transcriptCwd(transcript), modifiedAt: "2026-12-07T09:00:05.000Z" } : null),
    liveSessions: live,
  };
}

/** A fake Claude Code: records the options of each run, says its session id at init, answers each message with a turn. */
function fakeClaude(sessionFor: (o: Options) => string = (o) => (o.forkSession ? NEW_SID : (o.resume ?? "fresh"))) {
  const runs: Options[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    runs.push(options);
    return (async function* () {
      yield { type: "system", subtype: "init", apiKeySource: "none", session_id: sessionFor(options), uuid: "i", model: "m", cwd: options.cwd, tools: [], mcp_servers: [], permissionMode: options.permissionMode, slash_commands: [], output_style: "default" } as unknown as SDKMessage;
      for await (const _m of prompt) {
        yield { type: "assistant", parent_tool_use_id: null, session_id: "x", uuid: "a", message: { role: "assistant", content: [{ type: "text", text: "going on" }] } } as unknown as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: "x", uuid: "r", total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} } as unknown as SDKMessage;
      }
    })();
  };
  return { query, runs };
}

function makeHost(f: ReturnType<typeof fakeClaude>, adopt: AdoptDeps) {
  return new AgentHost({
    registry: new AgentRegistry(scratch()),
    query: f.query,
    resolveClaude: () => ({ path: "/fake/claude", realPath: "/fake/claude-2", fileId: "1:1:1" }),
    env: () => loginOnlyEnv({ PATH: "/usr/bin" }),
    emit: () => {},
    modeCap: modeCapFrom("acceptEdits"),
    exitGraceMs: 60_000,
    checkpoints: null,
    adopt,
  });
}
const refusal = (fn: () => unknown): { status: number; message: string } => {
  try {
    fn();
  } catch (e) {
    return { status: (e as HostError).status, message: (e as Error).message };
  }
  return { status: 0, message: "not refused" };
};

describe("what Resume here and Fork here would do (#311)", () => {
  test("the folder is the transcript's first cwd; a transcript naming none gives null", () => {
    const cwd = scratch();
    expect(transcriptCwd(terminalSession(cwd))).toBe(cwd);
    const bare = join(scratch(), "x.jsonl");
    writeFileSync(bare, JSON.stringify({ type: "summary", summary: "s" }) + "\n");
    expect(transcriptCwd(bare)).toBeNull();
  });

  test("not running in a terminal: both offered", () => {
    const cwd = scratch();
    const p = planAdopt(SID, () => undefined, deps(cwd));
    expect(p).toMatchObject({ sessionId: SID, cwd, live: null, resume: { ok: true }, fork: { ok: true } });
  });

  test("running in a terminal: Resume refused with its pid, Fork still offered", () => {
    const p = planAdopt(SID, () => undefined, deps(scratch(), liveRead([running(SID), running(NEW_SID)])));
    expect(p.live).toEqual({ pid: 4242, status: "busy" });
    expect(p.resume).toEqual({ ok: false, why: expect.stringContaining("still running in a terminal (pid 4242, busy)") });
    expect(p.fork).toEqual({ ok: true });
  });

  test("live sessions that could not all be read: Resume refused (not known), Fork offered", () => {
    const p = planAdopt(SID, () => undefined, deps(scratch(), liveRead([], { status: "partial", errors: ["12.json: bad JSON"] } as unknown as ReadReport)));
    expect(p.live).toEqual({ unknown: expect.stringContaining("12.json: bad JSON") });
    expect(p.resume).toEqual({ ok: false, why: expect.stringContaining("whether a terminal still runs it is not known") });
    expect(p.fork.ok).toBe(true);
  });

  test("its folder gone, or an AnviDeck agent's own session: both refused, saying why", () => {
    const gone = join(scratch(), "removed-worktree");
    const p = planAdopt(SID, () => undefined, deps(gone));
    expect(p.resume).toEqual({ ok: false, why: expect.stringContaining(`its folder ${gone} is gone`) });
    expect(p.fork.ok).toBe(false);
    const q = planAdopt(SID, () => "a-agent1", deps(scratch()));
    expect(q.agent).toBe("a-agent1");
    expect(q.fork).toEqual({ ok: false, why: expect.stringContaining("AnviDeck agent a-agent1's own session") });
  });

  test("a bad id is 400 and a session with no transcript 404", () => {
    const d = deps(scratch());
    expect(refusal(() => planAdopt("../../etc", () => undefined, d)).status).toBe(400);
    expect(refusal(() => planAdopt("0c7b1d2e-0000-4000-8000-000000000000", () => undefined, d)).status).toBe(404);
  });
});

describe("carrying a terminal session on (#311)", () => {
  test("Resume here: the same session, in its folder, in the mode picked; the record and the log name where it came from", async () => {
    const cwd = scratch();
    const d = deps(cwd);
    const f = fakeClaude();
    const host = makeHost(f, d);
    const a = host.adopt({ sessionId: SID, how: "resume", prompt: "now add the tests", mode: "plan" });
    await until(() => host.get(a.id).status === "done");
    expect(f.runs[0]).toMatchObject({ resume: SID, cwd, permissionMode: "plan" });
    expect(f.runs[0]!.forkSession).toBeUndefined();
    const v = host.get(a.id);
    expect(v.from).toEqual({ sessionId: SID, how: "resume", transcript: d.transcript, at: expect.any(String) });
    expect(v.sessionId).toBe(SID);
    expect(v.mode).toBe("plan");
    const lines = host.transcript(a.id).lines;
    const started = lines.find((l) => (l.message as { event?: string }).event === "started")!.message as Record<string, unknown>;
    expect(started).toMatchObject({ prompt: "now add the tests", from: { sessionId: SID, how: "resume" } });
    const items = buildTimeline({ lines, cwd } as never).items;
    expect(items.some((i) => i.kind === "event" && i.text.startsWith("carried on from terminal session 3f2b8c1e"))).toBe(true);
    host.stopAll("test over");
  });

  test("Fork here: a new session from it, which the record takes from Claude Code; a later resume continues the fork", async () => {
    const d = deps(scratch(), liveRead([running(SID)]));
    const f = fakeClaude();
    const host = makeHost(f, d);
    const a = host.adopt({ sessionId: SID, how: "fork" });
    await until(() => host.get(a.id).status === "done");
    expect(f.runs[0]).toMatchObject({ resume: SID, forkSession: true });
    expect(host.get(a.id).sessionId).toBe(NEW_SID);
    expect(host.get(a.id).from?.how).toBe("fork");
    host.stopAll("test over");
    await until(() => !host.get(a.id).running);
    host.resume(a.id, "go on");
    await until(() => f.runs.length === 2);
    expect(f.runs[1]).toMatchObject({ resume: NEW_SID });
    expect(f.runs[1]!.forkSession).toBeUndefined();
    const events = host.transcript(a.id).lines.map((l) => (l.message as { event?: string }).event).filter(Boolean);
    expect(events.filter((e) => e === "started" || e === "resumed")).toEqual(["started", "resumed"]);
    host.stopAll("test over");
  });

  test("Resume here is asked again when pressed: a terminal that started the session since refuses it, and nothing runs", () => {
    let live: Partial<LiveSession>[] = [];
    const d = deps(scratch(), () => ({ sessions: live as LiveSession[], report: ok }));
    const f = fakeClaude();
    const host = makeHost(f, d);
    expect(host.adoptPlan(SID).resume.ok).toBe(true);
    live = [running(SID)];
    const r = refusal(() => host.adopt({ sessionId: SID, how: "resume" }));
    expect(r.status).toBe(409);
    expect(r.message).toContain("Resume here was refused: it is still running in a terminal (pid 4242");
    // Not known whether a terminal runs it: 503, never a guess.
    const u = makeHost(fakeClaude(), deps(scratch(), liveRead([], { status: "unreadable", errors: ["EACCES"] } as unknown as ReadReport)));
    expect(refusal(() => u.adopt({ sessionId: SID, how: "resume" })).status).toBe(503);
    expect(f.runs).toHaveLength(0);
    expect(host.list()).toEqual([]);
  });

  test("a session already carried on is an agent's own: a second Resume or Fork here is refused", async () => {
    const f = fakeClaude();
    const host = makeHost(f, deps(scratch()));
    const a = host.adopt({ sessionId: SID, how: "resume" });
    await until(() => host.get(a.id).status === "done");
    const r = refusal(() => host.adopt({ sessionId: SID, how: "fork" }));
    expect(r.status).toBe(409);
    expect(r.message).toContain(`AnviDeck agent ${a.id}'s own session`);
    host.stopAll("test over");
  });

  test("a second Resume here before Claude Code has even started the first is refused: the session is the first agent's from the start", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const runs: Options[] = [];
    const slow: QueryFn = ({ prompt, options }) => {
      runs.push(options);
      return (async function* () {
        await held;
        yield { type: "system", subtype: "init", apiKeySource: "none", session_id: SID, uuid: "i", model: "m", cwd: options.cwd, tools: [], mcp_servers: [], permissionMode: options.permissionMode, slash_commands: [], output_style: "default" } as unknown as SDKMessage;
        for await (const _m of prompt) yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: SID, uuid: "r", total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} } as unknown as SDKMessage;
      })();
    };
    const host = makeHost({ query: slow, runs }, deps(scratch()));
    const a = host.adopt({ sessionId: SID, how: "resume" });
    const r = refusal(() => host.adopt({ sessionId: SID, how: "resume" }));
    expect(r.status).toBe(409);
    expect(r.message).toContain(`AnviDeck agent ${a.id}'s own session`);
    expect(runs).toHaveLength(1);
    release();
    host.stopAll("test over");
  });

  test("the mode is capped as on any start, and a bad how is 400", () => {
    const host = makeHost(fakeClaude(), deps(scratch()));
    expect(refusal(() => host.adopt({ sessionId: SID, how: "resume", mode: "bypassPermissions", confirm: "x" })).status).toBe(403);
    expect(refusal(() => host.adopt({ sessionId: SID, how: "continue" })).status).toBe(400);
    expect(host.list()).toEqual([]);
  });

  test("any agent's resume is refused while a terminal runs its session (`claude --resume` on it), and 503 when that is not known", async () => {
    let live: Partial<LiveSession>[] = [];
    let report = ok;
    const f = fakeClaude(() => NEW_SID);
    const host = makeHost(f, { liveSessions: () => ({ sessions: live as LiveSession[], report }) });
    const a = host.start({ cwd: scratch(), prompt: "hello" });
    await until(() => host.get(a.id).status === "done");
    host.stopAll("test over");
    await until(() => !host.get(a.id).running);
    live = [running(NEW_SID)];
    const r = refusal(() => host.resume(a.id, "again"));
    expect(r.status).toBe(409);
    expect(r.message).toContain("its session is running in a terminal now (pid 4242, busy)");
    live = [];
    report = { status: "partial", errors: ["9.json: bad JSON"] } as unknown as ReadReport;
    expect(refusal(() => host.resume(a.id, "again")).status).toBe(503);
    report = ok;
    host.resume(a.id, "again");
    await until(() => f.runs.length === 2);
    host.stopAll("test over");
  });

  test("the routes: the plan is a read, the start a write that names the session in the action log", async () => {
    const f = fakeClaude();
    const host = makeHost(f, deps(scratch()));
    const audits: unknown[] = [];
    const app = new Hono();
    app.use("*", async (c, next) => {
      await next();
      audits.push((c.get as (k: string) => unknown)("anvideckAudit"));
    });
    app.route("/api/agents", agentRoutes(host, async () => ({ state: "ok" }) as never));
    const h = { host: "127.0.0.1:4000", origin: "http://127.0.0.1:4000", "content-type": "application/json" };
    const plan = await app.request(`http://127.0.0.1:4000/api/agents/adopt/plan?session=${SID}`, { headers: h });
    expect(plan.status).toBe(200);
    expect(((await plan.json()) as { resume: { ok: boolean } }).resume.ok).toBe(true);
    expect(f.runs).toHaveLength(0);
    const r = await app.request("http://127.0.0.1:4000/api/agents/adopt", { method: "POST", headers: h, body: JSON.stringify({ sessionId: SID, how: "fork", effort: "low" }) });
    expect(r.status).toBe(201);
    expect(audits.at(-1)).toMatchObject({ session: SID, how: "fork", effort: "low" });
    host.stopAll("test over");
  });
});
