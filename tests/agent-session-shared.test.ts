// Another process on a running agent's Claude Code session (#327): `claude --resume <its session>`
// in a terminal while the agent runs. The live sessions are given as `~/.claude/sessions` would list
// them; the agent's own Claude Code is listed there too, under the same session, and is told apart
// by its parent. Claude Code is a fake that holds its turn open, so the agent stays running.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, parentPidOf, type HostEvent, type QueryFn } from "../server/agents/host";
import { AgentRegistry } from "../server/agents/registry";
import { loginOnlyEnv } from "../server/agents/login";
import { modeCapFrom } from "../shared/agent-modes";
import { sessionSharedText } from "../shared/agent-session-shared";
import type { LiveSession, ReadReport } from "../shared/types";
import { buildTimeline } from "../ui/components/agents-model";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "shared327-"));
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
const OWN = 5001; // the agent's own Claude Code, a child of this server
const TERM = 4242; // `claude --resume` in a terminal
const ok = { status: "ok", errors: [] } as unknown as ReadReport;

/** A fake Claude Code that says its session at init and then holds its turn open until released. */
function heldClaude() {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const query: QueryFn = ({ options }) =>
    (async function* () {
      yield { type: "system", subtype: "init", apiKeySource: "none", session_id: SID, uuid: "i", model: "m", cwd: options.cwd, tools: [], mcp_servers: [], permissionMode: options.permissionMode, slash_commands: [], output_style: "default" } as unknown as SDKMessage;
      await held;
    })();
  return { query, release };
}

function setup() {
  const f = heldClaude();
  const state = { sessions: [] as Partial<LiveSession>[], report: ok, throws: undefined as string | undefined };
  const events: HostEvent[] = [];
  const parents = new Map<number, number>([[OWN, process.pid], [TERM, 1]]);
  const host = new AgentHost({
    registry: new AgentRegistry(scratch()),
    query: f.query,
    resolveClaude: () => ({ path: "/fake/claude", realPath: "/fake/claude-2", fileId: "1:1:1" }),
    env: () => loginOnlyEnv({ PATH: "/usr/bin" }),
    emit: (e) => events.push(e),
    modeCap: modeCapFrom("acceptEdits"),
    exitGraceMs: 60_000,
    checkpoints: null,
    adopt: {
      liveSessions: () => {
        if (state.throws) throw new Error(state.throws);
        return { sessions: state.sessions as LiveSession[], report: state.report };
      },
    },
    parentPid: (pid) => parents.get(pid),
  });
  const live = (pid: number, status = "busy", sessionId = SID) => ({ sessionId, pid, status, cwd: "/x", startedAt: 1796887942503 });
  const shared = (t: ReturnType<AgentHost["transcript"]>) => t.lines.map((l) => l.message as { event?: string; pid?: number }).filter((m) => m.event?.startsWith("session-shared"));
  return { f, host, state, events, parents, live, shared };
}

describe("another process on a running agent's session (#327)", () => {
  test("its own Claude Code on its session is not another process; a terminal's is, on the card and in its transcript, until it ends", async () => {
    const { f, host, state, events, live, shared } = setup();
    const a = host.start({ cwd: scratch(), prompt: "hello" });
    await until(() => host.get(a.id).sessionId === SID);

    state.sessions = [live(OWN)];
    host.checkSessions();
    expect(host.get(a.id).sessionShared).toBeUndefined();
    expect(shared(host.transcript(a.id))).toEqual([]);

    state.sessions = [live(OWN), live(TERM), live(7777, "busy", "another-session")];
    const before = events.length;
    host.checkSessions();
    expect(host.get(a.id).sessionShared).toMatchObject({ others: [{ pid: TERM, status: "busy", since: "2026-12-10T07:32:22.503Z" }] });
    expect(events.slice(before).some((e) => e.type === "agent" && (e.data as { sessionShared?: unknown }).sessionShared)).toBe(true);
    expect(shared(host.transcript(a.id))).toEqual([expect.objectContaining({ event: "session-shared", pid: TERM, status: "busy", sessionId: SID })]);

    // Seen again: no second record, no push. Its status changes: pushed, not recorded.
    const n = events.length;
    host.checkSessions();
    expect(events.length).toBe(n);
    state.sessions = [live(OWN), live(TERM, "idle")];
    host.checkSessions();
    expect(events.length).toBe(n + 1);
    expect(host.get(a.id).sessionShared).toMatchObject({ others: [{ pid: TERM, status: "idle" }] });
    expect(shared(host.transcript(a.id))).toHaveLength(1);

    // It ends: the warning clears and the end is recorded.
    state.sessions = [live(OWN)];
    host.checkSessions();
    expect(host.get(a.id).sessionShared).toBeUndefined();
    expect(shared(host.transcript(a.id)).map((m) => m.event)).toEqual(["session-shared", "session-shared-ended"]);
    f.release();
    host.stopAll("test over");
  });

  test("a look that cannot read says so, and claims no process ended; the next good look compares with the last good one", async () => {
    const { f, host, state, live, shared } = setup();
    const a = host.start({ cwd: scratch(), prompt: "hello" });
    await until(() => host.get(a.id).sessionId === SID);
    state.sessions = [live(OWN), live(TERM)];
    host.checkSessions();

    state.report = { status: "partial", errors: ["9.json: bad JSON"] } as unknown as ReadReport;
    host.checkSessions();
    expect(host.get(a.id).sessionShared).toMatchObject({ unread: expect.stringContaining("9.json: bad JSON") });
    state.report = ok;
    state.throws = "EACCES";
    host.checkSessions();
    expect(host.get(a.id).sessionShared).toMatchObject({ unread: expect.stringContaining("EACCES") });
    expect(shared(host.transcript(a.id)).map((m) => m.event)).toEqual(["session-shared"]);

    // Readable again with the terminal still there: still warned, not recorded twice.
    state.throws = undefined;
    host.checkSessions();
    expect(host.get(a.id).sessionShared).toMatchObject({ others: [{ pid: TERM }] });
    expect(shared(host.transcript(a.id)).map((m) => m.event)).toEqual(["session-shared"]);
    f.release();
    host.stopAll("test over");
  });

  test("a process whose parent cannot be read counts as another's: a look that cannot tell warns", async () => {
    const { f, host, state, parents, live } = setup();
    const a = host.start({ cwd: scratch(), prompt: "hello" });
    await until(() => host.get(a.id).sessionId === SID);
    parents.delete(TERM);
    state.sessions = [live(OWN), live(TERM)];
    host.checkSessions();
    expect(host.get(a.id).sessionShared).toMatchObject({ others: [{ pid: TERM }] });
    f.release();
    host.stopAll("test over");
  });

  test("an agent not running here is not looked at, and the live sessions are not read when none runs", async () => {
    const { f, host, state, live } = setup();
    let reads = 0;
    const a = host.start({ cwd: scratch(), prompt: "hello" });
    await until(() => host.get(a.id).sessionId === SID);
    f.release();
    host.stopAll("test over");
    await until(() => !host.get(a.id).running);
    state.sessions = new Proxy([live(TERM)], { get: (t, k) => (k === "map" && reads++, Reflect.get(t, k)) }) as never;
    host.checkSessions();
    expect(reads).toBe(0);
    expect(host.get(a.id).sessionShared).toBeUndefined();
  });

  test("the default parent lookup: a child of this process names this process; an ended one cannot be read", async () => {
    const child = Bun.spawn(["sleep", "5"]);
    expect(parentPidOf(child.pid)).toBe(process.pid);
    child.kill();
    await child.exited;
    expect(parentPidOf(child.pid)).toBeUndefined();
  });

  test("the card's words and the transcript's lines", () => {
    expect(sessionSharedText({ at: "t", others: [{ pid: 4242, status: "busy", since: "s" }] })).toBe(
      "Another process also runs its Claude Code session (pid 4242, busy), such as `claude --resume` in a terminal. The two can write over each other's turns, and AnviDeck cannot stop it: end it there.",
    );
    expect(sessionSharedText({ at: "t", others: [{ pid: 1, status: "busy", since: "s" }, { pid: 2, status: "idle", since: "s" }] })).toContain("2 other processes also run its Claude Code session (pid 1, busy; pid 2, idle)");
    expect(sessionSharedText({ at: "t", unread: "x could not be read" })).toBe("Whether another process also runs its session is not known: x could not be read.");
    const tl = buildTimeline({
      lines: [
        { at: "2026-12-10T08:00:00Z", from: "host", message: { event: "session-shared", pid: 4242, status: "busy", sessionId: SID } },
        { at: "2026-12-10T08:01:00Z", from: "host", message: { event: "session-shared-ended", pid: 4242, sessionId: SID } },
      ],
    } as never);
    const texts = tl.items.filter((i) => i.kind === "event").map((i) => (i as { text: string; tone: string }));
    expect(texts).toEqual([
      expect.objectContaining({ text: "another process (pid 4242, busy) also runs its session, such as `claude --resume` in a terminal", tone: "warn" }),
      expect.objectContaining({ text: "the other process on its session (pid 4242) has ended", tone: "info" }),
    ]);
  });
});
