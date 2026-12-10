/**
 * Rewind to here (#310): each turn's checkpoint records where the conversation stood, and Rewind
 * marks the agent so its next resume goes on from that point in a new (forked) session, with the
 * files put back to the same checkpoint when asked, through Undo and its refusals.
 *
 * Real git on scratch repositories; the agent is a fake query() that records the options each run
 * was given and edits the folder as a turn would.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, type QueryFn } from "../server/agents/host";
import { AgentRegistry } from "../server/agents/registry";
import { loginOnlyEnv, type ClaudeBinary } from "../server/agents/login";
import { CheckpointStore } from "../server/agents/checkpoints";
import { AgentTurns } from "../server/agents/turns";
import { agentRoutes } from "../server/routes/agents";
import { Hono } from "hono";
import { installGuard } from "../server/guard";
import { dispatch, isFromApp } from "../server/desktop";
import { ActionLog, type ActionRecord } from "../server/action-log";
import type { CheckpointEntry } from "../shared/checkpoint-types";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "rewind-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const sh = (cmd: string[], cwd: string) => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))) as Record<string, string>;
  return Bun.spawnSync(cmd, { cwd, env: clean }).exitCode;
};

function project(): string {
  const p = join(scratch(), "proj");
  mkdirSync(p);
  sh(["git", "init", "-q", "-b", "main"], p);
  writeFileSync(join(p, "a.txt"), "a\n");
  sh(["git", "add", "."], p);
  sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], p);
  return p;
}

const CLAUDE: ClaudeBinary = { path: "/fake/bin/claude", realPath: "/fake/lib/claude", fileId: "1:1:1" };
const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;

/**
 * Each run is one turn k (1, 2, 3…): it writes turn-k.txt and sends the messages a turn with a
 * tool call sends, then its result. A forked run gets a new session id, as Claude Code gives one.
 * The last message before the result is a subagent's: it is not in the agent's own conversation.
 */
function rig(opts: { hang?: () => boolean; hangMidTurn?: () => boolean; failBeforeInit?: () => boolean; failTurn?: () => boolean; interruptible?: () => boolean } = {}) {
  const dir = scratch();
  const registry = new AgentRegistry(dir);
  const store = new CheckpointStore(dir);
  const runs: Options[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    let interrupted!: () => void;
    const cut = new Promise<void>((r) => (interrupted = r));
    const gen = (async function* () {
      const it = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      await it.next();
      runs.push(options);
      const k = runs.length;
      if (opts.failBeforeInit?.()) throw new Error("Claude Code could not resume the session");
      const sid = options.forkSession ? `sess-fork-${k}` : (options.resume ?? "sess-1");
      yield msg({ type: "system", subtype: "init", apiKeySource: "none", session_id: sid, claude_code_version: "x", model: "m", cwd: options.cwd, tools: [], mcp_servers: [], permissionMode: "default", slash_commands: [], output_style: "default", uuid: `init-${k}` });
      if (opts.hang?.()) await new Promise<never>((_, rej) => options.abortController!.signal.addEventListener("abort", () => rej(new Error("aborted"))));
      writeFileSync(join(options.cwd!, `turn-${k}.txt`), `turn ${k}\n`);
      yield msg({ type: "assistant", uuid: `tool-${k}`, parent_tool_use_id: null, session_id: sid, message: { role: "assistant", content: [{ type: "tool_use", id: `t${k}`, name: "Write", input: {} }] } });
      if (opts.interruptible?.()) {
        // A turn cut short by Interrupt, as real Claude Code ends one (seen on 0.3.318): a tool call with no result.
        yield msg({ type: "assistant", uuid: `tool-${k}`, parent_tool_use_id: null, session_id: sid, message: { role: "assistant", content: [{ type: "tool_use", id: `t${k}`, name: "Bash", input: {} }] } });
        await cut;
        yield msg({ type: "user", parent_tool_use_id: null, session_id: sid, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
        yield msg({ type: "result", subtype: "error_during_execution", is_error: true, errors: [], total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, stop_reason: "tool_use", terminal_reason: "aborted_tools", usage: {}, modelUsage: {}, session_id: sid, uuid: `res-${k}` });
        await new Promise<void>((r) => options.abortController!.signal.addEventListener("abort", () => r()));
        return;
      }
      if (opts.hangMidTurn?.()) await new Promise<never>((_, rej) => options.abortController!.signal.addEventListener("abort", () => rej(new Error("aborted"))));
      yield msg({ type: "user", uuid: `result-${k}`, parent_tool_use_id: null, session_id: sid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${k}`, content: "ok" }] } });
      yield msg({ type: "assistant", uuid: `end-${k}`, parent_tool_use_id: null, session_id: sid, message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
      yield msg({ type: "assistant", uuid: `sub-${k}`, parent_tool_use_id: "toolu_sub", session_id: sid, message: { role: "assistant", content: [{ type: "text", text: "subagent" }] } });
      if (opts.failTurn?.()) {
        yield msg({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["it broke"], total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, stop_reason: null, usage: {}, modelUsage: {}, session_id: sid, uuid: `res-${k}` });
        return;
      }
      yield msg({ type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, stop_reason: null, usage: {}, modelUsage: {}, session_id: sid, uuid: `res-${k}` });
    })();
    return Object.assign(gen, { setPermissionMode: async () => {}, interrupt: async () => { interrupted(); return { still_queued: [] }; } }) as unknown as ReturnType<QueryFn>;
  };
  const host = new AgentHost({
    registry,
    query,
    resolveClaude: () => CLAUDE,
    env: () => loginOnlyEnv({ PATH: "/usr/bin" }),
    cap: 3,
    checkpoints: store,
    githubAccess: () => ({ status: "ok", access: "your-login", source: "default", file: join(dir, "settings.json") }) as never,
    emit: () => {},
  });
  const turns = new AgentTurns(host, {
    sessions: () => ({ sessions: [], report: { status: "ok", errors: [] } as never }),
    edits: () => ({ edits: [], files: 0 }),
  });
  return { host, store, turns, registry, runs, dir };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 4000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await tick();
  }
}
const cps = (store: CheckpointStore, id: string) => store.read(id).records.filter((r): r is CheckpointEntry => r.kind === "checkpoint");
const turnEnds = (store: CheckpointStore, id: string) => cps(store, id).filter((c) => c.when === "after-turn");

/** An agent that has run three turns (a start and two resumes), each in its own run. */
async function threeTurns(r = rig()) {
  const p = project();
  const a = r.host.start({ cwd: p, prompt: "turn 1" });
  await until(() => turnEnds(r.store, a.id).length === 1 && !r.host.get(a.id).running);
  for (const k of [2, 3]) {
    r.host.resume(a.id, `turn ${k}`);
    await until(() => turnEnds(r.store, a.id).length === k && !r.host.get(a.id).running);
  }
  return { ...r, p, id: a.id };
}

describe("each turn's checkpoint says where the conversation stood (#310)", () => {
  test("the uuid of the turn's last message of the agent's own conversation, and its session; a subagent's message is left out", async () => {
    const { store, id } = await threeTurns();
    expect(turnEnds(store, id).map((c) => c.conversation)).toEqual([
      { sessionId: "sess-1", at: "end-1" },
      { sessionId: "sess-1", at: "end-2" },
      { sessionId: "sess-1", at: "end-3" },
    ]);
    // Only the end of a turn marks a point: the checkpoints before each run carry none.
    expect(cps(store, id).filter((c) => c.when === "before-run").every((c) => c.conversation === undefined)).toBe(true);
  });
});

describe("a turn cut off mid-run marks no point (#310)", () => {
  test("stopped after a tool call was sent: its run-ended checkpoint has no conversation, so Rewind is not offered there", async () => {
    let mid = false;
    const r = rig({ hangMidTurn: () => mid });
    const { host, store, turns, id } = await threeTurns(r);
    mid = true;
    host.resume(id, "cut off");
    await until(() => host.get(id).status === "working" && r.runs.length === 4);
    await tick(30);
    host.stop(id);
    await until(() => !host.get(id).running && cps(store, id).at(-1)!.when === "run-ended");
    const ended = cps(store, id).at(-1)!;
    expect(ended.conversation).toBeUndefined();
    await expect(turns.rewind(id, String(ended.n), { files: false })).rejects.toMatchObject({ status: 409 });
  });
});

describe("a failed turn marks no point (#310)", () => {
  test("a turn whose result is an error gets its after-turn checkpoint, but no point in the conversation", async () => {
    let fail = false;
    const r = rig({ failTurn: () => fail });
    const { host, store, id } = await threeTurns(r);
    fail = true;
    host.resume(id, "breaks");
    await until(() => turnEnds(store, id).length === 4 && !host.get(id).running);
    expect(host.get(id).status).toBe("failed");
    expect(turnEnds(store, id).at(-1)!.conversation).toBeUndefined();
    expect(turnEnds(store, id)[2]!.conversation).toEqual({ sessionId: "sess-1", at: "end-3" });
  });

  test("a turn you interrupted (it ends on a tool call with no result) marks no point", async () => {
    let cut = false;
    const r = rig({ interruptible: () => cut });
    const { host, store, id } = await threeTurns(r);
    cut = true;
    host.resume(id, "long job");
    await until(() => host.get(id).status === "working" && r.runs.length === 4);
    await tick(20);
    host.interrupt(id);
    await until(() => turnEnds(store, id).length === 4);
    expect(host.get(id).interrupted).toBeTruthy();
    expect(turnEnds(store, id).at(-1)!.conversation).toBeUndefined();
    host.stop(id);
    await until(() => !host.get(id).running);
  });
});

describe("Rewind to here", () => {
  test("three turns, rewound to turn 1 with its files: the folder is as turn 1 left it, and the next run resumes at turn 1's message as a new session", async () => {
    const { host, store, turns, registry, runs, p, id } = await threeTurns();
    const n = turnEnds(store, id)[0]!.n;
    const plan = await turns.plan(id, String(n));
    const r = await turns.rewind(id, String(n), { files: true, current: plan.current });
    expect(r.rewind).toMatchObject({ n, sessionId: "sess-1", at: "end-1", files: true });
    expect(r.undo).toMatchObject({ to: n });
    expect(existsSync(join(p, "turn-1.txt"))).toBe(true);
    expect(existsSync(join(p, "turn-2.txt"))).toBe(false);
    expect(existsSync(join(p, "turn-3.txt"))).toBe(false);
    // The mark is on the record on disk, and in the log.
    expect(registry.load().find((a) => a.id === id)?.rewind).toMatchObject({ n, at: "end-1" });
    expect(host.get(id).rewind).toMatchObject({ n });
    const log = () => host.transcript(id).lines.map((l) => l.message as Record<string, unknown>).filter((m) => typeof m.event === "string");
    expect(log().find((m) => m.event === "rewound")).toMatchObject({ to: n, sessionId: "sess-1", at: "end-1", files: true });

    host.resume(id, "after the rewind");
    await until(() => turnEnds(store, id).length === 4 && !host.get(id).running);
    expect(runs[3]).toMatchObject({ resume: "sess-1", resumeSessionAt: "end-1", forkSession: true });
    expect(log().filter((m) => m.event === "resumed").at(-1)).toMatchObject({ rewoundTo: { n, sessionId: "sess-1", at: "end-1", files: true } });
    // Taken: cleared once Claude Code started, and the agent is now on the new session.
    expect(registry.load().find((a) => a.id === id)?.rewind).toBeUndefined();
    expect(host.get(id).sessionId).toBe("sess-fork-4");
    expect(turnEnds(store, id).at(-1)!.conversation).toEqual({ sessionId: "sess-fork-4", at: "end-4" });

    // The resume after that one is a plain resume of the new session.
    host.resume(id, "and on");
    await until(() => turnEnds(store, id).length === 5 && !host.get(id).running);
    expect(runs[4]!.resume).toBe("sess-fork-4");
    expect(runs[4]!.resumeSessionAt).toBeUndefined();
    expect(runs[4]!.forkSession).toBeUndefined();

    // A turn from before the fork is still in the session it was in: a rewind to it resumes that
    // session, not the one the agent is on now.
    const turn2 = turnEnds(store, id)[1]!;
    expect(turn2.conversation).toEqual({ sessionId: "sess-1", at: "end-2" });
    await turns.rewind(id, String(turn2.n), { files: false });
    host.resume(id, "back to turn 2");
    await until(() => turnEnds(store, id).length === 6 && !host.get(id).running);
    expect(runs[5]).toMatchObject({ resume: "sess-1", resumeSessionAt: "end-2", forkSession: true });
  });

  test("the conversation only: the files stay as they are, and the next run still resumes at that message", async () => {
    const { host, store, turns, runs, p, id } = await threeTurns();
    const n = turnEnds(store, id)[1]!.n;
    const before = cps(store, id).length;
    const r = await turns.rewind(id, String(n), { files: false });
    expect(r.undo).toBeNull();
    expect(existsSync(join(p, "turn-3.txt"))).toBe(true);
    // No Undo: no checkpoint was taken.
    expect(cps(store, id).length).toBe(before);
    host.resume(id, "go on");
    await until(() => turnEnds(store, id).length === 4 && !host.get(id).running);
    expect(runs[3]).toMatchObject({ resume: "sess-1", resumeSessionAt: "end-2", forkSession: true });
  });

  test("with the files, Undo's refusals hold: another agent working in the folder refuses it, and nothing is marked or put back", async () => {
    let hang = false;
    const r = rig({ hang: () => hang });
    const { host, store, turns, p, id } = await threeTurns(r);
    hang = true;
    const second = host.start({ cwd: p, prompt: "second" });
    await until(() => host.get(second.id).status === "working");
    const n = turnEnds(store, id)[0]!.n;
    await expect(turns.rewind(id, String(n), { files: true, current: "0".repeat(40) })).rejects.toMatchObject({ status: 409, message: expect.stringContaining(`agent ${second.id} is working in ${p}`) });
    expect(host.get(id).rewind).toBeUndefined();
    expect(existsSync(join(p, "turn-3.txt"))).toBe(true);
    host.stop(second.id);
    await until(() => !host.get(second.id).running);
  });

  test("the files changed after the preview: refused, and nothing is marked", async () => {
    const { host, store, turns, p, id } = await threeTurns();
    const n = turnEnds(store, id)[0]!.n;
    const plan = await turns.plan(id, String(n));
    writeFileSync(join(p, "late.txt"), "late\n");
    await expect(turns.rewind(id, String(n), { files: true, current: plan.current })).rejects.toMatchObject({ status: 409 });
    expect(host.get(id).rewind).toBeUndefined();
    expect(existsSync(join(p, "turn-3.txt"))).toBe(true);
  });

  test("refused while the agent runs, at a checkpoint that is not the end of a turn, and without saying whether the files go too", async () => {
    let hang = false;
    const r = rig({ hang: () => hang });
    const { host, store, turns, id } = await threeTurns(r);
    const end = turnEnds(store, id)[0]!.n;
    const beforeRun = cps(store, id).find((c) => c.when === "before-run")!.n;
    await expect(turns.rewind(id, String(end), {})).rejects.toMatchObject({ status: 400 });
    await expect(turns.rewind(id, String(beforeRun), { files: false })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("marks no point in the conversation") });
    await expect(turns.rewind(id, "99", { files: false })).rejects.toMatchObject({ status: 404 });
    hang = true;
    host.resume(id, "busy");
    await until(() => host.get(id).status === "working");
    await expect(turns.rewind(id, String(end), { files: false })).rejects.toMatchObject({ status: 409, message: "Rewind refused: it is working; stop it first, a session in use cannot be rewound" });
    expect(() => host.setRewind(id, { n: end, sessionId: "s", at: "x", files: false, setAt: "t" })).toThrow(/still running/);
    host.stop(id);
    await until(() => !host.get(id).running);
    expect(host.get(id).rewind).toBeUndefined();
  });

  test("a resume or a start in the folder is refused while a rewind holds the agent", async () => {
    const { host, store, turns, p, id } = await threeTurns();
    const n = turnEnds(store, id)[0]!.n;
    const plan = await turns.plan(id, String(n));
    const pending = turns.rewind(id, String(n), { files: true, current: plan.current });
    expect(() => host.resume(id, "now")).toThrow(/busy/);
    expect(() => host.start({ cwd: p, prompt: "here" })).toThrow(/busy/);
    // A second rewind while the first puts the files back is refused too, and does not replace it.
    await expect(turns.rewind(id, String(turnEnds(store, id)[1]!.n), { files: false })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("is busy") });
    await pending;
    expect(host.get(id).rewind).toMatchObject({ n, files: true });
  });

  test("Cancel: the next resume goes on from where the session ended; with nothing waiting it is refused", async () => {
    const { host, store, turns, runs, id } = await threeTurns();
    await turns.rewind(id, String(turnEnds(store, id)[0]!.n), { files: false });
    expect(turns.cancelRewind(id)).toEqual({ agentId: id, cancelled: true });
    expect(host.get(id).rewind).toBeUndefined();
    expect(host.transcript(id).lines.some((l) => (l.message as { event?: string }).event === "rewind-cancelled")).toBe(true);
    expect(() => turns.cancelRewind(id)).toThrow(/no rewind is waiting/);
    host.resume(id, "plain");
    await until(() => turnEnds(store, id).length === 4 && !host.get(id).running);
    expect(runs[3]!.resume).toBe("sess-1");
    expect(runs[3]!.resumeSessionAt).toBeUndefined();
    expect(runs[3]!.forkSession).toBeUndefined();
  });

  test("a rewound resume that fails before Claude Code starts keeps the rewind for the next one", async () => {
    let fail = false;
    const r = rig({ failBeforeInit: () => fail });
    const { host, store, turns, runs, id } = await threeTurns(r);
    const n = turnEnds(store, id)[0]!.n;
    await turns.rewind(id, String(n), { files: false });
    fail = true;
    host.resume(id, "try");
    await until(() => runs.length === 4 && !host.get(id).running);
    expect(host.get(id).status).toBe("failed");
    expect(host.get(id).rewind).toMatchObject({ n, at: "end-1" });
    fail = false;
    host.resume(id, "again");
    await until(() => turnEnds(store, id).length === 4 && !host.get(id).running);
    expect(runs[4]).toMatchObject({ resume: "sess-1", resumeSessionAt: "end-1", forkSession: true });
    expect(host.get(id).rewind).toBeUndefined();
  });

  test("the routes: Rewind and Cancel are writes from the app's window, logged, and refused over HTTP", async () => {
    const r = rig();
    const { store, id } = await threeTurns(r);
    const HOST = "localhost:4477";
    const log = new ActionLog(scratch());
    const app = new Hono();
    installGuard(app, { bind: "127.0.0.1", log, isFromApp });
    app.route("/api/agents", agentRoutes(r.host, async () => ({}) as never, undefined, undefined, r.turns));
    const n = turnEnds(store, id)[0]!.n;
    const path = `/api/agents/${id}/checkpoints/${n}/rewind`;
    const http = await app.request(`http://${HOST}${path}`, { method: "POST", headers: { host: HOST, "content-type": "application/json", origin: `http://${HOST}` }, body: JSON.stringify({ files: false }) });
    expect(http.status).toBe(403);
    expect(r.host.get(id).rewind).toBeUndefined();
    const ok = await dispatch(app, { method: "POST", path, body: { files: false } }, HOST);
    expect(ok.status).toBe(200);
    expect((ok.body as { rewind: { at: string } }).rewind.at).toBe("end-1");
    const c = await dispatch(app, { method: "POST", path: `/api/agents/${id}/rewind/cancel`, body: {} }, HOST);
    expect(c.status).toBe(200);
    expect(r.host.get(id).rewind).toBeUndefined();
    const logged = (readFileSync(log.file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) as ActionRecord[]).map((l) => l.path);
    expect(logged).toEqual(expect.arrayContaining([path, `/api/agents/${id}/rewind/cancel`]));
  });
});
