/**
 * Checkpoints per agent turn (#248): what each turn changed in the agent's folder, and Undo.
 * Shared by the server (server/agents/checkpoints.ts, server/agents/host.ts) and the Agents screen.
 *
 * Two parts, kept apart on purpose (the owner's decision on #248):
 * - The record (this file's shapes) is `turns/<agent>.jsonl` in AnviDeck's own folder in the store,
 *   backed up with the action log: which files each turn changed, and every Undo.
 * - The snapshots are a git repository per agent in `checkpoints/`, which ignores itself
 *   (`checkpoints/.gitignore` is `*`), so they stay on this machine and are never committed.
 */

/** When a checkpoint is taken. Each one's changes are counted from the checkpoint before it. */
export type CheckpointWhen =
  /** Before a run starts (start or resume): changes since the last one were made outside the agent. */
  | "before-run"
  /** When Claude Code reports a turn's result. */
  | "after-turn"
  /** A run that ended without a result for its last turn (stopped, failed). */
  | "run-ended"
  /** Just before an Undo: anything changed since the last checkpoint, kept so the Undo can be undone. */
  | "before-undo"
  /** Just after an Undo: its changes are what the Undo did. */
  | "after-undo";

export interface FileChange {
  path: string;
  /** A added, M modified, D deleted, T type changed (e.g. file to symlink). */
  status: "A" | "M" | "D" | "T";
  /** Lines added and removed; null for a binary file. */
  added: number | null;
  removed: number | null;
}

/** Bytes in words: GB with one decimal, else whole MB, else KB (rounded up, so never "0"), #276. */
export const sizeText = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.ceil(b / 1e3)} KB`);

/** At most this many changed files are kept per checkpoint in the record; changeCount says how many there were. */
export const FILES_KEPT = 200;

export interface CheckpointEntry {
  kind: "checkpoint";
  /** 1, 2, 3… for this agent, never reused (not even after Clear). */
  n: number;
  at: string;
  when: CheckpointWhen;
  /** Which run of the agent (1 = its start, 2 = its first resume…). */
  run: number;
  /** The snapshot: a git tree in the agent's checkpoint repository. */
  tree: string;
  /** The folder's branch and commit at that moment; null when the folder is not in a git checkout. */
  head: {
    sha: string;
    branch: string | null;
    /**
     * The folder's place in its git checkout when the checkpoint was taken, as `prefix` below (#275).
     * Kept in the record so a turn's paths can still be put in a PR's terms once the folder is gone
     * (an issue worktree removed after its PR merged). Absent in records from before #275.
     */
    prefix?: string;
  } | null;
  /** Changes since the checkpoint before it (none before the first). At most FILES_KEPT. */
  changes: FileChange[];
  changeCount: number;
  /** For after-turn: a message started the next turn before this snapshot finished, so it may hold the start of that turn. */
  mayIncludeNext?: boolean;
  /** For run-ended: why the run ended. */
  reason?: string;
  /** For after-undo: the checkpoint the folder was put back to. */
  undoTo?: number;
  /**
   * For after-turn: where the conversation stood when the turn ended (#310), so Rewind to here can
   * resume the session from that point. `at` is the uuid of the turn's last message Claude Code
   * sent (an entry of the session's own transcript). Absent on turns recorded before #310 and when
   * Claude Code had sent no message yet.
   */
  conversation?: { sessionId: string; at: string };
}

export interface CheckpointFailedEntry {
  kind: "checkpoint-failed";
  at: string;
  when: CheckpointWhen;
  run: number;
  reason: string;
}

export interface ClearedEntry {
  kind: "cleared";
  at: string;
  reason: string;
  /** Snapshots were removed by this clear (absent on lines written before #325: they were). */
  snapshots?: boolean;
  /** How many images sent to the agent were removed with it (#325); absent when none were. */
  images?: number;
}

export type TurnRecordLine = CheckpointEntry | CheckpointFailedEntry | ClearedEntry;

/** GET /api/agents/:id/checkpoints */
export interface CheckpointsAnswer {
  agentId: string;
  cwd: string;
  records: TurnRecordLine[];
  /** Lines of the record that could not be read (not JSON): counted, never dropped silently. */
  unreadable: number;
  /** The checkpoints that can still be undone to: their snapshots are on this machine. */
  undoable: number[];
  /** Whether Undo can be pressed now, and if not why. */
  undo: { ok: true; warnings: string[] } | { ok: false; why: string };
  /** The agent's folder no longer exists: its snapshots can be cleared. */
  folderGone: boolean;
  /** Snapshots are kept for this agent on this machine. */
  kept: boolean;
  /** The disk its snapshots use on this machine, in bytes (0 when none is kept), #276. */
  diskBytes: number;
  /** The images sent to it that AnviDeck keeps on this machine, and their disk (#325). */
  images: { count: number; bytes: number };
  /**
   * The agent's folder inside its git checkout, as `git rev-parse --show-prefix` says ("" at the
   * checkout's top, else "sub/dir/"). Each change's path is relative to the agent's folder; this
   * puts it in the repository's terms, as a PR names its files (#275). Null when the folder is
   * gone, is not in a git checkout, or git could not say: then the paths cannot be joined to a PR's.
   */
  prefix: string | null;
}

/** GET /api/agents/:id/checkpoints/:n/undo: what pressing Undo would do, read just now. */
export interface UndoPlan {
  agentId: string;
  cwd: string;
  to: number;
  toAt: string;
  toWhen: CheckpointWhen;
  /** The folder as it is now (a tree); the press sends it back, and is refused if the folder has changed since. */
  current: string;
  /** What Undo would discard: the changes from the checkpoint to now. At most FILES_KEPT. */
  discarded: FileChange[];
  discardedCount: number;
  /** The branch then and now: Undo puts files back, never the branch or its commits. */
  head: { then: CheckpointEntry["head"]; now: CheckpointEntry["head"] };
  /** Sessions or agents working in a folder above this one: allowed, but they could edit here. */
  warnings: string[];
}

export interface UndoAnswer {
  agentId: string;
  /** The checkpoint taken just before, so this Undo can itself be undone. */
  before: number;
  /** The checkpoint recording what the Undo did. */
  after: number;
  to: number;
  changeCount: number;
}

/**
 * A rewind waiting for the agent's next resume (#310): that resume goes on from the end of turn
 * `n`, in a new session forked from `sessionId` at message `at`; the session it had is kept as it was.
 */
export interface PendingRewind {
  n: number;
  sessionId: string;
  at: string;
  /** The files were put back to the same checkpoint in the same step. */
  files: boolean;
  setAt: string;
}

/** POST /api/agents/:id/checkpoints/:n/rewind */
export interface RewindAnswer {
  agentId: string;
  rewind: PendingRewind;
  /** What putting the files back did, when that was asked for. */
  undo: UndoAnswer | null;
}

const imagesWord = (n: number) => `${n} image${n === 1 ? "" : "s"}`;

/** What a clear line in the record says (#325): what went, and why. */
export function clearedText(r: ClearedEntry): string {
  const snaps = r.snapshots !== false;
  const what = snaps && r.images ? `snapshots and ${imagesWord(r.images)} sent to it cleared` : snaps ? "snapshots cleared" : `${imagesWord(r.images ?? 0)} sent to it cleared`;
  return `${what}: ${r.reason}.${snaps ? " Earlier checkpoints cannot be undone to; what they changed is still listed." : ""}`;
}

/** Clear's label and what it removes, or null when there is nothing to clear (#325). */
export function clearOffer(d: Pick<CheckpointsAnswer, "kept" | "folderGone" | "images">): { label: string; armed: string; title: string } | null {
  const n = d.images.count;
  if (!d.kept && !n) return null;
  const what = d.kept && n ? `its snapshots and ${imagesWord(n)}` : d.kept ? "its snapshots" : `its ${imagesWord(n)}`;
  return {
    label: `Clear ${what}${d.folderGone ? " (folder gone)" : ""}`,
    armed: d.kept ? "Press again: no turn can be undone after this" : "Press again: the log will show these images as removed",
    title: `Removes ${what} from AnviDeck's folder; the list of what each turn changed is kept${n ? `, and the log shows the images as removed. ${CC_KEEPS}` : ""}`,
  };
}

/** Claude Code keeps every message it was sent, images included, in the session's own transcript. */
const CC_KEEPS = "Claude Code's own transcript of the session, under ~/.claude/projects, keeps its copy of each image, and Clear does not touch it.";

/** Where the card says snapshots and images are kept, and the disk they use. */
export function keptText(d: Pick<CheckpointsAnswer, "kept" | "diskBytes" | "images">): string {
  const snaps = `Snapshots stay on this machine (AnviDeck's checkpoints folder, never backed up)${d.kept ? `, and use ${sizeText(d.diskBytes)} of disk` : ""}`;
  const n = d.images.count;
  const imgs = n ? ` ${n === 1 ? "The image" : `The ${n} images`} sent to it ${n === 1 ? "is" : "are"} kept in AnviDeck's images folder (never backed up) and use${n === 1 ? "s" : ""} ${sizeText(d.images.bytes)}. ${CC_KEEPS}` : "";
  return `${snaps}; the list above is backed up with the action log.${imgs}`;
}
