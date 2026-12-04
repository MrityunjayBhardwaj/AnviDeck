// An agent's background tasks (#312) and its MCP servers (#313). The task messages below are real
// ones from a tiny run on this login (2026-12-04, @anthropic-ai/claude-agent-sdk 0.3.318, haiku,
// Bash `sleep 41` with run_in_background), trimmed of uuids and paths. Seen in that run, and what the
// fake below reproduces: stopTask answers while the prompt stream is open and not after it closes;
// when a task ends after the agent's result, Claude Code takes a turn by itself to report it (a new
// init, a reply, a second result); and the process exits once its tasks are over and its input is.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, type QueryFn } from "../server/agents/host";
import { AgentRegistry } from "../server/agents/registry";
import { loginOnlyEnv } from "../server/agents/login";
import { agentRoutes } from "../server/routes/agents";
import { modeCapFrom } from "../shared/agent-modes";
import { holdText, liveTaskSet, mcpServers, mcpServerText, mcpText, shownTasks, taskText, type AgentTask } from "../shared/agent-tasks";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "tasks312-"));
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

const sys = (o: Record<string, unknown>) => ({ type: "system", session_id: "s1", uuid: "x", ...o }) as unknown as SDKMessage;
const TOOL_USE = "toolu_01XoD8b723rUJuiuNjNcgJfW";
const TASK = "b7fw1hu2v";
// The real frames for one background Bash call, in the order they came.
const BASH_CALL = {
  type: "assistant",
  parent_tool_use_id: null,
  session_id: "s1",
  uuid: "a1",
  message: { role: "assistant", content: [{ type: "tool_use", id: TOOL_USE, name: "Bash", input: { command: "sleep 41", description: "Background sleep for 41 seconds", run_in_background: true } }] },
} as unknown as SDKMessage;
const LEVEL_ON = sys({ subtype: "background_tasks_changed", tasks: [{ task_id: TASK, run_id: "0mx8rvjls-96486fe7", task_type: "local_bash", description: "Background sleep for 41 seconds" }] });
const STARTED = sys({ subtype: "task_started", task_id: TASK, run_id: "0mx8rvjls-96486fe7", tool_use_id: TOOL_USE, description: "Background sleep for 41 seconds", is_backgrounded: true, task_type: "local_bash" });
const KILLED = sys({ subtype: "task_updated", task_id: TASK, patch: { status: "killed", end_time: 1796375980246 } });
const STOPPED = sys({ subtype: "task_notification", task_id: TASK, tool_use_id: TOOL_USE, status: "stopped", output_file: "/tmp/x/tasks/b7fw1hu2v.output", summary: "Background sleep for 41 seconds" });
const COMPLETED = sys({ subtype: "task_notification", task_id: TASK, tool_use_id: TOOL_USE, status: "completed", output_file: "/tmp/x/tasks/b7fw1hu2v.output", summary: 'Background command "Background sleep for 41 seconds" completed (exit code 0)' });
const LEVEL_OFF = sys({ subtype: "background_tasks_changed", tasks: [] });
// mcpServerStatus(), shaped as the real answer (names and configuration made up: never kept).
const MCP_RAW = [
  { name: "files", status: "connected", serverInfo: { name: "files", version: "1" }, config: { type: "stdio", command: "/secret/bin", env: { TOKEN: "t0ps3cret" } }, scope: "user", source: "user", tools: [{ name: "read" }, { name: "list" }] },
  { name: "tracker", status: "failed", error: "connect ECONNREFUSED 127.0.0.1:9", config: { type: "http", url: "https://example.invalid/mcp?key=abc" }, scope: "user", source: "user" },
  { name: "drive", status: "needs-auth", config: { type: "http", url: "https://example.invalid/d" }, scope: "claudeai", source: "claudeai" },
];
const INIT_MCP = MCP_RAW.map((s) => ({ name: s.name, status: s.name === "drive" ? "needs-auth" : "pending", source: s.source }));
const init = sys({ subtype: "init", apiKeySource: "none", claude_code_version: "2", model: "claude-haiku-5-5", cwd: "/x", tools: [], mcp_servers: INIT_MCP, permissionMode: "default", slash_commands: [], output_style: "default" });
const reply = (text: string) => ({ type: "assistant", parent_tool_use_id: null, session_id: "s1", uuid: "r", message: { role: "assistant", content: [{ type: "text", text }] } }) as unknown as SDKMessage;
const result = sys({ type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, stop_reason: "end_turn", terminal_reason: "completed", usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} });
const lifecycle = (command_uuid: string) => ({ type: "command_lifecycle", command_uuid, state: "started" }) as unknown as SDKMessage;

/**
 * A fake Claude Code whose first turn starts one background Bash task. stopTask ends it (only while
 * the prompt stream is open), `finishTask()` lets it complete, and either way Claude Code then
 * takes a turn to report it. It runs until its input is closed and no task runs, or it is aborted.
 */
function fakeClaude(o: { tasks?: boolean; mcpFails?: boolean; reconnectFails?: boolean; holdFirst?: boolean; replyDelayMs?: number } = {}) {
  const seen = { stopTask: [] as string[], reconnect: [] as string[], mcpAsks: 0, inputClosed: false, aborted: false, exited: false, prompts: [] as string[] };
  let push: ((m: SDKMessage | "closed" | "aborted") => void) | undefined;
  let taskRunning = false;
  let release: (() => void) | undefined;
  const endTask = (how: "stopped" | "completed" | "silent") => {
    if (!taskRunning) return;
    taskRunning = false;
    // A missed bookend: only the live set says it is gone (sdk.d.ts warns consumers of this).
    if (how === "silent") return push?.(LEVEL_OFF);
    if (how === "stopped") push?.(KILLED);
    push?.(how === "stopped" ? STOPPED : COMPLETED);
    push?.(LEVEL_OFF);
    // Claude Code reports the task in a turn of its own.
    push?.(init);
    push?.(reply(`the task ${how}`));
    push?.(result);
  };
  const query: QueryFn = ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    const feed: (SDKMessage | "closed" | "aborted")[] = [];
    let wake: (() => void) | undefined;
    push = (m) => {
      feed.push(m);
      wake?.();
    };
    options.abortController?.signal.addEventListener("abort", () => {
      seen.aborted = true;
      push!("aborted");
    });
    void (async () => {
      for await (const m of prompt) {
        const text = String(m.message.content);
        seen.prompts.push(text);
        if (seen.prompts.length === 1) continue;
        const u = (m as { uuid?: string }).uuid;
        if (u) push!(lifecycle(u));
        if (o.replyDelayMs) await tick(o.replyDelayMs);
        push!(reply(`re: ${text}`));
        push!(result);
      }
      seen.inputClosed = true;
      push!("closed");
    })();
    const gen = (async function* () {
      while (!seen.prompts.length) await tick();
      yield init;
      if (o.tasks !== false) {
        yield BASH_CALL;
        taskRunning = true;
        yield LEVEL_ON;
        yield STARTED;
      }
      if (o.holdFirst) await new Promise<void>((r) => (release = r));
      yield reply("started");
      yield result;
      for (;;) {
        while (!feed.length) await new Promise<void>((r) => (wake = r));
        const m = feed.shift()!;
        if (m === "aborted") break;
        if (m === "closed") {
          if (!taskRunning) break;
          continue;
        }
        yield m;
        if (seen.inputClosed && !taskRunning && m === result) break;
      }
      seen.exited = true;
    })();
    const extra: Record<string, unknown> = {
      setPermissionMode: async () => {},
      stopTask: async (id: string) => {
        // After the prompt stream closes Claude Code does not answer (seen 2026-12-04).
        if (seen.inputClosed) return new Promise(() => {});
        seen.stopTask.push(id);
        if (id === TASK) setTimeout(() => endTask("stopped"), 5);
      },
      mcpServerStatus: async () => {
        seen.mcpAsks += 1;
        if (o.mcpFails) throw new Error("mcp status said no");
        return MCP_RAW;
      },
      reconnectMcpServer: async (name: string) => {
        seen.reconnect.push(name);
        if (o.reconnectFails) throw new Error("server exited with code 1");
      },
      close: () => {},
    };
    return Object.assign(gen, extra) as unknown as ReturnType<QueryFn>;
  };
  return { query, seen, finishTask: () => endTask("completed"), loseTask: () => endTask("silent"), release: () => release?.() };
}

function makeHost(f: ReturnType<typeof fakeClaude>, exitGraceMs = 60_000, emitted: { status: string; hold: boolean }[] = []) {
  return new AgentHost({
    registry: new AgentRegistry(scratch()),
    query: f.query,
    resolveClaude: () => ({ path: "/fake/claude", realPath: "/fake/claude-2", fileId: "1:1:1" }),
    env: () => loginOnlyEnv({ PATH: "/usr/bin" }),
    emit: (e) => {
      if (e.type === "agent") emitted.push({ status: e.data.status, hold: e.data.hold !== undefined });
    },
    modeCap: modeCapFrom("acceptEdits"),
    messageWaitMs: 300,
    exitGraceMs,
    checkpoints: null,
  });
}
const hostEvents = (host: AgentHost, id: string) => host.transcript(id).lines.filter((l) => l.from === "host").map((l) => l.message as Record<string, unknown>);

describe("reading what Claude Code reports about tasks and MCP servers (#312, #313)", () => {
  test("the live set: ids, types and descriptions; not a list says so", () => {
    expect(liveTaskSet((LEVEL_ON as unknown as { tasks: unknown }).tasks)).toEqual([{ id: TASK, type: "local_bash", description: "Background sleep for 41 seconds", ambient: false }]);
    expect(liveTaskSet([{ task_id: "w", ambient: true }])?.[0].ambient).toBe(true);
    expect(liveTaskSet({ tasks: "no" })).toBeNull();
  });

  test("MCP servers: name, state, error, scope and tool count, never their configuration", () => {
    const s = mcpServers(MCP_RAW)!;
    expect(s.map((x) => x.name)).toEqual(["drive", "files", "tracker"]);
    expect(s.find((x) => x.name === "files")).toEqual({ name: "files", status: "connected", scope: "user", source: "user", tools: 2 });
    const all = JSON.stringify(s);
    expect(all).not.toContain("t0ps3cret");
    expect(all).not.toContain("key=abc");
    expect(all).not.toContain("/secret/bin");
    expect(mcpServers("nope")).toBeNull();
  });

  test("the MCP line counts each state; a failed read and no reading are said apart", () => {
    const at = "2026-12-04T09:19:37.000Z";
    const t = mcpText({ at, from: "status", servers: mcpServers(MCP_RAW)! });
    expect(t.text).toBe("MCP servers: 1 connected, 1 failed, 1 need a login of 3 (read 09:19:37 UTC).");
    expect(t.tone).toBe("warn");
    expect(mcpText({ at, from: "init", servers: mcpServers(INIT_MCP)! }).text).toContain("2 still connecting");
    expect(mcpText({ at, unread: "Query closed" })).toMatchObject({ tone: "bad", text: expect.stringContaining("could not read (Query closed)") });
    expect(mcpText(undefined).text).toContain("not read yet");
    expect(mcpText({ at, from: "status", servers: [] }).text).toContain("none in this session");
    const s = mcpServers(MCP_RAW)!;
    expect(mcpServerText(s.find((x) => x.name === "tracker")!)).toBe("tracker (user): failed: connect ECONNREFUSED 127.0.0.1:9");
    expect(mcpServerText(s.find((x) => x.name === "drive")!)).toContain("run /mcp in a terminal");
  });

  test("a task's line: kind, command, since when; how it ended; running ones listed first", () => {
    const run: AgentTask = { id: "a", type: "local_bash", description: "Background sleep", command: "sleep 41", running: true, seenAt: "2026-12-04T09:19:38.000Z" };
    expect(taskText(run)).toBe("shell · Background sleep: sleep 41 · running since 09:19:38 UTC");
    const done: AgentTask = { id: "b", type: "local_agent", description: "Explore", running: false, seenAt: "2026-12-04T09:19:38.000Z", ended: { status: "stopped", at: "2026-12-04T09:19:40.000Z" } };
    expect(taskText(done)).toBe("subagent · Explore · stopped at 09:19:40 UTC");
    expect(taskText({ ...done, ended: { status: "ended", at: done.ended!.at } })).toContain("has not said how yet");
    expect(shownTasks([done, run]).map((t) => t.id)).toEqual(["a", "b"]);
    const h = { since: "2026-12-04T09:19:40.000Z", endsBy: "2026-12-04T09:20:10.000Z" };
    expect(holdText(h, 1, "done")).toBe("done; 1 background task still runs. AnviDeck ends Claude Code with it at 09:20:10 UTC unless you keep it running. When a task ends, Claude Code takes a turn to report it.");
    expect(holdText({ ...h, kept: "2026-12-04T09:19:50.000Z" }, 2, "done")).toContain("Kept running by you since 09:19:50 UTC");
  });
});

describe("a finished agent whose background task still runs (#312)", () => {
  test("its turn is done, its session stays open, and the card lists the task with its command", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => host.get(a.id).hold !== undefined);
    const v = host.get(a.id);
    expect(v.status).toBe("done");
    expect(v.running).toBe(true);
    expect(v.exiting).toBeUndefined();
    expect(v.hold?.endsBy).toBeDefined();
    expect(v.tasks).toEqual([expect.objectContaining({ id: TASK, type: "local_bash", command: "sleep 41", running: true })]);
    // The prompt stream is still open: Claude Code can still stop one task and report it.
    expect(f.seen.inputClosed).toBe(false);
    expect(hostEvents(host, a.id).some((e) => e.event === "held-for-tasks")).toBe(true);
    host.stop(a.id);
  });

  test("Stop on one task asks Claude Code to stop it; it reports the task, then the agent's session ends", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => host.get(a.id).hold !== undefined);
    await host.stopTask(a.id, TASK);
    expect(f.seen.stopTask).toEqual([TASK]);
    // Claude Code's turn about the stopped task runs as a turn, then the run ends as usual.
    await until(() => f.seen.exited);
    await until(() => !host.get(a.id).running);
    const v = host.get(a.id);
    expect(v.status).toBe("done");
    expect(v.hold).toBeUndefined();
    const ev = hostEvents(host, a.id).map((e) => e.event);
    expect(ev).toContain("task-stop-asked");
    expect(ev).toContain("turn-started-by-claude-code");
    expect(ev).not.toContain("process-ended");
  });

  test("while its turn reports a task the agent reads as working", async () => {
    const f = fakeClaude();
    const emitted: { status: string; hold: boolean }[] = [];
    const host = makeHost(f, 60_000, emitted);
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => host.get(a.id).hold !== undefined);
    const from = emitted.length;
    f.finishTask();
    await until(() => !host.get(a.id).running);
    expect(host.transcript(a.id).lines.some((l) => (l.message as { message?: { content?: { text?: string }[] } }).message?.content?.[0]?.text === "the task completed")).toBe(true);
    expect(hostEvents(host, a.id).find((e) => e.event === "turn-started-by-claude-code")).toBeDefined();
    expect(host.get(a.id).tasks).toBeUndefined();
    // Held and done, then working on its report, then done again.
    const after = emitted.slice(from);
    const w = after.findIndex((x) => x.status === "working" && !x.hold);
    expect(w).toBeGreaterThanOrEqual(0);
    expect(after.slice(w).some((x) => x.status === "done")).toBe(true);
  });

  test("at the limit AnviDeck ends Claude Code with the task, and says which task", async () => {
    const f = fakeClaude();
    const host = makeHost(f, 120);
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => f.seen.aborted, 3000);
    await until(() => !host.get(a.id).running);
    const v = host.get(a.id);
    expect(v.status).toBe("done");
    const ended = hostEvents(host, a.id).find((e) => e.event === "process-ended");
    expect(String(ended?.reason)).toContain("(sleep 41)");
    expect(String(ended?.reason)).toContain("you did not keep it running");
  });

  test("Keep running holds it past the limit; when the task ends Claude Code reports it and the run ends", async () => {
    const f = fakeClaude();
    const host = makeHost(f, 120);
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => host.get(a.id).hold !== undefined);
    const kept = host.keepRunning(a.id);
    expect(kept.hold?.kept).toBeDefined();
    expect(kept.hold?.endsBy).toBeUndefined();
    await tick(300);
    expect(f.seen.aborted).toBe(false);
    expect(host.get(a.id).running).toBe(true);
    // It still counts against the cap: it is running.
    expect(host.running).toBe(1);
    f.finishTask();
    await until(() => f.seen.exited);
    await until(() => !host.get(a.id).running);
    expect(f.seen.aborted).toBe(false);
    expect(hostEvents(host, a.id).map((e) => e.event)).toEqual(expect.arrayContaining(["kept-running", "turn-started-by-claude-code"]));
  });

  test("your message during the hold starts its next turn", async () => {
    const f = fakeClaude({ replyDelayMs: 60 });
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => host.get(a.id).hold !== undefined);
    const first = host.get(a.id).hold!.since;
    await tick(10);
    host.message(a.id, { text: "how is it going?" });
    // Taken in, not answered yet: the agent works on your message, no longer held.
    await until(() => hostEvents(host, a.id).some((e) => e.event === "message-delivered"));
    expect(host.get(a.id).status).toBe("working");
    expect(host.get(a.id).hold).toBeUndefined();
    // Delivered, answered, and the turn ended with the task still running: held again, anew.
    await until(() => host.transcript(a.id).lines.some((l) => (l.message as { message?: { content?: { text?: string }[] } }).message?.content?.[0]?.text === "re: how is it going?"));
    await until(() => host.get(a.id).hold !== undefined && host.get(a.id).hold!.since !== first);
    expect(hostEvents(host, a.id).map((e) => e.event).filter((e) => e === "held-for-tasks").length).toBe(2);
    expect(hostEvents(host, a.id).some((e) => e.event === "turn-started-by-claude-code")).toBe(false);
    expect(host.get(a.id).status).toBe("done");
    host.stop(a.id);
  });

  test("Stop on the agent while it is held ends Claude Code and its tasks; the result stands", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => host.get(a.id).hold !== undefined);
    const v = host.stop(a.id);
    expect(v.hold).toBeUndefined();
    await until(() => f.seen.aborted);
    await until(() => !host.get(a.id).running);
    expect(host.get(a.id).status).toBe("done");
    expect(String(hostEvents(host, a.id).find((e) => e.event === "process-ended")?.reason)).toContain("stopped by you after its result");
  });

  test("a task that leaves the live set without a word reads as ended, and the hold gets a fresh window", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => host.get(a.id).hold !== undefined);
    f.loseTask();
    await until(() => host.get(a.id).tasks?.[0]?.running === false);
    expect(host.get(a.id).tasks?.[0].ended?.status).toBe("ended");
    expect(host.get(a.id).hold).toBeDefined();
    expect(hostEvents(host, a.id).some((e) => e.event === "tasks-ended-after-result")).toBe(true);
    host.stop(a.id);
  });

  test("what it refuses: no such task, a task that ended, keep with nothing held, not running", async () => {
    const f = fakeClaude({ tasks: false });
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "no tasks" });
    // Without a background task the run ends at its result, as before.
    await until(() => !host.get(a.id).running || host.get(a.id).exiting !== undefined);
    expect(host.get(a.id).hold).toBeUndefined();
    await until(() => !host.get(a.id).running);
    await expect(host.stopTask(a.id, TASK)).rejects.toMatchObject({ status: 409 });
    expect(() => host.keepRunning(a.id)).toThrow(/not running/);
    expect(() => host.keepRunning("nope")).toThrow(/no agent/);

    const g = fakeClaude();
    const h2 = makeHost(g);
    const b = h2.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => h2.get(b.id).hold !== undefined);
    await expect(h2.stopTask(b.id, "other")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no background task other") });
    h2.stop(b.id);
  });
});

describe("an agent's MCP servers (#313)", () => {
  test("listed from init, then as the session answers; their configuration is never kept", async () => {
    const f = fakeClaude({ tasks: false });
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "hi" });
    await until(() => host.get(a.id).mcp !== undefined && "servers" in host.get(a.id).mcp! && (host.get(a.id).mcp as { from: string }).from === "status");
    const m = host.get(a.id).mcp as { from: string; servers: { name: string; status: string; error?: string }[] };
    expect(m.servers.map((s) => `${s.name}:${s.status}`)).toEqual(["drive:needs-auth", "files:connected", "tracker:failed"]);
    expect(m.servers.find((s) => s.name === "tracker")?.error).toContain("ECONNREFUSED");
    expect(JSON.stringify(host.get(a.id))).not.toContain("t0ps3cret");
    expect(f.seen.mcpAsks).toBeGreaterThan(0);
  });

  test("read while its first turn still runs, not only at its end", async () => {
    const f = fakeClaude({ holdFirst: true });
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "hi" });
    await until(() => (host.get(a.id).mcp as { from?: string } | undefined)?.from === "status");
    expect(host.get(a.id).status).toBe("working");
    f.release();
    await until(() => host.get(a.id).hold !== undefined);
    host.stop(a.id);
  });

  test("a failed read says could not read, with why", async () => {
    const f = fakeClaude({ tasks: true, mcpFails: true });
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "hi" });
    await until(() => { const m = host.get(a.id).mcp; return !!m && "unread" in m; });
    expect(host.get(a.id).mcp).toMatchObject({ unread: "mcp status said no" });
    host.stop(a.id);
  });

  test("Reconnect asks Claude Code for that server, then reads their state again; unknown names and failures are said", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => (host.get(a.id).mcp as { from?: string } | undefined)?.from === "status");
    const asks = f.seen.mcpAsks;
    await host.reconnectMcp(a.id, "tracker");
    expect(f.seen.reconnect).toEqual(["tracker"]);
    await until(() => f.seen.mcpAsks > asks);
    await expect(host.reconnectMcp(a.id, "nope")).rejects.toMatchObject({ status: 404 });
    expect(hostEvents(host, a.id).map((e) => e.event)).toEqual(expect.arrayContaining(["mcp-reconnect-asked", "mcp-reconnected"]));
    host.stop(a.id);

    const g = fakeClaude({ reconnectFails: true });
    const h2 = makeHost(g);
    const b = h2.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => (h2.get(b.id).mcp as { from?: string } | undefined)?.from === "status");
    await expect(h2.reconnectMcp(b.id, "tracker")).rejects.toMatchObject({ status: 502, message: expect.stringContaining("server exited with code 1") });
    expect(hostEvents(h2, b.id).some((e) => e.event === "mcp-reconnect-failed")).toBe(true);
    h2.stop(b.id);
  });
});

describe("the routes (#312, #313)", () => {
  test("keep, stop a task and reconnect reach the host; refusals keep their status", async () => {
    const f = fakeClaude();
    const host = makeHost(f);
    const app = new Hono().route("/api/agents", agentRoutes(host, async () => ({ state: "ok" }) as never));
    const a = host.start({ cwd: scratch(), prompt: "start a sleep" });
    await until(() => (host.get(a.id).mcp as { from?: string } | undefined)?.from === "status" && host.get(a.id).hold !== undefined);
    const post = (p: string) => app.request(`http://127.0.0.1:4000/api/agents/${a.id}${p}`, { method: "POST", headers: { host: "127.0.0.1:4000", origin: "http://127.0.0.1:4000" } });
    const r1 = await post("/mcp/tracker/reconnect");
    expect(r1.status).toBe(200);
    const r2 = await post("/tasks/keep");
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as { hold?: { kept?: string } }).hold?.kept).toBeDefined();
    const r3 = await post(`/tasks/${TASK}/stop`);
    expect(r3.status).toBe(200);
    expect(f.seen.stopTask).toEqual([TASK]);
    const r4 = await post("/tasks/nope/stop");
    expect(r4.status).toBe(409);
    await until(() => !host.get(a.id).running);
  });
});
