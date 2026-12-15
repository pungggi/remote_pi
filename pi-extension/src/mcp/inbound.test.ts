import { describe, expect, test } from "vitest";
import { classifyInboundEnvelope } from "./inbound.js";
import { uuidv7 } from "../session/envelope.js";

describe("classifyInboundEnvelope (plan/182)", () => {
  test("broker frames come first, whatever their body", () => {
    expect(classifyInboundEnvelope({ from: "broker", body: { type: "seen" }, re: uuidv7() })).toBe("broker");
    expect(classifyInboundEnvelope({
      from: "pc-alpha:broker",
      body: { type: "ack", status: "received", target: "/w@me" },
      re: uuidv7(),
    })).toBe("broker");
  });

  test("a control frame outranks a receipt reading of the same body", () => {
    expect(classifyInboundEnvelope({
      from: "/work/repo@orchestrator",
      body: { $rp_control: { op: "list_models" }, type: "seen" },
      re: uuidv7(),
    })).toBe("control");
  });

  test("a seen receipt needs the seen body and a real message id", () => {
    expect(classifyInboundEnvelope({ from: "/w@reader", body: { type: "seen" }, re: uuidv7() })).toBe("seen");
    expect(classifyInboundEnvelope({ from: "/w@reader", body: { type: "seen" }, re: null })).toBe("message");
    expect(classifyInboundEnvelope({ from: "/w@reader", body: { type: "seen" }, re: "not-a-uuid" })).toBe("message");
    expect(classifyInboundEnvelope({ from: "/w@reader", body: { type: "reply" }, re: uuidv7() })).toBe("message");
  });

  test("everything else is conversation", () => {
    expect(classifyInboundEnvelope({ from: "/w@worker", body: { task: "review" }, re: null })).toBe("message");
    expect(classifyInboundEnvelope({ from: "/w@worker", body: "hello", re: uuidv7() })).toBe("message");
    // `$rp_control` without an op is not a control frame
    expect(classifyInboundEnvelope({ from: "/w@worker", body: { $rp_control: {} }, re: null })).toBe("message");
    expect(classifyInboundEnvelope({ from: "/w@worker", body: null, re: null })).toBe("message");
  });
});
