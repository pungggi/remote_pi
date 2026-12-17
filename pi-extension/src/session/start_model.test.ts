import { describe, expect, test } from "vitest";
import { parseStartModel, readStartModel } from "./start_model.js";

describe("start model handed over by the supervisor (REMOTE_PI_START_MODEL)", () => {
  test("provider/id is split at the first slash, so an id may contain slashes", () => {
    expect(parseStartModel("strata/qwen4-35b-a3b-ud-q4_k_xl")).toEqual({
      provider: "strata",
      id: "qwen4-35b-a3b-ud-q4_k_xl",
    });
    expect(parseStartModel("openrouter/z-ai/glm-5.1")).toEqual({
      provider: "openrouter",
      id: "z-ai/glm-5.1",
    });
  });

  test("a bare id is kept, with no provider", () => {
    expect(parseStartModel("ornith-coder:latest")).toEqual({ id: "ornith-coder:latest" });
  });

  test("surrounding whitespace is not part of the model", () => {
    expect(parseStartModel("  zai/glm-5.1 \n")).toEqual({ provider: "zai", id: "glm-5.1" });
  });

  test("nothing usable yields undefined, never a half model", () => {
    expect(parseStartModel(undefined)).toBeUndefined();
    expect(parseStartModel("")).toBeUndefined();
    expect(parseStartModel("   ")).toBeUndefined();
    expect(parseStartModel("provider/")).toBeUndefined();
    expect(parseStartModel("/id")).toBeUndefined();
  });

  test("readStartModel reads the environment and is absent when the variable is not set", () => {
    expect(readStartModel({ REMOTE_PI_START_MODEL: "strata/qwen" })).toEqual({
      provider: "strata",
      id: "qwen",
    });
    expect(readStartModel({})).toBeUndefined();
    expect(readStartModel({ REMOTE_PI_START_MODEL: "" })).toBeUndefined();
  });
});
