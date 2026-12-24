import type { AgentMode } from "../../shared/agent-modes";
import { existsSync, statSync } from "node:fs";
import { knownProjects, type KnownProject } from "../readers/repo";

// AnviDeck's project list lives with the readers (#85); re-exported for the agent host.
export { knownProjects, type KnownProject };
import { HostError, type AgentHost, type AgentView } from "./host";
import { checkImages } from "./images";
import { buildIssuePrompt, whoWrote, type IssueWho } from "./issue-prompt";
import { moveToInProgress, type BoardResult } from "./board";
import {
  anviLinkCheck,
  branchExists,
  branchFor,
  compareWithOrigin,
  defaultBranch,
  dirtyOnBase,
  git,
  githubRepoOf,
  ignoreWorktree,
  linkKnowledge,
  mainCheckout,
  spawnRun,
  worktreePathFor,
  type AnviLinkCheck,
  type LinkResult,
  type Run,
  type UpstreamCompare,
} from "./worktree";

/**
 * Start an agent from an issue (#78): one worktree and branch per issue, the project's anvi
 * knowledge linked in, and an agent started there with the issue and the owner's workflow.
 *
 * plan() only reads (git, gh) and says what start() would do or why it refuses. start() runs
 * the same plan, then acts: worktree → links → agent → board. If the agent cannot start, the
 * worktree and branch it just made (empty, nothing committed) are removed again.
 *
 * Refusals, each with its reason (HostError, `refusal` names which):
 *   unknown-project  the project or repo is not one AnviDeck knows (from its project list)
 *   no-repo          the project's folder is not a git checkout with a GitHub remote
 *   no-issue         GitHub answered that there is no such issue in that repo
 *   github-unread    GitHub could not be asked, or its answer could not be read (502): not "no issue"
 *   closed           the issue is closed
 *   worktree-exists  the issue's worktree folder already exists
 *   branch-exists    the issue's branch already exists (locally or as origin's)
 *   dirty            the main checkout is on the base branch with uncommitted changes to tracked
 *                    files: the worktree would start without them
 *   diverged         the local base branch and origin's (as last fetched) each have commits the
 *                    other lacks: which to start from is not guessed (#136). A local base that is
 *                    only behind is not refused: the worktree starts from origin's, and says so
 *                    (see compareWithOrigin)
 *   cap / no-claude  the agent host could not start one now (checked before anything is made)
 */

export interface FromIssueDeps {
  run?: Run;
  /** The projects AnviDeck knows, as its project list resolves them. */
  projects?: () => KnownProject[];
  /** Ask anvi's own resolver about the new worktree (tests may pass a fake). */
  linkCheck?: (run: Run, worktree: string) => Promise<AnviLinkCheck>;
  board?: (run: Run, repo: string, issueUrl: string) => Promise<BoardResult>;
}

export interface IssueInfo {
  number: number;
  title: string;
  body: string;
  state: string;
  url: string;
  labels: string[];
  /** Who filed it, as GitHub names them ("" when it does not say, as for a deleted account). */
  author: string;
  /** Whether that is your own GitHub login, and the body's last edit (#291; #141 judged by the repo's owner name). */
  who: IssueWho;
  /** Filed by you and not since edited by anyone else: the dialog and prompt say so, else they ask for care. */
  trusted: boolean;
  /** The dialog's line: who filed it and who last edited it, as whoWrote says. */
  whoSays: string;
}

export interface Plan {
  project: string;
  main: string;
  repo: string;
  issue: IssueInfo;
  branch: string;
  worktree: string;
  /** The PR's base branch (origin's default branch). */
  base: string;
  /** The commit the worktree starts from, and the ref it was read from (`main` or `origin/main`, #136). */
  baseSha: string;
  startFrom: string;
  /** The local base against origin's as last fetched, with the sentence that says it. */
  upstream: UpstreamCompare;
}

export interface Started extends Plan {
  agent: AgentView;
  links: LinkResult[];
  /** Whether the main checkout's git status is kept free of the worktree, and how (#353). */
  ignored: string;
  anviCheck: AnviLinkCheck;
  board: BoardResult;
  prompt: string;
}

const refuse = (status: 400 | 404 | 409 | 502, refusal: string, why: string, detail: Record<string, unknown> = {}) =>
  new HostError(status, why, { refusal, ...detail });

export class FromIssue {
  private readonly run: Run;
  private readonly projects: () => KnownProject[];
  private readonly linkCheck: (run: Run, worktree: string) => Promise<AnviLinkCheck>;
  private readonly board: (run: Run, repo: string, issueUrl: string) => Promise<BoardResult>;
  /** Issues being started right now: a second request for the same one is refused, not raced. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly host: AgentHost, deps: FromIssueDeps = {}) {
    this.run = deps.run ?? spawnRun;
    this.projects = deps.projects ?? knownProjects;
    this.linkCheck = deps.linkCheck ?? anviLinkCheck;
    this.board = deps.board ?? moveToInProgress;
  }

  /** Main checkouts AnviDeck knows (worktrees of one repo fold into it), by project name. */
  private async checkoutsOf(name: string | null): Promise<{ name: string; main: string }[]> {
    const out = new Map<string, string>();
    for (const p of this.projects()) {
      if (name !== null && p.name !== name) continue;
      if (!existsSync(p.path) || !statSync(p.path).isDirectory()) continue;
      try {
        const main = await mainCheckout(this.run, p.path);
        if (!out.has(main)) out.set(main, p.name);
      } catch {
        /* not a git checkout: not a candidate */
      }
    }
    return [...out].map(([main, n]) => ({ name: n, main }));
  }

  private async repoOf(main: string): Promise<string | null> {
    const r = await this.run("git", ["-C", main, "remote", "get-url", "origin"]);
    return r.code === 0 ? githubRepoOf(r.stdout) : null;
  }

  /** Which project and repo the request names: `project` (a name AnviDeck lists) or `repo` ("owner/name"). */
  private async resolveProject(body: Record<string, unknown>): Promise<{ project: string; main: string; repo: string }> {
    const project = typeof body.project === "string" ? body.project.trim() : "";
    const repoIn = typeof body.repo === "string" ? body.repo.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "") : "";
    if (!project && !repoIn) throw new HostError(400, "name the project (project) or the GitHub repository (repo: owner/name)");
    if (project) {
      const known = this.projects().filter((p) => p.name === project);
      if (!known.length) throw refuse(404, "unknown-project", `AnviDeck knows no project named "${project}"`);
      const mains = await this.checkoutsOf(project);
      if (!mains.length) throw refuse(409, "no-repo", `project "${project}" (${known.map((k) => k.path).join(", ")}) is not a git checkout`);
      if (mains.length > 1) throw refuse(409, "unknown-project", `"${project}" names ${mains.length} different repositories (${mains.map((m) => m.main).join(", ")}); not guessing which`);
      const repo = await this.repoOf(mains[0]!.main);
      if (!repo) throw refuse(409, "no-repo", `${mains[0]!.main} has no GitHub remote named origin, so its issues cannot be read`);
      if (repoIn && repoIn.toLowerCase() !== repo.toLowerCase()) {
        throw refuse(409, "unknown-project", `project "${project}" is ${repo}, not ${repoIn}`);
      }
      return { project, main: mains[0]!.main, repo };
    }
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoIn)) throw new HostError(400, `repo must be owner/name, not "${repoIn}"`);
    const hits: { name: string; main: string }[] = [];
    for (const c of await this.checkoutsOf(null)) {
      const r = await this.repoOf(c.main);
      if (r && r.toLowerCase() === repoIn.toLowerCase()) hits.push(c);
    }
    if (!hits.length) throw refuse(404, "unknown-project", `${repoIn} is not the repository of any project AnviDeck knows`);
    if (hits.length > 1) throw refuse(409, "unknown-project", `${repoIn} is checked out in ${hits.length} places AnviDeck knows (${hits.map((h) => h.main).join(", ")}); name the project instead`);
    return { project: hits[0]!.name, main: hits[0]!.main, repo: repoIn };
  }

  private async readIssue(repo: string, n: number): Promise<IssueInfo> {
    const r = await this.run("gh", ["issue", "view", String(n), "--repo", repo, "--json", "number,title,body,state,url,labels,author"]);
    if (r.code !== 0) {
      const said = (r.stderr || r.stdout).trim().slice(0, 300) || `gh exited ${r.code}`;
      // Only GitHub's own "no such issue" answer is a missing issue; no auth, no network or no gh
      // is a read that failed, and must not read as "there is no issue".
      if (/Could not resolve to an? (issue|Issue)/.test(said)) throw refuse(404, "no-issue", `${repo} has no issue #${n}`);
      throw refuse(502, "github-unread", `could not ask GitHub for issue #${n} of ${repo}: ${said}`);
    }
    try {
      const j = JSON.parse(r.stdout) as { number: number; title: string; body: string | null; state: string; url: string; labels?: { name: string }[]; author?: { login?: unknown } | null };
      const author = typeof j.author?.login === "string" ? j.author.login : "";
      const info = { number: j.number, title: j.title, body: j.body ?? "", state: j.state, url: j.url, labels: (j.labels ?? []).map((l) => l.name), author };
      const who = await this.readWho(repo, n, author);
      const w = whoWrote(author, who);
      return { ...info, who, trusted: w.trusted, whoSays: `${w.filed}; ${w.edit}` };
    } catch (e) {
      if (e instanceof HostError) throw e;
      throw refuse(502, "github-unread", `GitHub's answer for issue #${n} of ${repo} could not be read`);
    }
  }

  /**
   * Your login and the issue's last edit, in one query (#291). A failed read is said in `unread`
   * and never counts as "you": the issue is then treated as written by someone else.
   */
  private async readWho(repo: string, n: number, author: string): Promise<IssueWho> {
    const [owner, name] = repo.split("/") as [string, string];
    const query = "query($owner:String!,$name:String!,$n:Int!){viewer{login} repository(owner:$owner,name:$name){issue(number:$n){authorAssociation lastEditedAt editor{login} timelineItems(itemTypes:[RENAMED_TITLE_EVENT],last:1){nodes{... on RenamedTitleEvent{createdAt actor{login}}}}}}}";
    // -f keeps owner and name as strings (a numeric name would become a number under -F).
    const r = await this.run("gh", ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `n=${n}`]);
    const none = (unread: string): IssueWho => ({ you: "", byYou: null, association: "", edited: null, renamed: null, unread });
    if (r.code !== 0) return none(`GitHub could not be asked: ${(r.stderr || r.stdout).trim().slice(0, 200) || `gh exited ${r.code}`}`);
    try {
      const d = (JSON.parse(r.stdout) as { data?: { viewer?: { login?: unknown }; repository?: { issue?: { authorAssociation?: unknown; lastEditedAt?: unknown; editor?: { login?: unknown } | null; timelineItems?: { nodes?: ({ createdAt?: unknown; actor?: { login?: unknown } | null } | null)[] } | null } | null } | null } }).data;
      const you = typeof d?.viewer?.login === "string" ? d.viewer.login : "";
      const issue = d?.repository?.issue;
      if (!you) return none("GitHub did not name your login");
      if (!issue) return none(`GitHub did not answer for issue #${n}`);
      const at = typeof issue.lastEditedAt === "string" ? issue.lastEditedAt : "";
      // The title's last change (#347). No timeline in the answer is a read that failed, not "never renamed".
      const nodes = issue.timelineItems?.nodes;
      if (!Array.isArray(nodes)) return none(`GitHub did not say whether issue #${n}'s title was changed`);
      const last = nodes[nodes.length - 1];
      const renamedAt = typeof last?.createdAt === "string" ? last.createdAt : "";
      return {
        you,
        byYou: author !== "" && author.toLowerCase() === you.toLowerCase(),
        association: typeof issue.authorAssociation === "string" ? issue.authorAssociation : "",
        edited: at ? { at, by: typeof issue.editor?.login === "string" ? issue.editor.login : "" } : null,
        renamed: renamedAt ? { at: renamedAt, by: typeof last?.actor?.login === "string" ? last.actor.login : "" } : null,
        unread: "",
      };
    } catch {
      return none("GitHub's answer could not be read");
    }
  }

  /** Everything start() would do, or the reason it would refuse. Reads only. */
  async plan(body: Record<string, unknown>): Promise<Plan> {
    const n = Number(body.issue);
    if (!Number.isInteger(n) || n <= 0) throw new HostError(400, "issue must be a positive whole number");
    const { project, main, repo } = await this.resolveProject(body);
    const issue = await this.readIssue(repo, n);
    if (issue.state.toUpperCase() !== "OPEN") throw refuse(409, "closed", `issue #${n} of ${repo} is closed ("${issue.title}"); an agent is started only on an open issue`);
    const branch = branchFor(issue);
    const worktree = worktreePathFor(main, n);
    if (existsSync(worktree)) {
      throw refuse(409, "worktree-exists", `${worktree} already exists: an agent may already be working on #${n}. Finish or remove that worktree first`, { worktree });
    }
    const existing = await branchExists(this.run, main, branch);
    if (existing) throw refuse(409, "branch-exists", `the branch ${branch} already exists (${existing}); work on #${n} may already have started`, { branch });
    const base = await defaultBranch(this.run, main);
    // Local base against origin's as last fetched (#136): a stale local main is not started from.
    const upstream = await compareWithOrigin(this.run, main, base);
    if (upstream.state === "diverged") {
      throw refuse(409, "diverged", `${upstream.summary}. Bring ${base} and origin/${base} together first (pull, or push your commits)`, { upstream });
    }
    if (!upstream.startFrom || !upstream.startSha) {
      throw refuse(409, "no-repo", `${upstream.summary}`, { upstream });
    }
    const baseSha = upstream.startSha;
    const dirty = await dirtyOnBase(this.run, main, base);
    if (dirty.changed.length) {
      // Named from where the worktree really starts (#234): origin/<base> when the local one is only behind.
      const from = upstream.startFrom === base ? `${base}'s last commit (${baseSha.slice(0, 12)})` : `${upstream.startFrom} at ${baseSha.slice(0, 12)}, not the local ${base},`;
      const shown = dirty.changed.slice(0, 5).join(", ") + (dirty.changed.length > 5 ? `, and ${dirty.changed.length - 5} more` : "");
      throw refuse(409, "dirty", `${main} is on ${base} with ${dirty.changed.length} uncommitted change${dirty.changed.length === 1 ? "" : "s"} to tracked files (${shown}); the worktree starts from ${from} and would not have them. Commit or stash them first`, { changed: dirty.changed, startFrom: upstream.startFrom });
    }
    return { project, main, repo, issue, branch, worktree, base, baseSha, startFrom: upstream.startFrom, upstream };
  }

  /** Plan, then make the worktree and links, start the agent there, and move the issue on the board. */
  async start(body: Record<string, unknown>): Promise<Started> {
    const note = typeof body.note === "string" ? body.note : undefined;
    // Checked before anything is made, like the cap below: a refused mode leaves no worktree (#249).
    const mode = this.host.checkStartMode(body.mode, body.confirm, body.githubAccess);
    // The model, effort and extra folders too (#305): a refused choice leaves no worktree either.
    this.host.checkRunOptions(body);
    // Its images too (#308): one the host would refuse leaves no worktree.
    const images = checkImages(body.images);
    if ("error" in images) throw refuse(400, "images", `the images were not sent: ${images.error}`);
    // The host would refuse anyway; asking first means nothing is made for an agent that cannot run.
    this.host.precheckCap();
    const p = await this.plan(body);
    const key = `${p.main}#${p.issue.number}`;
    if (this.inFlight.has(key)) throw refuse(409, "worktree-exists", `issue #${p.issue.number} is being started right now`);
    this.inFlight.add(key);
    try {
      return await this.make(p, note, mode, body.confirm, body.githubAccess, { model: body.model, effort: body.effort, extraDirs: body.extraDirs, images: body.images });
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async make(p: Plan, note: string | undefined, mode: AgentMode, confirm: unknown, githubAccess: unknown, run: { model?: unknown; effort?: unknown; extraDirs?: unknown; images?: unknown } = {}): Promise<Started> {
    const add = await this.run("git", ["-C", p.main, "worktree", "add", "-b", p.branch, p.worktree, p.baseSha]);
    if (add.code !== 0) {
      throw refuse(409, "worktree-exists", `git could not make the worktree: ${(add.stderr || add.stdout).trim().slice(0, 300)}`);
    }
    let links: LinkResult[];
    let agent: AgentView;
    let prompt: string;
    const ignored = await ignoreWorktree(this.run, p.main, p.worktree);
    try {
      links = await linkKnowledge(this.run, p.main, p.worktree);
      prompt = buildIssuePrompt({
        repo: p.repo,
        number: p.issue.number,
        title: p.issue.title,
        body: p.issue.body,
        url: p.issue.url,
        author: p.issue.author,
        who: p.issue.who,
        branch: p.branch,
        base: p.base,
        baseSha: p.baseSha,
        startFrom: p.startFrom,
        upstream: p.upstream.summary,
        worktree: p.worktree,
        links: links.map(describeLink),
        note,
      });
      agent = this.host.start({ cwd: p.worktree, prompt, issue: p.issue.number, mode, confirm, githubAccess, ...run });
    } catch (e) {
      // Nothing was committed in it yet: take the worktree and its branch away again.
      await this.run("git", ["-C", p.main, "worktree", "remove", "--force", p.worktree]);
      await this.run("git", ["-C", p.main, "branch", "-D", p.branch]);
      throw e;
    }
    // The agent is running from here on: a later step that fails is reported in its own field,
    // never as a failed start (the POST must not answer an error while an agent works).
    const anviCheck: AnviLinkCheck = await this.linkCheck(this.run, p.worktree).catch((e: unknown) => ({
      state: "not checked" as const,
      reason: `the link check failed: ${(e as Error).message}`,
      missing: [],
      differs: [],
    }));
    const board: BoardResult = await this.board(this.run, p.repo, p.issue.url).catch((e: unknown) => ({
      state: "not moved" as const,
      reason: `the board step failed after the agent started: ${(e as Error).message}`,
    }));
    return { ...p, agent, links, ignored, anviCheck, board, prompt };
  }
}

/** One line per link for the prompt and the page. */
export function describeLink(l: LinkResult): string {
  if (l.state === "linked") return `${l.kind}: ${l.path} → ${l.target}${l.resolves ? "" : " (DOES NOT RESOLVE)"}`;
  if (l.state === "tracked") return `${l.kind}: tracked in the repository; this worktree has the branch's own copy`;
  if (l.state === "none") return `${l.kind}: the project has none`;
  return `${l.kind}: ${l.note}`;
}
