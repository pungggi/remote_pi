/**
 * Plan/178 — the app id behind each persisted user row.
 *
 * The Pi echoes a message when it accepts it, and the echo carries the
 * app's id. The row the SDK persists a moment later carries only its own
 * timestamp, and history names it by that time (`sync_<ts>`). Nothing
 * linked the two, so a phone that missed the echo could never learn from
 * history whether its message had arrived.
 *
 * This links them, in three steps:
 *
 *   1. `trackOrigin` — every accepted app message is noted with its text.
 *   2. `takeOrigin` — when the SDK persists a user row with that text, the
 *      link is made.
 *   3. `rememberOrigin` — the link is written down.
 *
 * The link has to outlive a process restart, because history is rebuilt
 * from the session file after one. It lives in a single append-only file
 * in the Piper home dir, keyed by the session file. The file path is what
 * stays the same when a transcript is resumed. The session start time is
 * not: a restart re-stamps it for the same transcript.
 *
 * The SDK's session file is read by the extension and never written to.
 * This file is the extension's own, and holds no message text.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** An accepted app message whose row the SDK has not persisted yet. */
export type PendingOrigin = { id: string; text: string };

export type OriginState = {
  /** Accepted and waiting for their row. Oldest first. */
  pending: PendingOrigin[];
  /** Row timestamp to app id, for the session file in [loadedFor]. */
  byTs: Map<number, string>;
  /** The session file [byTs] holds. Null before the first lookup. */
  loadedFor: string | null;
};

/** Waiting entries past this are dropped, oldest first. A follow-up can
 *  wait behind a long turn; a hundred cannot. */
export const ORIGIN_PENDING_MAX = 64;

export function createOriginState(): OriginState {
  return { pending: [], byTs: new Map(), loadedFor: null };
}

function _key(text: string): string {
  return text.trim();
}

/** Notes an accepted app message. Empty text is not tracked: it could not
 *  be told apart from any other empty row. */
export function trackOrigin(state: OriginState, id: string, text: string): void {
  const key = _key(text);
  if (!key) return;
  state.pending.push({ id, text: key });
  if (state.pending.length > ORIGIN_PENDING_MAX) {
    state.pending.splice(0, state.pending.length - ORIGIN_PENDING_MAX);
  }
}

/** The app id for the persisted user row [text], oldest match first.
 *  Null when no accepted message has that text.
 *
 *  Text only, never a fallback to the oldest waiting entry: a row typed in
 *  the Pi's terminal must not take the id of a follow-up still waiting for
 *  its turn. (Steers use a fallback like that, which is fine for a
 *  broadcast; here a wrong id would confirm a message that never ran.) */
export function takeOrigin(state: OriginState, text: string): string | null {
  const key = _key(text);
  if (!key) return null;
  const index = state.pending.findIndex((item) => item.text === key);
  if (index < 0) return null;
  const [item] = state.pending.splice(index, 1);
  return item?.id ?? null;
}

/** One line of the durable file. */
type OriginLine = { file: string; ts: number; id: string };

export function originsFilePath(homeDir: string): string {
  return join(homeDir, "message-origins.jsonl");
}

/** Makes [state.byTs] hold what the file knows about [sessionFile]. Once
 *  per file once it could be read. A file that does not exist yet counts
 *  as empty. A file that could not be read for any other reason is left
 *  for the next lookup: a transient fault must not cost this process the
 *  ids of the whole session. Either way history is still served: the ids
 *  are a convenience, never a precondition. */
function _ensureLoaded(state: OriginState, sessionFile: string, filePath: string): void {
  if (state.loadedFor === sessionFile) return;
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      state.byTs = new Map();
      state.loadedFor = sessionFile;
    }
    return;
  }
  state.byTs = new Map();
  state.loadedFor = sessionFile;
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Partial<OriginLine>;
      if (
        parsed.file === sessionFile &&
        typeof parsed.ts === "number" &&
        typeof parsed.id === "string"
      ) {
        state.byTs.set(parsed.ts, parsed.id);
      }
    } catch {
      // A torn last line. The file is only ever appended to; skip it.
    }
  }
}

/** Records that the user row persisted at [ts] came from app message [id].
 *  Held in memory either way, and appended to the file when the session
 *  file is known. A failed append is logged and costs only this one id
 *  after the next restart. */
export function rememberOrigin(
  state: OriginState,
  sessionFile: string | null,
  ts: number,
  id: string,
  homeDir: string,
): void {
  if (!(ts > 0) || !id) return;
  if (sessionFile) {
    _ensureLoaded(state, sessionFile, originsFilePath(homeDir));
  }
  state.byTs.set(ts, id);
  if (!sessionFile) return;
  const line: OriginLine = { file: sessionFile, ts, id };
  try {
    const filePath = originsFilePath(homeDir);
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, `${JSON.stringify(line)}\n`);
  } catch (error) {
    console.error(
      `[remote-pi] could not record message origin: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The app id the user row persisted at [ts] came from, if any. */
export function lookupOrigin(
  state: OriginState,
  sessionFile: string | null,
  ts: number,
  homeDir: string,
): string | undefined {
  if (sessionFile) {
    _ensureLoaded(state, sessionFile, originsFilePath(homeDir));
  }
  return state.byTs.get(ts);
}
