/**
 * Another process on a running agent's Claude Code session (#327).
 *
 * AnviDeck refuses to resume or carry on a session while a terminal runs it (#311). The other way
 * round it cannot refuse: `claude --resume <its session>` in a terminal starts a second process on
 * the session while the agent runs, and the two can write over each other's turns. The host looks
 * in Claude Code's live sessions (`~/.claude/sessions`) for such a process and the card says so.
 */

/** What the last look found, and when: the other processes (never empty), or why it could not look. */
export type SessionShared =
  | { at: string; others: { pid: number; status: string; since: string }[] }
  | { at: string; unread: string };

/** The card's warning for it. */
export function sessionSharedText(s: SessionShared): string {
  if ("unread" in s) return `Whether another process also runs its session is not known: ${s.unread}.`;
  const who = s.others.map((o) => `pid ${o.pid}, ${o.status}`).join("; ");
  const one = s.others.length === 1;
  return `${one ? "Another process" : `${s.others.length} other processes`} also run${one ? "s" : ""} its Claude Code session (${who}), such as \`claude --resume\` in a terminal. The two can write over each other's turns, and AnviDeck cannot stop ${one ? "it" : "them"}: end ${one ? "it" : "them"} there.`;
}
