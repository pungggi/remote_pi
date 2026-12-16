import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MeshEnvelope } from "../extension-state.js";
import { MAX_STEERS_PER_RUN } from "./interrupt_policy.js";
import { MeshDeliveryRegistry, type MeshDrainContext } from "./mesh_delivery.js";

const registries: MeshDeliveryRegistry[] = [];

function envelope(id: string): MeshEnvelope {
  return { id, from: "/work/repo@worker", re: null, body: { task: id, $rp_interrupt: true } };
}

function harness(initialIdle = true) {
  let idle = initialIdle;
  const errors: string[] = [];
  const sendMessage = vi.fn();
  const pi = { sendMessage, sendUserMessage: () => undefined } as unknown as ExtensionAPI;
  const registry = new MeshDeliveryRegistry((message) => errors.push(message));
  registries.push(registry);
  const owner = registry.for(pi);
  const ctx: MeshDrainContext = { isIdle: () => idle };
  owner.captureContext(ctx);
  return {
    pi,
    registry,
    owner,
    ctx,
    errors,
    sendMessage,
    setIdle(value: boolean) { idle = value; },
  };
}

afterEach(() => {
  for (const registry of registries.splice(0)) registry.disposeAll();
  vi.useRealTimers();
});

describe("MeshDeliveryController.steer (plan/183)", () => {
  test("busy owner calls sendMessage once with deliverAs=steer and triggerTurn=true without touching FIFO depth", () => {
    const h = harness(false);
    const depthEvents: number[] = [];
    h.owner.onDepthChange((depth) => depthEvents.push(depth));
    h.owner.agentStart(h.ctx);
    h.owner.deliver(envelope("queued-1"));
    expect(h.owner.depth()).toBe(1);
    depthEvents.length = 0;

    expect(h.owner.steer(envelope("urgent-1"))).toBe(true);

    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "remote-pi:mesh-message",
        content: expect.stringContaining("(id=urgent-1)"),
        display: true,
      }),
      { deliverAs: "steer", triggerTurn: true },
    );
    expect(h.owner.depth()).toBe(1);
    expect(h.owner.waiting()?.items.map((item) => item.id)).toEqual(["queued-1"]);
    expect(depthEvents).toEqual([]);
  });

  test("caps at MAX_STEERS_PER_RUN per run and resets the counter on agentStart", () => {
    const h = harness(false);
    h.owner.agentStart(h.ctx);

    for (let i = 1; i <= MAX_STEERS_PER_RUN; i += 1) {
      expect(h.owner.canSteer()).toBe(true);
      expect(h.owner.steer(envelope(`u-${i}`))).toBe(true);
    }

    expect(h.owner.canSteer()).toBe(false);
    expect(h.owner.steer(envelope("u-4"))).toBe(false);
    expect(h.sendMessage).toHaveBeenCalledTimes(MAX_STEERS_PER_RUN);

    // Next run resets the budget.
    h.owner.agentEnd(h.ctx);
    h.owner.agentStart(h.ctx);
    expect(h.owner.canSteer()).toBe(true);
    expect(h.owner.steer(envelope("u-next-run"))).toBe(true);
    expect(h.sendMessage).toHaveBeenCalledTimes(MAX_STEERS_PER_RUN + 1);
  });

  test("idle owner refuses steer so it keeps the ordinary drain path", () => {
    const h = harness(true);
    expect(h.owner.canSteer()).toBe(false);
    expect(h.owner.steer(envelope("idle-msg"))).toBe(false);
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  test("a thrown error from sendMessage falls back to deliver so nothing is lost", async () => {
    vi.useFakeTimers();
    const h = harness(false);
    h.owner.agentStart(h.ctx);
    let shouldThrow = true;
    h.sendMessage.mockImplementation(() => {
      if (shouldThrow) throw new Error("steer rejected");
    });

    expect(h.owner.steer(envelope("fallback-1"))).toBe(false);
    expect(h.errors[0]).toContain("steer rejected");
    expect(h.owner.depth()).toBe(1);
    expect(h.owner.waiting()?.items.map((item) => item.id)).toEqual(["fallback-1"]);
    // Failed steer must not burn the per-run budget.
    expect(h.owner.canSteer()).toBe(true);

    // The queued fallback still drains when the run ends.
    shouldThrow = false;
    h.owner.agentEnd(h.ctx);
    h.setIdle(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.owner.depth()).toBe(0);
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("(id=fallback-1)") }),
      { triggerTurn: false },
    );
  });

  test("disposed owner refuses steer and does not touch sendMessage", () => {
    const h = harness(false);
    h.owner.agentStart(h.ctx);
    h.registry.dispose(h.pi);
    expect(h.owner.canSteer()).toBe(false);
    expect(h.owner.steer(envelope("after-dispose"))).toBe(false);
    expect(h.sendMessage).not.toHaveBeenCalled();
  });
});
