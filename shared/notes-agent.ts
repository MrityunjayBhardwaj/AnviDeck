/** Where a Notes agent works (#184): shared by the server's plan and the confirm panel. */

export const NOTES_KINDS = ["recheck", "promote"] as const;
export type NotesKind = (typeof NOTES_KINDS)[number];

export type NotesWhere = (
  /** A worktree of its own, detached at the main checkout's HEAD, with .anvi linked to the project's catalogues. */
  | { at: "worktree"; cwd: string; project: string; base: string; catalogues: string; uncommitted: string[] }
  /** The project's own folder, and why it could not have one of its own. */
  | { at: "project"; cwd: string; project: string; reason: string }
) & {
  /** Whether anvi's checkpoint hook will commit the agent's catalogue edits (#361). Shown to the owner, not told to the agent. */
  autoCommit?: NotesAutoCommit;
};

/**
 * anvi's Stop hook `anvideck-checkpoint.js` commits and pushes every uncommitted change in the
 * store when any Claude Code turn ends (#361). hook: the catalogues are in the store and the hook
 * is in these settings files. none: not, and why. unread: a settings file could not be read, so
 * it is not known.
 */
export type NotesAutoCommit =
  | { state: "hook"; store: string; settings: string[] }
  | { state: "none"; why: string }
  | { state: "unread"; why: string };

/** The panel's sentence about it, or null when nothing was read. */
export function autoCommitText(a: NotesAutoCommit | undefined): { tone: "bad" | "dim"; text: string } | null {
  if (!a) return null;
  if (a.state === "hook") {
    return { tone: "bad", text: `Its catalogues are in the anvi store (${a.store}), and anvi's checkpoint hook (anvideck-checkpoint.js, in ${a.settings.join(", ")}) commits and pushes changes in the store whenever a Claude Code turn ends, this agent's turns included. So its edits will be committed and pushed, not left for you to review first; its card on Agents lists those commits.` };
  }
  if (a.state === "unread") return { tone: "bad", text: `Whether anvi's checkpoint hook will commit its edits is not known: ${a.why}.` };
  return { tone: "dim", text: `anvi's checkpoint hook will not commit its edits: ${a.why}.` };
}

/**
 * The paragraph that tells the agent where it is. Part of the prompt the panel shows in full, so
 * the agent is told exactly what the owner read.
 */
export function whereParagraph(w: NotesWhere): string {
  if (w.at === "project") {
    return [
      `You work in the project's own folder, ${w.cwd}: ${w.reason}.`,
      // #197: the owner's own folder, on whatever branch they have there.
      "It is the owner's folder, on whatever branch they have checked out. Leave your changes uncommitted for the owner to review: do not commit, push, merge, or make or switch a branch, and change only the catalogue entries this task names.",
    ].join("\n");
  }
  // #197: where its changes go, and that nothing is committed, pushed, merged or branched.
  const lines = [
    `You work in a worktree of your own, ${w.cwd}, detached at ${w.base.slice(0, 12)} (the main checkout's last commit), not in the main checkout ${w.project}. It is on no branch.`,
    `Its .anvi is a link to the project's catalogues (${w.catalogues}), so the edits you make there are the real ones and stay when this worktree is removed. Leave them uncommitted for the owner to review: do not commit, push, merge, or make or switch a branch (a commit here would be on no branch), and do not change files outside .anvi.`,
  ];
  if (w.uncommitted.length) {
    const shown = w.uncommitted.slice(0, 5).join(", ") + (w.uncommitted.length > 5 ? `, and ${w.uncommitted.length - 5} more` : "");
    lines.push(`The main checkout has ${w.uncommitted.length} uncommitted change${w.uncommitted.length === 1 ? "" : "s"} to tracked files (${shown}) that this worktree does not have; if an entry cites one of them, flag it rather than judge it.`);
  }
  return lines.join("\n");
}

/** A Notes agent's worktree folder, as NotesAgent names it: `<project>/.claude/worktrees/notes-<kind>-<YYYYMMDD-HHMMSS>`. */
export const NOTES_WORKTREE = /^(.+)\/\.claude\/worktrees\/notes-(recheck|promote)-\d{8}-\d{6}$/;

/** What Remove its worktree would do for a finished Notes agent (#354), or why it is not offered. */
export type NotesWorktreePlan =
  | { ok: true; agentId: string; worktree: string; project: string; head: string; catalogues: string | null; warnings: string[] }
  | { ok: false; refusal: string; why: string; changes?: string[]; commits?: string[] };

export interface NotesWorktreeRemoved {
  removed: true;
  worktree: string;
  /** The project's catalogues the worktree's .anvi linked to, read back after the removal. */
  catalogues: string | null;
  cataloguesKept: boolean;
}

/**
 * Where a Notes agent's repositories stood when it started (#359): the folder it works in, the main
 * checkout, and the repository its catalogues live in (often the store, a repository of its own),
 * one entry per repository top. Kept on the agent so its card can say what was committed since.
 */
export interface NotesRepoAtStart {
  /** What it is to the agent: "its folder", "the main checkout", "its catalogues", joined when they are one repository. */
  roles: string[];
  /** The repository's top folder (git rev-parse --show-toplevel), real path. */
  repo: string;
  /** Its HEAD commit then; null when it had none yet. */
  head: string | null;
  /** The branch checked out then; null when detached. */
  branch: string | null;
  /**
   * Only commits touching these paths (relative to repo) count, when the repository is only where
   * its catalogues live, such as the store, which every project's sessions commit to. Absent: all.
   */
  paths?: string[];
}

/** One commit since the start. `hook`: its message is anvi's checkpoint hook's ("📓 auto-checkpoint: …"). */
export interface NotesCommit {
  sha: string;
  at: string;
  subject: string;
  hook: boolean;
}

/** The subject anvi's store checkpoint hook (anvideck-checkpoint.js) gives its commits. */
export const CHECKPOINT_HOOK_SUBJECT = "📓 auto-checkpoint:";

export interface NotesStartedAt {
  at: string;
  repos: NotesRepoAtStart[];
  /** Folders that are not in any git repository, so nothing can be committed there to watch. */
  notGit: string[];
}

/** One repository's commits since the agent started (#359). */
export interface NotesRepoSince extends NotesRepoAtStart {
  /**
   * same: HEAD and branch as at the start. gained: commits on top of the start. moved: HEAD is no
   * longer on top of where it was, or another branch is checked out. gone: the folder is not there.
   * unreadable: git could not answer, so nothing is said either way.
   */
  state: "same" | "gained" | "moved" | "gone" | "unreadable";
  headNow: string | null;
  branchNow: string | null;
  /** Commits HEAD has now that it did not have at the start (touching `paths`, when set), newest first. */
  commits: NotesCommit[];
  /** How many there are; commits lists at most the first few. */
  count: number;
  error?: string;
}

export type NotesCommitsAnswer =
  | { recorded: false; why: string }
  | { recorded: true; since: string; repos: NotesRepoSince[]; notGit: string[] };

const short = (h: string | null) => (h ? h.slice(0, 7) : "no commit");
const at = (h: string | null, b: string | null) => `${short(h)} ${b ? `on ${b}` : "detached"}`;
const listed = (cs: NotesCommit[], more: number) => cs.map((c) => `${c.sha} ${c.at.replace("T", " ").slice(0, 19)} ${c.subject}`).join("; ") + (more > 0 ? `; and ${more} more` : "");
const repoName = (r: NotesRepoAtStart) => `${r.repo}${r.paths?.length ? `, in ${r.paths.join(", ")}` : ""} (${r.roles.join(", ")})`;
const commitsN = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;

export type NotesCommitsLine = { tone: "ok" | "warn" | "err"; text: string; repo?: string; state?: NotesRepoSince["state"] | "hook" };

/**
 * What a Notes agent's card says about commits since it started (#359), per repository, each with
 * a tone. The store's checkpoint hook's commits are named as the hook's (#361): anvi commits and
 * pushes store changes when any turn ends, so those are expected, not the agent disobeying. Says
 * so when nothing was committed too, naming every repository looked at, so silence cannot read as
 * "nothing found". null when nothing was recorded at its start.
 */
export function notesCommitsLines(ans: NotesCommitsAnswer): NotesCommitsLine[] | null {
  if (!ans.recorded) return null;
  const out: NotesCommitsLine[] = [];
  const who = "AnviDeck cannot tell whether the agent or something else working there made them";
  for (const r of ans.repos) {
    const name = repoName(r);
    const hook = r.commits.filter((c) => c.hook);
    const other = r.commits.filter((c) => !c.hook);
    // Only part of the list is read: the rest is counted, not sorted into the hook's or not.
    const more = r.count - r.commits.length;
    if (r.state === "gained") {
      if (other.length) out.push({ tone: "err", repo: r.repo, state: r.state, text: `${name} gained ${commitsN(other.length)} since it started${hook.length ? `, besides the checkpoint hook's` : ""}: ${listed(other, 0)}. ${who}; it was told to commit nothing.` });
      if (more > 0) out.push({ tone: "err", repo: r.repo, state: r.state, text: `${name} also gained ${commitsN(more)} older than the ${r.commits.length} read here, so whether ${more === 1 ? "it is" : "they are"} the checkpoint hook's is not known; look with git -C ${r.repo} log.` });
      if (hook.length) out.push({ tone: "warn", repo: r.repo, state: "hook", text: `anvi's checkpoint hook committed ${hook.length === 1 ? "a change" : `${hook.length} changes`} to ${name} when a Claude Code turn ended, and pushes what it commits: ${listed(hook, 0)}. ${hook.length === 1 ? "It is" : "They are"} committed, not waiting for review; look with git -C ${r.repo} show <sha>.` });
    } else if (r.state === "moved") out.push({ tone: "err", repo: r.repo, state: r.state, text: `${name} is not where it was when it started: ${at(r.head, r.branch)} then, ${at(r.headNow, r.branchNow)} now${r.count ? `, with ${commitsN(r.count)} it did not have: ${listed(r.commits, more)}` : ""}. ${who}.` });
    else if (r.state === "unreadable") out.push({ tone: "warn", repo: r.repo, state: r.state, text: `${name}: git could not say where it stands now (${r.error ?? "no answer"}), so whether anything was committed there is not known.` });
    else if (r.state === "gone") out.push({ tone: "warn", repo: r.repo, state: r.state, text: `${name} is no longer there, so what was committed in it cannot be read.` });
  }
  const same = ans.repos.filter((r) => r.state === "same");
  if (same.length) {
    out.push({ tone: "ok", state: "same", text: `No commit and no branch change since it started (${ans.since.replace("T", " ").slice(0, 19)} UTC) in ${same.length === ans.repos.length ? (same.length === 1 ? "the one repository" : `all ${same.length} repositories`) : `${same.length} of ${ans.repos.length} repositories`} it could commit into: ${same.map(repoName).join("; ")}.` });
  }
  if (!ans.repos.length) out.push({ tone: "ok", text: "None of the folders it could change is in a git repository, so there is nothing it could commit." });
  if (ans.notGit.length) out.push({ tone: "ok", text: `Not in any git repository, so nothing can be committed there: ${ans.notGit.join(", ")}.` });
  return out;
}
