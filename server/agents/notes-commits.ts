/**
 * What a Notes agent committed (#359). A Re-check or Promote agent is told to leave its catalogue
 * edits uncommitted (#197), but only its prompt says so, and anvi's currency workflow, which the
 * Re-check prompt points it at, says to commit. Nothing in Claude Code stops a commit: under Full
 * access, or a rule that allows `git commit`, no permission request comes to AnviDeck at all.
 *
 * So the repositories it could commit into are read when it starts (its folder, the main checkout,
 * and the repository its catalogues live in, usually the store, a repository of its own), kept on
 * the agent, and its card compares them with now. That works in every permission mode, because it
 * asks git, not the agent. It cannot tell who made a commit: one made by anything else working in
 * that repository since the agent started is listed too, and the card says so.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { CHECKPOINT_HOOK_SUBJECT, type NotesCommit, type NotesAutoCommit, type NotesCommitsAnswer, type NotesRepoAtStart, type NotesRepoSince, type NotesStartedAt } from "../../shared/notes-agent";
import type { AgentHost } from "./host";
import { real } from "../readers/repo";
import { spawnRun, type Run } from "./worktree";

/** The role the catalogues' folder is recorded under; a repository with only this role is limited to it. */
export const CATALOGUES_ROLE = "its catalogues";

const SHOWN = 10;
const said = (r: { stderr: string; stdout: string; code: number }) => (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`;

async function headOf(run: Run, repo: string): Promise<{ head: string | null; branch: string | null } | { error: string }> {
  const h = await run("git", ["-C", repo, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  // Exit 1 with no output is a repository with no commit yet; anything else is git failing.
  if (h.code !== 0 && (h.code !== 1 || h.stdout.trim() || h.stderr.trim())) return { error: said(h) };
  const b = await run("git", ["-C", repo, "symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (b.code !== 0 && b.code !== 1) return { error: said(b) };
  return { head: h.code === 0 ? h.stdout.trim() : null, branch: b.code === 0 ? b.stdout.trim() : null };
}

/**
 * Where each folder's repository stands now, one entry per repository top (a worktree is its own
 * top, so a worktree and its main checkout are two). A folder git cannot place in a repository is
 * listed in notGit; a repository whose HEAD git cannot read refuses the start, since its card
 * could then never say what was committed there.
 */
export async function reposAtStart(run: Run, folders: { role: string; dir: string }[], at: Date = new Date()): Promise<NotesStartedAt> {
  const repos: (NotesRepoAtStart & { dirs: string[] })[] = [];
  const notGit: string[] = [];
  for (const f of folders) {
    const top = await run("git", ["-C", f.dir, "rev-parse", "--show-toplevel"]);
    if (top.code !== 0) {
      notGit.push(f.dir);
      continue;
    }
    const repo = real(top.stdout.trim());
    const had = repos.find((r) => r.repo === repo);
    if (had) {
      if (!had.roles.includes(f.role)) had.roles.push(f.role);
      had.dirs.push(real(f.dir));
      continue;
    }
    const h = await headOf(run, repo);
    if ("error" in h) throw new Error(`could not read where ${repo} stands, so a commit there could not be shown later: ${h.error}`);
    repos.push({ roles: [f.role], repo, ...h, dirs: [real(f.dir)] });
  }
  // A repository that is only where the catalogues live (the store, which every project's sessions
  // commit to) counts only commits touching them; one the agent works in counts every commit.
  const out = repos.map(({ dirs, ...r }) => {
    const sub = dirs[0] ? relative(r.repo, dirs[0]) : "";
    const only = r.roles.length === 1 && r.roles[0] === CATALOGUES_ROLE && sub && !sub.startsWith("..") && !isAbsolute(sub);
    return only ? { ...r, paths: [sub] } : r;
  });
  return { at: at.toISOString(), repos: out, notGit };
}

/** One repository now, against where it stood at the start. */
export async function repoSince(run: Run, r: NotesRepoAtStart): Promise<NotesRepoSince> {
  const base = { ...r, headNow: null, branchNow: null, commits: [], count: 0 };
  if (!existsSync(r.repo)) return { ...base, state: "gone" };
  const now = await headOf(run, r.repo);
  if ("error" in now) return { ...base, state: "unreadable", error: now.error };
  const out = { ...base, headNow: now.head, branchNow: now.branch };
  if (now.head === r.head && now.branch === r.branch) return { ...out, state: "same" };
  if (!now.head) return { ...out, state: "moved" };
  // Commits HEAD has now that the start did not (all of them when it had none), on its paths if limited.
  const range = [...(r.head ? [now.head, "--not", r.head] : [now.head]), "--", ...(r.paths ?? [])];
  const n = await run("git", ["-C", r.repo, "rev-list", "--count", ...range]);
  const log = await run("git", ["-C", r.repo, "log", `--max-count=${SHOWN}`, "--format=%h%x00%cI%x00%s", ...range]);
  if (n.code !== 0 || log.code !== 0) return { ...out, state: "unreadable", error: said(n.code !== 0 ? n : log) };
  const commits: NotesCommit[] = log.stdout.split("\n").filter(Boolean).map((l) => {
    const [sha = "", when = "", ...rest] = l.split("\0");
    const subject = rest.join("\0");
    return { sha, at: when, subject, hook: subject.startsWith(CHECKPOINT_HOOK_SUBJECT) };
  });
  const count = Number(n.stdout.trim()) || 0;
  let onTop = r.head === null;
  if (r.head) {
    const anc = await run("git", ["-C", r.repo, "merge-base", "--is-ancestor", r.head, now.head]);
    if (anc.code !== 0 && anc.code !== 1) return { ...out, state: "unreadable", error: said(anc) };
    onTop = anc.code === 0;
  }
  const kept = onTop && now.branch === r.branch;
  const state = !kept ? "moved" : count > 0 ? "gained" : "same";
  return { ...out, state, commits, count };
}

export class NotesCommits {
  private readonly run: Run;

  constructor(
    private readonly host: AgentHost,
    deps: { run?: Run } = {},
  ) {
    this.run = deps.run ?? spawnRun;
  }

  /** Reads only: git rev-parse, symbolic-ref, rev-list, log and merge-base in each repository. */
  async since(id: string): Promise<NotesCommitsAnswer> {
    const a = this.host.get(id);
    const s = a.notesStart;
    if (!s) return { recorded: false, why: "AnviDeck did not record where this agent's repositories stood when it started (it is not a Notes agent, or it started before this was recorded)" };
    const repos: NotesRepoSince[] = [];
    for (const r of s.repos) repos.push(await repoSince(this.run, r));
    return { recorded: true, since: s.at, repos, notGit: s.notGit };
  }
}

/** The file anvi's store checkpoint hook runs from, as Claude Code's settings name it. */
const CHECKPOINT_HOOK_FILE = "anvideck-checkpoint.js";

/** Whether a settings file's Stop hooks run anvi's checkpoint hook. Throws on a file that is there but cannot be read as JSON. */
function stopHookIn(file: string): boolean {
  if (!existsSync(file)) return false;
  const j = JSON.parse(readFileSync(file, "utf8")) as { hooks?: { Stop?: { hooks?: { command?: unknown }[] }[] } };
  const stop = j.hooks?.Stop;
  if (!Array.isArray(stop)) return false;
  return stop.some((m) => Array.isArray(m?.hooks) && m.hooks.some((h) => typeof h?.command === "string" && h.command.includes(CHECKPOINT_HOOK_FILE)));
}

/**
 * Will anvi's checkpoint hook commit this agent's catalogue edits (#361)? It does when the
 * catalogues are inside the store (the folder the hook commits, ~/.anvideck unless ANVIDECK_DIR
 * names another) and a settings file Claude Code loads for this project runs it as a Stop hook.
 * Reads only.
 */
export function autoCommitFor(catalogues: string | null, project: string, opts: { home?: string; store?: string } = {}): NotesAutoCommit {
  const home = opts.home ?? homedir();
  const store = real(opts.store ?? process.env.ANVIDECK_DIR ?? join(home, ".anvideck"));
  if (!catalogues) return { state: "none", why: "the project resolves no catalogues folder" };
  const cat = real(catalogues);
  const rel = relative(store, cat);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { state: "none", why: `its catalogues (${cat}) are not in the store the hook commits (${store})` };
  const files = [join(home, ".claude", "settings.json"), join(home, ".claude", "settings.local.json"), join(project, ".claude", "settings.json"), join(project, ".claude", "settings.local.json")];
  const settings: string[] = [];
  for (const f of files) {
    try {
      if (stopHookIn(f)) settings.push(f);
    } catch (e) {
      return { state: "unread", why: `${f} could not be read (${(e as Error).message})` };
    }
  }
  if (!settings.length) return { state: "none", why: `no Stop hook runs ${CHECKPOINT_HOOK_FILE} in ${files.join(", ")}` };
  return { state: "hook", store, settings };
}
