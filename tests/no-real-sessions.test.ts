import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readLiveSessionsReport, sessionsDir } from "../server/readers/sessions";
import { liveSession } from "../server/agents/adopt";

/** Run `fn` with the live-sessions folder pointed at `dir`, then put the preload's folder back. */
function withSessionsDir<T>(dir: string, fn: () => T): T {
  const was = process.env.ANVIDECK_CLAUDE_SESSIONS_DIR;
  process.env.ANVIDECK_CLAUDE_SESSIONS_DIR = dir;
  try {
    return fn();
  } finally {
    process.env.ANVIDECK_CLAUDE_SESSIONS_DIR = was;
  }
}

describe("tests never read Claude Code's real live sessions (#340)", () => {
  const made: string[] = [];
  afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

  test("the folder every test-built reader and agent host reads is the preload's scratch folder, not ~/.claude/sessions", () => {
    const dir = sessionsDir();
    expect(dir).not.toBe(join(homedir(), ".claude", "sessions"));
    expect(dir.startsWith(join(tmpdir(), "anvideck-test-sessions-"))).toBe(true);
    expect(readLiveSessionsReport().report.status).toBe("none");
  });

  test("with the variable unset the reader uses ~/.claude/sessions, so the preload is what keeps tests off it", () => {
    const was = process.env.ANVIDECK_CLAUDE_SESSIONS_DIR;
    delete process.env.ANVIDECK_CLAUDE_SESSIONS_DIR;
    try {
      expect(sessionsDir()).toBe(join(homedir(), ".claude", "sessions"));
    } finally {
      process.env.ANVIDECK_CLAUDE_SESSIONS_DIR = was;
    }
  });

  test("the reader and the host's resume check read the folder the variable names at the time of the call", () => {
    const dir = mkdtempSync(join(tmpdir(), "anvideck-sessions-case-"));
    made.push(dir);
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: "sess-here", cwd: "/x", status: "busy" }));
    const live = withSessionsDir(dir, () => ({ read: readLiveSessionsReport({ branches: false }), check: liveSession("sess-here") }));
    expect(live.read.sessions.map((s) => s.sessionId)).toEqual(["sess-here"]);
    expect(live.check).toEqual({ pid: process.pid, status: "busy" });

    // A file that does not parse there is reported, and the resume check refuses to guess (the 2026-12-10 failure, in a scratch folder).
    writeFileSync(join(dir, "99999.json"), '{"pid": 99999}trailing');
    const broken = withSessionsDir(dir, () => ({ read: readLiveSessionsReport({ branches: false }), check: liveSession("sess-here") }));
    expect(broken.read.report.status).toBe("partial");
    expect(broken.read.report.errors.join(" ")).toContain(join(dir, "99999.json"));
    expect(broken.check).toEqual({ unknown: expect.stringContaining("could not all be read") });
  });
});
