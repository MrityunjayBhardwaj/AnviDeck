import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, HostError, type QueryFn } from "../server/agents/host";
import { AgentRegistry, LIVE_STATUSES } from "../server/agents/registry";
import { loginOnlyEnv, type ClaudeBinary } from "../server/agents/login";
import { NotesAgent } from "../server/agents/notes-agent";
import { NotesWorktrees } from "../server/agents/notes-worktree";
import { AgentTurns } from "../server/agents/turns";
import { spawnRun, type Run } from "../server/agents/worktree";
import { agentRoutes } from "../server/routes/agents";
import { whereParagraph, type NotesWhere, type NotesWorktreePlan } from "../shared/notes-agent";

/** #354: a finished Notes agent's worktree can be removed; one with anything in it worth keeping is refused, named. */

const dirs: string[] = [];
const scratch = (p = "notes-wt-") => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const sh = async (cwd: string, ...args: string[]) => {
  const r = await spawnRun("git", ["-C", cwd, ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A project like the real ones: a git checkout whose .anvi is an untracked link into a store folder. */
async function project(o: { git?: boolean; trackAnvi?: boolean } = {}) {
  const root = scratch();
  const main = join(root, "widget");
  const store = join(root, "store", "widget", ".anvi");
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "vyapti.md"), "# vyapti\n");
  mkdirSync(main);
  writeFileSync(join(main, "app.ts"), "export const x = 1;\n");
  if (o.git !== false) {
    await sh(main, "init", "-q", "-b", "main");
    await sh(main, "config", "user.email", "t@example.com");
    await sh(main, "config", "user.name", "t");
    if (o.trackAnvi) {
      mkdirSync(join(main, ".anvi"));
      writeFileSync(join(main, ".anvi", "vyapti.md"), "# tracked\n");
    }
    await sh(main, "add", "-A");
    await sh(main, "commit", "-q", "-m", "first");
  }
  if (!o.trackAnvi) symlinkSync(store, join(main, ".anvi"));
  return { root, main, store };
}

const CLAUDE: ClaudeBinary = { path: "/fake/bin/claude", realPath: "/fake/lib/claude", fileId: "1:1:1" };
const init = { type: "system", subtype: "init", apiKeySource: "none", session_id: "s1", claude_code_version: "2", model: "m", cwd: "/x", tools: [], mcp_servers: [], permissionMode: "default", slash_commands: [], output_style: "default", uuid: "u" } as unknown as SDKMessage;

function setup(o: { cap?: number; claude?: ClaudeBinary | null } = {}) {
  const started: { options: Options }[] = [];
  const query: QueryFn = ({ options }) => {
    started.push({ options });
    return (async function* () {
      yield init;
      await new Promise((_, rej) => options.abortController!.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    })();
  };
  const h = new AgentHost({
    registry: new AgentRegistry(scratch("notes-agent-reg-")),
    query,
    resolveClaude: () => (o.claude === undefined ? CLAUDE : o.claude),
    env: () => loginOnlyEnv({ PATH: "/usr/bin" }),
    cap: o.cap ?? 3,
  });
  const calls: string[][] = [];
  const run: Run = async (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    return spawnRun(cmd, args, opts);
  };
  let t = new Date(2026, 11, 23, 9, 30, 0);
  // The checkpoint hook is looked for in a home of its own (#361), never this machine's settings.
  const notes = new NotesAgent(h, { run, linkCheck: async () => ({ state: "asked", missing: [], differs: [] }), now: () => t, hookHome: scratch("notes-home-") });
  return { h, started, notes, calls, tick: () => (t = new Date(t.getTime() + 1000)) };
}

async function refusal(p: Promise<unknown>): Promise<HostError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HostError) return e;
    throw e;
  }
  throw new Error("expected a refusal, got success");
}

const TASK = "Re-check 1 out-of-date catalogue entry of widget, about app.";
const promptFor = (w: NotesWhere) => `${TASK}\n\n${whereParagraph(w)}`;
const worktrees = async (main: string) => (await sh(main, "worktree", "list", "--porcelain")).split("\n").filter((l) => l.startsWith("worktree ")).length;


type Sessions = { sessionId: string; pid: number; cwd: string; status: string }[];

/** A Notes agent started in its worktree, then stopped: what the button is offered for. */
async function finished(o: { sessions?: () => Sessions } = {}) {
  const p = await project();
  const s = setup();
  const w = await s.notes.plan({ cwd: p.main, kind: "recheck" });
  const r = await s.notes.start({ cwd: p.main, kind: "recheck", where: w, prompt: promptFor(w) });
  const id = r.agent.id;
  const turns = new AgentTurns(s.h, { sessions: () => ({ sessions: o.sessions?.() ?? [], report: { status: "ok", errors: [] } }) as never, edits: () => ({ edits: [] }) as never });
  const wt = new NotesWorktrees(s.h, (a) => turns.busy(a));
  const stop = async () => {
    s.h.stop(id);
    for (let i = 0; i < 200; i++) {
      const a = s.h.get(id);
      if (!a.running && !LIVE_STATUSES.has(a.status)) return;
      await Bun.sleep(10);
    }
    throw new Error(`agent ${id} did not stop: ${s.h.get(id).status}`);
  };
  return { p, s, w, id, wt, turns, stop };
}

async function why(p: Promise<NotesWorktreePlan>): Promise<Extract<NotesWorktreePlan, { ok: false }>> {
  const r = await p;
  if (r.ok) throw new Error(`expected a refusal, got ${JSON.stringify(r)}`);
  return r;
}

describe("removing a finished Notes agent's worktree (#354)", () => {
  test("a clean finished one: removed by git, not forced; the catalogue edit it made stays in the project's catalogues", async () => {
    const f = await finished();
    // The agent's edit, through the link.
    writeFileSync(join(f.w.cwd, ".anvi", "vyapti.md"), "# vyapti\n\nVALIDATED\n");
    await f.stop();
    const plan = await f.wt.plan(f.id);
    expect(plan).toMatchObject({ ok: true, worktree: f.w.cwd, project: f.p.main, catalogues: f.p.store, warnings: [] });
    const before = await worktrees(f.p.main);
    const r = await f.wt.remove(f.id, { worktree: f.w.cwd });
    expect(r).toEqual({ removed: true, worktree: f.w.cwd, catalogues: f.p.store, cataloguesKept: true });
    expect(existsSync(f.w.cwd)).toBe(false);
    expect(await worktrees(f.p.main)).toBe(before - 1);
    expect(readFileSync(join(f.p.store, "vyapti.md"), "utf8")).toContain("VALIDATED");
    expect(existsSync(join(f.p.main, ".anvi", "vyapti.md"))).toBe(true);
    // Asked again: it is gone, and says so.
    expect((await why(f.wt.plan(f.id))).refusal).toBe("gone");
  });

  test("refused while the agent runs, nothing removed", async () => {
    const f = await finished();
    expect((await why(f.wt.plan(f.id))).refusal).toBe("running");
    const e = await refusal(f.wt.remove(f.id, { worktree: f.w.cwd }));
    expect(e.status).toBe(409);
    expect(existsSync(f.w.cwd)).toBe(true);
    f.s.h.stopAll("test over");
  });

  test("a changed tracked file and an untracked one are named, and nothing is removed", async () => {
    const f = await finished();
    await f.stop();
    writeFileSync(join(f.w.cwd, "app.ts"), "export const x = 2;\n");
    writeFileSync(join(f.w.cwd, "notes.txt"), "mine\n");
    const r = await why(f.wt.plan(f.id));
    expect(r.refusal).toBe("changes");
    expect(r.changes!.sort()).toEqual(["app.ts", "notes.txt"]);
    expect(r.why).toContain("app.ts");
    const e = await refusal(f.wt.remove(f.id, { worktree: f.w.cwd }));
    expect(e.status).toBe(409);
    expect(existsSync(join(f.w.cwd, "notes.txt"))).toBe(true);
  });

  test("a commit only the worktree holds is named, and nothing is removed", async () => {
    const f = await finished();
    await f.stop();
    writeFileSync(join(f.w.cwd, "app.ts"), "export const x = 3;\n");
    await sh(f.w.cwd, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qam", "agent committed anyway");
    const r = await why(f.wt.plan(f.id));
    expect(r.refusal).toBe("commits");
    expect(r.commits).toHaveLength(1);
    expect(r.commits![0]).toContain("agent committed anyway");
    await refusal(f.wt.remove(f.id, { worktree: f.w.cwd }));
    expect(existsSync(f.w.cwd)).toBe(true);
    // Put on a branch, it no longer blocks.
    await sh(f.w.cwd, "branch", "kept");
    expect((await f.wt.plan(f.id)).ok).toBe(true);
  });

  test("an ignored file git would delete silently is named; a real .anvi folder in place of the link is too", async () => {
    const f = await finished();
    await f.stop();
    writeFileSync(join(f.p.main, ".git", "info", "exclude"), "/.anvi\n/ref\n*.log\n");
    writeFileSync(join(f.w.cwd, "run.log"), "x\n");
    const r = await why(f.wt.plan(f.id));
    expect(r.refusal).toBe("ignored");
    expect(r.changes).toEqual(["run.log"]);
    rmSync(join(f.w.cwd, "run.log"));
    expect((await f.wt.plan(f.id)).ok).toBe(true);
    rmSync(join(f.w.cwd, ".anvi"));
    mkdirSync(join(f.w.cwd, ".anvi"));
    writeFileSync(join(f.w.cwd, ".anvi", "vyapti.md"), "# a copy\n");
    const c = await why(f.wt.plan(f.id));
    expect(c.refusal).toBe("ignored");
    expect(c.changes).toEqual([".anvi"]);
  });

  test("refused while a terminal session works in it (the same check as Undo)", async () => {
    let sessions: Sessions = [];
    const f = await finished({ sessions: () => sessions });
    await f.stop();
    sessions = [{ sessionId: "term-1", pid: 4242, cwd: "", status: "busy" }];
    sessions[0]!.cwd = f.w.cwd;
    const r = await why(f.wt.plan(f.id));
    expect(r.refusal).toBe("busy");
    expect(r.why).toContain("terminal Claude Code session");
    sessions = [];
    expect((await f.wt.plan(f.id)).ok).toBe(true);
  });

  test("only a Notes worktree git lists, and only the folder the card showed", async () => {
    const f = await finished();
    await f.stop();
    const e = await refusal(f.wt.remove(f.id, { worktree: join(f.p.main, ".claude", "worktrees", "other") }));
    expect(e.status).toBe(400);
    expect(existsSync(f.w.cwd)).toBe(true);
    // A folder of that name git does not list: not offered.
    await sh(f.p.main, "worktree", "remove", "--force", f.w.cwd);
    mkdirSync(f.w.cwd, { recursive: true });
    expect((await why(f.wt.plan(f.id))).refusal).toBe("not-worktree");
    // An agent in the project's own folder: not offered.
    const s = setup();
    const p2 = await project({ git: false });
    const w2 = await s.notes.plan({ cwd: p2.main, kind: "recheck" });
    const r2 = await s.notes.start({ cwd: p2.main, kind: "recheck", where: w2, prompt: promptFor(w2) });
    s.h.stop(r2.agent.id);
    while (s.h.get(r2.agent.id).running) await Bun.sleep(10);
    expect((await why(new NotesWorktrees(s.h, () => ({ why: null, warnings: [] })).plan(r2.agent.id))).refusal).toBe("not-notes");
  });

  test("a file that lands after the checks, just before git removes it: git refuses (never forced), and the file is kept", async () => {
    const f = await finished();
    await f.stop();
    const late: Run = async (cmd, args, opts) => {
      if (args.includes("worktree") && args.includes("remove")) writeFileSync(join(f.w.cwd, "late.md"), "written while removing\n");
      return spawnRun(cmd, args, opts);
    };
    const wt = new NotesWorktrees(f.s.h, (a) => f.turns.busy(a), { run: late });
    const e = await refusal(wt.remove(f.id, { worktree: f.w.cwd }));
    expect(e.status).toBe(409);
    expect((e.detail as { refusal?: string }).refusal).toBe("git-refused");
    expect(readFileSync(join(f.w.cwd, "late.md"), "utf8")).toBe("written while removing\n");
  });

  test("a branch checked out in it: left as it is", async () => {
    const f = await finished();
    await f.stop();
    await sh(f.w.cwd, "switch", "-q", "-c", "agent-branch");
    expect((await why(f.wt.plan(f.id))).refusal).toBe("on-branch");
  });

  test("GET says what Remove would do; POST removes it", async () => {
    const f = await finished();
    await f.stop();
    const app = new Hono();
    app.route("/api/agents", agentRoutes(f.s.h, async () => ({ ok: true }) as never, undefined, undefined, f.turns, f.s.notes, f.wt));
    const g = await app.request(`/api/agents/${f.id}/notes-worktree`, { headers: { host: "localhost" } });
    expect(g.status).toBe(200);
    expect(((await g.json()) as NotesWorktreePlan).ok).toBe(true);
    const res = await app.request(`/api/agents/${f.id}/notes-worktree/remove`, { method: "POST", headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ worktree: f.w.cwd }) });
    expect(res.status).toBe(200);
    expect(existsSync(f.w.cwd)).toBe(false);
  });
});
