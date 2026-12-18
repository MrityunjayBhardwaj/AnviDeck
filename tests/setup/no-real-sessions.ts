import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Tests never read Claude Code's real live sessions (#340).
 *
 * The agent host checks `~/.claude/sessions` before it resumes a session (#311, #335), and Undo,
 * Code edit and the turn recorder ask it who else works in a folder. Read for real, the suite
 * depended on what Claude Code was doing on this machine: one session file that did not parse
 * failed 33 tests. Every test process starts with an empty folder of its own instead; a test that
 * wants live sessions writes them there or passes its own list.
 */
process.env.ANVIDECK_CLAUDE_SESSIONS_DIR = mkdtempSync(join(tmpdir(), "anvideck-test-sessions-"));
