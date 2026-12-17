import { describe, expect, test } from "vitest";
import {
  INTERRUPT_BODY_KEY,
  MAX_STEERS_PER_RUN,
  STEERED_RECEIPT_KEY,
  interruptDefaultEnabled,
  isInterruptBody,
  steeredReceiptBody,
  steeredReceiptId,
  withInterruptKey,
  withoutInterruptKey,
} from "./interrupt_policy.js";

const VALID_UUID = "0195a000-0000-7000-8000-0000000000a1";

describe("interrupt_policy (plan/183)", () => {
  test("constants match the protocol contract", () => {
    expect(INTERRUPT_BODY_KEY).toBe("$rp_interrupt");
    expect(STEERED_RECEIPT_KEY).toBe("$rp_steered");
    expect(MAX_STEERS_PER_RUN).toBe(3);
  });

  test("isInterruptBody accepts only non-array objects with $rp_interrupt === true", () => {
    expect(isInterruptBody({ $rp_interrupt: true })).toBe(true);
    expect(isInterruptBody({ task: "stop", $rp_interrupt: true })).toBe(true);
    expect(
      isInterruptBody(Object.create(null, { $rp_interrupt: { value: true } }) as object),
    ).toBe(true);

    // String bodies, missing keys, and non-true values are NOT interrupts.
    expect(isInterruptBody("URGENT: stop")).toBe(false);
    expect(isInterruptBody("$rp_interrupt")).toBe(false);
    expect(isInterruptBody({ task: "stop", urgent: true })).toBe(false);
    expect(isInterruptBody({ $rp_interrupt: false })).toBe(false);
    expect(isInterruptBody({ $rp_interrupt: "true" })).toBe(false);
    expect(isInterruptBody({ $rp_interrupt: 1 })).toBe(false);
    expect(isInterruptBody({ $rp_interrupt: null })).toBe(false);
    expect(isInterruptBody([{ $rp_interrupt: true }])).toBe(false);
    expect(isInterruptBody(null)).toBe(false);
    expect(isInterruptBody(undefined)).toBe(false);
  });

  test("withInterruptKey sets $rp_interrupt without mutating the caller's object", () => {
    const orig = { task: "check" };
    expect(withInterruptKey(orig)).toEqual({ task: "check", $rp_interrupt: true });
    expect(orig).toEqual({ task: "check" });

    expect(withInterruptKey("stop now")).toEqual({ message: "stop now", $rp_interrupt: true });
    expect(withInterruptKey([1, 2])).toEqual({ message: [1, 2], $rp_interrupt: true });
    expect(withInterruptKey(null)).toEqual({ message: null, $rp_interrupt: true });
  });

  test("withoutInterruptKey strips $rp_interrupt from objects without mutating and leaves other values intact", () => {
    const spoofed = { task: "check", $rp_interrupt: true, extra: 1 };
    expect(withoutInterruptKey(spoofed)).toEqual({ task: "check", extra: 1 });
    expect(spoofed).toEqual({ task: "check", $rp_interrupt: true, extra: 1 });

    const clean = { task: "check" };
    expect(withoutInterruptKey(clean)).toBe(clean);
    expect(withoutInterruptKey("plain string")).toBe("plain string");
    const arr = [{ $rp_interrupt: true }];
    expect(withoutInterruptKey(arr)).toBe(arr);
    expect(withoutInterruptKey(null)).toBeNull();
  });

  test("steeredReceiptBody and steeredReceiptId round-trip UUIDs and reject non-receipts", () => {
    const body = steeredReceiptBody(VALID_UUID);
    expect(body).toEqual({ $rp_steered: VALID_UUID });
    expect(steeredReceiptId(body)).toBe(VALID_UUID);
    expect(steeredReceiptId({ $rp_steered: VALID_UUID, extra: 1 })).toBe(VALID_UUID);
    expect(
      steeredReceiptId(Object.create(null, { $rp_steered: { value: VALID_UUID } }) as object),
    ).toBe(VALID_UUID);

    expect(steeredReceiptId({ $rp_steered: "not-a-uuid" })).toBeNull();
    expect(steeredReceiptId({ $rp_steered: true })).toBeNull();
    expect(steeredReceiptId({ type: "steered", id: VALID_UUID })).toBeNull();
    expect(steeredReceiptId([{ $rp_steered: VALID_UUID }])).toBeNull();
    expect(steeredReceiptId("steered")).toBeNull();
    expect(steeredReceiptId(null)).toBeNull();
    expect(steeredReceiptId(undefined)).toBeNull();
  });

  test("interruptDefaultEnabled defaults to true and honors REMOTE_PI_INTERRUPT=off", () => {
    expect(interruptDefaultEnabled({})).toBe(true);
    expect(interruptDefaultEnabled({ REMOTE_PI_INTERRUPT: "on" })).toBe(true);
    expect(interruptDefaultEnabled({ REMOTE_PI_INTERRUPT: "off" })).toBe(false);
    expect(interruptDefaultEnabled({ REMOTE_PI_INTERRUPT: " OFF " })).toBe(false);
    expect(interruptDefaultEnabled({ REMOTE_PI_INTERRUPT: "false" })).toBe(false);
    expect(interruptDefaultEnabled({ REMOTE_PI_INTERRUPT: "0" })).toBe(false);
  });
});
