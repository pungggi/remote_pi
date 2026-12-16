import { describe, expect, test } from "vitest";
import { describePeerLoad } from "./ack_state.js";

const NOW = 1_000_000_000_000;
const MINUTE = 60_000;

describe("describePeerLoad (plan/182 PR2)", () => {
  test("busy with a start and a queue: the age and the messages ahead", () => {
    expect(describePeerLoad({ busy: true, busy_since: NOW - 4 * MINUTE, queue: 2 }, NOW)).toEqual({
      known: true,
      text: "peer busy since 4 min, 2 queued ahead of yours",
    });
  });

  test("busy with an empty inbox says so instead of staying silent", () => {
    expect(describePeerLoad({ busy: true, busy_since: NOW - 30_000, queue: 0 }, NOW)?.text)
      .toBe("peer busy since 30 s, nothing queued ahead of yours");
  });

  test("busy without a start or a queue (an older build) still says busy", () => {
    expect(describePeerLoad({ busy: true }, NOW)).toEqual({ known: true, text: "peer busy" });
  });

  test("a start in the future (clock skew) reads as zero, never negative", () => {
    expect(describePeerLoad({ busy: true, busy_since: NOW + 5 * MINUTE, queue: 1 }, NOW)?.text)
      .toBe("peer busy since 0 s, 1 queued ahead of yours");
  });

  test("idle with nothing queued has nothing to add (the bare text)", () => {
    expect(describePeerLoad({ busy: false, queue: 0 }, NOW)).toBeNull();
    expect(describePeerLoad({ busy: false }, NOW)).toBeNull();
  });

  test("idle with messages still queued says how many", () => {
    expect(describePeerLoad({ busy: false, queue: 3 }, NOW)).toEqual({
      known: true,
      text: "peer idle, 3 queued ahead of yours",
    });
  });

  test("no published fields at all: unknown, which is not idle", () => {
    expect(describePeerLoad({}, NOW)).toEqual({ known: false, text: "busy state unknown" });
  });

  test("a queue without a busy flag stays a caveat but keeps the count", () => {
    expect(describePeerLoad({ queue: 2 }, NOW)).toEqual({
      known: false,
      text: "busy state unknown, 2 queued ahead of yours",
    });
    expect(describePeerLoad({ queue: 0 }, NOW)).toEqual({ known: false, text: "busy state unknown" });
  });
});
