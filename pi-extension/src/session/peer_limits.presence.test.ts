import { describe, expect, test } from "vitest";
import {
  isBoundedPeerInfo,
  isValidBusySince,
  isValidQueueDepth,
} from "./peer_limits.js";

const BASE = { cwd: "/work", name: "w", address: "/work@w" };

describe("presence bounds (plan/182 PR2)", () => {
  test("busy_since is a positive safe integer", () => {
    for (const ok of [1, 1_800_000_000_000, Number.MAX_SAFE_INTEGER]) expect(isValidBusySince(ok)).toBe(true);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2, "1", null, undefined]) {
      expect(isValidBusySince(bad)).toBe(false);
    }
  });

  test("queue is a non-negative safe integer; zero is a real answer", () => {
    for (const ok of [0, 1, 4_096]) expect(isValidQueueDepth(ok)).toBe(true);
    for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, "2", null, undefined]) {
      expect(isValidQueueDepth(bad)).toBe(false);
    }
  });

  test("a roster entry may carry the two fields, and only valid ones", () => {
    expect(isBoundedPeerInfo({ ...BASE })).toBe(true);
    expect(isBoundedPeerInfo({ ...BASE, busy: true, busy_since: 1_800_000_000_000, queue: 3 })).toBe(true);
    expect(isBoundedPeerInfo({ ...BASE, queue: 0 })).toBe(true);
    expect(isBoundedPeerInfo({ ...BASE, busy_since: -1 })).toBe(false);
    expect(isBoundedPeerInfo({ ...BASE, queue: 1.5 })).toBe(false);
    expect(isBoundedPeerInfo({ ...BASE, queue: "3" })).toBe(false);
  });
});
