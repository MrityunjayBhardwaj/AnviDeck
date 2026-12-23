import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "./repo";
import type { PairResult, PrConflicts } from "../../shared/work-types";

/**
 * "No conflict with other open PRs" (#85): git merge-tree of each open PR's head against its own
 * base's tip (a stacked PR's base is another PR's branch, not the default branch) and against
 * every other open PR's head.
 *
 * The commits are fetched into a scratch bare repository under ANVIDECK_WORK_TMP (default
 * /private/tmp/claude-501/anvideck-work), in a folder of this process's own (`pid-N`, #350), made
 * once per repo with `git init --bare` and an
 * objects/info/alternates file naming the project's main checkout's objects, so it borrows those
 * objects and fetches only what is missing. Nothing is written into the project's repository: no
 * ref, no FETCH_HEAD, no object. Fetches name their refspecs without a destination, so only the
 * scratch repo's FETCH_HEAD moves; the scratch repo holds no ref at all.
 *
 * Why no ref (#166): a `git clone --bare --shared` copied main's branch refs, and once main
 * deleted a branch and gc pruned it, every later fetch failed with "bad object", so every PR read
 * "not checked" until the folder was deleted by hand. Borrowing can still go wrong without refs:
 * a fetched head whose parent GitHub did not send (main had it then) loses that parent when main
 * prunes it. When git says an object is missing or bad, the scratch repo is removed and made
 * again once, and the whole check runs again.
 */

export const WORK_TMP = process.env.ANVIDECK_WORK_TMP ?? "/private/tmp/claude-501/anvideck-work";

/**
 * This process's own folder under the scratch root (#350). The desktop app's sidecar and a dev
 * server share ANVIDECK_WORK_TMP by default, and `serial` below keeps checks apart only within
 * one process; with a folder each, one server making its scratch repo again cannot pull objects
 * out from under the other's fetch or merge-tree.
 */
export function processDir(root: string, pid = process.pid): string {
  return join(root, `pid-${pid}`);
}

/** Whether a process is still running: signal 0 only asks, it sends nothing. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Once per root per process: remove the pid-N folders of processes that have ended, so folders do
 * not pile up across restarts. A folder whose process still runs is kept, whoever runs it; a
 * reused pid only keeps a stale folder. Anything else under the root is left alone, including a
 * <repo>.git made by a build from before #350, which may still be in use.
 */
const swept = new Set<string>();
function sweep(root: string): void {
  if (swept.has(root)) return;
  swept.add(root);
  if (!existsSync(root)) return;
  for (const e of readdirSync(root)) {
    const m = /^pid-(\d+)$/.exec(e);
    if (m && Number(m[1]) !== process.pid && !alive(Number(m[1]))) rmSync(join(root, e), { recursive: true, force: true });
  }
}

const said = (r: { stderr: string; stdout: string; code: number }) => (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`;

/** One clone or fetch at a time per scratch repo. */
const locks = new Map<string, Promise<unknown>>();
async function serial<T>(key: string, f: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(f, f);
  locks.set(key, next.catch(() => undefined));
  return next;
}

/** Parse `git merge-tree --write-tree --name-only --no-messages` by its exit code: 0 clean, 1 conflicts, else could not merge. */
export function pairFrom(r: { code: number; stdout: string; stderr: string }): PairResult {
  if (r.code === 0) return { state: "clean" };
  if (r.code === 1) {
    const files: string[] = [];
    for (const l of r.stdout.split("\n").slice(1)) {
      if (l === "") break;
      if (!files.includes(l)) files.push(l);
    }
    return { state: "conflict", files };
  }
  return { state: "unchecked", reason: `git merge-tree could not merge them: ${said(r)}` };
}

export interface ConflictHead {
  number: number;
  oid: string;
  /** The PR's own base branch and its tip. */
  base: { name: string; oid: string };
}

export interface ConflictInput {
  repo: string;
  /** The project's main checkout: the scratch repo borrows its objects. */
  main: string;
  heads: ConflictHead[];
  tmpRoot?: string;
}

/** git's words for an object the scratch repo should have and does not: what a rebuild can cure. */
export const MISSING_OBJECT = /bad object|could not read [0-9a-f]{7,}|did not send all necessary objects|missing (?:blob|tree|commit) |unable to read [0-9a-f]{7,}|failed to traverse parents/i;

/**
 * Each PR's conflicts with its base and with every other open PR. Never throws: a failure is
 * "unchecked" with the reason. When git reports a missing or bad object, the scratch repo is made
 * again once and the check reruns (#166).
 */
export async function conflictsOf(run: Run, inp: ConflictInput): Promise<Map<number, PrConflicts>> {
  if (!inp.heads.length) return new Map();
  const root = inp.tmpRoot ?? WORK_TMP;
  sweep(root);
  const scratch = join(processDir(root), `${inp.repo.replace("/", "__")}.git`);
  const first = await check(run, inp, scratch, false);
  if (first !== "broken") return first;
  const again = await check(run, inp, scratch, true);
  return again === "broken" ? unchecked(inp, "the scratch repository for merge checks was made again and git still reports a missing object") : again;
}

function unchecked(inp: ConflictInput, reason: string): Map<number, PrConflicts> {
  return new Map(inp.heads.map((h) => [h.number, { state: "unchecked", reason }]));
}

async function check(run: Run, inp: ConflictInput, scratch: string, fresh: boolean): Promise<Map<number, PrConflicts> | "broken"> {
  const out = new Map<number, PrConflicts>();
  const all = (reason: string) => unchecked(inp, reason);
  const gd = ["--git-dir", scratch];
  const has = async (oid: string) => (await run("git", [...gd, "cat-file", "-e", `${oid}^{commit}`])).code === 0;

  const prep = await serial(scratch, async () => {
    // A scratch repo made by the old clone still carries main's refs: make it again (#166).
    const old = existsSync(join(scratch, "HEAD")) && (await run("git", [...gd, "for-each-ref", "--count=1"])).stdout.trim() !== "";
    if (fresh || old) rmSync(scratch, { recursive: true, force: true });
    if (!existsSync(join(scratch, "HEAD"))) {
      const objs = await run("git", ["-C", inp.main, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (objs.code !== 0) return `could not find the main checkout's repository for merge checks: ${said(objs)}`;
      const c = await run("git", ["init", "--bare", "--quiet", scratch]);
      if (c.code !== 0) return `could not make the scratch repository for merge checks: ${said(c)}`;
      writeFileSync(join(scratch, "objects", "info", "alternates"), `${join(objs.stdout.trim(), "objects")}\n`);
    }
    const want = new Set<string>();
    for (const h of inp.heads) {
      if (!(await has(h.oid))) want.add(`refs/pull/${h.number}/head`);
      if (!(await has(h.base.oid))) want.add(`refs/heads/${h.base.name}`);
    }
    if (want.size) {
      // Destination-less refspecs: only the scratch repo's FETCH_HEAD records them.
      const f = await run("git", [...gd, "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "-c", "gc.auto=0", "fetch", "--no-tags", "--quiet", `https://github.com/${inp.repo}.git`, ...want]);
      if (f.code !== 0) return MISSING_OBJECT.test(f.stderr) ? "broken" : `could not fetch the PR heads from GitHub: ${said(f)}`;
    }
    const present = new Set<string>();
    for (const h of inp.heads) for (const o of [h.oid, h.base.oid]) if (!present.has(o) && (await has(o))) present.add(o);
    return present;
  });
  if (prep === "broken") return "broken";
  if (typeof prep === "string") return all(prep);
  const present = prep;

  let broken = false;
  const mt = async (a: string, b: string) => {
    const r = await run("git", [...gd, "merge-tree", "--write-tree", "--name-only", "--no-messages", a, b]);
    if (r.code > 1 && MISSING_OBJECT.test(r.stderr)) broken = true;
    return pairFrom(r);
  };
  const pair = new Map<string, PairResult>();
  const key = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  for (const h of inp.heads) {
    if (!present.has(h.oid)) {
      out.set(h.number, { state: "unchecked", reason: `PR #${h.number}'s head ${h.oid.slice(0, 12)} could not be fetched (it may have moved since GitHub was read)` });
      continue;
    }
    const others: { number: number; result: PairResult }[] = [];
    for (const o of inp.heads) {
      if (o.number === h.number) continue;
      if (!present.has(o.oid)) {
        others.push({ number: o.number, result: { state: "unchecked", reason: `PR #${o.number}'s head could not be fetched` } });
        continue;
      }
      const k = key(h.number, o.number);
      if (!pair.has(k)) pair.set(k, await mt(h.oid, o.oid));
      others.push({ number: o.number, result: pair.get(k)! });
    }
    const base: PairResult = present.has(h.base.oid)
      ? await mt(h.base.oid, h.oid)
      : { state: "unchecked", reason: `the base ${h.base.name} at ${h.base.oid.slice(0, 12)} could not be fetched (it may have moved since GitHub was read)` };
    out.set(h.number, { state: "checked", base, others });
  }
  return broken ? "broken" : out;
}
