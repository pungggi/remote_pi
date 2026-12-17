/**
 * The exact model a supervised Pi was STARTED with.
 *
 * A headless Pi does not know its model at connect: the SDK resolves it
 * lazily, at the first turn. So the extension used to announce the configured
 * default and correct it at turn start (0.10.10). For a session the app starts
 * with a model (plans 124 and 173) the exact `provider/id` is known before the
 * process exists: the supervisor validated it against the registry and passed
 * it as `--model`. It passes the same string in `REMOTE_PI_START_MODEL`, and
 * the extension believes it at connect.
 *
 * Why not read `--model` back from the command line? pi accepts a fuzzy
 * pattern there, with an optional `provider/id` form, an optional `:thinking`
 * suffix and a `--provider` narrowing flag. Re-deriving the model from it
 * would re-implement pi's own resolution and could disagree with it.
 */

/** `provider/id`, or a bare `id` when the provider is not named. */
export interface StartModel {
  provider?: string;
  id: string;
}

/**
 * Parses `REMOTE_PI_START_MODEL`. Blank, `"provider/"` and `"/id"` carry no
 * usable model and yield undefined, so the caller falls back to what it knows.
 */
export function parseStartModel(value: string | undefined): StartModel | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  const slash = v.indexOf("/");
  if (slash < 0) return { id: v };
  if (slash === 0 || slash === v.length - 1) return undefined;
  return { provider: v.slice(0, slash), id: v.slice(slash + 1) };
}

/** The model this Pi was started with, or undefined when it was not handed over. */
export function readStartModel(env: NodeJS.ProcessEnv = process.env): StartModel | undefined {
  return parseStartModel(env["REMOTE_PI_START_MODEL"]);
}
