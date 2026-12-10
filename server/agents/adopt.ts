import { closeSync, openSync, readSync, statSync } from "node:fs";
import { findTranscript } from "../readers/replay";
import { readLiveSessionsReport } from "../readers/sessions";
import type { LiveSession, ReadReport } from "../../shared/types";
import { SESSION_ID_RE, type AdoptPlan } from "../../shared/agent-adopt";

/**
 * What Resume here and Fork here would do with a terminal session (#311), or why each is refused.
 * Reads only: the session's transcript (for its folder) and Claude Code's live sessions. The agent
 * host acts on the answer (AgentHost.adopt), and asks again at the moment it acts.
 */

export interface AdoptDeps {
  /** The session's transcript and the folder it ran in, or null when none is found. */
  findSession?: (sessionId: string) => { transcript: string; cwd: string | null; modifiedAt: string } | null;
  /** Claude Code's live sessions (default: `~/.claude/sessions`). */
  liveSessions?: () => { sessions: LiveSession[]; report: ReadReport };
  /** Does this folder exist? */
  isDir?: (p: string) => boolean;
}

const HEAD_BYTES = 512 * 1024;

/** The first `cwd` a transcript records, read from its head. */
export function transcriptCwd(path: string): string | null {
  let text = "";
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(Math.min(HEAD_BYTES, statSync(path).size));
    readSync(fd, buf, 0, buf.length, 0);
    text = buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
  for (const line of text.split("\n")) {
    if (!line.includes('"cwd"')) continue;
    try {
      const o = JSON.parse(line) as { cwd?: unknown };
      if (typeof o.cwd === "string" && o.cwd.startsWith("/")) return o.cwd;
    } catch {
      /* a line cut at the head's end */
    }
  }
  return null;
}

export function findSessionDefault(sessionId: string): { transcript: string; cwd: string | null; modifiedAt: string } | null {
  const transcript = findTranscript(sessionId);
  if (!transcript) return null;
  return { transcript, cwd: transcriptCwd(transcript), modifiedAt: statSync(transcript).mtime.toISOString() };
}

function isDirDefault(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Is `sessionId` running in a terminal now? Unknown (with why) when the live sessions could not all
 * be read. `skip` leaves out processes known not to be a terminal's (#335: an agent's own Claude
 * Code, still exiting, which registers there under the same session).
 */
export function liveSession(sessionId: string, read: () => { sessions: LiveSession[]; report: ReadReport } = readLiveSessionsReport, skip: (pid: number) => boolean = () => false): AdoptPlan["live"] {
  let r: { sessions: LiveSession[]; report: ReadReport };
  try {
    r = read();
  } catch (e) {
    return { unknown: `Claude Code's live sessions could not be read (${(e as Error).message})` };
  }
  if (r.report.status === "unreadable" || r.report.status === "partial") {
    return { unknown: `Claude Code's live sessions could not all be read (${r.report.errors.join("; ")})` };
  }
  const s = r.sessions.find((x) => x.sessionId === sessionId && !skip(x.pid));
  return s ? { pid: s.pid, status: s.status } : null;
}

export class AdoptRefusal extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
  }
}

/**
 * The plan for `sessionId`. `agentOf` names the AnviDeck agent whose session it is, if any. Throws
 * AdoptRefusal only when there is no session to plan for (a bad id, or no transcript).
 */
export function planAdopt(sessionId: unknown, agentOf: (sid: string) => string | undefined, deps: AdoptDeps = {}): AdoptPlan {
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!SESSION_ID_RE.test(sid)) throw new AdoptRefusal(400, "session must be a Claude Code session id (a UUID)");
  const found = (deps.findSession ?? findSessionDefault)(sid);
  if (!found) throw new AdoptRefusal(404, `no transcript of session ${sid} was found under ~/.claude/projects (Claude Code may have cleaned it up)`);
  const live = liveSession(sid, deps.liveSessions);
  const agent = agentOf(sid);
  const cwd = found.cwd ?? "";
  const no = (why: string) => ({ ok: false as const, why });
  // In order: what makes both impossible, then what stops only Resume.
  let both: string | null = null;
  if (agent) both = `it is AnviDeck agent ${agent}'s own session: resume or message that agent on its card`;
  else if (!cwd) both = "its transcript names no folder it ran in, so there is nowhere to run it";
  else if (!(deps.isDir ?? isDirDefault)(cwd)) both = `its folder ${cwd} is gone (a removed worktree?), and Claude Code finds a session by the folder it ran in`;
  let resume: AdoptPlan["resume"] = { ok: true };
  if (both) resume = no(both);
  else if (live && "unknown" in live) resume = no(`${live.unknown}, so whether a terminal still runs it is not known; Fork here leaves it alone`);
  else if (live) resume = no(`it is still running in a terminal (pid ${live.pid}, ${live.status}): two processes must never run one session. End it there first, or Fork here`);
  return { sessionId: sid, transcript: found.transcript, cwd, modifiedAt: found.modifiedAt, live, ...(agent ? { agent } : {}), resume, fork: both ? no(both) : { ok: true } };
}
