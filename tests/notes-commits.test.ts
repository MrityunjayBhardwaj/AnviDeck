import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, type QueryFn } from "../server/agents/host";
import { AgentRegistry } from "../server/agents/registry";
import { loginOnlyEnv, type ClaudeBinary } from "../server/agents/login";
import { NotesAgent } from "../server/agents/notes-agent";
import { autoCommitFor, NotesCommits, repoSince, reposAtStart } from "../server/agents/notes-commits";
import { spawnRun } from "../server/agents/worktree";
import { agentRoutes } from "../server/routes/agents";
import { autoCommitText, notesCommitsLines, whereParagraph, type NotesCommitsAnswer, type NotesWhere } from "../shared/notes-agent";

/**
 * #359: a Notes agent is told to commit nothing, but only its prompt says so. Its card says what
 * was committed since it started, in each repository it could commit into, read from git.
 * #361: anvi's checkpoint hook commits and pushes store changes when any turn ends; its commits are
 * named as the hook's, and the Notes panel says so before the agent starts.
 */

const dirs: string[] = [];
const scratch = (p = "notes-commits-") => {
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
const repo = async (d: string) => {
  await sh(d, "init", "-q", "-b", "main");
  await sh(d, "config", "user.email", "t@example.com");
  await sh(d, "config", "user.name", "t");
  await sh(d, "config", "core.excludesFile", "/dev/null");
};
const commit = async (d: string, file: string, msg: string) => {
  writeFileSync(join(d, file), `${msg}\n${Math.random()}\n`);
  await sh(d, "add", "-A");
  await sh(d, "commit", "-q", "-m", msg);
  return sh(d, "rev-parse", "--short", "HEAD");
};

/** The usual layout: a project checkout whose .anvi links into the store, a git repository of its own that other projects commit to. */
async function layout() {
  const root = scratch();
  const store = join(root, "store");
  const cat = join(store, "projects", "widget", ".anvi");
  mkdirSync(cat, { recursive: true });
  mkdirSync(join(store, "projects", "other"), { recursive: true });
  writeFileSync(join(cat, "vyapti.md"), "# vyapti\n");
  writeFileSync(join(store, "projects", "other", "memo.md"), "x\n");
  await repo(store);
  await sh(store, "add", "-A");
  await sh(store, "commit", "-q", "-m", "store");
  const main = join(root, "widget");
  mkdirSync(main);
  await repo(main);
  await commit(main, "app.ts", "first");
  symlinkSync(cat, join(main, ".anvi"));
  const wt = join(main, ".claude", "worktrees", "notes-recheck-20261223-093000");
  await sh(main, "worktree", "add", "--detach", "--quiet", wt, "HEAD");
  return { root, store, cat, main, wt };
}

const folders = (l: Awaited<ReturnType<typeof layout>>) => [
  { role: "its folder", dir: l.wt },
  { role: "the main checkout", dir: l.main },
  { role: "its catalogues", dir: l.cat },
];
const byRepo = (a: { repo: string }[], r: string) => a.find((x) => x.repo === r)!;

describe("where a Notes agent's repositories stood at its start (#359)", () => {
  test("its worktree, the main checkout and the store are three repositories; only the store is limited to its catalogues", async () => {
    const l = await layout();
    const s = await reposAtStart(spawnRun, folders(l));
    expect(s.notGit).toEqual([]);
    expect(s.repos.map((r) => [r.roles, r.repo, r.branch, r.paths ?? null])).toEqual([
      [["its folder"], l.wt, null, null],
      [["the main checkout"], l.main, "main", null],
      [["its catalogues"], l.store, "main", ["projects/widget/.anvi"]],
    ]);
    expect(byRepo(s.repos, l.wt).head).toBe(await sh(l.main, "rev-parse", "HEAD"));
  });

  test("catalogues inside the folder it works in are one repository with both roles, and every commit there counts", async () => {
    const d = scratch();
    await repo(d);
    mkdirSync(join(d, ".anvi"));
    await commit(d, "a.ts", "first");
    const s = await reposAtStart(spawnRun, [{ role: "its folder", dir: d }, { role: "its catalogues", dir: join(d, ".anvi") }]);
    expect(s.repos).toHaveLength(1);
    expect(s.repos[0]!.roles).toEqual(["its folder", "its catalogues"]);
    expect(s.repos[0]!.paths).toBeUndefined();
  });

  test("a folder outside git is named, not dropped", async () => {
    const d = scratch();
    const s = await reposAtStart(spawnRun, [{ role: "its folder", dir: d }]);
    expect(s).toMatchObject({ repos: [], notGit: [d] });
    expect(notesCommitsLines({ recorded: true, since: s.at, repos: [], notGit: s.notGit })!.map((x) => x.text)).toEqual([
      "None of the folders it could change is in a git repository, so there is nothing it could commit.",
      `Not in any git repository, so nothing can be committed there: ${d}.`,
    ]);
  });
});

describe("what was committed since (#359, #361)", () => {
  test("nothing: every repository is named as unchanged", async () => {
    const l = await layout();
    const s = await reposAtStart(spawnRun, folders(l));
    const now = await Promise.all(s.repos.map((r) => repoSince(spawnRun, r)));
    expect(now.map((r) => r.state)).toEqual(["same", "same", "same"]);
    const lines = notesCommitsLines({ recorded: true, since: s.at, repos: now, notGit: [] })!;
    expect(lines).toHaveLength(1);
    expect(lines[0]!.tone).toBe("ok");
    expect(lines[0]!.text).toContain("in all 3 repositories it could commit into");
    for (const r of [l.wt, l.main, l.store]) expect(lines[0]!.text).toContain(r);
  });

  test("another project's commit in the store does not count; one on its catalogues does, the hook's named as the hook's", async () => {
    const l = await layout();
    const s = await reposAtStart(spawnRun, folders(l));
    const st = byRepo(s.repos, l.store);
    await commit(join(l.store, "projects", "other"), "memo.md", "📓 auto-checkpoint: other — memo.md");
    expect((await repoSince(spawnRun, st)).state).toBe("same");

    const hookSha = await commit(l.cat, "vyapti.md", "📓 auto-checkpoint: widget — vyapti.md");
    let r = await repoSince(spawnRun, st);
    expect(r).toMatchObject({ state: "gained", count: 1 });
    expect(r.commits.map((c) => [c.sha, c.hook])).toEqual([[hookSha, true]]);
    let lines = notesCommitsLines({ recorded: true, since: s.at, repos: [r], notGit: [] })!;
    expect(lines.map((x) => [x.tone, x.state])).toEqual([["warn", "hook"]]);
    expect(lines[0]!.text).toContain("anvi's checkpoint hook committed a change to");
    expect(lines[0]!.text).toContain(hookSha);

    const ownSha = await commit(l.cat, "vyapti.md", "Re-validate V1");
    r = await repoSince(spawnRun, st);
    expect(r).toMatchObject({ state: "gained", count: 2 });
    lines = notesCommitsLines({ recorded: true, since: s.at, repos: [r], notGit: [] })!;
    expect(lines.map((x) => [x.tone, x.state])).toEqual([["err", "gained"], ["warn", "hook"]]);
    expect(lines[0]!.text).toContain(`gained 1 commit since it started, besides the checkpoint hook's: ${ownSha}`);
    expect(lines[0]!.text).toContain("it was told to commit nothing");
    expect(lines[0]!.text).not.toContain(hookSha);
  });

  test("a commit in its detached worktree is gained there", async () => {
    const l = await layout();
    const s = await reposAtStart(spawnRun, folders(l));
    const sha = await commit(l.wt, "app.ts", "stray");
    const r = await repoSince(spawnRun, byRepo(s.repos, l.wt));
    expect(r).toMatchObject({ state: "gained", count: 1, branch: null, branchNow: null });
    expect(r.commits[0]!.sha).toBe(sha);
    expect((await repoSince(spawnRun, byRepo(s.repos, l.main))).state).toBe("same");
  });

  test("a branch made and switched to in the main checkout is moved, even with no commit", async () => {
    const l = await layout();
    const s = await reposAtStart(spawnRun, folders(l));
    await sh(l.main, "switch", "-q", "-c", "agent-branch");
    const r = await repoSince(spawnRun, byRepo(s.repos, l.main));
    expect(r).toMatchObject({ state: "moved", branch: "main", branchNow: "agent-branch", count: 0 });
    expect(notesCommitsLines({ recorded: true, since: s.at, repos: [r], notGit: [] })![0]!.text).toContain("on main then");
  });

  test("a reset below the start is moved", async () => {
    const l = await layout();
    await commit(l.main, "b.ts", "second");
    const s = await reposAtStart(spawnRun, folders(l));
    await sh(l.main, "reset", "-q", "--hard", "HEAD~1");
    expect((await repoSince(spawnRun, byRepo(s.repos, l.main))).state).toBe("moved");
  });

  test("a worktree that was removed is gone, and git failing is unreadable, never same", async () => {
    const l = await layout();
    const s = await reposAtStart(spawnRun, folders(l));
    await sh(l.main, "worktree", "remove", l.wt);
    expect((await repoSince(spawnRun, byRepo(s.repos, l.wt))).state).toBe("gone");
    const failing = await repoSince(async () => ({ code: 128, stdout: "", stderr: "fatal: broken" }), byRepo(s.repos, l.main));
    expect(failing).toMatchObject({ state: "unreadable", error: "fatal: broken" });
    expect(notesCommitsLines({ recorded: true, since: s.at, repos: [failing], notGit: [] })![0]).toMatchObject({ tone: "warn" });
  });

  test("more commits than are listed are counted, and the unlisted ones are never called the hook's", async () => {
    const l = await layout();
    const s = await reposAtStart(spawnRun, folders(l));
    for (let i = 0; i < 12; i++) await commit(l.cat, "vyapti.md", `📓 auto-checkpoint: widget — ${i}`);
    const r = await repoSince(spawnRun, byRepo(s.repos, l.store));
    expect(r).toMatchObject({ state: "gained", count: 12 });
    expect(r.commits).toHaveLength(10);
    const lines = notesCommitsLines({ recorded: true, since: s.at, repos: [r], notGit: [] })!;
    expect(lines.map((x) => x.tone)).toEqual(["err", "warn"]);
    expect(lines[0]!.text).toContain("also gained 2 commits older than the 10 read here");
    expect(lines[0]!.text).not.toContain(": ;");
  });
});

describe("will anvi's checkpoint hook commit its edits (#361)", () => {
  const settings = (home: string, stop: unknown) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), typeof stop === "string" ? stop : JSON.stringify({ hooks: { Stop: stop } }));
  };
  const hookStop = [{ hooks: [{ type: "command", command: 'node "/h/.claude/hooks/anvideck-checkpoint.js"' }] }];

  test("catalogues in the store, and a Stop hook runs it: hook, with the settings file named", async () => {
    const l = await layout();
    const home = scratch("notes-home-");
    settings(home, hookStop);
    const a = autoCommitFor(l.cat, l.main, { home, store: l.store });
    expect(a).toEqual({ state: "hook", store: l.store, settings: [join(home, ".claude", "settings.json")] });
    expect(autoCommitText(a)).toMatchObject({ tone: "bad" });
    expect(autoCommitText(a)!.text).toContain("will be committed and pushed, not left for you to review first");
  });

  test("not in the store, or no such Stop hook, or the hook only on another event: none, with why", async () => {
    const l = await layout();
    const home = scratch("notes-home-");
    settings(home, hookStop);
    expect(autoCommitFor(l.cat, l.main, { home, store: join(l.root, "elsewhere") })).toMatchObject({ state: "none", why: expect.stringContaining("are not in the store") });
    settings(home, [{ hooks: [{ type: "command", command: "node other.js" }] }]);
    expect(autoCommitFor(l.cat, l.main, { home, store: l.store })).toMatchObject({ state: "none", why: expect.stringContaining("no Stop hook runs anvideck-checkpoint.js") });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { PostToolUse: hookStop } }));
    expect(autoCommitFor(l.cat, l.main, { home, store: l.store }).state).toBe("none");
  });

  test("a settings file that cannot be read is unread, never none", async () => {
    const l = await layout();
    const home = scratch("notes-home-");
    settings(home, "{ not json");
    const a = autoCommitFor(l.cat, l.main, { home, store: l.store });
    expect(a).toMatchObject({ state: "unread" });
    expect(autoCommitText(a)).toMatchObject({ tone: "bad" });
  });

  test("the project's own settings count too", async () => {
    const l = await layout();
    const home = scratch("notes-home-");
    mkdirSync(join(l.main, ".claude"), { recursive: true });
    writeFileSync(join(l.main, ".claude", "settings.local.json"), JSON.stringify({ hooks: { Stop: hookStop } }));
    expect(autoCommitFor(l.cat, l.main, { home, store: l.store })).toMatchObject({ state: "hook", settings: [join(l.main, ".claude", "settings.local.json")] });
  });
});

// ── Through the real start and the route ─────────────────────────────────────────────────

const CLAUDE: ClaudeBinary = { path: "/fake/bin/claude", realPath: "/fake/lib/claude", fileId: "1:1:1" };
const init = { type: "system", subtype: "init", apiKeySource: "none", session_id: "s1", claude_code_version: "2", model: "m", cwd: "/x", tools: [], mcp_servers: [], permissionMode: "default", slash_commands: [], output_style: "default", uuid: "u" } as unknown as SDKMessage;

function setup(hookHome: string, hookStore: string) {
  const query: QueryFn = ({ options }: { options: Options }) =>
    (async function* () {
      yield init;
      await new Promise((_, rej) => options.abortController!.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    })();
  const h = new AgentHost({ registry: new AgentRegistry(scratch("notes-commits-reg-")), query, resolveClaude: () => CLAUDE, env: () => loginOnlyEnv({ PATH: "/usr/bin" }), cap: 3 });
  const notes = new NotesAgent(h, { linkCheck: async () => ({ state: "asked", missing: [], differs: [] }), now: () => new Date(2026, 11, 23, 9, 30, 0), hookHome, hookStore });
  const app = new Hono();
  app.route("/api/agents", agentRoutes(h, async () => ({ ok: true }) as never, undefined, undefined, undefined, notes, undefined, new NotesCommits(h)));
  return { h, notes, app };
}
const TASK = "Re-check 1 out-of-date catalogue entry of widget, about app.";
const promptFor = (w: NotesWhere) => `${TASK}\n\n${whereParagraph(w)}`;

describe("a started Notes agent's card (#359, #361)", () => {
  test("in a worktree: the plan says the hook commits store catalogues, the start records three repositories, and the route reports a commit on its catalogues", async () => {
    const root = scratch();
    const store = join(root, "store");
    const cat = join(store, "projects", "widget", ".anvi");
    mkdirSync(cat, { recursive: true });
    writeFileSync(join(cat, "vyapti.md"), "# v\n");
    await repo(store);
    await sh(store, "add", "-A");
    await sh(store, "commit", "-q", "-m", "store");
    const main = join(root, "widget");
    mkdirSync(main);
    await repo(main);
    await commit(main, "app.ts", "first");
    symlinkSync(cat, join(main, ".anvi"));
    const home = scratch("notes-home-");
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node anvideck-checkpoint.js" }] }] } }));
    const s = setup(home, store);

    const w = await s.notes.plan({ cwd: main, kind: "recheck" });
    expect(w.autoCommit).toMatchObject({ state: "hook", store });
    const started = await s.notes.start({ cwd: main, kind: "recheck", where: w, prompt: promptFor(w) });
    const rec = s.h.get(started.agent.id);
    expect(rec.notesStart?.repos.map((r) => r.roles[0])).toEqual(["its folder", "the main checkout", "its catalogues"]);

    const read = async () => {
      const res = await s.app.request(`/api/agents/${started.agent.id}/notes-commits`, { headers: { host: "localhost" } });
      expect(res.status).toBe(200);
      return (await res.json()) as NotesCommitsAnswer;
    };
    let ans = await read();
    expect(ans.recorded && ans.repos.map((r) => r.state)).toEqual(["same", "same", "same"]);
    const sha = await commit(cat, "vyapti.md", "Re-validate V1");
    ans = await read();
    expect(ans.recorded && ans.repos.map((r) => r.state)).toEqual(["same", "same", "gained"]);
    expect(notesCommitsLines(ans)![0]!.text).toContain(sha);
    await s.h.stop(started.agent.id);
  });

  test("in the project's own folder: its folder and its catalogues are recorded", async () => {
    const root = scratch();
    const proj = join(root, "widget");
    mkdirSync(join(proj, ".anvi"), { recursive: true });
    const s = setup(scratch("notes-home-"), join(root, "no-store"));
    const w = await s.notes.plan({ cwd: proj, kind: "recheck" });
    expect(w).toMatchObject({ at: "project", autoCommit: { state: "none" } });
    const started = await s.notes.start({ cwd: proj, kind: "recheck", where: w, prompt: promptFor(w) });
    expect(s.h.get(started.agent.id).notesStart).toMatchObject({ repos: [], notGit: [proj, join(proj, ".anvi")] });
    await s.h.stop(started.agent.id);
  });

  test("an agent started without a record answers recorded false, and the card shows nothing", async () => {
    const s = setup(scratch("notes-home-"), scratch());
    const a = s.h.start({ cwd: scratch(), prompt: "hi" });
    const res = await s.app.request(`/api/agents/${a.id}/notes-commits`, { headers: { host: "localhost" } });
    const ans = (await res.json()) as NotesCommitsAnswer;
    expect(ans.recorded).toBe(false);
    expect(notesCommitsLines(ans)).toBeNull();
    await s.h.stop(a.id);
  });
});
