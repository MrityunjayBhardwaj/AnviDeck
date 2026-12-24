/**
 * What each turn of an agent changed, and Undo (#248): the routes' side of the checkpoints the
 * agent host takes (server/agents/checkpoints.ts).
 *
 * Undo is refused while anything may be working in the agent's folder: the agent itself (here or
 * on another server), another of AnviDeck's agents whose folder is this one or inside it, or a
 * terminal Claude Code session there. A sessions folder that could not be read refuses too: a
 * session working there may be among the unread.
 *
 * One that works in a folder ABOVE the agent's (a session at the project's root, when the agent's
 * worktree is `.claude/worktrees/issue-N` inside it) is named as a warning, not a refusal: it is
 * working on another checkout, and refusing on it would turn Undo off whenever you have the
 * project open in a terminal. It can still edit here; the preview says so.
 *
 * A session in any other folder is judged by what it edited (#288): an edit call in its
 * transcripts (or its subagents') on a file in this folder refuses, for as long as the session
 * lives, and so do edits that could not be read. Changes made through Bash name no file and are
 * not seen.
 */
import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { AgentHost, HostError, type AgentView } from "./host";
import { CheckpointError } from "./checkpoints";
import { readLiveSessionsReport } from "../readers/sessions";
import { sessionEdits, type SessionEdits } from "../readers/session-edits";
import { agentFolders, LIVE_STATUSES } from "./registry";
import type { CheckpointEntry, CheckpointsAnswer, PendingRewind, RewindAnswer, UndoAnswer, UndoPlan } from "../../shared/checkpoint-types";
import type { ReadReport } from "../../shared/types";

type SessionsRead = () => { sessions: { sessionId: string; pid: number; cwd: string; status: string }[]; report: ReadReport };
type EditsRead = (sessionId: string, cwd: string) => SessionEdits;

const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
/**
 * A file's path through the real path of its nearest folder that still exists: the file, and the
 * folders it was made in, may be gone (an Undo, a rename).
 */
function realFile(p: string): string {
  const rest: string[] = [];
  for (let d = p; ; d = dirname(d)) {
    try {
      return join(realpathSync(d), ...rest);
    } catch {
      if (dirname(d) === d) return p;
      rest.unshift(basename(d));
    }
  }
}
const within = (a: string, b: string) => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
/** Is `other` (a session's or agent's folder) a folder above `here`, not `here` itself? */
const above = (other: string, here: string) => other !== here && within(here, other);
const SHA = /^[0-9a-f]{40}$/;

export class AgentTurns {
  private readonly sessions: SessionsRead;
  private readonly edits: EditsRead;

  constructor(
    private readonly host: AgentHost,
    opts: { sessions?: SessionsRead; edits?: EditsRead } = {},
  ) {
    this.sessions = opts.sessions ?? readLiveSessionsReport;
    this.edits = opts.edits ?? ((sid, cwd) => sessionEdits(sid, cwd));
  }

  private store() {
    const s = this.host.checkpoints;
    if (!s) throw new HostError(503, "this server takes no checkpoints (the agent host was started without them)", { refusal: "off" });
    return s;
  }

  /**
   * Why nothing may put this agent's folder back now (`why`, or null), and what works in a folder
   * above it (`warnings`: allowed, but named in the preview). Also asked before a Notes agent's
   * worktree is removed (#354), which discards the folder as surely as an Undo puts it back.
   */
  busy(a: AgentView): { why: string | null; warnings: string[] } {
    const warnings: string[] = [];
    // Checkpoints are of its own folder only (#305): what it changed in an extra folder stays.
    if (a.extraDirs?.length) warnings.push(`Undo puts back only ${a.cwd}: its extra folders (${a.extraDirs.join(", ")}) are not in its checkpoints, so what it changed there stays`);
    const no = (why: string) => ({ why, warnings });
    if (a.runsElsewhere) return no(`it runs on another AnviDeck server (pid ${a.runsElsewhere.pid}); stop it there first`);
    if (a.running || LIVE_STATUSES.has(a.status)) return no(`it is ${a.status}; stop it first`);
    const here = realOr(a.cwd);
    let others: AgentView[];
    try {
      others = this.host.list();
    } catch (e) {
      return no(`whether another agent works in its folder could not be checked (${(e as Error).message})`);
    }
    // An AnviDeck agent's Claude Code is a live session too, listed under its session (seen in #327):
    // it is named as the agent, and the folders checked here as its own are not checked again (#334).
    const agentOf = new Map(others.filter((o) => o.id !== a.id && o.sessionId).map((o) => [o.sessionId!, o]));
    const checked = new Set<string>();
    for (const o of others) {
      if (o.id === a.id || !(o.running || o.runsElsewhere || LIVE_STATUSES.has(o.status))) continue;
      if (o.sessionId) checked.add(o.sessionId);
      // Each folder it works in counts: its own and its extra folders (#305).
      for (const d of agentFolders(o)) {
        const there = realOr(d);
        const which = d === o.cwd ? `in ${d}` : `with ${d} as an extra folder`;
        if (within(there, here)) return no(`agent ${o.id} is ${o.status} ${which}`);
        if (above(there, here)) warnings.push(`agent ${o.id} is ${o.status} ${which}, which holds this folder: make sure it is not editing here`);
      }
    }
    let read: ReturnType<SessionsRead>;
    try {
      read = this.sessions();
    } catch (e) {
      return no(`the live Claude Code sessions could not be read (${(e as Error).message}), so whether one works in this folder is not known`);
    }
    if (read.report.status === "unreadable" || read.report.status === "partial")
      return no(`the live Claude Code sessions could not all be read (${read.report.errors.join("; ")}), so whether one works in this folder is not known`);
    for (const t of read.sessions) {
      if (a.sessionId && t.sessionId === a.sessionId) continue;
      const agent = t.sessionId ? agentOf.get(t.sessionId) : undefined;
      const who = agent ? `agent ${agent.id}'s Claude Code session (pid ${t.pid})` : `a terminal Claude Code session (${t.sessionId.slice(0, 8) || "no session id"}, pid ${t.pid})`;
      // Its folders were checked above, as the agent's: only what it edited elsewhere is left to read.
      const folderChecked = !!agent && checked.has(t.sessionId);
      // A folder not known is not "elsewhere" (#286).
      if (!t.cwd) return no(`${who} names no working folder, so whether it works in this folder is not known`);
      const there = realOr(t.cwd);
      if (!folderChecked && within(there, here)) return no(`${who} works in ${t.cwd}`);
      // Working elsewhere is not proof it does not edit here (#288): what it edited is in its
      // transcripts. Any edit of a file in this folder counts for as long as the session lives.
      const e = this.edits(t.sessionId, t.cwd);
      if (e.unreadable) return no(`${who} works in ${t.cwd}, and what it edited could not be read (${e.unreadable}), so whether it edits this folder is not known`);
      const hit = e.edits.findLast((x) => within(realFile(x.abs), here));
      if (hit) return no(`${who} works in ${t.cwd} but edited ${hit.abs} in this folder (${hit.tool}${hit.at ? ` at ${hit.at}` : ""}); it may edit here again while it runs`);
      if (!folderChecked && above(there, here)) warnings.push(`${who} works in ${t.cwd}, which holds this folder: make sure it is not editing here`);
    }
    return { why: null, warnings };
  }

  list(id: string): CheckpointsAnswer {
    const a = this.host.get(id);
    const store = this.store();
    const { records, unreadable } = store.read(id);
    const kept = store.kept(id);
    const undoable = store.undoable(id).map((c) => c.n);
    const folderGone = !existsDir(a.cwd);
    const b = folderGone ? { why: `its folder ${a.cwd} no longer exists`, warnings: [] } : this.busy(a);
    const why = b.why;
    return {
      agentId: id,
      cwd: a.cwd,
      records,
      unreadable,
      undoable,
      undo: why ? { ok: false, why } : { ok: true, warnings: b.warnings },
      folderGone,
      kept,
      prefix: folderGone ? null : gitPrefix(a.cwd),
      diskBytes: kept ? store.diskUse(id) : 0,
      images: (({ count, bytes }) => ({ count, bytes }))(this.host.images.usage(id)),
    };
  }

  private num(n: string): number {
    const v = Number(n);
    if (!Number.isInteger(v) || v <= 0) throw new HostError(400, `not a checkpoint number: ${n}`);
    return v;
  }

  private refused(e: unknown): never {
    if (e instanceof CheckpointError && e.refusal === "too-large")
      // Undo snapshots the folder as it is first (to keep what it would discard): over the limit it cannot (#276).
      throw new HostError(409, `Undo is not offered: the folder as it is now cannot be snapshotted, and Undo keeps such a snapshot of what it would discard. The snapshot was ${e.message}`, { refusal: e.refusal });
    if (e instanceof CheckpointError) throw new HostError(e.status, e.message, { refusal: e.refusal });
    throw e;
  }

  /** What Undo to checkpoint `n` would discard, read just now. Writes nothing to the folder or the record. */
  async plan(id: string, nIn: string): Promise<UndoPlan> {
    const n = this.num(nIn);
    const a = this.host.get(id);
    const store = this.store();
    const { why, warnings } = this.busy(a);
    if (why) throw new HostError(409, `Undo is not offered now: ${why}`, { refusal: "busy" });
    try {
      const to = await store.target(id, a.cwd, n);
      const now = await store.serial(id, () => store.snapshot(id, a.cwd));
      const { changes, count } = await store.changes(id, a.cwd, to.tree, now.tree);
      return { agentId: id, cwd: a.cwd, to: n, toAt: to.at, toWhen: to.when, current: now.tree, discarded: changes, discardedCount: count, head: { then: to.head, now: now.head }, warnings };
    } catch (e) {
      if (e instanceof CheckpointError) this.refused(e);
      throw new HostError(502, (e as Error).message, { refusal: "snapshot-failed" });
    }
  }

  /**
   * Undo: put the folder back to checkpoint `n`. `{ current }` is the tree the preview showed.
   * `then` runs under the same hold once the folder is back (Rewind to here marks the agent there, #310).
   */
  async undo(id: string, nIn: string, body: Record<string, unknown>, then?: (r: UndoAnswer) => void): Promise<UndoAnswer> {
    const n = this.num(nIn);
    if (typeof body.current !== "string" || !SHA.test(body.current)) throw new HostError(400, "current must be the folder's snapshot the preview showed (40 hex)");
    const a = this.host.get(id);
    const store = this.store();
    const { why } = this.busy(a);
    if (why) throw new HostError(409, `Undo refused: ${why}`, { refusal: "busy" });
    this.host.hold(id, a.cwd, `Undo to checkpoint ${n} is putting its folder back`);
    try {
      // Checked again under the hold: a resume between the check and the hold is refused from here on.
      const again = this.busy(this.host.get(id)).why;
      if (again) throw new HostError(409, `Undo refused: ${again}`, { refusal: "busy" });
      const r = await store.undo(id, a.cwd, n, body.current, a.runs);
      const out = { agentId: id, before: r.before.n, after: r.after.n, to: n, changeCount: r.after.changeCount };
      if (then) {
        try {
          then(out);
        } catch (e) {
          // The files are back already: say so, and how to undo it, with why the rest failed.
          const why = e instanceof HostError ? e.message : (e as Error).message;
          throw new HostError(e instanceof HostError ? e.status : 503, `the folder was put back to checkpoint #${n} (checkpoint #${out.before} keeps what it was just before), but the conversation was not rewound: ${why}`, { undo: out });
        }
      }
      return out;
    } catch (e) {
      if (e instanceof CheckpointError) this.refused(e);
      throw e;
    } finally {
      this.host.release(id);
    }
  }

  /**
   * Rewind to here (#310): the agent's next resume goes on from the end of turn `n`, in a new
   * session forked from the one that turn was in, which is kept as it was. With `{ files: true,
   * current }` the folder is put back to the same checkpoint in the same step, through Undo and all
   * its refusals; with `{ files: false }` the files stay as they are. Never while the agent runs.
   */
  async rewind(id: string, nIn: string, body: Record<string, unknown>): Promise<RewindAnswer> {
    const n = this.num(nIn);
    if (typeof body.files !== "boolean") throw new HostError(400, "files must be true (put the files back too) or false (the conversation only)");
    const a = this.host.get(id);
    if (a.runsElsewhere) throw new HostError(409, `Rewind refused: it runs on another AnviDeck server (pid ${a.runsElsewhere.pid}); stop it there first`, { refusal: "busy" });
    if (a.running || LIVE_STATUSES.has(a.status)) throw new HostError(409, `Rewind refused: it is ${a.status}; stop it first, a session in use cannot be rewound`, { refusal: "busy" });
    const { records } = this.store().read(id);
    const cp = records.find((r): r is CheckpointEntry => r.kind === "checkpoint" && r.n === n);
    if (!cp) throw new HostError(404, `checkpoint #${n} is not in this agent's record`);
    if (!cp.conversation)
      throw new HostError(409, `checkpoint #${n} marks no point in the conversation: only the end of a turn does, and turns recorded before Rewind was added do not`, { refusal: "no-conversation" });
    const rewind: PendingRewind = { n, sessionId: cp.conversation.sessionId, at: cp.conversation.at, files: body.files, setAt: new Date().toISOString() };
    if (!body.files) {
      this.host.hold(id, a.cwd, `Rewind to checkpoint ${n} is being marked`);
      try {
        this.host.setRewind(id, rewind);
      } finally {
        this.host.release(id);
      }
      return { agentId: id, rewind, undo: null };
    }
    const undo = await this.undo(id, nIn, body, () => this.host.setRewind(id, rewind));
    return { agentId: id, rewind, undo };
  }

  /** Drop a rewind that waits for the next resume (#310): that resume goes on from where the session ended. */
  cancelRewind(id: string): { agentId: string; cancelled: true } {
    const a = this.host.get(id);
    this.host.hold(id, a.cwd, "its rewind is being cancelled");
    try {
      this.host.setRewind(id, null);
    } finally {
      this.host.release(id);
    }
    return { agentId: id, cancelled: true };
  }

  /**
   * Remove this agent's snapshots and the images sent to it (#325) by hand. Refused while anything
   * works in its folder; the record is kept and says what went.
   */
  async clear(id: string): Promise<{ agentId: string; cleared: true; images: number }> {
    const a = this.host.get(id);
    const store = this.store();
    if (a.running || a.runsElsewhere || LIVE_STATUSES.has(a.status)) throw new HostError(409, `not cleared: the agent is ${a.status}; its next checkpoint would need them`, { refusal: "busy" });
    if (!store.kept(id) && !this.host.images.usage(id).count) throw new HostError(409, "this agent has no snapshots or images on this machine", { refusal: "none" });
    this.host.hold(id, a.cwd, "its checkpoints and images are being cleared");
    let images = 0;
    try {
      images = this.host.images.clear(id, "cleared by you").count;
      await store.clear(id, "cleared by you", images);
    } finally {
      this.host.release(id);
    }
    return { agentId: id, cleared: true, images };
  }
}

/** The folder's place in its git checkout ("" at the top), or null when git cannot say (#275). */
function gitPrefix(cwd: string): string | null {
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--show-prefix"], { encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

function existsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
