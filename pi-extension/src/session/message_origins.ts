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
 * in the Piper home dir, keyed by the SESSION ID.
 *
 * Not by the session file, although that was the first idea: the SDK tells
 * extensions about a row BEFORE it writes the file, so for the first row of
 * a new session no file exists yet. Keyed by file, that first link stayed
 * in memory and was dropped by the first read of the file (0.10.8). The
 * session id is known from `session_start` on, it is what the file is named
 * after (`<ts>_<sessionId>.jsonl`), and it does not change when a transcript
 * is resumed. The session start time does change: a restart re-stamps it.
 *
 * Lines written by 0.10.8 carry the file path instead. They still count
 * when that path's name ends in the session id.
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
  /** Row timestamp to app id, for the session in [loadedFor]. */
  byTs: Map<number, string>;
  /** Links kept only in this process, for rows persisted while no session
   *  id was known. Laid over [byTs] after every read, so a read never
   *  drops them. Bounded: this is the rare case. */
  ram: Map<number, string>;
  /** The session id [byTs] holds. Null before the first lookup. */
  loadedFor: string | null;
};

/** Waiting entries past this are dropped, oldest first. A follow-up can
 *  wait behind a long turn; a hundred cannot. */
export const ORIGIN_PENDING_MAX = 64;

/** In-memory-only links past this are dropped, oldest first. */
export const ORIGIN_RAM_MAX = 256;

export function createOriginState(): OriginState {
  return { pending: [], byTs: new Map(), ram: new Map(), loadedFor: null };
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

/** One line of the durable file. `session` is the key this writes; `file`
 *  is what 0.10.8 wrote. */
type OriginLine = { session?: string; file?: string; ts: number; id: string };

export function originsFilePath(homeDir: string): string {
  return join(homeDir, "message-origins.jsonl");
}

/** Whether a line belongs to session [session]: by its key, or, for a line
 *  from 0.10.8, by a file name that ends in that session id. */
function _belongs(line: Partial<OriginLine>, session: string): boolean {
  if (line.session !== undefined) return line.session === session;
  if (typeof line.file !== "string") return false;
  const name = line.file.slice(Math.max(line.file.lastIndexOf("/"), line.file.lastIndexOf("\\")) + 1);
  return name.endsWith(`_${session}.jsonl`);
}

/** Makes [state.byTs] hold what the file knows about session [session],
 *  with the in-memory-only links on top. Once per session, once the file
 *  could be read. A file that does not exist yet counts as empty. A file
 *  that could not be read for any other reason is left for the next
 *  lookup: a transient fault must not cost this process the ids of the
 *  whole session. Either way history is still served: the ids are a
 *  convenience, never a precondition. */
function _ensureLoaded(state: OriginState, session: string, filePath: string): void {
  if (state.loadedFor === session) return;
  const fromFile = new Map<number, string>();
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      state.byTs = new Map(state.ram);
      state.loadedFor = session;
    }
    return;
  }
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Partial<OriginLine>;
      if (
        _belongs(parsed, session) &&
        typeof parsed.ts === "number" &&
        typeof parsed.id === "string"
      ) {
        fromFile.set(parsed.ts, parsed.id);
      }
    } catch {
      // A torn last line. The file is only ever appended to; skip it.
    }
  }
  for (const [ts, id] of state.ram) fromFile.set(ts, id);
  state.byTs = fromFile;
  state.loadedFor = session;
}

/** Records that the user row persisted at [ts] came from app message [id].
 *
 *  With a session id the link is written to the file at once, whether or
 *  not a session file exists yet: the SDK writes that file after it tells
 *  extensions about the row. Without one the link is held in memory only,
 *  for this process. A failed append is logged and costs this one id after
 *  the next restart. */
export function rememberOrigin(
  state: OriginState,
  session: string | null,
  ts: number,
  id: string,
  homeDir: string,
): void {
  if (!(ts > 0) || !id) return;
  if (!session) {
    state.ram.set(ts, id);
    if (state.ram.size > ORIGIN_RAM_MAX) {
      state.ram.delete(state.ram.keys().next().value as number);
    }
    state.byTs.set(ts, id);
    return;
  }
  const filePath = originsFilePath(homeDir);
  _ensureLoaded(state, session, filePath);
  state.byTs.set(ts, id);
  const line: OriginLine = { session, ts, id };
  try {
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
  session: string | null,
  ts: number,
  homeDir: string,
): string | undefined {
  if (session) {
    _ensureLoaded(state, session, originsFilePath(homeDir));
  }
  return state.byTs.get(ts);
}
