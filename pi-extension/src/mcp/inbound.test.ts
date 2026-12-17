import { describe, expect, test } from "vitest";
import { classifyInboundEnvelope, toConversationalMessage } from "./inbound.js";
import { uuidv7 } from "../session/envelope.js";

const takenId = uuidv7();

describe("classifyInboundEnvelope (plan/182)", () => {
  test("broker frames come first, whatever their body", () => {
    expect(classifyInboundEnvelope({ from: "broker", body: { $rp_seen: takenId }, re: null })).toBe("broker");
    expect(classifyInboundEnvelope({
      from: "pc-alpha:broker",
      body: { type: "ack", status: "received", target: "/w@me" },
      re: uuidv7(),
    })).toBe("broker");
  });

  test("a control frame outranks a receipt reading of the same body", () => {
    expect(classifyInboundEnvelope({
      from: "/work/repo@orchestrator",
      body: { $rp_control: { op: "list_models" }, $rp_seen: takenId },
      re: null,
    })).toBe("control");
  });

  test("a seen receipt needs the reserved key and a real message id", () => {
    expect(classifyInboundEnvelope({ from: "/w@reader", body: { $rp_seen: takenId }, re: null })).toBe("seen");
    expect(classifyInboundEnvelope({ from: "/w@reader", body: { $rp_seen: "not-a-uuid" }, re: null })).toBe("message");
    expect(classifyInboundEnvelope({ from: "/w@reader", body: { type: "seen" }, re: takenId })).toBe("message");
  });

  test("everything else is conversation", () => {
    expect(classifyInboundEnvelope({ from: "/w@worker", body: { task: "review" }, re: null })).toBe("message");
    expect(classifyInboundEnvelope({ from: "/w@worker", body: "hello", re: uuidv7() })).toBe("message");
    // `$rp_control` without an op is not a control frame
    expect(classifyInboundEnvelope({ from: "/w@worker", body: { $rp_control: {} }, re: null })).toBe("message");
    expect(classifyInboundEnvelope({ from: "/w@worker", body: null, re: null })).toBe("message");
  });
});

describe("toConversationalMessage (plan/182): what may enter the AGY inbox", () => {
  test("a seen receipt never becomes an inbox entry", () => {
    expect(toConversationalMessage(
      { from: "/w@reader", body: { $rp_seen: takenId }, id: uuidv7(), re: null },
      "2026-12-16T00:00:00.000Z",
    )).toBeNull();
  });

  test("broker frames and control frames stay out too", () => {
    expect(toConversationalMessage(
      { from: "broker", body: { type: "peer_joined" }, id: uuidv7(), re: null },
      "2026-12-16T00:00:00.000Z",
    )).toBeNull();
    expect(toConversationalMessage(
      { from: "/w/worker", body: { $rp_control: { op: "list_models" } }, id: uuidv7(), re: null },
      "2026-12-16T00:00:00.000Z",
    )).toBeNull();
  });

  test("an ordinary message is passed through with its fields", () => {
    const id = uuidv7();
    const re = uuidv7();
    expect(toConversationalMessage({ from: "/w@worker", body: { task: "review" }, id, re }, "2026-12-16T00:00:00.000Z"))
      .toEqual({ from: "/w@worker", body: { task: "review" }, id, re, at: "2026-12-16T00:00:00.000Z" });
  });

  test("an ordinary reply that happens to carry `type: seen` is conversation", () => {
    const entry = toConversationalMessage(
      { from: "/w/worker", body: { type: "seen", answer: 42 }, id: uuidv7(), re: uuidv7() },
      "2026-12-16T00:00:00.000Z",
    );
    expect(entry?.body).toEqual({ type: "seen", answer: 42 });
  });
});
