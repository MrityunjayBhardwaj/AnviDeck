/**
 * Remove a finished Notes agent's worktree (#354). Since #184 a Re-check or Promote agent in a git
 * project works in `<project>/.claude/worktrees/notes-<kind>-<time>`, detached, with `.anvi`
 * linked to the project's catalogues. Its edits go through that link, so once it is done the
 * folder holds nothing worth keeping, and nothing else removes it.
 *
 *   plan()    reads what pressing would do, or why it is not offered.
 *   remove()  asks all of it again, then runs `git worktree remove` WITHOUT --force, so git
 *             itself refuses a worktree with changes in it.
 *
 * Offered only for a folder of that shape that git lists as a detached worktree of that project,
 * and refused while anything may work in it (the agent, another agent, a terminal session: the
 * same check as Undo), when it has changed or untracked files, when it has commits no branch,
 * tag or remote-tracking branch holds (removing it would leave them unreachable), and when it
 * holds ignored files other than the `.anvi` and `ref` links (git would delete those silently).
 * A link is removed as a link: what it points at, the project's catalogues, stays, and is read
 * back afterwards.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { NOTES_WORKTREE, type NotesWorktreePlan, type NotesWorktreeRemoved } from "../../shared/notes-agent";
import { HostError, type AgentHost, type AgentView } from "./host";
import { LIVE_STATUSES } from "./registry";
import { LINKED_KINDS, spawnRun, type Run } from "./worktree";

type Busy = (a: AgentView) => { why: string | null; warnings: string[] };

const SHOWN = 10;
const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const said = (r: { stderr: string; stdout: string; code: number }) => (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`;

class Refused extends Error {
  constructor(
    readonly refusal: string,
    why: string,
    readonly extra: { changes?: string[]; commits?: string[] } = {},
  ) {
    super(why);
  }
}

export class NotesWorktrees {
  private readonly run: Run;
  private readonly busy = new Set<string>();

  constructor(
    private readonly host: AgentHost,
    private readonly occupied: Busy,
    deps: { run?: Run } = {},
  ) {
    this.run = deps.run ?? spawnRun;
  }

  private async git(cwd: string, args: string[]) {
    return this.run("git", ["-C", cwd, ...args]);
  }

  /** Everything that must hold for the worktree to go. Asked by plan and again by remove. */
  private async check(a: AgentView): Promise<{ worktree: string; project: string; head: string; catalogues: string | null; warnings: string[] }> {
    const m = NOTES_WORKTREE.exec(a.cwd);
    if (!m) throw new Refused("not-notes", `${a.cwd} is not a Notes agent's worktree (.claude/worktrees/notes-<kind>-<time>)`);
    const worktree = a.cwd;
    const project = m[1]!;
    if (!existsSync(worktree)) throw new Refused("gone", `${worktree} no longer exists`);
    if (a.runsElsewhere) throw new Refused("running", `the agent runs on another AnviDeck server (pid ${a.runsElsewhere.pid}); stop it there first`);
    if (a.running || LIVE_STATUSES.has(a.status)) throw new Refused("running", `the agent is ${a.status}; stop it or let it finish first`);

    // git must list it as a detached worktree of that project.
    const list = await this.git(project, ["worktree", "list", "--porcelain"]);
    if (list.code !== 0) throw new Refused("git-unread", `could not ask git for ${project}'s worktrees: ${said(list)}`);
    const want = realOr(worktree);
    const entry = list.stdout.split("\n\n").map((b) => b.split("\n")).find((ls) => ls[0]?.startsWith("worktree ") && realOr(ls[0].slice(9)) === want);
    if (!entry) throw new Refused("not-worktree", `git does not list ${worktree} as a worktree of ${project}`);
    if (!entry.includes("detached")) throw new Refused("on-branch", `${worktree} has a branch checked out; a Notes agent's worktree is detached, so this one is left as it is`);
    const head = (entry.find((l) => l.startsWith("HEAD ")) ?? "").slice(5);

    const b = this.occupied(a);
    if (b.why) throw new Refused("busy", `not removed while something may work in it: ${b.why}`);

    // Changed or untracked files: named, and git would refuse them anyway.
    const st = await this.git(worktree, ["status", "--porcelain", "--untracked-files=all"]);
    if (st.code !== 0) throw new Refused("git-unread", `could not read ${worktree}'s status: ${said(st)}`);
    const changes = st.stdout.split("\n").filter(Boolean).map((l) => l.slice(3));
    if (changes.length) {
      throw new Refused("changes", `${worktree} has ${changes.length} changed or untracked file${changes.length === 1 ? "" : "s"}: ${changes.slice(0, SHOWN).join(", ")}${changes.length > SHOWN ? `, and ${changes.length - SHOWN} more` : ""}. Keep or discard ${changes.length === 1 ? "it" : "them"} yourself first`, { changes });
    }
    // Commits only this worktree's HEAD holds would become unreachable.
    const lost = await this.git(worktree, ["log", "--format=%h %s", "HEAD", "--not", "--branches", "--tags", "--remotes"]);
    if (lost.code !== 0) throw new Refused("git-unread", `could not tell whether ${worktree} has commits of its own: ${said(lost)}`);
    const commits = lost.stdout.split("\n").filter(Boolean);
    if (commits.length) {
      throw new Refused("commits", `${worktree} has ${commits.length} commit${commits.length === 1 ? "" : "s"} no branch holds (${commits.slice(0, SHOWN).join("; ")}); removing it would lose ${commits.length === 1 ? "it" : "them"}. Put ${commits.length === 1 ? "it" : "them"} on a branch first`, { commits });
    }
    // Ignored files git would delete without asking: only the links may be there.
    const ig = await this.git(worktree, ["status", "--porcelain", "--ignored=matching", "--untracked-files=all"]);
    if (ig.code !== 0) throw new Refused("git-unread", `could not read ${worktree}'s ignored files: ${said(ig)}`);
    const links = new Set<string>(LINKED_KINDS);
    const isLink = (p: string) => {
      try {
        return lstatSync(join(worktree, p)).isSymbolicLink();
      } catch {
        return false;
      }
    };
    const ignored = ig.stdout.split("\n").filter((l) => l.startsWith("!! ")).map((l) => l.slice(3).replace(/\/$/, "")).filter((p) => !(links.has(p) && isLink(p)));
    if (ignored.length) {
      throw new Refused("ignored", `${worktree} holds ${ignored.length} ignored file${ignored.length === 1 ? "" : "s"} git would delete without asking: ${ignored.slice(0, SHOWN).join(", ")}${ignored.length > SHOWN ? `, and ${ignored.length - SHOWN} more` : ""}. Keep or delete ${ignored.length === 1 ? "it" : "them"} yourself first`, { changes: ignored });
    }
    const anvi = join(worktree, ".anvi");
    const catalogues = isLink(".anvi") && existsSync(anvi) ? realOr(anvi) : null;
    return { worktree, project, head, catalogues, warnings: b.warnings };
  }

  async plan(id: string): Promise<NotesWorktreePlan> {
    const a = this.host.get(id);
    try {
      return { ok: true, agentId: a.id, ...(await this.check(a)) };
    } catch (e) {
      if (e instanceof Refused) return { ok: false, refusal: e.refusal, why: e.message, ...e.extra };
      throw e;
    }
  }

  /** Remove it, only if it is still the worktree the card showed and everything still holds. */
  async remove(id: string, body: Record<string, unknown>): Promise<NotesWorktreeRemoved> {
    const a = this.host.get(id);
    if (typeof body.worktree !== "string" || body.worktree !== a.cwd) throw new HostError(400, "worktree must be the folder the card showed");
    if (this.busy.has(id)) throw new HostError(409, "this agent's worktree is being removed right now", { refusal: "busy" });
    this.busy.add(id);
    try {
      const c = await this.check(a);
      // No --force: git refuses a worktree with changes, whatever was read above.
      const r = await this.git(c.project, ["worktree", "remove", c.worktree]);
      if (r.code !== 0) throw new Refused("git-refused", `git did not remove ${c.worktree}: ${said(r)}`);
      return { removed: true, worktree: c.worktree, catalogues: c.catalogues, cataloguesKept: c.catalogues === null || existsSync(c.catalogues) };
    } catch (e) {
      if (e instanceof Refused) throw new HostError(409, e.message, { refusal: e.refusal, ...e.extra });
      throw e;
    } finally {
      this.busy.delete(id);
    }
  }
}
