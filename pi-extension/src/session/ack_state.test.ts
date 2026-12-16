import { describe, expect, test } from "vitest";
import { describePeerLoad, describeReceived, rawPresence } from "./ack_state.js";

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

  test("idle with nothing queued says so out loud: the bare text could not be told from unknown", () => {
    expect(describePeerLoad({ busy: false, queue: 0 }, NOW)).toEqual({
      known: true,
      text: "peer idle, nothing queued ahead of yours",
    });
    expect(describePeerLoad({ busy: false }, NOW)).toEqual({ known: true, text: "peer idle" });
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

describe("rawPresence and describeReceived (plan/182, ACK text)", () => {
  const BARE = 'Delivered to "backend" — handed to the peer\'s inbox; a busy Pi peer reads it when its current turn ends.';
  const DELIVERED = 'Delivered to "backend"';
  test("raw fields exactly as delivered, only the ones present", () => {
    expect(rawPresence({ busy: true, busy_since: NOW - 4 * MINUTE, queue: 2 }))
      .toBe(" [busy=true busy_since=999999760000 queue=2]");
    expect(rawPresence({ busy: false, queue: 0 })).toBe(" [busy=false queue=0]");
    expect(rawPresence({ queue: 2 })).toBe(" [queue=2]");
    expect(rawPresence({})).toBe("");
  });

  test("a malformed value is left out instead of printed", () => {
    expect(rawPresence({ busy: true, busy_since: Number.NaN, queue: Number.POSITIVE_INFINITY }))
      .toBe(" [busy=true]");
    expect(rawPresence({ busy: false, busy_since: NOW })).toBe(" [busy=false]");
    expect(rawPresence({ queue: -1 })).toBe("");
    expect(rawPresence({ queue: 1.5, busy: "yes" })).toBe("");
  });

  test("the sentence drops a malformed field exactly like the raw tail", () => {
    const malformed = { busy: true, busy_since: Number.NaN, queue: Number.POSITIVE_INFINITY };
    expect(describePeerLoad(malformed, NOW)).toEqual({ known: true, text: "peer busy" });
    expect(describeReceived(malformed, 'Delivered to "backend"', BARE, NOW))
      .toBe('Delivered to "backend" — peer busy. [busy=true]');
    expect(describePeerLoad({ busy: false, queue: -1 }, NOW)).toEqual({ known: true, text: "peer idle" });
    expect(describePeerLoad({ busy: "yes" as unknown as boolean, busy_since: 5, queue: 1.5 }, NOW))
      .toEqual({ known: false, text: "busy state unknown" });
    expect(describeReceived({ busy: "yes" as unknown as boolean, busy_since: 5, queue: 1.5 }, 'Delivered to "backend"', BARE, NOW))
      .toBe(`${BARE} (busy state unknown)`);
  });

  test("partial presence: a queue without busy stays a caveat, idle without a queue stays idle", () => {
    expect(describeReceived({ queue: 0 }, 'Delivered to "backend"', BARE, NOW))
      .toBe(`${BARE} (busy state unknown) [queue=0]`);
    expect(describeReceived({ busy: false }, 'Delivered to "backend"', BARE, NOW))
      .toBe('Delivered to "backend" — peer idle. [busy=false]');
  });

  test("the Pi text: load sentence or bare sentence with a caveat, then the raw fields", () => {
    expect(describeReceived({ busy: true, busy_since: NOW - 4 * MINUTE, queue: 2 }, DELIVERED, BARE, NOW))
      .toBe('Delivered to "backend" — peer busy since 4 min, 2 queued ahead of yours. [busy=true busy_since=999999760000 queue=2]');
    expect(describeReceived({ busy: false, queue: 0 }, DELIVERED, BARE, NOW))
      .toBe('Delivered to "backend" — peer idle, nothing queued ahead of yours. [busy=false queue=0]');
    expect(describeReceived({ queue: 2 }, DELIVERED, BARE, NOW))
      .toBe(`${BARE} (busy state unknown, 2 queued ahead of yours) [queue=2]`);
    expect(describeReceived({}, DELIVERED, BARE, NOW)).toBe(`${BARE} (busy state unknown)`);
  });
});
