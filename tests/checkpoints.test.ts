/**
 * Checkpoints per agent turn (#248): capture, what each turn changed, Undo and its refusals,
 * clean-up, and the owner's build test: no file from a snapshot can ever be committed to the store.
 *
 * Real git on scratch repositories; the agent is a fake query() that edits the folder as a turn would.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, HostError, type QueryFn } from "../server/agents/host";
import { AgentRegistry } from "../server/agents/registry";
import { loginOnlyEnv, type ClaudeBinary } from "../server/agents/login";
import { CheckpointStore, IGNORE_ALL, gitRunner, maxCopyBytes, DEFAULT_MAX_MB } from "../server/agents/checkpoints";
import { AgentTurns } from "../server/agents/turns";
import { sessionEdits } from "../server/readers/session-edits";
import { encodeCwd } from "../server/readers/replay";
import type { CheckpointEntry } from "../shared/checkpoint-types";
import { clearedText, clearOffer, keptText } from "../shared/checkpoint-types";
import { checkImages } from "../server/agents/images";
import { agentRoutes } from "../server/routes/agents";
import { Hono } from "hono";

const dirs: string[] = [];
// Every folder a test makes comes from here, so afterAll removes it (#344).
const scratch = (prefix = "ckpt-") => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Runs a command with no GIT_* variable from this process, so the checks see what is on disk. */
const sh = (cmd: string[], cwd: string, env?: Record<string, string>) => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))) as Record<string, string>;
  const r = Bun.spawnSync(cmd, { cwd, env: { ...clean, ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

/** A git checkout with one commit, a gitignored file and an untracked one. */
function project(): string {
  const p = join(scratch(), "proj");
  mkdirSync(p);
  sh(["git", "init", "-q", "-b", "main"], p);
  writeFileSync(join(p, "a.txt"), "a\n");
  writeFileSync(join(p, ".gitignore"), "ignored.log\n");
  sh(["git", "add", "."], p);
  sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], p);
  writeFileSync(join(p, "ignored.log"), "ignored\n");
  writeFileSync(join(p, "u.env"), "untracked\n");
  return p;
}

const checkpoints = (store: CheckpointStore, id: string) => store.read(id).records.filter((r): r is CheckpointEntry => r.kind === "checkpoint");

describe("the checkpoint store", () => {
  test("a checkpoint holds tracked and untracked files, not ignored ones; the next lists what changed", async () => {
    const p = project();
    const store = new CheckpointStore(join(scratch(), "agentdir"));
    const c1 = await store.capture("ag1", p, { when: "before-run", run: 1 });
    expect(c1?.changeCount).toBe(0);
    const files = sh(["git", `--git-dir=${store.repoOf("ag1")}`, "ls-tree", "-r", "--name-only", c1!.tree], p).out.trim().split("\n");
    expect(files.sort()).toEqual([".gitignore", "a.txt", "u.env"]);
    writeFileSync(join(p, "a.txt"), "a\nb\n");
    rmSync(join(p, "u.env"));
    writeFileSync(join(p, "n.txt"), "n\n");
    const c2 = await store.capture("ag1", p, { when: "after-turn", run: 1 });
    expect(c2?.changes).toEqual([
      { path: "a.txt", status: "M", added: 1, removed: 0 },
      { path: "n.txt", status: "A", added: 1, removed: 0 },
      { path: "u.env", status: "D", added: 0, removed: 1 },
    ]);
    expect(c2?.head).toEqual({ sha: expect.stringMatching(/^[0-9a-f]{40}$/), branch: "main", prefix: "" });
    // Nothing was written into the project's repository: its status is what the edits made it.
    expect(sh(["git", "status", "--porcelain"], p).out.split("\n").filter(Boolean).sort()).toEqual([" M a.txt", "?? n.txt"]);
  });

  test("checkpoints/ ignores itself before any snapshot is written", async () => {
    const dir = join(scratch(), "agentdir");
    const store = new CheckpointStore(dir);
    await store.capture("ag1", project(), { when: "before-run", run: 1 });
    expect(readFileSync(join(dir, "checkpoints", ".gitignore"), "utf8")).toBe(IGNORE_ALL);
  });

  test("Undo puts the folder back: added files go, deleted ones return, ignored ones stay; it can be undone too", async () => {
    const p = project();
    const store = new CheckpointStore(join(scratch(), "agentdir"));
    await store.capture("ag1", p, { when: "before-run", run: 1 });
    writeFileSync(join(p, "a.txt"), "changed\n");
    rmSync(join(p, "u.env"));
    writeFileSync(join(p, "n.txt"), "n\n");
    writeFileSync(join(p, "ignored.log"), "ignored, changed\n");
    await store.capture("ag1", p, { when: "after-turn", run: 1 });
    const now = await store.snapshot("ag1", p);
    const r = await store.undo("ag1", p, 1, now.tree, 1);
    expect(readFileSync(join(p, "a.txt"), "utf8")).toBe("a\n");
    expect(readFileSync(join(p, "u.env"), "utf8")).toBe("untracked\n");
    expect(existsSync(join(p, "n.txt"))).toBe(false);
    expect(readFileSync(join(p, "ignored.log"), "utf8")).toBe("ignored, changed\n");
    expect(r.after.undoTo).toBe(1);
    expect(r.after.tree).toBe(checkpoints(store, "ag1")[0]!.tree);
    // The Undo is undone: back to the checkpoint taken just before it.
    const again = await store.snapshot("ag1", p);
    await store.undo("ag1", p, r.before.n, again.tree, 1);
    expect(readFileSync(join(p, "a.txt"), "utf8")).toBe("changed\n");
    expect(existsSync(join(p, "n.txt"))).toBe(true);
  });

  test("Undo is refused when the folder changed after the preview, and nothing is put back", async () => {
    const p = project();
    const store = new CheckpointStore(join(scratch(), "agentdir"));
    await store.capture("ag1", p, { when: "before-run", run: 1 });
    writeFileSync(join(p, "a.txt"), "turn\n");
    const seen = await store.snapshot("ag1", p);
    writeFileSync(join(p, "a.txt"), "edited after the preview\n");
    await expect(store.undo("ag1", p, 1, seen.tree, 1)).rejects.toMatchObject({ status: 409, refusal: "folder-moved" });
    expect(readFileSync(join(p, "a.txt"), "utf8")).toBe("edited after the preview\n");
  });

  test("after Clear, no checkpoint before it can be undone to, and the record says so", async () => {
    const p = project();
    const store = new CheckpointStore(join(scratch(), "agentdir"));
    await store.capture("ag1", p, { when: "before-run", run: 1 });
    await store.clear("ag1", "cleared by you");
    expect(store.kept("ag1")).toBe(false);
    expect(store.undoable("ag1")).toEqual([]);
    await expect(store.target("ag1", p, 1)).rejects.toMatchObject({ status: 404, refusal: "cleared" });
    expect(store.read("ag1").records.map((r) => r.kind)).toEqual(["checkpoint", "cleared"]);
    // A checkpoint after the Clear starts afresh: no changes counted against the cleared one, a new number.
    const c = await store.capture("ag1", p, { when: "before-run", run: 2 });
    expect(c).toMatchObject({ n: 2, changeCount: 0 });
    // Its snapshots are kept again, but only the new checkpoint can be undone to.
    expect(store.kept("ag1")).toBe(true);
    expect(store.undoable("ag1").map((x) => x.n)).toEqual([2]);
    await expect(store.target("ag1", p, 1)).rejects.toMatchObject({ status: 404, refusal: "cleared" });
  });

  test("git variables in the server's environment (e.g. started from a git hook) do not redirect a snapshot", async () => {
    const p = project();
    const elsewhere = project();
    const store = new CheckpointStore(join(scratch(), "agentdir"));
    const saved = { dir: process.env.GIT_DIR, index: process.env.GIT_INDEX_FILE, tree: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = join(elsewhere, ".git");
    process.env.GIT_INDEX_FILE = join(elsewhere, ".git", "index");
    process.env.GIT_WORK_TREE = elsewhere;
    try {
      writeFileSync(join(p, "only-here.txt"), "x\n");
      const c = await store.capture("ag1", p, { when: "before-run", run: 1 });
      const files = sh(["git", `--git-dir=${store.repoOf("ag1")}`, "ls-tree", "-r", "--name-only", c!.tree], p);
      expect(files.out).toContain("only-here.txt");
    } finally {
      for (const [k, v] of [["GIT_DIR", saved.dir], ["GIT_INDEX_FILE", saved.index], ["GIT_WORK_TREE", saved.tree]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    // The other checkout's index was not touched.
    expect(sh(["git", "status", "--porcelain"], elsewhere).out.trim().split("\n").sort()).toEqual(["?? u.env"]);
  });

  test("an index.lock left by a stopped git step is removed once it is older than the time limit, not before", async () => {
    const p = project();
    const store = new CheckpointStore(join(scratch(), "agentdir"), { lockStaleMs: 60_000 });
    await store.capture("ag1", p, { when: "before-run", run: 1 });
    const lock = join(store.repoOf("ag1"), "index.lock");
    writeFileSync(lock, "");
    // A fresh lock may be another git step's: the snapshot fails (and says so), the lock stays.
    expect(await store.capture("ag1", p, { when: "after-turn", run: 1 })).toBeNull();
    expect(existsSync(lock)).toBe(true);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    expect(await store.capture("ag1", p, { when: "after-turn", run: 1 })).not.toBeNull();
    expect(existsSync(lock)).toBe(false);
  });

  test("a snapshot that cannot be taken is recorded as failed, never thrown", async () => {
    const store = new CheckpointStore(join(scratch(), "agentdir"));
    const c = await store.capture("ag1", join(scratch(), "no-such-folder"), { when: "before-run", run: 1 });
    expect(c).toBeNull();
    expect(store.read("ag1").records).toEqual([expect.objectContaining({ kind: "checkpoint-failed", when: "before-run", reason: expect.stringContaining("no longer exists") })]);
  });
});

describe("no file from a snapshot is ever committed to the store (the owner's build test)", () => {
  /** A store like ~/.anvideck: a git repository, with AnviDeck's folder inside and one commit. */
  function storeWithSnapshot() {
    const root = join(scratch(), "store");
    const agentDir = join(root, "anvideck");
    mkdirSync(agentDir, { recursive: true });
    sh(["git", "init", "-q", "-b", "main"], root);
    writeFileSync(join(root, "README.md"), "store\n");
    sh(["git", "add", "."], root);
    sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], root);
    const p = project();
    // A known untracked file in the agent's folder: its content is what must never reach the store.
    const secret = `token-${crypto.randomUUID()}\n`;
    writeFileSync(join(p, "local.env"), secret);
    const blobId = sh(["git", "hash-object", join(p, "local.env")], p).out.trim();
    return { root, agentDir, p, blobId };
  }

  const inStore = (root: string, blobId: string) => ({
    paths: sh(["git", "log", "--all", "--name-only", "--format="], root).out.split("\n").filter((l) => l.includes("checkpoints")),
    blob: sh(["git", "cat-file", "-e", blobId], root).code === 0,
    record: sh(["git", "log", "--all", "--name-only", "--format="], root).out.split("\n").filter((l) => l.startsWith("anvideck/turns/")),
  });

  test("git add -A and commit in the store take the record, never the snapshot", async () => {
    const { root, agentDir, p, blobId } = storeWithSnapshot();
    const store = new CheckpointStore(agentDir);
    const c = await store.capture("ag1", p, { when: "before-run", run: 1 });
    // The snapshot does hold the file (so the test is not passing on an empty snapshot).
    expect(sh(["git", `--git-dir=${store.repoOf("ag1")}`, "cat-file", "-e", blobId], p).code).toBe(0);
    expect(c).not.toBeNull();
    sh(["git", "add", "-A"], root);
    sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "sweep"], root);
    expect(inStore(root, blobId)).toEqual({ paths: [], blob: false, record: ["anvideck/turns/ag1.jsonl"] });
  });

  const HOOK = join(homedir(), ".claude", "hooks", "anvideck-checkpoint.js");
  test.skipIf(!existsSync(HOOK))("the store's own commit hook takes the record, never the snapshot", async () => {
    const { root, agentDir, p, blobId } = storeWithSnapshot();
    const store = new CheckpointStore(agentDir);
    await store.capture("ag1", p, { when: "before-run", run: 1 });
    // The real hook, pointed at the scratch store and a scratch ~/.claude; no remote, so its push fails quietly.
    const claudeDir = join(scratch(), "claude");
    mkdirSync(claudeDir);
    const r = Bun.spawnSync(["node", HOOK], {
      cwd: p,
      stdin: new TextEncoder().encode("{}"),
      env: { ...process.env, ANVIDECK_DIR: root, CLAUDE_DIR: claudeDir, ANVIDECK_QUIET_SECONDS: "0.001" },
    });
    expect(r.exitCode).toBe(0);
    // The hook did commit (else this would pass on a hook that did nothing).
    expect(sh(["git", "log", "-1", "--format=%s"], root).out).toContain("auto-checkpoint");
    expect(inStore(root, blobId)).toEqual({ paths: [], blob: false, record: ["anvideck/turns/ag1.jsonl"] });
  });
});

// ── the agent host takes them at turn boundaries ──────────────────────────────────────────────

const CLAUDE: ClaudeBinary = { path: "/fake/bin/claude", realPath: "/fake/lib/claude", fileId: "1:1:1" };
const init = { type: "system", subtype: "init", apiKeySource: "none", session_id: "sess-1", claude_code_version: "x", model: "m", cwd: "/x", tools: [], mcp_servers: [], permissionMode: "default", slash_commands: [], output_style: "default", uuid: "u" } as unknown as SDKMessage;
const result = { type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, stop_reason: null, usage: {}, modelUsage: {}, session_id: "sess-1", uuid: "u3" } as unknown as SDKMessage;
type Script = (o: Options) => AsyncGenerator<SDKMessage>;

type TurnsOpts = NonNullable<ConstructorParameters<typeof AgentTurns>[1]>;
function hostWith(script: Script, opts: { sessions?: TurnsOpts["sessions"]; edits?: TurnsOpts["edits"]; dir?: string } = {}) {
  const dir = opts.dir ?? scratch();
  const registry = new AgentRegistry(dir);
  const store = new CheckpointStore(dir);
  const firstTurnSaw: { files: string[] }[] = [];
  const query: QueryFn = ({ prompt, options }) =>
    (async function* () {
      const it = (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      await it.next();
      // What the record held when Claude Code started: the before-run checkpoint must be there already.
      firstTurnSaw.push({ files: store.read(registry.load()[0]?.id ?? "").records.map((r) => r.kind) });
      yield* script(options);
    })();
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
    sessions: opts.sessions ?? (() => ({ sessions: [], report: { status: "ok", errors: [] } as never })),
    // Never the real ~/.claude/projects: a test says what each session edited.
    edits: opts.edits ?? (() => ({ edits: [], files: 0 })),
  });
  return { host, store, turns, dir, firstTurnSaw };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 4000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await tick();
  }
}
const whens = (store: CheckpointStore, id: string) => checkpoints(store, id).map((c) => c.when);

describe("the agent host takes a checkpoint before each run and after each turn", () => {
  test("before the run (taken before Claude Code starts), then the turn's changes when its result comes", async () => {
    const p = project();
    const { host, store, firstTurnSaw } = hostWith(async function* (o) {
      yield init;
      writeFileSync(join(o.cwd!, "made-by-turn.txt"), "x\n");
      yield result;
    });
    const a = host.start({ cwd: p, prompt: "go" });
    await until(() => whens(store, a.id).length === 2 && !host.get(a.id).running);
    expect(firstTurnSaw[0]!.files).toEqual(["checkpoint"]);
    const [before, after] = checkpoints(store, a.id);
    expect(before).toMatchObject({ n: 1, when: "before-run", run: 1, changeCount: 0 });
    expect(after).toMatchObject({ n: 2, when: "after-turn", run: 1, changes: [{ path: "made-by-turn.txt", status: "A", added: 1, removed: 0 }] });
  });

  test("a run stopped mid-turn still gets the turn's checkpoint; a resume's first one lists changes made outside the agent", async () => {
    const p = project();
    let resumed = false;
    const { host, store } = hostWith(async function* (o) {
      yield init;
      if (resumed) {
        yield result;
        return;
      }
      writeFileSync(join(o.cwd!, "half.txt"), "half\n");
      await new Promise<never>((_, rej) => o.abortController!.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    });
    const a = host.start({ cwd: p, prompt: "go" });
    await until(() => existsSync(join(p, "half.txt")));
    host.stop(a.id);
    await until(() => whens(store, a.id).length === 2 && !host.get(a.id).running);
    expect(checkpoints(store, a.id)[1]).toMatchObject({ when: "run-ended", reason: "stopped by you", changes: [{ path: "half.txt", status: "A" }] });
    writeFileSync(join(p, "by-you.txt"), "you\n");
    resumed = true;
    host.resume(a.id, "again");
    await until(() => whens(store, a.id).length === 4 && !host.get(a.id).running);
    expect(checkpoints(store, a.id)[2]).toMatchObject({ when: "before-run", run: 2, changes: [{ path: "by-you.txt", status: "A" }] });
    expect(whens(store, a.id)).toEqual(["before-run", "run-ended", "before-run", "after-turn"]);
  });

  test("an agent stopped while its first checkpoint is taken never starts Claude Code", async () => {
    const p = project();
    let started = 0;
    const { host, store } = hostWith(async function* () {
      started++;
      yield init;
      yield result;
    });
    const a = host.start({ cwd: p, prompt: "go" });
    host.stop(a.id);
    await until(() => !host.get(a.id).running);
    await tick(50);
    expect(started).toBe(0);
    expect(host.get(a.id).status).toBe("stopped");
    expect(whens(store, a.id)).toEqual(["before-run"]);
  });
});

describe("Undo through the routes' side (AgentTurns)", () => {
  async function finished() {
    const p = project();
    let hang = false;
    const h = hostWith(async function* (o) {
      yield init;
      if (hang) await new Promise<never>((_, rej) => o.abortController!.signal.addEventListener("abort", () => rej(new Error("aborted"))));
      writeFileSync(join(o.cwd!, "a.txt"), "the turn's\n");
      yield result;
    });
    const a = h.host.start({ cwd: p, prompt: "go" });
    await until(() => whens(h.store, a.id).length === 2 && !h.host.get(a.id).running);
    return { ...h, p, id: a.id, hangNext: () => (hang = true) };
  }

  test("preview, then press: the folder is put back and the answer names the checkpoints around it", async () => {
    const { turns, id, p, store } = await finished();
    expect(turns.list(id)).toMatchObject({ undoable: [1, 2], undo: { ok: true }, kept: true, folderGone: false });
    const plan = await turns.plan(id, "1");
    expect(plan.discarded).toEqual([{ path: "a.txt", status: "M", added: 1, removed: 1 }]);
    // The preview wrote nothing to the record.
    expect(whens(store, id)).toEqual(["before-run", "after-turn"]);
    const r = await turns.undo(id, "1", { current: plan.current });
    expect(r).toMatchObject({ to: 1, before: 3, after: 4, changeCount: 1 });
    expect(readFileSync(join(p, "a.txt"), "utf8")).toBe("a\n");
  });

  test("refused while the agent runs", async () => {
    const p = project();
    const { host, turns, store } = hostWith(async function* (o) {
      yield init;
      await new Promise<never>((_, rej) => o.abortController!.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    });
    const a = host.start({ cwd: p, prompt: "go" });
    await until(() => whens(store, a.id).length === 1 && host.get(a.id).status === "working");
    expect(turns.list(a.id).undo).toEqual({ ok: false, why: "it is working; stop it first" });
    await expect(turns.plan(a.id, "1")).rejects.toMatchObject({ status: 409 });
    await expect(turns.undo(a.id, "1", { current: "0".repeat(40) })).rejects.toMatchObject({ status: 409 });
    host.stop(a.id);
  });

  test("refused while another agent works in the same folder", async () => {
    const { host, turns, id, p, store, hangNext } = await finished();
    // A second agent in the same folder that keeps working until stopped.
    hangNext();
    const second = host.start({ cwd: p, prompt: "second" });
    await until(() => whens(store, second.id).length === 1 && host.get(second.id).status === "working");
    expect(turns.list(id).undo).toEqual({ ok: false, why: `agent ${second.id} is working in ${p}` });
    host.stop(second.id);
    await until(() => !host.get(second.id).running);
    expect(turns.list(id).undo).toEqual({ ok: true, warnings: [] });
  });

  test("refused while a terminal Claude Code session works in the folder, and when the sessions cannot be read", async () => {
    const p = project();
    let sessions: ReturnType<NonNullable<ConstructorParameters<typeof AgentTurns>[1]["sessions"]>> = { sessions: [], report: { status: "ok", errors: [] } as never };
    const h = hostWith(async function* () {
      yield init;
      yield result;
    }, { sessions: () => sessions });
    const a = h.host.start({ cwd: p, prompt: "go" });
    await until(() => whens(h.store, a.id).length === 2 && !h.host.get(a.id).running);
    sessions = { sessions: [{ sessionId: "abcdef12-x", pid: 42, cwd: p, status: "busy" }], report: { status: "ok", errors: [] } as never };
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: expect.stringContaining("a terminal Claude Code session (abcdef12, pid 42)") });
    // In a folder inside the agent's: refused too.
    mkdirSync(join(p, "sub"));
    sessions = { sessions: [{ sessionId: "abcdef12-x", pid: 42, cwd: join(p, "sub"), status: "busy" }], report: { status: "ok", errors: [] } as never };
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: expect.stringContaining("works in " + join(p, "sub")) });
    // In a folder above it (the project's root, when the agent's folder is a worktree inside it):
    // Undo is offered, and the preview names the session.
    sessions = { sessions: [{ sessionId: "abcdef12-x", pid: 42, cwd: join(p, ".."), status: "busy" }], report: { status: "ok", errors: [] } as never };
    expect(h.turns.list(a.id).undo).toEqual({ ok: true, warnings: [expect.stringContaining("which holds this folder")] });
    expect((await h.turns.plan(a.id, "1")).warnings).toEqual([expect.stringContaining("a terminal Claude Code session (abcdef12, pid 42)")]);
    sessions = { sessions: [], report: { status: "partial", errors: ["x.json: EACCES"] } as never };
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: expect.stringContaining("could not all be read") });
    // A live session that names no folder may be working here (#286): refused, and plan says so.
    sessions = { sessions: [{ sessionId: "abcdef12-x", pid: 42, cwd: "", status: "busy" }], report: { status: "ok", errors: [] } as never };
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: expect.stringContaining("names no working folder") });
    await expect(h.turns.plan(a.id, "1")).rejects.toThrow("names no working folder");
    // The agent's own session is the agent (stopped here), with or without a folder: not a refusal.
    const own = h.host.get(a.id).sessionId!;
    expect(own).toBeTruthy();
    sessions = { sessions: [{ sessionId: own, pid: 42, cwd: "", status: "idle" }], report: { status: "ok", errors: [] } as never };
    expect(h.turns.list(a.id).undo).toEqual({ ok: true, warnings: [] });
  });

  test("another AnviDeck agent's own live session is named as that agent, never as a terminal session, and is warned about once (#334)", async () => {
    // Agent A works in a repo inside the folder agent B works in. B's Claude Code is listed in the
    // live sessions under B's session, in B's folder, as Claude Code lists an SDK-started process.
    const outer = project();
    const inner = join(outer, "w");
    mkdirSync(inner);
    sh(["git", "init", "-q", "-b", "main"], inner);
    writeFileSync(join(inner, "a.txt"), "a\n");
    sh(["git", "add", "."], inner);
    sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], inner);
    const ok = { status: "ok", errors: [] } as never;
    let sessions: ReturnType<NonNullable<TurnsOpts["sessions"]>> = { sessions: [], report: ok };
    let edits: ReturnType<NonNullable<TurnsOpts["edits"]>> = { edits: [], files: 0 };
    const h = hostWith(async function* (o) {
      yield { ...(init as object), session_id: o.cwd === outer ? "sess-b" : "sess-a" } as unknown as SDKMessage;
      if (o.cwd === outer) await new Promise<never>((_, rej) => o.abortController!.signal.addEventListener("abort", () => rej(new Error("aborted"))));
      yield result;
    }, { sessions: () => sessions, edits: () => edits });
    const a = h.host.start({ cwd: inner, prompt: "go" });
    await until(() => whens(h.store, a.id).length === 2 && !h.host.get(a.id).running);
    const b = h.host.start({ cwd: outer, prompt: "above" });
    await until(() => h.host.get(b.id).sessionId === "sess-b" && h.host.get(b.id).status === "working");
    sessions = { sessions: [{ sessionId: "sess-b", pid: 77, cwd: outer, status: "busy" }], report: ok };
    const u = h.turns.list(a.id).undo;
    expect(u).toEqual({ ok: true, warnings: [`agent ${b.id} is working in ${outer}, which holds this folder: make sure it is not editing here`] });
    // What it edited is still read: an edit in A's folder refuses, named as the agent.
    edits = { edits: [{ abs: join(inner, "a.txt"), tool: "Edit", at: "t1" }], files: 1 };
    const why = h.turns.list(a.id).undo;
    expect(why).toEqual({ ok: false, why: expect.stringContaining(`agent ${b.id}'s Claude Code session (pid 77) works in ${outer} but edited ${join(inner, "a.txt")}`) });
    expect(JSON.stringify(why)).not.toContain("terminal");
    h.host.stop(b.id);
    await until(() => !h.host.get(b.id).running);
    // Its record says it no longer runs, yet its Claude Code is still listed, in A's folder: its
    // folders were not checked as a running agent's, so they are checked here, named as the agent.
    edits = { edits: [], files: 0 };
    sessions = { sessions: [{ sessionId: "sess-b", pid: 77, cwd: inner, status: "busy" }], report: ok };
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: `agent ${b.id}'s Claude Code session (pid 77) works in ${inner}` });
  });

  test("a session working in another folder that edited a file in the agent's folder refuses Undo (#288)", async () => {
    const p = project();
    const elsewhere = scratch("anvideck-elsewhere-");
    const ok = { status: "ok", errors: [] } as never;
    let sessions: ReturnType<NonNullable<TurnsOpts["sessions"]>> = { sessions: [], report: ok };
    let edits: ReturnType<NonNullable<TurnsOpts["edits"]>> = { edits: [], files: 1 };
    const asked: string[] = [];
    const h = hostWith(async function* () {
      yield init;
      yield result;
    }, { sessions: () => sessions, edits: (sid, cwd) => (asked.push(`${sid} ${cwd}`), edits) });
    const a = h.host.start({ cwd: p, prompt: "go" });
    await until(() => whens(h.store, a.id).length === 2 && !h.host.get(a.id).running);
    sessions = { sessions: [{ sessionId: "abcdef12-x", pid: 42, cwd: elsewhere, status: "busy" }], report: ok };
    // Elsewhere, with edits only elsewhere: Undo is offered, and the session's edits were asked for.
    edits = { edits: [{ abs: join(elsewhere, "x.ts"), tool: "Edit", at: "t0" }], files: 1 };
    expect(h.turns.list(a.id).undo).toEqual({ ok: true, warnings: [] });
    expect(asked).toContain(`abcdef12-x ${elsewhere}`);
    // A file beside the folder whose name starts the same is not in it.
    edits = { edits: [{ abs: p + "-other/a.txt", tool: "Write", at: "t1" }], files: 1 };
    expect(h.turns.list(a.id).undo).toEqual({ ok: true, warnings: [] });
    // An edit of a file in the folder (named by its real path, as Claude Code may): refused, in list and preview.
    edits = { edits: [{ abs: join(realpathSync(p), "a.txt"), tool: "Edit", at: "t2" }], files: 1 };
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: expect.stringContaining(`but edited ${join(realpathSync(p), "a.txt")} in this folder (Edit at t2)`) });
    await expect(h.turns.plan(a.id, "1")).rejects.toThrow("in this folder");
    // A file it created that is gone now still counts.
    edits = { edits: [{ abs: join(p, "gone", "new.txt"), tool: "Write", at: "t3" }], files: 1 };
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: expect.stringContaining("new.txt in this folder") });
    // What it edited could not be read: not known, so refused.
    edits = { edits: [], files: 1, unreadable: "2 line(s) of t.jsonl could not be read" };
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: expect.stringContaining("what it edited could not be read (2 line(s)") });
    // A session in a folder above that edited here: refused, not only warned.
    sessions = { sessions: [{ sessionId: "abcdef12-x", pid: 42, cwd: join(p, ".."), status: "busy" }], report: ok };
    edits = { edits: [{ abs: join(p, "a.txt"), tool: "MultiEdit", at: "t4" }], files: 1 };
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: expect.stringContaining("in this folder (MultiEdit at t4)") });
    // The agent's own session is the agent: its edits are not asked for.
    asked.length = 0;
    sessions = { sessions: [{ sessionId: h.host.get(a.id).sessionId!, pid: 42, cwd: elsewhere, status: "idle" }], report: ok };
    expect(h.turns.list(a.id).undo).toEqual({ ok: true, warnings: [] });
    expect(asked).toEqual([]);
  });

  test("end to end through the real transcript reader: a subagent's Edit in the agent's folder refuses Undo (#288)", async () => {
    const p = project();
    const elsewhere = scratch("anvideck-elsewhere-");
    const projects = scratch("anvideck-projects-");
    const sid = "e2e28800-0000-4000-8000-000000000288";
    const dir = join(projects, encodeCwd(elsewhere));
    mkdirSync(join(dir, sid, "subagents"), { recursive: true });
    writeFileSync(join(dir, `${sid}.jsonl`), JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
    const edit = (abs: string) => JSON.stringify({ type: "assistant", isSidechain: true, timestamp: "2026-11-15T00:00:00Z", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: abs } }] } }) + "\n";
    writeFileSync(join(dir, sid, "subagents", "agent-1.jsonl"), edit(join(elsewhere, "mine.ts")));
    const h = hostWith(async function* () {
      yield init;
      yield result;
    }, {
      sessions: () => ({ sessions: [{ sessionId: sid, pid: 42, cwd: elsewhere, status: "busy" }], report: { status: "ok", errors: [] } as never }),
      edits: (s, cwd) => sessionEdits(s, cwd, projects),
    });
    const a = h.host.start({ cwd: p, prompt: "go" });
    await until(() => whens(h.store, a.id).length === 2 && !h.host.get(a.id).running);
    expect(h.turns.list(a.id).undo).toEqual({ ok: true, warnings: [] });
    appendFileSync(join(dir, sid, "subagents", "agent-1.jsonl"), edit(join(p, "a.txt")));
    expect(h.turns.list(a.id).undo).toEqual({ ok: false, why: expect.stringContaining(`edited ${join(p, "a.txt")} in this folder`) });
  });

  test("a resume, or a start in the same folder, is refused while an Undo holds the agent", async () => {
    const { host, id, p } = await finished();
    host.hold(id, p, "Undo to checkpoint 1 is putting its folder back");
    expect(() => host.resume(id, "go on")).toThrow(HostError);
    expect(() => host.start({ cwd: p, prompt: "another" })).toThrow(/is busy: Undo to checkpoint 1/);
    // The same folder by another name (the temp folder is under a symlink on macOS: /var → /private/var).
    const other = realpathSync(p) === p ? null : realpathSync(p);
    if (other) expect(() => host.start({ cwd: other, prompt: "another" })).toThrow(/is busy: Undo to checkpoint 1/);
    host.release(id);
    expect(host.resume(id, "go on").status).toBe("starting");
  });

  test("Clear removes the snapshots, keeps the record, and leaves nothing to undo to", async () => {
    const { turns, id, store } = await finished();
    await turns.clear(id);
    expect(store.kept(id)).toBe(false);
    expect(turns.list(id)).toMatchObject({ undoable: [], kept: false });
    expect(store.read(id).records.at(-1)).toMatchObject({ kind: "cleared", reason: "cleared by you" });
    await expect(turns.plan(id, "1")).rejects.toMatchObject({ status: 404 });
  });

  // Images sent to an agent go with the same Clear and with its folder (#325).
  const png = () => {
    const r = checkImages([{ mediaType: "image/png", data: readFileSync(join(import.meta.dir, "fixtures", "images", "a-37x23.png")).toString("base64") }]);
    if ("error" in r) throw new Error(r.error);
    return r;
  };
  const gif = () => {
    const r = checkImages([{ mediaType: "image/gif", data: readFileSync(join(import.meta.dir, "fixtures", "images", "a-37x23.gif")).toString("base64") }]);
    if ("error" in r) throw new Error(r.error);
    return r;
  };

  test("Clear removes the images sent to the agent too: its folder goes, the record counts them, and the image reads as removed", async () => {
    const { host, turns, id, store, dir } = await finished();
    const imgs = [...png(), ...gif()];
    host.images.save(id, imgs);
    const bytes = imgs.reduce((n, i) => n + i.bytes.length, 0);
    expect(turns.list(id).images).toEqual({ count: 2, bytes });
    const app = new Hono().route("/api/agents", agentRoutes(host, async () => ({ state: "ok" }) as never));
    const get = (imgId: string) => app.request(`http://127.0.0.1:4000/api/agents/${id}/images/${imgId}`, { headers: { host: "127.0.0.1:4000" } });
    expect((await get(imgs[0]!.ref.id)).status).toBe(200);
    expect(await turns.clear(id)).toEqual({ agentId: id, cleared: true, images: 2 });
    expect(existsSync(join(dir, "images", id))).toBe(false);
    expect(turns.list(id)).toMatchObject({ kept: false, images: { count: 0, bytes: 0 } });
    expect(store.read(id).records.at(-1)).toMatchObject({ kind: "cleared", reason: "cleared by you", snapshots: true, images: 2 });
    const r = await get(imgs[0]!.ref.id);
    expect(r.status).toBe(410);
    expect(await r.json()).toMatchObject({ removed: { reason: "cleared by you" } });
    // An image this agent was never sent is still not found, not "removed".
    expect((await get(`${"0".repeat(32)}.png`)).status).toBe(404);
    expect((await app.request(`http://127.0.0.1:4000/api/agents/other/images/${imgs[0]!.ref.id}`, { headers: { host: "127.0.0.1:4000" } })).status).toBe(404);
  });

  test("Clear with images but no snapshots clears the images; with neither it is refused", async () => {
    const { host, turns, id, store } = await finished();
    await turns.clear(id);
    host.images.save(id, png());
    expect(turns.list(id)).toMatchObject({ kept: false, images: { count: 1 } });
    expect((await turns.clear(id)).images).toBe(1);
    expect(store.read(id).records.at(-1)).toMatchObject({ kind: "cleared", snapshots: false, images: 1 });
    await expect(turns.clear(id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no snapshots or images") });
  });

  test("images of an agent whose folder is gone are cleared when the host starts, even with no snapshots kept", async () => {
    const { host, turns, id, p, dir, store } = await finished();
    await turns.clear(id);
    host.images.save(id, png());
    rmSync(p, { recursive: true, force: true });
    const next = hostWith(async function* () {}, { dir });
    await until(() => next.host.images.usage(id).count === 0);
    expect(existsSync(join(dir, "images", id))).toBe(false);
    await until(() => store.read(id).records.at(-1)?.kind === "cleared" && (store.read(id).records.at(-1) as { images?: number }).images === 1);
    expect(next.host.images.cleared(id, png()[0]!.ref.id)?.reason).toContain("no longer exists");
  });

  test("snapshots of an agent whose folder is gone are cleared when the host starts", async () => {
    const { id, p, dir, store } = await finished();
    expect(store.kept(id)).toBe(true);
    rmSync(p, { recursive: true, force: true });
    const next = hostWith(async function* () {}, { dir });
    await until(() => !next.store.kept(id));
    expect(next.store.read(id).records.at(-1)).toMatchObject({ kind: "cleared", reason: expect.stringContaining("no longer exists") });
  });
});

describe("the answer places the agent's folder in its checkout (#275)", () => {
  async function ranIn(cwd: string) {
    const h = hostWith(async function* (o) {
      yield init;
      writeFileSync(join(o.cwd!, "b.txt"), "the turn's\n");
      yield result;
    });
    const a = h.host.start({ cwd, prompt: "go" });
    await until(() => whens(h.store, a.id).length === 2 && !h.host.get(a.id).running);
    return { ...h, id: a.id };
  }

  test("at the checkout's top the prefix is empty; in a folder inside it, that folder; paths stay the folder's own", async () => {
    const p = project();
    const top = await ranIn(p);
    expect(top.turns.list(top.id).prefix).toBe("");
    mkdirSync(join(p, "pkg", "sub"), { recursive: true });
    const inner = await ranIn(join(p, "pkg", "sub"));
    const ans = inner.turns.list(inner.id);
    expect(ans.prefix).toBe("pkg/sub/");
    const after = ans.records.find((r) => r.kind === "checkpoint" && r.when === "after-turn");
    expect(after).toMatchObject({ changes: [{ path: "b.txt", status: "A" }], head: { branch: "main", prefix: "pkg/sub/" } });
    // Once the folder is gone, git cannot say; the record still does.
    rmSync(join(p, "pkg"), { recursive: true, force: true });
    const gone = inner.turns.list(inner.id);
    expect(gone.prefix).toBeNull();
    expect(gone.records.filter((r) => r.kind === "checkpoint").map((r) => (r as CheckpointEntry).head?.prefix)).toEqual(["pkg/sub/", "pkg/sub/"]);
  });

  test("a folder outside any git checkout, or one that is gone: null, so its paths are not joined to a PR's", async () => {
    const plain = join(scratch(), "plain");
    mkdirSync(plain);
    const h = await ranIn(plain);
    expect(h.turns.list(h.id).prefix).toBeNull();
    const p = project();
    const g = await ranIn(p);
    rmSync(p, { recursive: true, force: true });
    expect(g.turns.list(g.id)).toMatchObject({ folderGone: true, prefix: null });
  });
});


describe("limits on a snapshot (#276)", () => {
  const big = (p: string, name: string, kb: number) => writeFileSync(join(p, name), "x".repeat(kb * 1000));

  test("over the limit: not taken, the record says why, with the size and the setting; under it: taken", async () => {
    const p = project();
    big(p, "render.mov", 50); // untracked, not ignored: a snapshot would copy it in
    const store = new CheckpointStore(join(scratch(), "agentdir"), { maxBytes: 20_000 });
    expect(await store.capture("ag1", p, { when: "before-run", run: 1 })).toBeNull();
    const failed = store.read("ag1").records.at(-1)!;
    expect(failed).toMatchObject({ kind: "checkpoint-failed", when: "before-run" });
    expect((failed as { reason: string }).reason).toBe(
      "not taken: 2 files in the folder are untracked or changed, and the first 1 alone come to more than the 20 KB a snapshot may copy into AnviDeck's folder (ANVIDECK_CHECKPOINT_MAX_MB). The run goes on without it, so this point cannot be undone to",
    );
    // Nothing was copied in: the snapshot repository holds no objects of its own.
    expect(sh(["git", `--git-dir=${store.repoOf("ag1")}`, "count-objects"], p).out.trim()).toMatch(/^0 objects/);
    rmSync(join(p, "render.mov"));
    expect(await store.capture("ag1", p, { when: "after-turn", run: 1 })).toMatchObject({ kind: "checkpoint", n: 1 });
  });

  test("tracked files the checkout already holds do not count; a tracked file changed does", async () => {
    const p = project();
    big(p, "data.bin", 50);
    sh(["git", "add", "data.bin"], p);
    sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "data"], p);
    const store = new CheckpointStore(join(scratch(), "agentdir"), { maxBytes: 20_000 });
    expect(await store.capture("ag1", p, { when: "before-run", run: 1 })).toMatchObject({ kind: "checkpoint" });
    big(p, "data.bin", 51);
    expect(await store.capture("ag1", p, { when: "after-turn", run: 1 })).toBeNull();
    expect(store.read("ag1").records.at(-1)).toMatchObject({ kind: "checkpoint-failed", reason: expect.stringContaining("2 files in the folder are untracked or changed, 52 KB in all, more than the 20 KB") });
  });

  test("a folder outside any checkout counts every file it would copy in", async () => {
    const plain = join(scratch(), "plain");
    mkdirSync(plain);
    big(plain, "a.txt", 30);
    const store = new CheckpointStore(join(scratch(), "agentdir"), { maxBytes: 20_000 });
    expect(await store.capture("ag1", plain, { when: "before-run", run: 1 })).toBeNull();
    expect(store.read("ag1").records.at(-1)).toMatchObject({ reason: expect.stringContaining("1 file in the folder is untracked or changed, 30 KB in all, more than the 20 KB") });
    const roomy = new CheckpointStore(join(scratch(), "agentdir"), { maxBytes: 40_000 });
    expect(await roomy.capture("ag1", plain, { when: "before-run", run: 1 })).toMatchObject({ kind: "checkpoint" });
  });

  test("one time limit for all of a snapshot's git steps: each step gets what is left, and past it the snapshot is given up", async () => {
    const p = project();
    const real = gitRunner(60_000);
    // The time limit is measured on a clock the test moves: each git step takes 40 ms on it, however
    // long real git takes on this machine (#294).
    let clock = 1_000_000;
    const given: number[] = [];
    const slow = async (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => {
      given.push(opts?.timeoutMs ?? -1);
      clock += 40;
      // Real git gets real time: only the test's clock measures the limit, so a step this machine
      // runs slowly is never stopped, and never sends the snapshot down another path.
      return real(cmd, args, { ...opts, timeoutMs: 60_000 });
    };
    const now = () => clock;
    const store = new CheckpointStore(join(scratch(), "agentdir"), { run: slow, snapshotMs: 150, now });
    expect(await store.capture("ag1", p, { when: "before-run", run: 1 })).toBeNull();
    expect(store.read("ag1").records.at(-1)).toMatchObject({ kind: "checkpoint-failed", reason: expect.stringContaining("took longer than its time limit (0 s for all its steps)") });
    // Every step was handed what was left of the one limit, and the fifth was never started.
    expect(given).toEqual([150, 110, 70, 30]);
    // With time enough, every step of a whole snapshot (add and write-tree too) is handed what is left.
    given.length = 0;
    const roomy = new CheckpointStore(join(scratch(), "agentdir"), { run: slow, snapshotMs: 20_000, now });
    expect(await roomy.capture("ag1", p, { when: "before-run", run: 1 })).toMatchObject({ kind: "checkpoint" });
    expect(given.length).toBeGreaterThanOrEqual(8); // init, config, rev-parse, ls-files, add, write-tree, three for the head
    // The snapshot's own steps come first; the record's steps after it (diff-tree, update-ref) have no snapshot limit.
    const snap = given.filter((ms) => ms !== -1);
    expect(given.slice(0, snap.length)).toEqual(snap);
    expect(snap.length).toBe(9);
    expect(snap).toEqual(snap.map((_, i) => 20_000 - 40 * i));
  });

  test("an agent over the limit starts at once, and its Turns card says why its checkpoints are missing", async () => {
    const p = project();
    big(p, "render.mov", 50);
    const was = process.env.ANVIDECK_CHECKPOINT_MAX_MB;
    process.env.ANVIDECK_CHECKPOINT_MAX_MB = "0.02";
    try {
      const h = hostWith(async function* () {
        yield init;
        yield result;
      });
      const a = h.host.start({ cwd: p, prompt: "go" });
      await until(() => !h.host.get(a.id).running && h.store.read(a.id).records.length === 2);
      expect(h.host.get(a.id).status).toBe("done");
      expect(h.store.read(a.id).records.map((r) => [r.kind, r.when])).toEqual([["checkpoint-failed", "before-run"], ["checkpoint-failed", "after-turn"]]);
      expect(h.turns.list(a.id)).toMatchObject({ kept: true, diskBytes: expect.any(Number) });
    } finally {
      if (was === undefined) delete process.env.ANVIDECK_CHECKPOINT_MAX_MB;
      else process.env.ANVIDECK_CHECKPOINT_MAX_MB = was;
    }
  });

  test("Undo while the folder has grown past the limit: refused with why, in Undo's terms, and nothing is put back", async () => {
    const p = project();
    const was = process.env.ANVIDECK_CHECKPOINT_MAX_MB;
    process.env.ANVIDECK_CHECKPOINT_MAX_MB = "0.02";
    try {
      const h = hostWith(async function* (o) {
        yield init;
        writeFileSync(join(o.cwd!, "a.txt"), "the turn's\n");
        yield result;
      });
      const a = h.host.start({ cwd: p, prompt: "go" });
      await until(() => !h.host.get(a.id).running && h.store.read(a.id).records.length === 2);
      expect(h.store.read(a.id).records.map((r) => r.kind)).toEqual(["checkpoint", "checkpoint"]);
      big(p, "render.mov", 50);
      const e = await h.turns.plan(a.id, "1").catch((x) => x);
      expect(e).toMatchObject({ status: 409, detail: { refusal: "too-large" } });
      expect(e.message).toStartWith("Undo is not offered: the folder as it is now cannot be snapshotted");
      expect(e.message).not.toContain("The run goes on");
      expect(readFileSync(join(p, "a.txt"), "utf8")).toBe("the turn's\n");
    } finally {
      if (was === undefined) delete process.env.ANVIDECK_CHECKPOINT_MAX_MB;
      else process.env.ANVIDECK_CHECKPOINT_MAX_MB = was;
    }
  });

  test("the limit setting: a positive number of MB, else the default", () => {
    expect(maxCopyBytes({})).toBe(DEFAULT_MAX_MB * 1_000_000);
    expect(maxCopyBytes({ ANVIDECK_CHECKPOINT_MAX_MB: "1000" })).toBe(1_000_000_000);
    for (const bad of ["0", "-5", "lots", ""]) expect(maxCopyBytes({ ANVIDECK_CHECKPOINT_MAX_MB: bad })).toBe(DEFAULT_MAX_MB * 1_000_000);
  });

  test("the disk an agent's snapshots use: counted from its repository, 0 when none is kept", async () => {
    const p = project();
    // Random bytes do not compress, so the snapshot's object is at least as large as the file.
    writeFileSync(join(p, "noise.bin"), crypto.getRandomValues(new Uint8Array(60_000)));
    const store = new CheckpointStore(join(scratch(), "agentdir"));
    expect(store.diskUse("ag1")).toBe(0);
    await store.capture("ag1", p, { when: "before-run", run: 1 });
    const used = store.diskUse("ag1");
    expect(used).toBeGreaterThan(60_000);
    await store.clear("ag1", "test");
    expect(store.diskUse("ag1")).toBe(0);
  });
});

describe("what Clear offers and what the record says (#325)", () => {
  test("the button names what it removes, and is not offered with nothing to remove", () => {
    expect(clearOffer({ kept: true, folderGone: false, images: { count: 0, bytes: 0 } })?.label).toBe("Clear its snapshots");
    expect(clearOffer({ kept: true, folderGone: true, images: { count: 2, bytes: 9 } })?.label).toBe("Clear its snapshots and 2 images (folder gone)");
    expect(clearOffer({ kept: false, folderGone: false, images: { count: 1, bytes: 9 } })).toMatchObject({ label: "Clear its 1 image", armed: expect.stringContaining("removed"), title: expect.stringContaining("Claude Code's own transcript") });
    expect(clearOffer({ kept: false, folderGone: false, images: { count: 0, bytes: 0 } })).toBeNull();
  });

  test("a clear line says what went; one written before images were cleared reads as before", () => {
    expect(clearedText({ kind: "cleared", at: "t", reason: "cleared by you" })).toBe("snapshots cleared: cleared by you. Earlier checkpoints cannot be undone to; what they changed is still listed.");
    expect(clearedText({ kind: "cleared", at: "t", reason: "r", snapshots: true, images: 3 })).toStartWith("snapshots and 3 images sent to it cleared: r.");
    expect(clearedText({ kind: "cleared", at: "t", reason: "r", snapshots: false, images: 1 })).toBe("1 image sent to it cleared: r.");
  });

  test("the card says the disk images use only when some are kept", () => {
    expect(keptText({ kept: true, diskBytes: 2_000_000, images: { count: 0, bytes: 0 } })).not.toContain("image");
    expect(keptText({ kept: false, diskBytes: 0, images: { count: 2, bytes: 3_000_000 } })).toContain("The 2 images sent to it are kept in AnviDeck's images folder (never backed up) and use 3 MB.");
    expect(keptText({ kept: false, diskBytes: 0, images: { count: 1, bytes: 900 } })).toContain("The image sent to it is kept in AnviDeck's images folder (never backed up) and uses 1 KB. Claude Code's own transcript");
  });
});

describe("the tests' own scratch folders (#344)", () => {
  test("every folder this file makes goes through scratch(), so afterAll removes it", () => {
    const src = readFileSync(import.meta.path, "utf8");
    // The one direct call is scratch()'s own; any other would be left in the temp folder.
    expect(src.match(/mkdtempSync\(/g)?.length).toBe(1);
    expect(src.match(/\bmkdirSync\(\s*(?:join\()?\s*tmpdir\(\)/g)).toBeNull();
  });
});
