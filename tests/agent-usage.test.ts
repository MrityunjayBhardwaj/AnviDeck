// An agent's context use, its turn's tokens, its compactions and the plan's usage (#307), and the
// slash commands its session offers, with /compact (#309). The SDK answers below are real ones from
// a tiny run on this login (2026-12-03, @anthropic-ai/claude-agent-sdk 0.3.318, haiku), trimmed.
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
import { buildTimeline } from "../ui/components/agents-model";
import { modeCapFrom } from "../shared/agent-modes";
import {
  agentCommands,
  compactText,
  contextReading,
  contextText,
  matchCommands,
  newestPlanUsage,
  planText,
  planUsage,
  turnText,
  turnTokens,
} from "../shared/agent-usage";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "usage307-"));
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

const AT = "2026-12-03T06:35:21.000Z";
// getContextUsage({ detail: "summary" }) after a one-word turn (categories trimmed to id, kind, tokens).
const CONTEXT_RAW = {
  totalTokens: 52515,
  maxTokens: 1000000,
  rawMaxTokens: 1000000,
  percentage: 5,
  model: "claude-haiku-5-5",
  categories: [
    { id: "system_prompt", name: "System prompt", kind: "used", tokens: 141, color: "x" },
    { id: "mcp_tools_deferred", name: "MCP tools (deferred)", kind: "deferred", tokens: 282744, color: "x" },
    { id: "messages", name: "Messages", kind: "used", tokens: 12621, color: "x" },
    { id: "autocompact_buffer", name: "Autocompact buffer", kind: "buffer", tokens: 33000, color: "x" },
    { id: "free_space", name: "Free space", kind: "free", tokens: 914485, color: "x" },
  ],
};
// The result message's usage for that turn.
const USAGE_RAW = { input_tokens: 2, cache_creation_input_tokens: 52757, cache_read_input_tokens: 0, output_tokens: 4, service_tier: "standard" };
// usage_EXPERIMENTAL_…({ skipBehaviors: true }) on the Max login (undocumented keys trimmed, two kept).
const PLAN_RAW = {
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: null,
    seven_day: { utilization: 2, utilization_precise: 1.6, resets_at: "2026-12-10T03:00:00.452474+00:00" },
    seven_day_opus: null,
    seven_day_sonnet: null,
    tangelo: null,
    limits: [{ kind: "weekly_all", percent: 2 }],
    model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: "2026-12-10T03:00:00+00:00" }],
  },
};
// The same call with no login.
const PLAN_NONE = { subscription_type: null, rate_limits_available: false, rate_limits: null };
// supportedCommands(), three of 218 kept, plus an internal one.
const COMMANDS_RAW = [
  { name: "compact", description: "Clear conversation history but keep a summary in context", argumentHint: "<optional custom summarization instructions>", builtin: true },
  { name: "anvi:add-phase", description: "Add phase to end of current milestone in roadmap (user)", argumentHint: "", aliases: ["anvi-add-phase"] },
  { name: "context", description: "Visualize current context usage", argumentHint: "", builtin: true },
  { name: "__remote-workflow", description: "internal", argumentHint: "", builtin: true },
];
// compact_boundary after /compact on that session.
const COMPACT_META = { trigger: "manual", pre_tokens: 52519, post_tokens: 18544, cumulative_dropped_tokens: 33975, duration_ms: 4664 };

describe("reading what Claude Code reports (#307, #309)", () => {
  test("context: the totals and the compaction reserve, classified by kind", () => {
    expect(contextReading(CONTEXT_RAW, AT)).toEqual({ at: AT, used: 52515, max: 1000000, percentage: 5, model: "claude-haiku-5-5", reserved: 33000 });
    const t = contextText(contextReading(CONTEXT_RAW, AT));
    expect(t.text).toContain("52,515 of 1,000,000 tokens (5%)");
    expect(t.text).toContain("2026-12-03 06:35 UTC");
    expect(t.pct).toBe(5);
  });

  test("a context answer without totals, or a failed read, says could not read, never a zero", () => {
    const bad = contextReading({ categories: [] }, AT);
    expect(bad).toEqual({ at: AT, unread: expect.stringContaining("totalTokens") });
    const t = contextText(bad);
    expect(t.tone).toBe("bad");
    expect(t.text).toContain("could not read");
    expect(t.text).not.toMatch(/\b0 of\b/);
    expect(t.pct).toBeUndefined();
    expect(contextText(undefined).text).toContain("not measured yet");
  });

  test("turn tokens add new, cache-written and cache-read input; output as reported", () => {
    expect(turnTokens(USAGE_RAW, AT)).toEqual({ at: AT, input: 52759, output: 4, cacheRead: 0 });
    expect(turnTokens({}, AT)).toBeUndefined();
    // A turn that only ran /compact reports zero (seen 2026-12-03): said so, not "0 tokens in".
    expect(turnText(turnTokens({ input_tokens: 0, output_tokens: 0 }, AT))).toContain("reported no tokens");
    expect(turnText(turnTokens({ ...USAGE_RAW, cache_read_input_tokens: 1000 }, AT))).toContain("53,759 tokens in (1,000 read from the cache), 4 out");
  });

  test("plan usage: the documented windows only, null ones left out, model windows named", () => {
    const u = planUsage(PLAN_RAW, AT);
    expect(u).toEqual({
      at: AT,
      plan: "max",
      windows: [
        { key: "seven_day", label: "7-day", utilization: 2, resetsAt: "2026-12-10T03:00:00.452474+00:00" },
        { key: "model:Fable", label: "7-day Fable", utilization: 0, resetsAt: "2026-12-10T03:00:00+00:00" },
      ],
    });
    const t = planText({ from: "a1", usage: u });
    expect(t.text).toBe("Plan usage (max): 7-day 2% (resets 2026-12-10 03:00 UTC) · 7-day Fable 0% (resets 2026-12-10 03:00 UTC); read 2026-12-03 06:35 UTC by agent a1's session. Every agent counts toward these.");
    expect(t.tone).toBe("ok");
  });

  test("plan usage: no plan limits, an unknown shape, and a failed call are each said apart", () => {
    expect(planText({ from: "a1", usage: planUsage(PLAN_NONE, AT) }).text).toContain("plan limits do not apply");
    const odd = planUsage({ something: "else" }, AT);
    expect(odd).toEqual({ at: AT, unread: expect.stringContaining("experimental") });
    expect(planText({ from: "a1", usage: odd }).tone).toBe("bad");
    expect(planText(null).text).toContain("not read yet");
  });

  test("the newest plan reading wins, whichever agent read it", () => {
    const older = { id: "a", planUsage: planUsage(PLAN_NONE, "2026-12-03T01:00:00Z") };
    const newer = { id: "b", planUsage: planUsage(PLAN_RAW, "2026-12-03T02:00:00Z") };
    expect(newestPlanUsage([older, newer, { id: "c" }])?.from).toBe("b");
    expect(newestPlanUsage([{ id: "c" }])).toBeNull();
  });

  test("commands: internal ones left out, sorted, notes where AnviDeck has its own control; aliases match", () => {
    const list = agentCommands(COMMANDS_RAW)!;
    expect(list.map((c) => c.name)).toEqual(["anvi:add-phase", "compact", "context"]);
    expect(list.find((c) => c.name === "compact")?.note).toContain("Compact button");
    expect(list.find((c) => c.name === "anvi:add-phase")?.note).toBeUndefined();
    expect(matchCommands(list, "/co").map((c) => c.name)).toEqual(["compact", "context"]);
    expect(matchCommands(list, "/anvi-add").map((c) => c.name)).toEqual(["anvi:add-phase"]);
    expect(matchCommands(list, "/compact keep the plan").map((c) => c.name)).toEqual(["compact"]);
    expect(agentCommands({ not: "a list" })).toBeNull();
  });

  test("commands that do something else here than in a terminal say so; a skill of the same name does not (#309)", () => {
    // As supportedCommands() listed them on 2026-12-19 (Claude Code 2.1.353, SDK session).
    const real = [
      { name: "clear", description: "Start a new session with empty context; loops carry over, and the old one stays in /resume", argumentHint: "[name]", aliases: ["reset", "new"], builtin: true },
      { name: "color", description: "Set the prompt bar color for this session", argumentHint: "[red|blue|green|yellow|purple|orange|pink|cyan|default]", builtin: true },
      { name: "focus", description: "Toggle focus view: just your prompt, summary, and response", argumentHint: "[on|off]", builtin: true },
      { name: "rename", description: "Rename the current conversation", argumentHint: "[name]", aliases: ["name"], builtin: true },
      { name: "heapdump", description: "Dump the JS heap to the Desktop; on Linux with no Desktop folder, the home directory", argumentHint: "", builtin: true },
      { name: "color", description: "my own skill", argumentHint: "", source: "user" },
    ];
    const list = agentCommands(real)!;
    const note = (n: string, builtin = true) => list.find((c) => c.name === n && !!c.builtin === builtin)?.note;
    expect(note("clear")).toContain("new session");
    expect(note("clear")).toContain("Resume goes on in the new one");
    expect(note("color")).toContain("nothing changes here");
    expect(note("focus")).toContain("isn't available here");
    expect(note("rename")).toContain("AnviDeck's tab keeps its name");
    expect(note("heapdump")).toContain("Desktop");
    expect(note("color", false)).toBeUndefined();
    // Aliases find them too.
    expect(matchCommands(list, "/reset").map((c) => c.name)).toEqual(["clear"]);
  });

  test("compaction line: by whom, the conversation's size before and after", () => {
    expect(compactText(1, { at: AT, trigger: "manual", preTokens: 52519, postTokens: 18544 })).toBe(
      "Compacted once; last by /compact: the conversation went from 52,519 to 18,544 tokens (the context also holds the system prompt, tools and memory), 2026-12-03 06:35 UTC. Detail from before then is only in Claude Code's summary.",
    );
    expect(compactText(undefined, undefined)).toBe("");
  });
});

const init = { type: "system", subtype: "init", apiKeySource: "none", session_id: "s1", claude_code_version: "2", model: "claude-haiku-5-5", cwd: "/x", tools: [], mcp_servers: [], permissionMode: "default", slash_commands: [], output_style: "default", uuid: "u" } as unknown as SDKMessage;
const result = (usage: unknown) => ({ type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, stop_reason: "end_turn", terminal_reason: "completed", usage, modelUsage: {}, session_id: "s1", uuid: "r" }) as unknown as SDKMessage;
const lifecycle = (command_uuid: string) => ({ type: "command_lifecycle", command_uuid, state: "started" }) as unknown as SDKMessage;

/**
 * A fake Claude Code that answers the context, usage and commands calls. It notes whether the
 * prompt stream had already been closed when the context was asked: the real process exits soon
 * after, and a read sent then can lose the race. A message "/compact" gets a compact_boundary.
 */
function fakeClaude(o: { contextFails?: boolean; noContext?: boolean; usageFails?: boolean; holdFirst?: boolean } = {}) {
  const seen = { contextOpts: [] as unknown[], contextAskedAfterClose: [] as boolean[], prompts: [] as string[], usageOpts: [] as unknown[], resumes: [] as unknown[] };
  let release: (() => void) | undefined;
  let releaseCompact: (() => void) | undefined;
  const query: QueryFn = ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    seen.resumes.push(options.resume);
    const it = prompt[Symbol.asyncIterator]();
    let closed = false;
    const next = async () => {
      const r = await it.next();
      if (r.done) closed = true;
      return r;
    };
    const gen = (async function* () {
      const first = await next();
      if (first.done) return;
      seen.prompts.push(String(first.value.message.content));
      yield init;
      if (o.holdFirst) await new Promise<void>((r) => (release = r));
      yield result(USAGE_RAW);
      for (;;) {
        const n = await next();
        if (n.done) return;
        const text = String(n.value.message.content);
        seen.prompts.push(text);
        const u = (n.value as { uuid?: string }).uuid;
        if (u) yield lifecycle(u);
        if (text === "/compact") {
          yield { type: "system", subtype: "compact_boundary", compact_metadata: COMPACT_META, session_id: "s1", uuid: "c" } as unknown as SDKMessage;
          yield init;
          yield { type: "system", subtype: "commands_changed", commands: COMMANDS_RAW.slice(0, 1), session_id: "s1", uuid: "cc" } as unknown as SDKMessage;
          if (o.holdFirst) await new Promise<void>((r) => (releaseCompact = r));
        }
        if (text === "/clear") {
          // As a real session answered /clear (2026-12-19, Claude Code 2.1.353): the reset names the
          // old session, and everything after it, init included, carries the new one.
          yield { type: "conversation_reset", trigger: "clear", new_conversation_id: "c2", session_id: "s1", uuid: "c2" } as unknown as SDKMessage;
          yield { ...(init as object), session_id: "s2" } as unknown as SDKMessage;
          yield { ...(result({ input_tokens: 0, output_tokens: 0 }) as object), session_id: "s2", result: "" } as unknown as SDKMessage;
          continue;
        }
        yield result({ input_tokens: 0, output_tokens: 0 });
      }
    })();
    const extra: Record<string, unknown> = {
      setPermissionMode: async () => {},
      supportedCommands: async () => COMMANDS_RAW,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (opts: unknown) => {
        seen.usageOpts.push(opts);
        if (o.usageFails) throw new Error("usage endpoint said 500");
        return PLAN_RAW;
      },
      close: () => {},
    };
    if (!o.noContext)
      extra.getContextUsage = async (opts: unknown) => {
        seen.contextOpts.push(opts);
        seen.contextAskedAfterClose.push(closed);
        if (o.contextFails) throw new Error("Query closed before response received");
        return CONTEXT_RAW;
      };
    return Object.assign(gen, extra) as unknown as ReturnType<QueryFn>;
  };
  return { query, seen, release: () => release?.(), releaseCompact: () => releaseCompact?.() };
}

function makeHost(f: ReturnType<typeof fakeClaude>, registry = new AgentRegistry(scratch())) {
  return new AgentHost({
    registry,
    query: f.query,
    resolveClaude: () => ({ path: "/fake/claude", realPath: "/fake/claude-2", fileId: "1:1:1" }),
    env: () => loginOnlyEnv({ PATH: "/usr/bin" }),
    emit: () => {},
    modeCap: modeCapFrom("acceptEdits"),
    messageWaitMs: 300,
    checkpoints: null,
  });
}

describe("the agent host keeps what Claude Code reports (#307)", () => {
  test("a fake agent's turn ends: its record has its context, its turn's tokens and the plan's usage, as reported", async () => {
    const f = fakeClaude();
    const registry = new AgentRegistry(scratch());
    const host = makeHost(f, registry);
    const a = host.start({ cwd: scratch(), prompt: "hi" });
    await until(() => host.get(a.id).context !== undefined && host.get(a.id).planUsage !== undefined);
    const v = host.get(a.id);
    expect(v.context).toMatchObject({ used: 52515, max: 1000000, percentage: 5, reserved: 33000 });
    expect(v.lastTurn).toMatchObject({ input: 52759, output: 4 });
    expect(v.planUsage).toMatchObject({ plan: "max", windows: [{ key: "seven_day", utilization: 2 }, { key: "model:Fable" }] });
    // Asked while the prompt stream was still open, and only for the plan's windows.
    expect(f.seen.contextAskedAfterClose).toEqual([false]);
    // The summary read: "full" makes token-count calls and was seen to lose the race with the exit.
    expect(f.seen.contextOpts).toEqual([{ detail: "summary" }]);
    expect(f.seen.usageOpts).toEqual([{ skipBehaviors: true }]);
    // Kept on disk: a finished agent still shows its last reading after a restart.
    await until(() => host.get(a.id).status === "done");
    expect(registry.load().find((r) => r.id === a.id)?.context).toMatchObject({ used: 52515 });
  });

  test("a failed context read and a failed usage call are kept as could not read, with why", async () => {
    const f = fakeClaude({ contextFails: true, usageFails: true });
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "hi" });
    await until(() => host.get(a.id).context !== undefined && host.get(a.id).planUsage !== undefined);
    expect(host.get(a.id).context).toEqual({ at: expect.any(String), unread: "Query closed before response received" });
    expect(host.get(a.id).planUsage).toEqual({ at: expect.any(String), unread: "usage endpoint said 500" });
    expect(contextText(host.get(a.id).context).text).toContain("could not read (Query closed before response received)");
  });

  test("a Claude Code without getContextUsage says so, not zero", async () => {
    const f = fakeClaude({ noContext: true });
    const host = makeHost(f);
    const a = host.start({ cwd: scratch(), prompt: "hi" });
    await until(() => host.get(a.id).context !== undefined);
    expect(host.get(a.id).context).toEqual({ at: expect.any(String), unread: "this Claude Code does not offer getContextUsage" });
  });
});

describe("commands and /compact (#309)", () => {
  async function running() {
    const f = fakeClaude({ holdFirst: true });
    const host = makeHost(f);
    const app = new Hono();
    app.route("/api/agents", agentRoutes(host, async () => ({ ok: true }) as never));
    const a = host.start({ cwd: scratch(), prompt: "hi" });
    await until(() => host.get(a.id).status === "working");
    await until(() => {
      const c = host.commands(a.id);
      return c.commands !== null;
    });
    return { f, host, app, a };
  }

  test("a running fake agent lists its session's commands over GET, internal ones left out", async () => {
    const { app, a, f } = await running();
    const r = await app.request(`/api/agents/${a.id}/commands`);
    expect(r.status).toBe(200);
    const j = (await r.json()) as { at: string; commands: { name: string }[] };
    expect(j.commands.map((c) => c.name)).toEqual(["anvi:add-phase", "compact", "context"]);
    expect(typeof j.at).toBe("string");
    f.release();
  });

  test("/compact is sent unchanged, Claude Code compacts, the record counts it, and commands_changed replaces the list", async () => {
    const { host, a, f } = await running();
    // Sent mid-turn: it waits in the prompt stream until the turn is over, as Claude Code takes it.
    const { message } = host.message(a.id, { text: "/compact" });
    expect(message.text).toBe("/compact");
    f.release();
    await until(() => host.get(a.id).compactions === 1);
    expect(f.seen.prompts).toEqual(["hi", "/compact"]);
    expect(host.get(a.id).lastCompact).toMatchObject({ trigger: "manual", preTokens: 52519, postTokens: 18544 });
    // The list commands_changed pushed replaces the one read at init.
    await until(() => {
      const c = host.commands(a.id);
      return c.commands !== null && c.commands.length === 1;
    });
    expect(host.commands(a.id).commands!.map((c) => c.name)).toEqual(["compact"]);
    f.releaseCompact();
    // The command's own turn reports no tokens: kept as reported.
    await until(() => host.get(a.id).lastTurn?.input === 0);
    await until(() => host.get(a.id).status === "done");
  });

  test("/clear: the agent follows Claude Code into the new session, keeps its lines, and Resume goes on in the new one", async () => {
    const { host, a, f } = await running();
    expect(host.get(a.id).sessionId).toBe("s1");
    host.message(a.id, { text: "/clear" });
    f.release();
    await until(() => host.get(a.id).sessionId === "s2");
    await until(() => host.get(a.id).status === "done");
    expect(f.seen.prompts).toEqual(["hi", "/clear"]);
    // The card's lines are AnviDeck's own record: what came before the reset is still there.
    const kept = JSON.stringify(host.transcript(a.id));
    expect(kept).toContain('"session_id":"s1"');
    expect(kept).toContain("conversation_reset");
    expect(kept).toContain('"session_id":"s2"');
    // The card marks where the context was emptied, with the session that keeps what came before.
    const marks = buildTimeline({ lines: host.transcript(a.id).lines } as never).items.filter((i) => i.kind === "event").map((i) => (i as { text: string; tone: string }));
    expect(marks).toContainEqual(expect.objectContaining({ text: "Claude Code started a new session (/clear): from here its context is empty, and what is above is not in its conversation (session s1 keeps it)", tone: "warn" }));
    await until(() => !host.get(a.id).running, 5000).catch(() => undefined);
    host.resume(a.id, "go on");
    await until(() => f.seen.resumes.length === 2);
    expect(f.seen.resumes).toEqual([undefined, "s2"]);
  });

  test("an agent that is not running cannot list commands: 409 with why", async () => {
    const { host, app, a, f } = await running();
    f.release();
    await until(() => host.get(a.id).status === "done");
    await until(() => !host.get(a.id).running, 5000).catch(() => undefined);
    const r = await app.request(`/api/agents/${a.id}/commands`);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toContain("not running");
    expect((await app.request(`/api/agents/nope/commands`)).status).toBe(404);
  });

  test("the overview carries the newest plan reading", async () => {
    const { app, a, f, host } = await running();
    f.release();
    await until(() => host.get(a.id).planUsage !== undefined);
    const o = (await (await app.request("/api/agents")).json()) as { planUsage: { from: string; usage: { plan: string } } };
    expect(o.planUsage).toMatchObject({ from: a.id, usage: { plan: "max" } });
  });
});
