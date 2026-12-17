import { describe, expect, test } from "vitest";
import type { AckResult } from "../session/peer.js";
import { formatMeshAckResult } from "./mesh_result.js";

function resultText(result: ReturnType<typeof formatMeshAckResult>): string {
  return result.content.map((item) => item.text).join("\n");
}

describe("formatMeshAckResult", () => {
  test.each([
    [{ status: "received", id: "id", target: "backend" }, false, "Delivered"],
    [{ status: "timeout", id: "id" }, true, "timeout"],
    [{ status: "timeout", id: "id", reason: "offline", error: "transport_error: offline" }, true, "offline"],
    [{ status: "denied", id: "id", reason: "not_authorized", error: "transport_error: not_authorized" }, true, "not_authorized"],
    [{ status: "denied", id: "id", reason: "bad_envelope", error: "transport_error: bad_envelope" }, true, "bad_envelope"],
  ] satisfies readonly [AckResult, boolean, string][])(
    "preserves the public status and error boundary for %#",
    (ack, isError, marker) => {
      const result = formatMeshAckResult("backend", ack);
      expect(result.isError === true).toBe(isError);
      expect(resultText(result)).toContain(marker);
    },
  );

  // Plan/182 PR2 — the same words as the Pi tool, in the MCP result text.
  test("received reports the target's load: busy, idle, and unknown, then the raw fields", () => {
    const since = Date.now() - 4 * 60_000 - 5_000;
    const busy = formatMeshAckResult("backend", {
      status: "received", id: "id", target: "backend",
      busy: true, busy_since: since, queue: 2,
    });
    expect(resultText(busy)).toBe(
      `Delivered to backend — peer busy since 4 min, 2 queued ahead of yours. [busy=true busy_since=${since} queue=2]`,
    );
    expect(busy.isError).toBeUndefined();

    const idle = formatMeshAckResult("backend", {
      status: "received", id: "id", target: "backend", busy: false, queue: 0,
    });
    expect(resultText(idle)).toBe("Delivered to backend — peer idle, nothing queued ahead of yours. [busy=false queue=0]");

    const unknown = formatMeshAckResult("backend", { status: "received", id: "id", target: "backend" });
    expect(resultText(unknown)).toBe("Delivered to backend (busy state unknown)");
    expect(unknown.isError).toBeUndefined();

    const partial = formatMeshAckResult("backend", { status: "received", id: "id", target: "backend", queue: 2 });
    expect(resultText(partial)).toBe("Delivered to backend (busy state unknown, 2 queued ahead of yours) [queue=2]");
    const idleNoQueue = formatMeshAckResult("backend", { status: "received", id: "id", target: "backend", busy: false });
    expect(resultText(idleNoQueue)).toBe("Delivered to backend — peer idle. [busy=false]");

    const interruptsOff = formatMeshAckResult(
      "backend",
      { status: "received", id: "id", target: "backend", busy: false, interrupt: false },
      true,
    );
    expect(resultText(interruptsOff)).toBe(
      "Delivered to backend — peer idle. Target has interrupts off; message waits as an ordinary one. [busy=false interrupt=false]",
    );
  });
});
