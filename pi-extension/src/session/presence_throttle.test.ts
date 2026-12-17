import { afterEach, describe, expect, test, vi } from "vitest";
import { PRESENCE_COALESCE_MS, throttleLatest } from "./presence_throttle.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("throttleLatest (plan/182 PR2)", () => {
  test("the first value goes out at once; a flood collapses into one trailing frame", async () => {
    vi.useFakeTimers();
    const published: number[] = [];
    const throttle = throttleLatest((value: number) => published.push(value));

    throttle.push(1);
    for (let depth = 2; depth <= 50; depth++) throttle.push(depth);
    expect(published).toEqual([1]);

    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS);
    // 49 changes inside the window, one frame, carrying the latest value.
    expect(published).toEqual([1, 50]);
  });

  test("at most one frame per window, however long the flood lasts", async () => {
    vi.useFakeTimers();
    const published: number[] = [];
    const throttle = throttleLatest((value: number) => published.push(value));

    for (let tick = 0; tick < 10; tick++) {
      for (let burst = 0; burst < 20; burst++) throttle.push(tick * 100 + burst);
      await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS / 2);
    }
    // 10 half-windows are 5 windows: the leading frame plus at most 5 trailing ones.
    expect(published.length).toBeLessThanOrEqual(6);
    // The last value pushed is never lost.
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS * 2);
    expect(published.at(-1)).toBe(9 * 100 + 19);
  });

  test("a quiet window ends: the next value goes out at once again", async () => {
    vi.useFakeTimers();
    const published: number[] = [];
    const throttle = throttleLatest((value: number) => published.push(value));

    throttle.push(1);
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS);
    throttle.push(2);
    expect(published).toEqual([1, 2]);
  });

  test("dispose drops the trailing frame and stops publishing", async () => {
    vi.useFakeTimers();
    const published: number[] = [];
    const throttle = throttleLatest((value: number) => published.push(value));

    throttle.push(1);
    throttle.push(2);
    throttle.dispose();
    throttle.push(3);
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS * 3);
    expect(published).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("dispose called synchronously inside publish() leaves no dangling timer", async () => {
    vi.useFakeTimers();
    const published: number[] = [];
    let throttle!: ReturnType<typeof throttleLatest<number>>;
    throttle = throttleLatest((value: number) => {
      published.push(value);
      throttle.dispose();
    });

    throttle.push(1);
    throttle.push(2);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS * 3);
    expect(published).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("dispose called synchronously inside the trailing flush leaves no dangling timer", async () => {
    vi.useFakeTimers();
    const published: number[] = [];
    let throttle!: ReturnType<typeof throttleLatest<number>>;
    throttle = throttleLatest((value: number) => {
      published.push(value);
      if (value === 2) throttle.dispose();
    });

    throttle.push(1);
    throttle.push(2);
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS);
    expect(published).toEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(0);
    throttle.push(3);
    await vi.advanceTimersByTimeAsync(PRESENCE_COALESCE_MS * 3);
    expect(published).toEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
