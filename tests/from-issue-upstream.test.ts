import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, HostError, type QueryFn } from "../server/agents/host";
import { AgentRegistry } from "../server/agents/registry";
import { loginOnlyEnv, type ClaudeBinary } from "../server/agents/login";
import { FromIssue } from "../server/agents/from-issue";
import { compareWithOrigin, spawnRun, type Run } from "../server/agents/worktree";

/**
 * #136: an agent started from an issue must not start from a local main that is behind
 * origin/main as last fetched. Real git repositories in temp folders; "origin" has a GitHub URL
 * (so the project resolves) but its branch is filled from a local bare repo, never the network.
 */

const dirs: string[] = [];
const scratch = (p = "upstream-") => {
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

async function commit(repo: string, file: string) {
  writeFileSync(join(repo, file), `${file}\n`);
  await sh(repo, "add", "-A");
  await sh(repo, "commit", "-q", "-m", file);
  return sh(repo, "rev-parse", "HEAD");
}

/**
 * `widget` is the main checkout; `upstream` a bare repo standing in for GitHub; `other` a second
 * clone that pushes to it. fetchOrigin() updates refs/remotes/origin/main from the bare repo, as
 * `git fetch` would (a reflog entry included).
 */
async function world() {
  const root = scratch();
  const upstream = join(root, "upstream.git");
  const main = join(root, "widget");
  const other = join(root, "other");
  await spawnRun("git", ["init", "-q", "--bare", "-b", "main", upstream]);
  mkdirSync(main);
  await sh(main, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "t"]]) await sh(main, "config", k!, v!);
  await sh(main, "remote", "add", "origin", "https://github.com/acme/widget.git");
  await commit(main, "README.md");
  await sh(main, "push", "-q", upstream, "main:main");
  await spawnRun("git", ["clone", "-q", upstream, other]);
  for (const [k, v] of [["user.email", "o@example.com"], ["user.name", "o"]]) await sh(other, "config", k!, v!);
  const fetchOrigin = () => sh(main, "fetch", "-q", upstream, "+main:refs/remotes/origin/main");
  const pushOther = async (...files: string[]) => {
    for (const f of files) await commit(other, f);
    await sh(other, "push", "-q", "origin", "main");
  };
  return { main, upstream, other, fetchOrigin, pushOther };
}

const CLAUDE: ClaudeBinary = { path: "/fake/bin/claude", realPath: "/fake/lib/claude", fileId: "1:1:1" };
const init = { type: "system", subtype: "init", apiKeySource: "none", session_id: "s1", claude_code_version: "2", model: "m", cwd: "/x", tools: [], mcp_servers: [], permissionMode: "default", slash_commands: [], output_style: "default", uuid: "u" } as unknown as SDKMessage;

function fromIssue(main: string) {
  const prompts: string[] = [];
  const query: QueryFn = ({ prompt, options }) =>
    (async function* () {
      const first = await prompt[Symbol.asyncIterator]().next();
      prompts.push(String((first.value as { message: { content: string } }).message.content));
      yield init;
      await new Promise((_, rej) => options.abortController!.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    })();
  const host = new AgentHost({ registry: new AgentRegistry(scratch("upstream-reg-")), query, resolveClaude: () => CLAUDE, env: () => loginOnlyEnv({ PATH: "/usr/bin" }) });
  const run: Run = async (cmd, args, o) => {
    if (cmd !== "gh") return spawnRun(cmd, args, o);
    if (args[0] === "issue" && args[1] === "view") {
      return { code: 0, stderr: "", stdout: JSON.stringify({ number: 7, title: "Start the widget", body: "b", state: "OPEN", url: "https://github.com/acme/widget/issues/7", labels: [] }) };
    }
    return { code: 1, stdout: "", stderr: "unexpected gh" };
  };
  const fi = new FromIssue(host, {
    run,
    projects: () => [{ name: "widget", path: main }],
    board: async () => ({ state: "no board", reason: "test" }),
    linkCheck: async () => ({ state: "not checked", reason: "test", missing: [], differs: [] }),
  });
  return { fi, host, prompts };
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

describe("start from an issue against origin's main as last fetched (#136)", () => {
  test("local main behind origin/main: the plan says by how much, and the worktree starts from origin/main", async () => {
    const w = await world();
    const localSha = await sh(w.main, "rev-parse", "main");
    await w.pushOther("a.txt", "b.txt", "c.txt");
    await w.fetchOrigin();
    const originSha = await sh(w.main, "rev-parse", "refs/remotes/origin/main");
    const { fi, host, prompts } = fromIssue(w.main);

    const plan = await fi.plan({ project: "widget", issue: 7 });
    expect(plan.upstream.state).toBe("behind");
    expect(plan.upstream.behind).toBe(3);
    expect(plan.upstream.ahead).toBe(0);
    // The fixture fetches from a path, not origin's URL: dated from origin/main's reflog, named as a fetch (#233).
    expect(plan.upstream.summary).toContain("3 commits behind origin/main as of origin/main's last update in this checkout (");
    expect(plan.upstream.summary).toContain(", by a fetch)");
    expect(plan.startFrom).toBe("origin/main");
    expect(plan.baseSha).toBe(originSha);
    expect(plan.base).toBe("main");

    const out = await fi.start({ project: "widget", issue: 7 });
    expect(await sh(out.worktree, "rev-parse", "HEAD")).toBe(originSha);
    // The main checkout is untouched: its main is where it was.
    expect(await sh(w.main, "rev-parse", "main")).toBe(localSha);
    await new Promise((r) => setTimeout(r, 20));
    expect(prompts[0]).toContain(`made from origin/main at ${originSha.slice(0, 12)}`);
    expect(prompts[0]).toContain("3 commits behind origin/main");
    host.stopAll("test over");
  });

  test("local main at origin/main: starts from main, and says they match", async () => {
    const w = await world();
    await w.fetchOrigin();
    const { fi } = fromIssue(w.main);
    const plan = await fi.plan({ project: "widget", issue: 7 });
    expect(plan.upstream.state).toBe("same");
    expect(plan.startFrom).toBe("main");
    expect(plan.baseSha).toBe(await sh(w.main, "rev-parse", "main"));
    expect(plan.upstream.summary).toContain("main is at origin/main, as of origin/main's last update in this checkout");
  });

  test("local main ahead (unpushed commits): starts from main, and says the PR carries them", async () => {
    const w = await world();
    await w.fetchOrigin();
    const mine = await commit(w.main, "local.txt");
    const { fi } = fromIssue(w.main);
    const plan = await fi.plan({ project: "widget", issue: 7 });
    expect(plan.upstream.state).toBe("ahead");
    expect(plan.upstream.ahead).toBe(1);
    expect(plan.startFrom).toBe("main");
    expect(plan.baseSha).toBe(mine);
    expect(plan.upstream.summary).toContain("1 commit ahead of origin/main");
  });

  test("diverged: refused with both counts, and nothing is made", async () => {
    const w = await world();
    await w.pushOther("theirs.txt", "theirs2.txt");
    await w.fetchOrigin();
    await commit(w.main, "mine.txt");
    const { fi } = fromIssue(w.main);
    const e = await refusal(fi.start({ project: "widget", issue: 7 }));
    expect(e.status).toBe(409);
    expect(e.detail?.refusal).toBe("diverged");
    expect(e.message).toContain("has 1 commit that origin/main lacks, and is 2 commits behind it");
    expect(existsSync(join(w.main, ".claude", "worktrees", "issue-7"))).toBe(false);
    expect(await sh(w.main, "branch", "--format=%(refname:short)")).toBe("main");
  });

  test("origin/main never fetched: starts from main, and says the comparison could not be made", async () => {
    const w = await world();
    const { fi } = fromIssue(w.main);
    const plan = await fi.plan({ project: "widget", issue: 7 });
    expect(plan.upstream.state).toBe("unknown");
    expect(plan.startFrom).toBe("main");
    expect(plan.upstream.summary).toContain("could not be checked");
    expect(plan.upstream.summary).not.toContain("is at origin/main");
  });

  test("no local main, origin/main fetched: starts from origin/main; neither: refused", async () => {
    const w = await world();
    await w.fetchOrigin();
    await sh(w.main, "checkout", "-q", "-b", "trunk");
    await sh(w.main, "branch", "-q", "-D", "main");
    const c = await compareWithOrigin(spawnRun, w.main, "main");
    expect(c.state).toBe("no-local");
    expect(c.startFrom).toBe("origin/main");
    await sh(w.main, "update-ref", "-d", "refs/remotes/origin/main");
    const { fi } = fromIssue(w.main);
    const e = await refusal(fi.plan({ project: "widget", issue: 7 }));
    expect(e.detail?.refusal).toBe("no-repo");
    expect(e.message).toContain("neither a local main nor a fetched origin/main");
  });
});

/**
 * #233: "as of the last fetch (T)" must date a fetch. Here origin's URL is the bare repo itself,
 * so `git fetch origin` and `git push origin` are real.
 */
describe("when origin/main was last seen (#233)", () => {
  async function real() {
    const root = scratch("fresh-");
    const upstream = join(root, "upstream.git");
    const main = join(root, "widget");
    await spawnRun("git", ["init", "-q", "--bare", "-b", "main", upstream]);
    mkdirSync(main);
    await sh(main, "init", "-q", "-b", "main");
    for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "t"]]) await sh(main, "config", k!, v!);
    await sh(main, "remote", "add", "origin", upstream);
    await commit(main, "README.md");
    await sh(main, "push", "-q", "origin", "main");
    return { root, upstream, main };
  }
  const FAR = new Date("2030-01-02T03:04:05Z");

  test("a push alone is named as a push, never as a fetch", async () => {
    const r = await real();
    const c = await compareWithOrigin(spawnRun, r.main, "main");
    expect(c.freshness.source).toBe("reflog");
    expect(c.freshness.how).toBe("by a push");
    expect(c.summary).toContain("as of origin/main's last update in this checkout (");
    expect(c.summary).toContain(", by a push)");
    expect(c.summary).not.toContain("last fetch");
  });

  test("a fetch that finds nothing new after a push dates the fetch (FETCH_HEAD), not the push", async () => {
    const r = await real();
    await sh(r.main, "fetch", "-q", "origin");
    utimesSync(join(r.main, ".git", "FETCH_HEAD"), FAR, FAR);
    const c = await compareWithOrigin(spawnRun, r.main, "main");
    expect(c.freshness).toEqual({ source: "fetch", at: FAR.toISOString() });
    expect(c.summary).toContain(`main is at origin/main, as of the last fetch (${FAR.toISOString()})`);
  });

  test("a fetch made in another worktree counts (FETCH_HEAD is per worktree)", async () => {
    const r = await real();
    const wt = join(r.root, "wt");
    await sh(r.main, "worktree", "add", "-q", "--detach", wt);
    await sh(wt, "fetch", "-q", "origin");
    expect(existsSync(join(r.main, ".git", "FETCH_HEAD"))).toBe(false);
    const f = join(r.main, ".git", "worktrees", "wt", "FETCH_HEAD");
    utimesSync(f, FAR, FAR);
    const c = await compareWithOrigin(spawnRun, r.main, "main");
    expect(c.freshness).toEqual({ source: "fetch", at: new Date(statSync(f).mtimeMs).toISOString() });
  });

  test("a push after the fetch: FETCH_HEAD no longer names where origin/main is, so the push is said", async () => {
    const r = await real();
    await sh(r.main, "fetch", "-q", "origin");
    utimesSync(join(r.main, ".git", "FETCH_HEAD"), FAR, FAR);
    await commit(r.main, "later.txt");
    await sh(r.main, "push", "-q", "origin", "main");
    const c = await compareWithOrigin(spawnRun, r.main, "main");
    expect(c.freshness.source).toBe("reflog");
    expect(c.freshness.how).toBe("by a push");
    expect(c.summary).not.toContain(FAR.toISOString());
  });

  test("an SSH origin: git records git@host:path as host:path, and that still counts", async () => {
    const r = await real();
    await sh(r.main, "remote", "set-url", "origin", "git@github.com:acme/widget.git");
    const sha = await sh(r.main, "rev-parse", "refs/remotes/origin/main");
    // The line as a real fetch from an SSH origin writes it (observed on this machine).
    const f = join(r.main, ".git", "FETCH_HEAD");
    writeFileSync(f, `${sha}\t\tbranch 'main' of github.com:acme/widget\n${sha}\tnot-for-merge\tbranch 'fix/1' of github.com:acme/widget\n`);
    utimesSync(f, FAR, FAR);
    const c = await compareWithOrigin(spawnRun, r.main, "main");
    expect(c.freshness).toEqual({ source: "fetch", at: FAR.toISOString() });
    // Another repository at the same host is not origin.
    writeFileSync(f, `${sha}\t\tbranch 'main' of github.com:acme/other\n`);
    expect((await compareWithOrigin(spawnRun, r.main, "main")).freshness.source).toBe("reflog");
  });

  test("a fetch of another remote at the same commit says nothing about origin", async () => {
    const r = await real();
    const fork = join(r.root, "fork.git");
    await spawnRun("git", ["clone", "-q", "--bare", r.upstream, fork]);
    await sh(r.main, "remote", "add", "fork", fork);
    await sh(r.main, "fetch", "-q", "fork");
    const c = await compareWithOrigin(spawnRun, r.main, "main");
    expect(c.freshness.source).toBe("reflog");
  });
});

/** #234: the dirty refusal names the commit the worktree would really start from. */
describe("uncommitted changes on main, named against the real start (#234)", () => {
  test("main behind origin/main and dirty: refused, naming origin/main at its commit, not main's last commit", async () => {
    const w = await world();
    await w.pushOther("a.txt", "b.txt", "c.txt");
    await w.fetchOrigin();
    const originSha = await sh(w.main, "rev-parse", "refs/remotes/origin/main");
    writeFileSync(join(w.main, "README.md"), "changed\n");
    const { fi } = fromIssue(w.main);
    const e = await refusal(fi.plan({ project: "widget", issue: 7 }));
    expect([e.status, e.detail?.refusal, e.detail?.startFrom]).toEqual([409, "dirty", "origin/main"]);
    expect(e.message).toContain(`the worktree starts from origin/main at ${originSha.slice(0, 12)}, not the local main, and would not have them`);
    expect(e.message).not.toContain("main's last commit");
  });

  test("main at origin/main and dirty: names main's last commit", async () => {
    const w = await world();
    await w.fetchOrigin();
    const sha = await sh(w.main, "rev-parse", "main");
    writeFileSync(join(w.main, "README.md"), "changed\n");
    const { fi } = fromIssue(w.main);
    const e = await refusal(fi.plan({ project: "widget", issue: 7 }));
    expect(e.message).toContain(`the worktree starts from main's last commit (${sha.slice(0, 12)}) and would not have them`);
  });
});
