// Plan/178 — the app id behind each persisted user row.
//
// The link between an accepted app message and the row the SDK persists
// for it must survive a process restart, because history is rebuilt from
// the session file after one. These tests drive the module against a real
// temp directory: no mocks for the file.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  ORIGIN_PENDING_MAX,
  createOriginState,
  lookupOrigin,
  originsFilePath,
  rememberOrigin,
  takeOrigin,
  trackOrigin,
} from "./message_origins.js";

let home: string;

// The id the SDK gives a session; the file is named `<ts>_<id>.jsonl`.
const SESSION = "01a24810-416b-7782-bd52-0da37efba2d6";
const OTHER = "01a22ed9-47ab-74b9-b757-cd5bb2b3b96a";
const SESSION_FILE =
  "/home/.pi/agent/sessions/--home-source-rp178-check--/2026-12-05T21-15-54-605Z_" +
  SESSION +
  ".jsonl";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "rp-origins-"));
});

afterEach(() => {
  // The temp dir holds only the file these tests write. A failure to
  // remove it is the OS's to clean up, not a reason to fail a test.
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* left for the OS */
  }
});

describe("waiting for the row", () => {
  test("an accepted message is matched to its row by text, oldest first", () => {
    const state = createOriginState();
    trackOrigin(state, "msg-1", "  run the tests ");
    trackOrigin(state, "msg-2", "run the tests");

    expect(takeOrigin(state, "run the tests\n")).toBe("msg-1");
    expect(takeOrigin(state, "run the tests")).toBe("msg-2");
  });

  test("a row nobody accepted takes no id: there is no fallback to the oldest", () => {
    const state = createOriginState();
    trackOrigin(state, "msg-waiting", "run the tests");

    // Typed in the Pi's terminal while the app's follow-up still waits.
    expect(takeOrigin(state, "list the files")).toBeNull();
    // The waiting message keeps its place for its own row.
    expect(takeOrigin(state, "run the tests")).toBe("msg-waiting");
  });

  test("empty text is never tracked, and never matches", () => {
    const state = createOriginState();
    trackOrigin(state, "msg-empty", "   ");
    expect(state.pending).toHaveLength(0);
    expect(takeOrigin(state, "")).toBeNull();
  });

  test("the waiting list is bounded, oldest dropped first", () => {
    const state = createOriginState();
    for (let i = 0; i < ORIGIN_PENDING_MAX + 5; i++) {
      trackOrigin(state, `msg-${i}`, `text ${i}`);
    }
    expect(state.pending).toHaveLength(ORIGIN_PENDING_MAX);
    // 69 were tracked; the first 5 are gone, the 6th is the oldest left.
    expect(takeOrigin(state, "text 4")).toBeNull();
    expect(takeOrigin(state, "text 5")).toBe("msg-5");
  });
});

describe("beyond a restart", () => {
  test("a new process reads the link back from the file", () => {
    const first = createOriginState();
    rememberOrigin(first, SESSION, 1700000000000, "msg-1", home);

    // A restart: nothing in memory, the file is still there.
    const second = createOriginState();
    expect(second.byTs.size).toBe(0);
    expect(lookupOrigin(second, SESSION, 1700000000000, home)).toBe("msg-1");
    expect(lookupOrigin(second, SESSION, 1700000000001, home)).toBeUndefined();
  });

  test("the first row of a new session is written before any file names it", () => {
    // What the phone showed on 2026-12-05: the SDK tells extensions about a
    // row before it writes the session file, so for the first row of a
    // session there is no file yet. The link must not depend on one.
    const state = createOriginState();
    rememberOrigin(state, SESSION, 1796506340833, "cli_first", home);

    expect(readFileSync(originsFilePath(home), "utf8")).toContain('"id":"cli_first"');
    expect(
      lookupOrigin(createOriginState(), SESSION, 1796506340833, home),
    ).toBe("cli_first");
  });

  test("a line written by 0.10.8, keyed by file, still counts", () => {
    writeFileSync(
      originsFilePath(home),
      [
        JSON.stringify({ file: SESSION_FILE, ts: 1, id: "msg-old" }),
        JSON.stringify({
          file: `/home/.pi/agent/sessions/--x--/2026-12-02T10-00-00-000Z_${OTHER}.jsonl`,
          ts: 1,
          id: "msg-other",
        }),
      ].join("\n") + "\n",
    );

    const state = createOriginState();
    expect(lookupOrigin(state, SESSION, 1, home)).toBe("msg-old");
    expect(lookupOrigin(state, OTHER, 1, home)).toBe("msg-other");
  });

  test("a link made with no session id is not dropped by the first read", () => {
    const state = createOriginState();
    rememberOrigin(state, null, 5, "msg-ram", home);
    // A later row with a session id reads the file for the first time.
    rememberOrigin(state, SESSION, 6, "msg-6", home);

    expect(lookupOrigin(state, SESSION, 5, home), "still there after the read").toBe("msg-ram");
    expect(lookupOrigin(state, SESSION, 6, home)).toBe("msg-6");
    // It was never written, so another process does not have it.
    expect(lookupOrigin(createOriginState(), SESSION, 5, home)).toBeUndefined();
  });

  test("the file is read once per session, and only its own lines", () => {
    const writer = createOriginState();
    rememberOrigin(writer, SESSION, 1, "msg-1", home);
    rememberOrigin(writer, OTHER, 2, "msg-other", home);

    const fresh = createOriginState();
    expect(fresh.loadedFor).toBeNull();
    expect(lookupOrigin(fresh, SESSION, 1, home)).toBe("msg-1");
    expect(fresh.loadedFor).toBe(SESSION);

    // Written behind this process's back after it has read the file.
    writeFileSync(originsFilePath(home), readFileSync(originsFilePath(home), "utf8")
      + JSON.stringify({ session: SESSION, ts: 3, id: "msg-late" }) + "\n");

    // Already read for this session: not read again, so not seen.
    expect(lookupOrigin(fresh, SESSION, 3, home)).toBeUndefined();
    // A later process does see it.
    expect(lookupOrigin(createOriginState(), SESSION, 3, home)).toBe("msg-late");

    // Another session: its own lines, and only those.
    expect(lookupOrigin(fresh, OTHER, 2, home)).toBe("msg-other");
    expect(lookupOrigin(fresh, OTHER, 1, home)).toBeUndefined();
  });

  test("a missing file is empty, not an error, and is not retried", () => {
    const state = createOriginState();
    expect(lookupOrigin(state, SESSION, 1, home)).toBeUndefined();
    expect(state.loadedFor).toBe(SESSION);
  });

  test("a file that cannot be read is tried again, not written off", () => {
    const path = originsFilePath(home);
    // Something else sits where the file belongs: not missing, unreadable.
    mkdirSync(path);
    const state = createOriginState();
    expect(lookupOrigin(state, SESSION, 1, home)).toBeUndefined();
    expect(state.loadedFor, "a transient fault must not be final").toBeNull();

    rmSync(path, { recursive: true });
    writeFileSync(path, `${JSON.stringify({ session: SESSION, ts: 1, id: "msg-1" })}\n`);
    expect(lookupOrigin(state, SESSION, 1, home)).toBe("msg-1");
    expect(state.loadedFor).toBe(SESSION);
  });

  test("a torn last line is skipped; the lines before it still count", () => {
    const path = originsFilePath(home);
    writeFileSync(path, [
      JSON.stringify({ session: SESSION, ts: 1, id: "msg-1" }),
      '{"session":"' + SESSION + '","ts":2,"id":"msg-tor',
    ].join("\n") + "\n");

    const state = createOriginState();
    expect(lookupOrigin(state, SESSION, 1, home)).toBe("msg-1");
  });

  test("the file holds ids, times and a session id, never text", () => {
    const state = createOriginState();
    rememberOrigin(state, SESSION, 1, "msg-1", home);
    trackOrigin(state, "msg-2", "these words must not be written");

    const raw = readFileSync(originsFilePath(home), "utf8");
    expect(raw).toContain('"id":"msg-1"');
    expect(raw).not.toContain("these words");
  });
});

describe("with no session id", () => {
  test("the link is kept in memory only, and still found", () => {
    const state = createOriginState();
    rememberOrigin(state, null, 5, "msg-1", home);
    expect(lookupOrigin(state, null, 5, home)).toBe("msg-1");
    expect(state.loadedFor).toBeNull();
  });

  test("nothing is recorded for a row without a timestamp", () => {
    const state = createOriginState();
    rememberOrigin(state, SESSION, 0, "msg-1", home);
    rememberOrigin(state, SESSION, Number.NaN, "msg-2", home);
    expect(state.byTs.size).toBe(0);
  });
});
