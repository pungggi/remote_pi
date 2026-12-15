import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  enrichAndFilterModels,
  isInUtcWindow,
  loadModelProfiles,
  matchModelProfile,
  modelProfilesPath,
  parseUtcWindow,
  type ModelProfilesConfig,
} from "./model_profiles.js";
import type { WireModel } from "../protocol/types.js";

function wm(provider: string, id: string, name = id): WireModel {
  return { id, name, provider, reasoning: true, context_window: 128000, vision: false };
}

describe("parseUtcWindow & isInUtcWindow", () => {
  test("parses daytime and overnight UTC windows and rejects invalid strings", () => {
    expect(parseUtcWindow("17-01")).toEqual({ start: 17, end: 1, normalized: "17-01" });
    expect(parseUtcWindow("8-16")).toEqual({ start: 8, end: 16, normalized: "08-16" });
    expect(parseUtcWindow("17-17")).toBeNull();
    expect(parseUtcWindow("24-01")).toBeNull();
    expect(parseUtcWindow("bad")).toBeNull();

    // Overnight 17-01 UTC (end exclusive: 17..23 and 00 are in; 01..16 are out)
    expect(isInUtcWindow("17-01", new Date("2026-12-13T17:00:00Z"))).toBe(true);
    expect(isInUtcWindow("17-01", new Date("2026-12-13T00:59:00Z"))).toBe(true);
    expect(isInUtcWindow("17-01", new Date("2026-12-13T01:00:00Z"))).toBe(false);
    expect(isInUtcWindow("17-01", new Date("2026-12-13T16:59:00Z"))).toBe(false);

    // Daytime 08-16 UTC
    expect(isInUtcWindow("08-16", new Date("2026-12-13T08:00:00Z"))).toBe(true);
    expect(isInUtcWindow("08-16", new Date("2026-12-13T15:59:00Z"))).toBe(true);
    expect(isInUtcWindow("08-16", new Date("2026-12-13T16:00:00Z"))).toBe(false);
  });
});

describe("matchModelProfile", () => {
  const cfg: ModelProfilesConfig = {
    models: {
      "pi:zai/glm-5.4": { tier: "strong", tags: ["coding"] },
      "zai/glm-5.4": { tier: "mid" },
      "agy:claude-opus-5-5-high": { tier: "frontier", note: "exact agy id" },
      "agy:claude-opus-*": { tier: "strong", note: "agy glob" },
      "agy:gemini-4-neon-*": { tier: "fast" },
      "strata/*": { tier: "fast", tags: ["local"] },
    },
  };

  test("respects agent prefix isolation and exact-over-glob specificity", () => {
    expect(matchModelProfile("pi", { provider: "zai", id: "glm-5.4" }, cfg)).toEqual({
      tier: "strong",
      tags: ["coding"],
    });
    // `pi:` entry does not leak to agy; unprefixed `zai/glm-5.4` still matches
    expect(matchModelProfile("agy", { provider: "zai", id: "glm-5.4" }, cfg)).toEqual({
      tier: "mid",
    });
    // Exact `agy:claude-opus-5-5-high` beats `agy:claude-opus-*`
    expect(matchModelProfile("agy", { provider: "anthropic", id: "claude-opus-5-5-high" }, cfg)).toEqual({
      tier: "frontier",
      note: "exact agy id",
    });
    // Other opus variants match the glob
    expect(matchModelProfile("agy", { provider: "anthropic", id: "claude-opus-5-5-low" }, cfg)).toEqual({
      tier: "strong",
      note: "agy glob",
    });
    // `agy:` entry never matches pi
    expect(matchModelProfile("pi", { provider: "anthropic", id: "claude-opus-5-5-high" }, cfg)).toBeNull();
    // Unprefixed glob matches pi
    expect(matchModelProfile("pi", { provider: "strata", id: "qwen4-35b" }, cfg)).toEqual({
      tier: "fast",
      tags: ["local"],
    });
  });
});

describe("enrichAndFilterModels", () => {
  const cfg: ModelProfilesConfig = {
    models: {
      "strata/qwen4": { tier: "fast", tags: ["local"], note: "RX 9070" },
      "zai/glm-5.4": { tier: "strong", tags: ["coding", "review"] },
      "cheapestinference/deepseek-v4.1-flash": { tier: "mid", windowUtc: "17-01" },
      "pi:old/deprecated": { hidden: true },
      "agy:claude-opus-5-5-high": { tier: "frontier", tags: ["architecture"] },
      "agy:gemini-4-neon-medium": { tier: "fast" },
      "agy:gemini-4-neon-low": { hidden: true },
    },
  };

  test("sorts Pi models strongest-first, computes live UTC window, and hides explicit hidden:true", () => {
    const input = [
      wm("strata", "qwen4"),
      wm("old", "deprecated"),
      wm("cheapestinference", "deepseek-v4.1-flash"),
      wm("zai", "glm-5.4"),
      wm("unconfigured", "plain"),
    ];
    const res = enrichAndFilterModels("pi", input, cfg, {
      now: new Date("2026-12-13T14:00:00Z"),
    });
    expect(res.hiddenCount).toBe(1);
    expect(res.models.map((m) => `${m.provider}/${m.id}`)).toEqual([
      "zai/glm-5.4",
      "cheapestinference/deepseek-v4.1-flash",
      "strata/qwen4",
      "unconfigured/plain",
    ]);
    expect(res.models[0]).toMatchObject({ tier: "strong", tags: ["coding", "review"] });
    expect(res.models[1]).toMatchObject({ tier: "mid", window_utc: "17-01", in_window: false });

    // includeAll brings back hidden Pi entries
    const all = enrichAndFilterModels("pi", input, cfg, { includeAll: true });
    expect(all.hiddenCount).toBe(0);
    expect(all.models).toHaveLength(5);
  });

  test("filters unconfigured AGY models when filterUnconfigured=true, shows all when includeAll=true", () => {
    const input = [
      wm("google", "gemini-4-neon-low"),
      wm("google", "gemini-4-neon-medium"),
      wm("google", "gemini-4-carbon-low"), // unconfigured
      wm("anthropic", "claude-opus-5-5-high"),
      wm("anthropic", "claude-sonnet-5-5-low"), // unconfigured
    ];
    const filtered = enrichAndFilterModels("agy", input, cfg, { filterUnconfigured: true });
    expect(filtered.hiddenCount).toBe(3); // 1 explicit hidden + 2 unconfigured
    expect(filtered.models.map((m) => m.id)).toEqual([
      "claude-opus-5-5-high",
      "gemini-4-neon-medium",
    ]);
    expect(filtered.models[0]?.tier).toBe("frontier");

    const all = enrichAndFilterModels("agy", input, cfg, { filterUnconfigured: true, includeAll: true });
    expect(all.hiddenCount).toBe(0);
    expect(all.models).toHaveLength(5);
    expect(all.models[0]?.id).toBe("claude-opus-5-5-high");
  });
});

describe("loadModelProfiles", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "remote-pi-model-profiles-"));
  });

  afterEach(() => {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test("loads valid config, ignores invalid fields, and degrades cleanly on a missing file", () => {
    const missing = join(tempDir, "does-not-exist.json");
    expect(loadModelProfiles(missing)).toEqual({ models: {}, exists: false });

    const valid = join(tempDir, "models.json");
    writeFileSync(
      valid,
      JSON.stringify({
        models: {
          "zai/glm-5.4": { tier: "STRONG", tags: ["coding", "coding", "review"], note: "  great\nmodel  ", windowUtc: "17-01" },
          "bad/tier": { tier: "godmode", windowUtc: "99-99" },
          "agy:allow-only": {},
        },
      }),
      "utf8",
    );
    const loaded = loadModelProfiles(valid);
    expect(loaded.models["zai/glm-5.4"]).toEqual({
      tier: "strong",
      tags: ["coding", "review"],
      note: "great model",
      windowUtc: "17-01",
    });
    expect(loaded.models["bad/tier"]).toEqual({});
    expect(loaded.models["agy:allow-only"]).toEqual({});

    expect(modelProfilesPath({ REMOTE_PI_MODELS_CONFIG: valid })).toBe(valid);
  });

  test("a corrupt file keeps the AGY allowlist active and logs what is wrong with it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const corrupt = join(tempDir, "corrupt.json");
      writeFileSync(corrupt, "{ broken json", "utf8");

      // The file exists, so `exists` must not turn the allowlist OFF: that
      // would silently bring back every unranked AGY model (ai-review #175).
      const config = loadModelProfiles(corrupt);
      expect(config).toEqual({ models: {}, exists: true });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/event=model_profiles_invalid/);

      // Consequence: each AGY model counts as unconfigured and is reported as
      // hidden, which points the agent at models.json / include_all.
      const models = [wm("google", "gemini-4-neon-high"), wm("anthropic", "claude-opus-5-5-high")];
      expect(enrichAndFilterModels("agy", models, config, { filterUnconfigured: true })).toEqual({
        models: [],
        hiddenCount: 2,
      });
      // A broken file never drops Pi models, and include_all still shows all.
      expect(enrichAndFilterModels("pi", models, config).models).toHaveLength(2);
      expect(enrichAndFilterModels("agy", models, config, { includeAll: true }).models).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  test("a wrong-shape file is logged like a corrupt one and keeps the allowlist active", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const arrayFile = join(tempDir, "array.json");
      writeFileSync(arrayFile, JSON.stringify(["zai/glm-5.4"]), "utf8");
      expect(loadModelProfiles(arrayFile)).toEqual({ models: {}, exists: true });
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/event=model_profiles_invalid .*got array/);

      const numberFile = join(tempDir, "number.json");
      writeFileSync(numberFile, "42", "utf8");
      expect(loadModelProfiles(numberFile)).toEqual({ models: {}, exists: true });
      expect(String(warn.mock.calls[1]?.[0])).toMatch(/got number/);
    } finally {
      warn.mockRestore();
    }
  });
});
