/**
 * Carrying on a terminal session as an AnviDeck agent (#311), as `claude --resume` and
 * `--fork-session` do in the terminal.
 *
 *  - **Resume here** continues the session itself: the agent's turns are added to the terminal
 *    session's own transcript, under its session id. Two processes must never run one session, so
 *    it is refused while that session runs in a terminal (read from Claude Code's live sessions,
 *    `~/.claude/sessions/<pid>.json`), and when those cannot be read.
 *  - **Fork here** starts a new session from the transcript as it is now and leaves the terminal
 *    session as it was, so it is allowed while that session runs.
 *
 * Either way the agent runs in the session's own folder, in the mode you pick (capped as usual);
 * the terminal session's mode is not carried over. Its record names the session it came from.
 */

export type AdoptHow = "resume" | "fork";

/** Where an agent came from, on its record. */
export interface AdoptedFrom {
  sessionId: string;
  how: AdoptHow;
  /** The terminal session's transcript when the agent was started from it. */
  transcript: string;
  at: string;
}

/** What Resume here and Fork here would do with a session, or why each is refused. Reads only. */
export interface AdoptPlan {
  sessionId: string;
  transcript: string;
  /** The session's folder, from its transcript. */
  cwd: string;
  /** When its transcript last changed. */
  modifiedAt: string;
  /** A terminal process running it now; null when none does; "unknown" (with why) when that could not be read. */
  live: { pid: number; status: string } | null | { unknown: string };
  /** It is an AnviDeck agent's own session: resume that agent instead. */
  agent?: string;
  resume: { ok: true } | { ok: false; why: string };
  fork: { ok: true } | { ok: false; why: string };
}

/** The card's line for an agent carried on from a terminal session. */
export function adoptedText(f: AdoptedFrom): string {
  return f.how === "resume"
    ? `carried on from terminal session ${f.sessionId.slice(0, 8)} (resumed: its turns go on in that session)`
    : `forked from terminal session ${f.sessionId.slice(0, 8)} (that session is left as it was)`;
}

/** A Claude Code session id as it names its transcripts (a UUID). */
export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
