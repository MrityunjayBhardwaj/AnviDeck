import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, HostError, type QueryFn } from "../server/agents/host";
import { AgentRegistry } from "../server/agents/registry";
import { loginOnlyEnv, type ClaudeBinary } from "../server/agents/login";
import { NotesAgent } from "../server/agents/notes-agent";
import { spawnRun, type Run } from "../server/agents/worktree";
import { agentRoutes } from "../server/routes/agents";
import { whereParagraph, type NotesWhere } from "../shared/notes-agent";

/** #184: a Notes agent (Re-check, Promote) works in a worktree of its own, with .anvi linked to the project's catalogues. */

const dirs: string[] = [];
const scratch = (p = "notes-agent-") => {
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
    // This machine's global ignore rules must not decide what the tests see (#353).
    await sh(main, "config", "core.excludesFile", "/dev/null");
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

describe("a Notes agent's own folder (#184)", () => {
  test("in a git project: a worktree of its own at HEAD, .anvi linked to the project's catalogues, the agent started there", async () => {
    const p = await project();
    const s = setup();
    const head = await sh(p.main, "rev-parse", "HEAD");
    const branchesBefore = await sh(p.main, "branch", "--format=%(refname:short)");
    const w = await s.notes.plan({ cwd: p.main, kind: "recheck" });
    expect(w).toEqual({ at: "worktree", cwd: join(p.main, ".claude", "worktrees", "notes-recheck-20261223-093000"), project: p.main, base: head, catalogues: p.store, uncommitted: [], autoCommit: { state: "none", why: expect.stringContaining("are not in the store the hook commits") } });

    const r = await s.notes.start({ cwd: p.main, kind: "recheck", where: w, prompt: promptFor(w) });
    expect(r.agent.cwd).toBe(w.cwd);
    expect(s.started[0]!.options.cwd).toBe(w.cwd);
    expect(r.agent.prompt).toBe(promptFor(w));
    expect(r.agent.prompt).toContain("not in the main checkout");
    // #197: where it works, on no branch, and what happens to its changes.
    expect(r.agent.prompt).toContain(`detached at ${head.slice(0, 12)}`);
    expect(r.agent.prompt).toContain("It is on no branch.");
    expect(r.agent.prompt).toContain("Leave them uncommitted for the owner to review: do not commit, push, merge, or make or switch a branch");
    // Detached at the commit the panel showed: no branch is made.
    expect(await sh(w.cwd, "rev-parse", "HEAD")).toBe(head);
    expect(await sh(w.cwd, "symbolic-ref", "-q", "HEAD").catch(() => "detached")).toBe("detached");
    expect(await sh(p.main, "branch", "--format=%(refname:short)")).toBe(branchesBefore);
    // An edit made through the worktree's .anvi lands in the project's catalogues.
    expect(lstatSync(join(w.cwd, ".anvi")).isSymbolicLink()).toBe(true);
    writeFileSync(join(w.cwd, ".anvi", "vyapti.md"), "# vyapti\n\nVALIDATED\n");
    expect(readFileSync(join(p.store, "vyapti.md"), "utf8")).toContain("VALIDATED");
    // git in the worktree does not show the link as a new file.
    expect(await sh(w.cwd, "status", "--porcelain")).toBe("");
    // Nor does the main checkout list the worktree (#353): info/exclude, and no .gitignore is made.
    expect(await sh(p.main, "status", "--porcelain")).toBe("");
    expect(r.ignored).toContain("added /.claude/worktrees/");
    expect(existsSync(join(p.main, ".gitignore"))).toBe(false);
    s.h.stopAll("test over");
  });

  test("uncommitted changes in the main checkout are named to the agent, since its worktree does not have them", async () => {
    const p = await project();
    const s = setup();
    writeFileSync(join(p.main, "app.ts"), "export const x = 2;\n");
    const w = await s.notes.plan({ cwd: p.main, kind: "promote" });
    expect(w).toMatchObject({ at: "worktree", uncommitted: ["app.ts"] });
    expect(whereParagraph(w)).toContain("1 uncommitted change to tracked files (app.ts)");
  });

  test("a prompt that does not tell the agent where it works is refused, nothing made", async () => {
    const p = await project();
    const s = setup();
    const w = await s.notes.plan({ cwd: p.main, kind: "recheck" });
    const e = await refusal(s.notes.start({ cwd: p.main, kind: "recheck", where: w, prompt: TASK }));
    expect(e.status).toBe(400);
    expect(e.detail?.refusal).toBe("prompt-where");
    expect(existsSync(w.cwd)).toBe(false);
    expect(s.started).toHaveLength(0);
  });

  test("a plan the panel showed that no longer holds is refused, nothing made", async () => {
    const p = await project();
    const s = setup();
    const w = (await s.notes.plan({ cwd: p.main, kind: "recheck" })) as Extract<NotesWhere, { at: "worktree" }>;
    // Main moves on after the panel was shown.
    writeFileSync(join(p.main, "b.ts"), "b\n");
    await sh(p.main, "add", "b.ts");
    await sh(p.main, "commit", "-q", "-m", "second");
    const moved = await refusal(s.notes.start({ cwd: p.main, kind: "recheck", where: w, prompt: promptFor(w) }));
    expect(moved.detail?.refusal).toBe("plan-changed");
    expect(moved.message).toContain("moved from");
    // A folder that is not a notes worktree of this project (here: the main checkout itself).
    const fresh = await s.notes.plan({ cwd: p.main, kind: "recheck" });
    const inMain = { ...fresh, cwd: p.main } as NotesWhere;
    const e = await refusal(s.notes.start({ cwd: p.main, kind: "recheck", where: inMain, prompt: promptFor(inMain) }));
    expect(e.detail?.refusal).toBe("plan-changed");
    // Folders shaped like a notes worktree, but of another project (same length) or planned for the other kind.
    for (const cwd of [fresh.cwd.replace("/widget/", "/gadget/"), fresh.cwd.replace("notes-recheck-", "notes-promote-")]) {
      const other = { ...fresh, cwd } as NotesWhere;
      const x = await refusal(s.notes.start({ cwd: p.main, kind: "recheck", where: other, prompt: promptFor(other) }));
      expect(x.detail?.refusal).toBe("plan-changed");
    }
    // Told it works in its own folder, but the project now has no worktree to give.
    const told = await refusal(s.notes.start({ cwd: p.main, kind: "recheck", where: { at: "project", cwd: p.main, project: p.main, reason: "x" }, prompt: TASK }));
    expect(told.detail?.refusal).toBe("plan-changed");
    expect(await worktrees(p.main)).toBe(1);
    expect(s.started).toHaveLength(0);
  });

  test("a .anvi tracked in the repository is refused: the agent's edits would land in the worktree's copy", async () => {
    const p = await project({ trackAnvi: true });
    const s = setup();
    const e = await refusal(s.notes.plan({ cwd: p.main, kind: "recheck" }));
    expect(e.status).toBe(409);
    expect(e.detail?.refusal).toBe("anvi-tracked");
  });

  test("a path where .anvi would be linked that already holds something else is refused and the worktree taken away", async () => {
    const p = await project();
    const s = setup();
    const w = await s.notes.plan({ cwd: p.main, kind: "recheck" });
    // Make the worktree's .anvi path hold a tracked-looking stranger: a commit adding .anvi/ would
    // make the plan refuse; a file placed by git at checkout does the same here.
    const gitRun = s.notes as unknown as { run: Run };
    const real = gitRun.run;
    gitRun.run = async (cmd, args, o) => {
      const out = await real(cmd, args, o);
      if (args.includes("worktree") && args.includes("add")) writeFileSync(join(w.cwd, ".anvi"), "not a link\n");
      return out;
    };
    const e = await refusal(s.notes.start({ cwd: p.main, kind: "recheck", where: w, prompt: promptFor(w) }));
    expect(e.detail?.refusal).toBe("not-linked");
    expect(existsSync(w.cwd)).toBe(false);
    expect(await worktrees(p.main)).toBe(1);
    expect(s.started).toHaveLength(0);
  });

  test("a start the host refuses after the worktree is made takes the worktree away again", async () => {
    const p = await project();
    // No Claude Code: the cap check passes, and the host refuses only once the worktree is made.
    const s = setup({ claude: null });
    const w = await s.notes.plan({ cwd: p.main, kind: "recheck" });
    const e = await refusal(s.notes.start({ cwd: p.main, kind: "recheck", where: w, prompt: promptFor(w) }));
    expect(e.status).toBeGreaterThanOrEqual(400);
    expect(existsSync(w.cwd)).toBe(false);
    expect(await worktrees(p.main)).toBe(1);
  });

  test("not a git checkout: the agent works in the project's folder, and the plan says why", async () => {
    const p = await project({ git: false });
    const s = setup();
    const w = await s.notes.plan({ cwd: p.main, kind: "recheck" });
    expect(w).toMatchObject({ at: "project", cwd: p.main });
    expect((w as { reason: string }).reason).toContain("not a git checkout");
    const r = await s.notes.start({ cwd: p.main, kind: "recheck", where: w, prompt: promptFor(w) });
    expect(r.agent.cwd).toBe(p.main);
    expect(r.agent.prompt).toContain("You work in the project's own folder");
    // #197: the owner's folder gets the same rule, and says it is on the owner's branch.
    expect(r.agent.prompt).toContain("on whatever branch they have checked out");
    expect(r.agent.prompt).toContain("do not commit, push, merge, or make or switch a branch");
    expect(r.ignored).toBe("no worktree is made");
    s.h.stopAll("test over");
  });

  test("a folder inside a repository, not its top: the project's folder, and the plan says why", async () => {
    const p = await project();
    const sub = join(p.main, "pkg");
    mkdirSync(sub);
    const s = setup();
    const w = await s.notes.plan({ cwd: sub, kind: "recheck" });
    expect(w).toMatchObject({ at: "project", cwd: sub });
    expect((w as { reason: string }).reason).toContain(`inside the repository at ${p.main}`);
  });

  test("two plans a second apart name different folders, and each start is its own worktree", async () => {
    const p = await project();
    const s = setup();
    const a = await s.notes.plan({ cwd: p.main, kind: "recheck" });
    s.tick();
    const b = await s.notes.plan({ cwd: p.main, kind: "promote" });
    expect(a.cwd).not.toBe(b.cwd);
    await s.notes.start({ cwd: p.main, kind: "recheck", where: a, prompt: promptFor(a) });
    await s.notes.start({ cwd: p.main, kind: "promote", where: b, prompt: promptFor(b) });
    expect(await worktrees(p.main)).toBe(3);
    // The same plan twice: the second finds its folder taken.
    const again = await refusal(s.notes.start({ cwd: p.main, kind: "recheck", where: a, prompt: promptFor(a) }));
    expect(again.detail?.refusal).toBe("worktree-exists");
    s.h.stopAll("test over");
  });

  test("GET /api/agents/notes/plan reads; POST /api/agents/notes starts the agent in the worktree", async () => {
    const p = await project();
    const s = setup();
    const app = new Hono();
    app.route("/api/agents", agentRoutes(s.h, async () => ({ ok: true }) as never, undefined, undefined, undefined, s.notes));
    const plan = await app.request(`/api/agents/notes/plan?cwd=${encodeURIComponent(p.main)}&kind=recheck`, { headers: { host: "localhost" } });
    expect(plan.status).toBe(200);
    const w = (await plan.json()) as NotesWhere;
    expect(existsSync(w.cwd)).toBe(false);
    const res = await app.request("/api/agents/notes", { method: "POST", headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ cwd: p.main, kind: "recheck", where: w, prompt: promptFor(w) }) });
    expect(res.status).toBe(201);
    const j = (await res.json()) as { agent: { cwd: string }; where: NotesWhere; anviCheck: { state: string } };
    expect(j.agent.cwd).toBe(w.cwd);
    expect(j.anviCheck.state).toBe("asked");
    const bad = await app.request(`/api/agents/notes/plan?cwd=${encodeURIComponent(p.main)}&kind=delete`, { headers: { host: "localhost" } });
    expect(bad.status).toBe(400);
    s.h.stopAll("test over");
  });
});

describe("the Re-check prompt as the panel builds it (#197)", () => {
  test("recheckPrompt plus the where paragraph names the commit, no branch, and no commit, push or merge", async () => {
    const { recheckPrompt } = await import("../ui/components/notes-model");
    const batch = { subsystem: "app", entries: [{ id: "V1", catalogue: "vyapti", drifted: ["app.ts"], state: "drifted", status: "drifted" }] } as unknown as Parameters<typeof recheckPrompt>[1];
    const task = recheckPrompt("widget", batch, { command: "currency-report.js --json", ranAt: "2026-12-24" });
    const w: NotesWhere = { at: "worktree", cwd: "/p/.claude/worktrees/notes-recheck-20261224-120000", project: "/p", base: "0123456789abcdef", catalogues: "/store/.anvi", uncommitted: [] };
    const full = `${task}\n\n${whereParagraph(w)}`;
    expect(full).toContain("Re-check 1 out-of-date catalogue entry of widget");
    expect(full).toContain("detached at 0123456789ab");
    expect(full).toContain("on no branch");
    expect(full).toMatch(/do not commit, push, merge, or make or switch a branch/);
    expect(full).not.toMatch(/#\d+/);
  });
});
