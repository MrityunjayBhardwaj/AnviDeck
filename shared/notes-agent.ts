/** Where a Notes agent works (#184): shared by the server's plan and the confirm panel. */

export const NOTES_KINDS = ["recheck", "promote"] as const;
export type NotesKind = (typeof NOTES_KINDS)[number];

export type NotesWhere =
  /** A worktree of its own, detached at the main checkout's HEAD, with .anvi linked to the project's catalogues. */
  | { at: "worktree"; cwd: string; project: string; base: string; catalogues: string; uncommitted: string[] }
  /** The project's own folder, and why it could not have one of its own. */
  | { at: "project"; cwd: string; project: string; reason: string };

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
