import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { existingDirs } from "../../shared/anvi-paths";
import type { NotesKind, NotesWhere } from "../../shared/notes-agent";
import { NOTES_KINDS, whereParagraph } from "../../shared/notes-agent";
import { HostError, type AgentHost, type AgentView } from "./host";
import { real } from "../readers/repo";
import { anviLinkCheck, ignoreWorktree, linkKnowledge, spawnRun, type AnviLinkCheck, type LinkResult, type Run } from "./worktree";

/**
 * Where a Notes agent (Re-check a batch, Promote; #89) works, and starting it there (#184).
 *
 * In a git project it gets a worktree of its own, detached at the main checkout's HEAD, under
 * `.claude/worktrees/notes-<kind>-<time>`, with `.anvi` and `ref` linked where the main
 * checkout's resolve (linkKnowledge, as for an agent started from an issue). Its shell, reads and
 * any stray write then happen in that folder, while an edit to a catalogue goes through the link
 * into the project's own catalogues. Anything that would make the edit land in a copy instead
 * (a `.anvi` tracked in the repository, or a path that already holds something else) refuses.
 *
 * A project that is not a git checkout has no worktree to give, and anvi's currency check reads
 * the project's own folder, so its agent works in the project's folder; the plan says so and why,
 * and the confirm panel shows it before anything starts.
 */

export interface NotesAgentDeps {
  run?: Run;
  linkCheck?: (run: Run, worktree: string) => Promise<AnviLinkCheck>;
  now?: () => Date;
}

export interface NotesStarted {
  agent: AgentView;
  where: NotesWhere;
  links: LinkResult[];
  /** Whether the main checkout's git status is kept free of the worktree, and how (#353). */
  ignored: string;
  anviCheck: AnviLinkCheck;
}

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

function refuse(status: 400 | 409, code: string, message: string, extra: Record<string, unknown> = {}): HostError {
  return new HostError(status, message, { refusal: code, ...extra });
}

export class NotesAgent {
  private run: Run;
  private linkCheck: NonNullable<NotesAgentDeps["linkCheck"]>;
  private now: () => Date;
  private inFlight = new Set<string>();

  constructor(private host: AgentHost, deps: NotesAgentDeps = {}) {
    this.run = deps.run ?? spawnRun;
    this.linkCheck = deps.linkCheck ?? anviLinkCheck;
    this.now = deps.now ?? (() => new Date());
  }

  /** Where an agent for this project folder would work, or why it cannot be given its own folder. Reads only. */
  async plan(q: Record<string, unknown>): Promise<NotesWhere> {
    const cwd = typeof q.cwd === "string" ? q.cwd.trim() : "";
    const kind = q.kind as NotesKind;
    if (!cwd || !isAbsolute(cwd)) throw new HostError(400, "cwd must be the project's folder, an absolute path");
    if (!NOTES_KINDS.includes(kind)) throw new HostError(400, `kind must be one of ${NOTES_KINDS.join(", ")}`);
    let isDir = false;
    try {
      isDir = statSync(cwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new HostError(400, `folder ${cwd} does not exist or is not a folder`);

    const top = await this.run("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
    if (top.code !== 0) {
      return { at: "project", cwd, project: cwd, reason: `${cwd} is not a git checkout, so there is no worktree to give the agent; it works in the project's folder, as in a terminal` };
    }
    const root = real(top.stdout.trim());
    if (root !== real(cwd)) {
      return { at: "project", cwd, project: cwd, reason: `${cwd} is inside the repository at ${root}, not its top, and anvi finds its catalogues by the folder's name; the agent works in the project's folder, as in a terminal` };
    }
    // The link has to reach the project's own catalogues, or the agent's edits land in a copy.
    const tracked = (await this.run("git", ["-C", root, "ls-files", "--error-unmatch", "--", ".anvi"])).code === 0;
    if (tracked) {
      throw refuse(409, "anvi-tracked", `${root}/.anvi is tracked in the repository, so a worktree would get its own copy and the agent's catalogue edits would not reach the project's; not started`);
    }
    const anvi = existingDirs(root, ".anvi")[0];
    if (!anvi) throw refuse(409, "no-anvi", `${root} resolves no .anvi folder, so there are no catalogues for the agent to change`);
    const head = await this.run("git", ["-C", root, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (head.code !== 0) throw refuse(409, "no-commit", `${root} has no commit yet, so there is nothing to make a worktree from`);
    const dirty = await this.run("git", ["-C", root, "status", "--porcelain", "--untracked-files=no"]);
    const changed = dirty.code === 0 ? dirty.stdout.split("\n").filter(Boolean).map((l) => l.slice(3)) : [];
    const worktree = join(root, ".claude", "worktrees", `notes-${kind}-${stamp(this.now())}`);
    return { at: "worktree", cwd: worktree, project: root, base: head.stdout.trim(), catalogues: real(anvi), uncommitted: changed };
  }

  /**
   * Start the agent where the plan the panel showed says. The plan is read again: a different
   * folder, commit or kind of place than the one shown is refused, nothing made.
   */
  async start(body: Record<string, unknown>): Promise<NotesStarted> {
    const mode = this.host.checkStartMode(body.mode, body.confirm, body.githubAccess);
    this.host.checkRunOptions(body);
    this.host.precheckCap();
    const shown = (body.where ?? {}) as Partial<NotesWhere>;
    const now = await this.plan(body);
    const agentReq = { prompt: body.prompt, mode, confirm: body.confirm, githubAccess: body.githubAccess, model: body.model, effort: body.effort, extraDirs: body.extraDirs, images: body.images };

    // The agent is told where it is, in the words the panel showed: a prompt without them is refused.
    const tells = (w: NotesWhere) => {
      if (typeof body.prompt !== "string" || !body.prompt.includes(whereParagraph(w))) {
        throw refuse(400, "prompt-where", "the prompt does not say where the agent works in the words the plan gives now (whereParagraph); if the main checkout's uncommitted files changed since the panel was shown, read it again. Not started");
      }
    };
    if (now.at === "project") {
      if (shown.at !== "project" || shown.cwd !== now.cwd) throw refuse(409, "plan-changed", `the panel showed ${shown.cwd ?? "no folder"}, but the agent would now work in ${now.cwd} (${now.reason}); read it again`);
      tells(now);
      return { agent: this.host.start({ cwd: now.cwd, ...agentReq }), where: now, links: [], ignored: "no worktree is made", anviCheck: { state: "not checked", reason: "the agent works in the project's own folder", missing: [], differs: [] } };
    }
    // The folder's name carries the time it was planned: the one shown is used, if it is still free.
    const want = typeof shown.cwd === "string" ? shown.cwd : "";
    const prefix = join(now.project, ".claude", "worktrees", `notes-${body.kind as string}-`);
    if (shown.at !== "worktree" || !want.startsWith(prefix) || !/^\d{8}-\d{6}$/.test(want.slice(prefix.length))) {
      throw refuse(409, "plan-changed", `the panel showed ${want || "no folder"}, but the agent would now work in a worktree of ${now.project}; read it again`);
    }
    if (shown.base !== now.base) throw refuse(409, "plan-changed", `${now.project} moved from ${String(shown.base ?? "?").slice(0, 12)} to ${now.base.slice(0, 12)} since the panel was shown; read it again`);
    tells({ ...now, cwd: want });
    if (existsSync(want) || this.inFlight.has(want)) throw refuse(409, "worktree-exists", `${want} already exists; read the plan again for a new folder`);
    this.inFlight.add(want);
    try {
      const add = await this.run("git", ["-C", now.project, "worktree", "add", "--detach", "--quiet", want, now.base]);
      if (add.code !== 0) throw refuse(409, "worktree-exists", `git could not make the worktree: ${(add.stderr || add.stdout).trim().slice(0, 300)}`);
      const where: NotesWhere = { ...now, cwd: want };
      let links: LinkResult[] = [];
      let agent: AgentView;
      const ignored = await ignoreWorktree(this.run, now.project, want);
      try {
        links = await linkKnowledge(this.run, now.project, want);
        const a = links.find((l) => l.kind === ".anvi");
        if (!a || a.state !== "linked" || !a.resolves || a.resolvesTo !== now.catalogues) {
          throw refuse(409, "not-linked", `${want}/.anvi does not reach ${now.catalogues} (${a?.note ?? "no link was made"}), so the agent's catalogue edits would not reach the project's; not started`);
        }
        agent = this.host.start({ cwd: want, ...agentReq });
      } catch (e) {
        // Nothing has worked in it yet: take the worktree away again.
        await this.run("git", ["-C", now.project, "worktree", "remove", "--force", want]);
        throw e;
      }
      const anviCheck = await this.linkCheck(this.run, want).catch((e: unknown) => ({ state: "not checked" as const, reason: `the link check failed: ${(e as Error).message}`, missing: [], differs: [] }));
      return { agent, where, links, ignored, anviCheck };
    } finally {
      this.inFlight.delete(want);
    }
  }
}

