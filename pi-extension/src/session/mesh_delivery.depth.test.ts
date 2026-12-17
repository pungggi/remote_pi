/**
 * Plan/182 PR2 — the FIFO reports its depth after every change. That is the
 * source of the `queue` presence field, so each way the FIFO can change has to
 * be heard: arrival, early take, the idle drain, a failed drain restoring its
 * suffix, and dispose.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MeshEnvelope } from "../extension-state.js";
import { MeshDeliveryRegistry, type MeshDrainContext } from "./mesh_delivery.js";

const registries: MeshDeliveryRegistry[] = [];

function envelope(id: string): MeshEnvelope {
  return { id, from: "/work/repo@worker", re: null, body: { id } };
}

function harness(sendMessage = vi.fn()) {
  let idle = false;
  const pi = { sendMessage, sendUserMessage: () => undefined } as unknown as ExtensionAPI;
  const registry = new MeshDeliveryRegistry(() => undefined);
  registries.push(registry);
  const owner = registry.for(pi);
  const ctx: MeshDrainContext = { isIdle: () => idle };
  owner.captureContext(ctx);
  const depths: number[] = [];
  owner.onDepthChange((depth) => depths.push(depth));
  return { owner, ctx, depths, registry, pi, setIdle(value: boolean) { idle = value; } };
}

afterEach(() => {
  for (const registry of registries.splice(0)) registry.disposeAll();
  vi.useRealTimers();
});

describe("MeshDeliveryController depth notifications (plan/182 PR2)", () => {
  test("arrivals and an early take are reported; depth() always matches", async () => {
    const h = harness();
    h.owner.agentStart(h.ctx);
    h.owner.deliver(envelope("d-1"));
    h.owner.deliver(envelope("d-2"));
    h.owner.deliver(envelope("d-3"));
    expect(h.owner.depth()).toBe(3);

    h.owner.take("d-2");
    h.owner.take("missing"); // unknown id: nothing changes, nothing is reported
    expect(h.owner.depth()).toBe(2);
    expect(h.depths).toEqual([1, 2, 3, 2]);
  });

  test("the idle drain reports 0 once, not once per message", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.owner.agentStart(h.ctx);
    h.owner.deliver(envelope("f-1"));
    h.owner.deliver(envelope("f-2"));
    await Promise.resolve();
    expect(h.depths).toEqual([1, 2]);

    h.owner.agentEnd(h.ctx);
    h.setIdle(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.depths).toEqual([1, 2, 0]);
    expect(h.owner.depth()).toBe(0);
  });

  test("a failed drain puts the unsubmitted suffix back and reports it", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const sendMessage = vi.fn(() => {
      calls += 1;
      if (calls === 2) throw new Error("append failed");
    });
    const h = harness(sendMessage);
    h.owner.agentStart(h.ctx);
    h.owner.deliver(envelope("r-1"));
    h.owner.deliver(envelope("r-2"));
    h.owner.deliver(envelope("r-3"));
    h.owner.agentEnd(h.ctx);
    h.setIdle(true);
    await vi.advanceTimersByTimeAsync(10);

    // r-1 was appended, r-2 threw, so r-2 and r-3 are back in the FIFO.
    expect(h.owner.depth()).toBe(2);
    expect(h.depths).toEqual([1, 2, 3, 0, 2]);
  });

  test("dispose reports 0 to a listener that was waiting, then forgets listeners", () => {
    const h = harness();
    h.owner.agentStart(h.ctx);
    h.owner.deliver(envelope("x-1"));
    h.registry.dispose(h.pi);
    expect(h.depths).toEqual([1, 0]);
    // Disposed: a late arrival is refused and nobody is told.
    expect(h.owner.deliver(envelope("x-2"))).toBe(false);
    expect(h.depths).toEqual([1, 0]);
  });

  test("an unsubscribed listener hears nothing and a throwing one cannot break delivery", () => {
    const h = harness();
    const heard: number[] = [];
    const unsubscribe = h.owner.onDepthChange((depth) => heard.push(depth));
    h.owner.onDepthChange(() => { throw new Error("listener bug"); });
    h.owner.agentStart(h.ctx);

    expect(h.owner.deliver(envelope("u-1"))).toBe(true);
    unsubscribe();
    expect(h.owner.deliver(envelope("u-2"))).toBe(true);
    expect(heard).toEqual([1]);
    expect(h.depths).toEqual([1, 2]);
  });
});
