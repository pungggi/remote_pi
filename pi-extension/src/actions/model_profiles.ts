/**
 * Plan/181 — User-configurable model profiles (strength tiers, tags, notes,
 * UTC availability windows, and visibility filtering) loaded from
 * `~/.pi/piper/models.json`.
 *
 * Pure filesystem + metadata logic (no Pi SDK or TUI imports). Safe against
 * missing or malformed config files: failures degrade cleanly to an empty
 * profile map rather than breaking `list_models`.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentKind, ModelTier, WireModel } from "../protocol/types.js";

export const MODEL_TIERS: readonly ModelTier[] = ["fast", "mid", "strong", "frontier"];

const TIER_RANK: Record<ModelTier, number> = {
  frontier: 4,
  strong: 3,
  mid: 2,
  fast: 1,
};

const VALID_TIERS: ReadonlySet<string> = new Set<string>(MODEL_TIERS);
const UTC_WINDOW_RE = /^(\d{1,2})-(\d{1,2})$/;
const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 32;
const MAX_NOTE_LENGTH = 140;

export interface ModelProfile {
  readonly tier?: ModelTier;
  readonly tags?: readonly string[];
  readonly note?: string;
  readonly windowUtc?: string;
  readonly hidden?: boolean;
}

export interface ModelProfilesConfig {
  readonly models: Readonly<Record<string, ModelProfile>>;
  /** True when the profiles file existed on disk (distinguishes "configured
   *  with an allowlist" from "fresh install with no models.json yet"). */
  readonly exists?: boolean;
}

export interface EnrichModelsOptions {
  /** When true, include explicitly hidden models and unconfigured AGY models. */
  readonly includeAll?: boolean;
  /** When true (and `!includeAll`), drop models that match no profile entry. */
  readonly filterUnconfigured?: boolean;
  /** Injectable clock for deterministic UTC window checks. */
  readonly now?: Date;
}

export interface EnrichModelsResult {
  readonly models: WireModel[];
  readonly hiddenCount: number;
}

/**
 * Resolves the model profiles config file path:
 *   1. `REMOTE_PI_MODELS_CONFIG` env override
 *   2. `<REMOTE_PI_HOME || homedir()>/.pi/piper/models.json`
 */
export function modelProfilesPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["REMOTE_PI_MODELS_CONFIG"]?.trim();
  if (override) return resolve(override);
  const home = env["REMOTE_PI_HOME"] || homedir();
  return join(home, ".pi", "piper", "models.json");
}

/**
 * Validates and normalizes a UTC availability window (`"HH-HH"`, end hour
 * exclusive, supporting overnight wrap such as `"17-01"`). Returns canonical
 * `"HH-HH"` or `null` when invalid.
 */
export function parseUtcWindow(raw: unknown): { start: number; end: number; normalized: string } | null {
  if (typeof raw !== "string") return null;
  const m = UTC_WINDOW_RE.exec(raw.trim());
  if (!m) return null;
  const start = Number.parseInt(m[1]!, 10);
  const end = Number.parseInt(m[2]!, 10);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || start > 23 || end < 0 || end > 23 || start === end) return null;
  const normalized = `${String(start).padStart(2, "0")}-${String(end).padStart(2, "0")}`;
  return { start, end, normalized };
}

/**
 * Evaluates whether `now` falls inside `windowUtc` (`[start, end)` in UTC,
 * handling overnight wrap like `"17-01"`). Returns `null` for invalid syntax.
 */
export function isInUtcWindow(windowUtc: string, now: Date = new Date()): boolean | null {
  const parsed = parseUtcWindow(windowUtc);
  if (!parsed) return null;
  const h = now.getUTCHours();
  if (parsed.start < parsed.end) {
    return h >= parsed.start && h < parsed.end;
  }
  return h >= parsed.start || h < parsed.end;
}

function sanitizeProfile(raw: unknown): ModelProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: {
    tier?: ModelTier;
    tags?: string[];
    note?: string;
    windowUtc?: string;
    hidden?: boolean;
  } = {};

  if (typeof obj["tier"] === "string") {
    const normalizedTier = obj["tier"].trim().toLowerCase();
    if (VALID_TIERS.has(normalizedTier)) {
      out.tier = normalizedTier as ModelTier;
    }
  }
  if (Array.isArray(obj["tags"])) {
    const tags: string[] = [];
    for (const item of obj["tags"]) {
      if (typeof item !== "string") continue;
      const cleaned = item.replace(/\s+/g, " ").trim().slice(0, MAX_TAG_LENGTH);
      if (cleaned && !tags.includes(cleaned)) tags.push(cleaned);
      if (tags.length >= MAX_TAGS) break;
    }
    if (tags.length > 0) out.tags = tags;
  }
  if (typeof obj["note"] === "string") {
    const cleaned = obj["note"].replace(/\s+/g, " ").trim().slice(0, MAX_NOTE_LENGTH);
    if (cleaned) out.note = cleaned;
  }
  const win = parseUtcWindow(obj["windowUtc"] ?? obj["window_utc"]);
  if (win) out.windowUtc = win.normalized;
  if (typeof obj["hidden"] === "boolean") out.hidden = obj["hidden"];

  // Accept even `{}` as an explicit allowlist opt-in entry for AGY models.
  return out;
}

/**
 * Loads `~/.pi/piper/models.json`. Missing or malformed files resolve cleanly
 * to `{ models: {} }` so `list_models` never fails on config typos.
 *
 * `exists` reports whether the FILE is present. A file that cannot be parsed
 * therefore keeps the AGY allowlist active (with an empty map) instead of
 * silently switching the filter off; the parse error goes to the log.
 */
export function loadModelProfiles(filePath: string = modelProfilesPath()): ModelProfilesConfig {
  if (!existsSync(filePath)) return { models: {}, exists: false };
  try {
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    if (!raw.trim()) return { models: {}, exists: true };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      // Valid JSON, wrong shape (an array, a number, null). Logged like a
      // parse error: the allowlist is active with an empty map, so every AGY
      // model counts as unconfigured and the cause must be findable.
      const shape = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
      console.warn(
        `[remote-pi] event=model_profiles_invalid path=${filePath} error=expected an object at the root, got ${shape}`,
      );
      return { models: {}, exists: true };
    }
    const root = parsed as Record<string, unknown>;
    const rawModels =
      root["models"] && typeof root["models"] === "object" && !Array.isArray(root["models"])
        ? (root["models"] as Record<string, unknown>)
        : root;
    const models: Record<string, ModelProfile> = {};
    for (const [key, value] of Object.entries(rawModels)) {
      const cleanKey = key.trim();
      if (!cleanKey || cleanKey === "$schema") continue;
      const profile = sanitizeProfile(value);
      if (profile !== null) models[cleanKey] = profile;
    }
    return { models, exists: true };
  } catch (err) {
    console.warn(
      `[remote-pi] event=model_profiles_invalid path=${filePath} error=${err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200)}`,
    );
    return { models: {}, exists: true };
  }
}

/**
 * Safe `*`-wildcard matcher (escapes all regex metacharacters except `*`).
 * Case-insensitive so `agy:Claude-Opus-*` and `agy:claude-opus-*` behave identically.
 */
function matchSimpleGlob(pattern: string, value: string): boolean {
  const escaped = pattern
    .toLowerCase()
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value.toLowerCase());
}

function splitAgentPrefix(key: string): { prefix: AgentKind | null; pattern: string } {
  const lower = key.toLowerCase();
  if (lower.startsWith("pi:")) return { prefix: "pi", pattern: key.slice(3) };
  if (lower.startsWith("agy:")) return { prefix: "agy", pattern: key.slice(4) };
  return { prefix: null, pattern: key };
}

/**
 * Resolves the most specific profile entry for `(agent, provider, id)`.
 *
 * Precedence:
 *   1. Exact `<agent>:<provider>/<id>`
 *   2. Exact `<agent>:<id>`
 *   3. Exact `<provider>/<id>`
 *   4. Exact `<id>`
 *   5. Most specific matching `<agent>:`-prefixed glob (`*`)
 *   6. Most specific matching unprefixed glob (`*`)
 *
 * Entries prefixed for the OTHER agent (`pi:` vs `agy:`) never match.
 */
export function matchModelProfile(
  agent: AgentKind,
  model: { provider: string; id: string },
  config: ModelProfilesConfig,
): ModelProfile | null {
  const entries = Object.entries(config.models);
  if (entries.length === 0) return null;

  const fullKey = `${model.provider}/${model.id}`.toLowerCase();
  const idKey = model.id.toLowerCase();

  let bestScore = -1;
  let bestProfile: ModelProfile | null = null;

  for (const [rawKey, profile] of entries) {
    const { prefix, pattern } = splitAgentPrefix(rawKey);
    if (prefix !== null && prefix !== agent) continue;
    const patLower = pattern.toLowerCase();
    if (!patLower) continue;

    const hasWildcard = patLower.includes("*");
    const prefixBonus = prefix === agent ? 1_000 : 0;

    if (!hasWildcard) {
      if (patLower === fullKey) {
        const score = 4_000 + prefixBonus;
        if (score > bestScore) { bestScore = score; bestProfile = profile; }
      } else if (patLower === idKey) {
        const score = 3_000 + prefixBonus;
        if (score > bestScore) { bestScore = score; bestProfile = profile; }
      }
      continue;
    }

    const matchedFull = matchSimpleGlob(patLower, fullKey);
    const matchedId = !matchedFull && matchSimpleGlob(patLower, idKey);
    if (matchedFull || matchedId) {
      // Longer non-wildcard literal text = more specific glob.
      const specificity = patLower.replace(/\*/g, "").length;
      const scopeBonus = matchedFull ? 200 : 100;
      const score = prefixBonus + scopeBonus + specificity;
      if (score > bestScore) { bestScore = score; bestProfile = profile; }
    }
  }

  return bestProfile;
}

/**
 * Enriches a single `WireModel` with its matching profile metadata (if any).
 */
export function enrichSingleModel(
  agent: AgentKind,
  model: WireModel,
  config: ModelProfilesConfig,
  now: Date = new Date(),
): { model: WireModel; profile: ModelProfile | null } {
  const profile = matchModelProfile(agent, model, config);
  if (!profile) {
    return {
      model: { ...model },
      profile: null,
    };
  }
  const inWindow = profile.windowUtc ? isInUtcWindow(profile.windowUtc, now) : null;
  const enriched: WireModel = {
    ...model,
    ...(profile.tier ? { tier: profile.tier } : {}),
    ...(profile.tags && profile.tags.length > 0 ? { tags: [...profile.tags] } : {}),
    ...(profile.note ? { note: profile.note } : {}),
    ...(profile.windowUtc ? { window_utc: profile.windowUtc } : {}),
    ...(inWindow !== null ? { in_window: inWindow } : {}),
  };
  return { model: enriched, profile };
}

/**
 * Enriches, filters, and sorts a model list according to `config`.
 *
 * Sorting puts stronger tiers first (`frontier` > `strong` > `mid` > `fast` >
 * unranked), preserving original order among models with the same tier.
 */
export function enrichAndFilterModels(
  agent: AgentKind,
  models: readonly WireModel[],
  config: ModelProfilesConfig,
  opts: EnrichModelsOptions = {},
): EnrichModelsResult {
  const includeAll = opts.includeAll === true;
  const filterUnconfigured = opts.filterUnconfigured === true;
  const now = opts.now ?? new Date();

  const kept: Array<{ model: WireModel; index: number; rank: number }> = [];
  let hiddenCount = 0;

  for (let i = 0; i < models.length; i++) {
    const { model, profile } = enrichSingleModel(agent, models[i]!, config, now);
    if (!includeAll) {
      if (profile?.hidden === true) {
        hiddenCount += 1;
        continue;
      }
      if (filterUnconfigured && profile === null) {
        hiddenCount += 1;
        continue;
      }
    }
    const rank = model.tier ? TIER_RANK[model.tier] : 0;
    kept.push({ model, index: i, rank });
  }

  kept.sort((a, b) => (b.rank !== a.rank ? b.rank - a.rank : a.index - b.index));
  return {
    models: kept.map((entry) => entry.model),
    hiddenCount,
  };
}
