// Plan/190 — unit tests of the dialog mirror. Every rule of the plan has a
// test named after it. The photo path itself lives in extension.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createUiMirror,
  type MirroredPromptEvent,
  type PromptWinner,
  type UiMirror,
  type UiMirrorHost,
} from "./extension_ui_mirror.js";
import type { ServerMessage } from "./protocol/types.js";

// ── Harness ─────────────────────────────────────────────────────────────────
// `ui` plays the object every extension sees as `ctx.ui` in Pi
// (runner.js wrapUIPromptContext). The methods it starts with are what the
// mode provides behind it: a dialog that a test resolves by hand ("the
// desktop user answers") and that closes with its cancel value when its
// signal aborts (interactive-mode.js:2337-2390).

type DialogOpts = { signal?: AbortSignal; timeout?: number; blockedKind?: string };

interface LocalDialog {
  kind: string;
  args: unknown[];
  opts: DialogOpts | undefined;
  /** The signal the mode's dialog received, if any. */
  signal: AbortSignal | undefined;
  answer: (value: unknown) => void;
}

type InteractiveRequest = Extract<
  ServerMessage,
  { type: "extension_ui_request"; method: "select" | "confirm" | "input" | "editor" }
>;
type NotifyRequest = Extract<ServerMessage, { type: "extension_ui_request"; method: "notify" }>;

interface Harness {
  ui: Record<string, (...args: never[]) => unknown>;
  pristine: Record<string, (...args: never[]) => unknown>;
  local: LocalDialog[];
  sent: ServerMessage[];
  events: Array<MirroredPromptEvent & { winner?: PromptWinner; waitedMs?: number }>;
  failures: string[];
  mirror: UiMirror | null;
  host: UiMirrorHost;
  view: { mode: string; hasUI: boolean };
  hooks: Parameters<typeof createUiMirror>[3];
  setOwners: (count: number) => void;
  failNext: () => void;
  /** The newest dialog the mode still has open. */
  desktop: () => LocalDialog;
  requests: () => InteractiveRequest[];
  notifies: () => NotifyRequest[];
}

function harness(
  opts: {
    mode?: string;
    hasUI?: boolean;
    armed?: boolean;
    unattendedMs?: number;
    /** Build the UI object without installing the mirror (default: install). */
    install?: boolean;
    /** Freeze the UI object before the install is attempted. */
    freeze?: boolean;
  } = {},
): Harness {
  const local: LocalDialog[] = [];
  const sent: ServerMessage[] = [];
  const events: Harness["events"] = [];
  const failures: string[] = [];
  let owners = 1;
  let rejectNext = false;

  const dialog = (kind: string, args: unknown[], o: DialogOpts | undefined, cancelValue: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      if (rejectNext) {
        rejectNext = false;
        reject(new Error("TUI broke"));
        return;
      }
      if (o?.signal?.aborted) {
        resolve(cancelValue);
        return;
      }
      const entry: LocalDialog = {
        kind,
        args,
        opts: o,
        signal: o?.signal,
        answer: (value) => {
          o?.signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
      };
      const onAbort = () => entry.answer(cancelValue);
      o?.signal?.addEventListener("abort", onAbort, { once: true });
      local.push(entry);
    });

  const ui: Record<string, (...args: never[]) => unknown> = {
    select: ((title: string, options: string[], o?: DialogOpts) =>
      dialog("select", [title, options], o, undefined)) as never,
    confirm: ((title: string, message: string, o?: DialogOpts) =>
      dialog("confirm", [title, message], o, false)) as never,
    input: ((title: string, placeholder?: string, o?: DialogOpts) =>
      dialog("input", [title, placeholder], o, undefined)) as never,
    editor: ((title: string, prefill?: string) =>
      dialog("editor", [title, prefill], undefined, undefined)) as never,
    notify: (() => undefined) as never,
  };

  const host: UiMirrorHost = {
    armed: () => opts.armed ?? true,
    ownersAttached: () => owners,
    broadcast: (msg) => {
      sent.push(msg);
    },
    unattendedMs: () => opts.unattendedMs ?? 0,
  };
  const hooks = {
    onOpen: (e: MirroredPromptEvent) => {
      events.push({ ...e });
    },
    onSettled: (e: MirroredPromptEvent & { winner: PromptWinner }) => {
      events.push({ ...e });
    },
    onUnattended: (e: MirroredPromptEvent & { waitedMs: number }) => {
      events.push({ ...e });
    },
    onInstallFailed: (reason: string) => {
      failures.push(reason);
    },
  };

  const pristine = { ...ui };
  if (opts.freeze) Object.freeze(ui);
  const view = { mode: opts.mode ?? "tui", hasUI: opts.hasUI ?? true };
  const mirror = opts.install === false ? null : createUiMirror(ui, view, host, hooks);

  const interactive = (m: ServerMessage): InteractiveRequest =>
    m as InteractiveRequest;
  return {
    ui,
    pristine,
    local,
    sent,
    events,
    failures,
    mirror,
    host,
    view,
    hooks,
    setOwners: (count) => {
      owners = count;
      mirror?.ownersChanged();
    },
    failNext: () => {
      rejectNext = true;
    },
    desktop: () => local.at(-1)!,
    requests: () => sent.filter((m) => m.type === "extension_ui_request" && m.method !== "notify").map(interactive),
    notifies: () => sent.filter((m) => m.type === "extension_ui_request" && m.method === "notify") as NotifyRequest[],
  };
}

const m = (h: Harness): UiMirror => {
  if (!h.mirror) throw new Error("mirror was not installed");
  return h.mirror;
};

type Ui = Harness["ui"];
const confirmDialog = (ui: Ui, title: string, message: string, opts?: DialogOpts) =>
  ui.confirm(title, message, opts) as Promise<boolean>;
const selectDialog = (ui: Ui, title: string, options: string[]) =>
  ui.select(title, options) as Promise<string | undefined>;
const inputDialog = (ui: Ui, title: string, placeholder?: string) =>
  ui.input(title, placeholder) as Promise<string | undefined>;
const editorDialog = (ui: Ui, title: string, prefill?: string) =>
  ui.editor(title, prefill) as Promise<string | undefined>;

describe("extension_ui_mirror (plan/190)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // ── R1: every dialog reaches the client ───────────────────────────────────

  it("R1: confirm, select, input and editor each reach the client with their question and no ask envelope", async () => {
    const h = harness();
    const pending = [
      confirmDialog(h.ui, "Save downloaded video?", '"Video"\n\n22.2 MB — save?'),
      selectDialog(h.ui, "Pick provider", ["zai", "anthropic"]),
      inputDialog(h.ui, "Name?", "e.g. alpha"),
      editorDialog(h.ui, "Notes", "draft text"),
    ];

    expect(h.requests().map((r) => ({ ...r }))).toEqual([
      {
        type: "extension_ui_request",
        id: expect.stringMatching(/^rpui-/),
        method: "confirm",
        title: "Save downloaded video?",
        message: '"Video"\n\n22.2 MB — save?',
      },
      {
        type: "extension_ui_request",
        id: expect.stringMatching(/^rpui-/),
        method: "select",
        title: "Pick provider",
        options: ["zai", "anthropic"],
      },
      {
        type: "extension_ui_request",
        id: expect.stringMatching(/^rpui-/),
        method: "input",
        title: "Name?",
        placeholder: "e.g. alpha",
      },
      {
        type: "extension_ui_request",
        id: expect.stringMatching(/^rpui-/),
        method: "editor",
        title: "Notes",
        prefill: "draft text",
      },
    ]);
    expect(new Set(h.requests().map((r) => r.id)).size).toBe(4);
    for (const req of h.requests()) expect(req).not.toHaveProperty("ask");
    expect(h.events.map((e) => `${e.kind}:${e.title}`)).toEqual([
      "confirm:Save downloaded video?",
      "select:Pick provider",
      "input:Name?",
      "editor:Notes",
    ]);

    // The mode's own dialogs still run behind the mirror, arguments intact.
    expect(h.local.map((d) => [d.kind, d.args])).toEqual([
      ["confirm", ["Save downloaded video?", '"Video"\n\n22.2 MB — save?']],
      ["select", ["Pick provider", ["zai", "anthropic"]]],
      ["input", ["Name?", "e.g. alpha"]],
      ["editor", ["Notes", "draft text"]],
    ]);

    // Clean up: the app answers all four, each with its own wire shape.
    const mirror = m(h);
    const [c, s, i, e] = h.requests();
    mirror.respond({ type: "extension_ui_response", id: c.id, confirmed: true });
    mirror.respond({ type: "extension_ui_response", id: s.id, value: "zai" });
    mirror.respond({ type: "extension_ui_response", id: i.id, value: "Ada" });
    mirror.respond({ type: "extension_ui_response", id: e.id, value: "revised" });
    await expect(Promise.all(pending)).resolves.toEqual([true, "zai", "Ada", "revised"]);
  });

  it("R1: a session without a relay room passes every dialog through untouched", async () => {
    const h = harness({ armed: false });
    const pending = confirmDialog(h.ui, "Save?", "22.2 MB?");
    expect(h.requests()).toHaveLength(0);
    expect(h.local).toHaveLength(1);

    h.desktop().answer(true);
    await expect(pending).resolves.toBe(true);
    expect(h.sent).toHaveLength(0);
    expect(h.events).toEqual([]);
  });

  it("R1: nothing is installed without a dialog-capable UI (print and JSON modes)", () => {
    const h = harness({ mode: "print", hasUI: false });
    expect(h.mirror).toBeNull();
    expect(h.ui.confirm).toBe(h.pristine.confirm);
    expect(h.ui.select).toBe(h.pristine.select);
  });

  it("R1: installing twice on the same object yields the same mirror, not a second hook", () => {
    const h = harness();
    const again = createUiMirror(h.ui, { mode: "tui", hasUI: true }, h.host, {});
    expect(again).toBe(h.mirror);
    expect(h.ui.confirm).not.toBe(h.pristine.confirm);
  });

  // ── R2: the answer returns to the waiting call ────────────────────────────

  it("R2: the app's answer returns to the waiting call (confirmed, option, text)", async () => {
    const h = harness();
    const pending = [
      confirmDialog(h.ui, "Save?", "yes/no"),
      selectDialog(h.ui, "Pick", ["a", "b"]),
      inputDialog(h.ui, "Name?", "hint"),
      editorDialog(h.ui, "Notes", "draft"),
    ];
    const [c, s, i, e] = h.requests();
    expect(m(h).respond({ type: "extension_ui_response", id: c.id, confirmed: true })).toBe(true);
    expect(m(h).respond({ type: "extension_ui_response", id: s.id, value: "b" })).toBe(true);
    expect(m(h).respond({ type: "extension_ui_response", id: i.id, value: "Ada" })).toBe(true);
    expect(m(h).respond({ type: "extension_ui_response", id: e.id, value: "revised" })).toBe(true);

    await expect(Promise.all(pending)).resolves.toEqual([true, "b", "Ada", "revised"]);
  });

  it("R2: cancel returns the cancel value and never waits", async () => {
    const h = harness();
    const pending = [
      confirmDialog(h.ui, "Save?", "yes/no"),
      selectDialog(h.ui, "Pick", ["a"]),
      inputDialog(h.ui, "Name?"),
      editorDialog(h.ui, "Notes", "draft"),
    ];
    for (const req of h.requests()) {
      expect(m(h).respond({ type: "extension_ui_response", id: req.id, cancelled: true })).toBe(true);
    }
    await expect(Promise.all(pending)).resolves.toEqual([false, undefined, undefined, undefined]);
    // Every dialog on the desktop side is closed too.
    expect(h.local.every((d) => d.signal === undefined || d.signal.aborted)).toBe(true);
  });

  it("R2: `No` on a confirm (confirmed: false) is an answer, not a dismissal", async () => {
    const h = harness();
    const pending = confirmDialog(h.ui, "Save?", "yes/no");
    m(h).respond({ type: "extension_ui_response", id: h.requests()[0]!.id, confirmed: false });
    await expect(pending).resolves.toBe(false);
    expect(h.events.at(-1)?.winner).toBe("app");
  });

  it("R2: first answer wins; a second response for the same prompt changes nothing", async () => {
    const h = harness();
    const pending = confirmDialog(h.ui, "Save?", "yes/no");
    const { id } = h.requests()[0]!;
    m(h).respond({ type: "extension_ui_response", id, confirmed: true });
    expect(m(h).respond({ type: "extension_ui_response", id, confirmed: false })).toBe(true);
    await expect(pending).resolves.toBe(true);
  });

  // ── R3: works with a terminal, headless, and after a compaction ───────────

  it("R3 terminal: the desktop answer wins and the client sheet is dismissed", async () => {
    const h = harness();
    const pending = confirmDialog(h.ui, "Save?", "yes/no");
    const { id } = h.requests()[0]!;

    h.desktop().answer(true);
    await expect(pending).resolves.toBe(true);

    expect(h.notifies()).toEqual([
      { type: "extension_ui_request", id, method: "notify", message: expect.any(String) },
    ]);
    expect(h.events.at(-1)?.winner).toBe("local");
    expect(m(h).hasPending()).toBe(false);
  });

  it("R3 terminal: the app answer wins, the desktop dialog is closed through its signal and its late result is ignored", async () => {
    const h = harness();
    const pending = confirmDialog(h.ui, "Save?", "yes/no");
    const { id } = h.requests()[0]!;

    m(h).respond({ type: "extension_ui_response", id, confirmed: false });
    await expect(pending).resolves.toBe(false);

    // The mode's dialog received the abort and is closed.
    expect(h.desktop().signal?.aborted).toBe(true);
    expect(m(h).hasPending()).toBe(false);
    expect(h.events.at(-1)?.winner).toBe("app");

    // A late or repeated answer for the same prompt never reopens anything.
    expect(m(h).respond({ type: "extension_ui_response", id, confirmed: true })).toBe(true);
    expect(h.requests()).toHaveLength(1);
  });

  it("R3 terminal: a prompt the app never saw (no owner attached) stays answerable on the desktop", async () => {
    const h = harness();
    h.setOwners(0);
    const pending = confirmDialog(h.ui, "Save?", "yes/no");
    expect(h.requests()).toHaveLength(1);
    expect(m(h).pendingRequests()).toHaveLength(1);

    h.desktop().answer(true);
    await expect(pending).resolves.toBe(true);
    expect(m(h).pendingRequests()).toHaveLength(0);
  });

  it("R3 headless: a local dialog that never resolves does not block the app's answer", async () => {
    // Nobody sits at a terminal. The RPC adapter prints the request and waits
    // for a frame the supervisor never sends, so the harness's local dialog is
    // simply never answered.
    const h = harness({ mode: "rpc" });
    const pending = [
      confirmDialog(h.ui, "Save?", "yes/no"),
      selectDialog(h.ui, "Pick", ["a"]),
      inputDialog(h.ui, "Name?"),
    ];
    const [c, s, i] = h.requests();
    m(h).respond({ type: "extension_ui_response", id: c.id, confirmed: true });
    m(h).respond({ type: "extension_ui_response", id: s.id, value: "a" });
    m(h).respond({ type: "extension_ui_response", id: i.id, cancelled: true });

    await expect(Promise.all(pending)).resolves.toEqual([true, "a", undefined]);
    expect(h.local.map((d) => d.signal?.aborted)).toEqual([true, true, true]);
  });

  it("R3 editor: the app can answer an editor prompt although it has no signal to close", async () => {
    const h = harness();
    const pending = editorDialog(h.ui, "Notes", "draft");
    m(h).respond({ type: "extension_ui_response", id: h.requests()[0]!.id, value: "revised" });
    await expect(pending).resolves.toBe("revised");
    // Known limitation (plan/190): ctx.ui.editor takes no options, so the
    // desktop editor stays open and its later result is ignored.
    expect(h.local).toHaveLength(1);
    expect(m(h).hasPending()).toBe(false);
  });

  it("R3: a dialog whose own signal is already aborted passes straight through", async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    await expect(confirmDialog(h.ui, "Save?", "yes/no", { signal: controller.signal })).resolves.toBe(false);
    expect(h.requests()).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  it("R3: the caller's own abort signal still closes the dialog and tells the client", async () => {
    const h = harness();
    const controller = new AbortController();
    const pending = confirmDialog(h.ui, "Save?", "yes/no", { signal: controller.signal });
    const { id } = h.requests()[0]!;

    controller.abort();
    await expect(pending).resolves.toBe(false);
    expect(h.notifies().map((n) => n.id)).toContain(id);
    expect(m(h).hasPending()).toBe(false);
  });

  it("R3: the caller's options (timeout, blockedKind) still reach the local dialog", async () => {
    const h = harness();
    const pending = confirmDialog(h.ui, "Save?", "yes/no", { timeout: 250, blockedKind: "permission" });

    expect(h.desktop().opts).toMatchObject({ timeout: 250, blockedKind: "permission" });
    expect(h.desktop().signal).toBeInstanceOf(AbortSignal);
    h.desktop().answer(false);
    await expect(pending).resolves.toBe(false);
  });

  it("R3: a synchronous throw by the local dialog rejects the call and closes the client prompt", async () => {
    const h = harness();
    h.failNext();
    const pending = confirmDialog(h.ui, "Save?", "yes/no");
    const { id } = h.requests()[0]!;

    await expect(pending).rejects.toThrow("TUI broke");
    expect(m(h).hasPending()).toBe(false);
    expect(h.notifies().map((n) => n.id)).toContain(id);
  });

  // ── R4: nothing is lost silently ──────────────────────────────────────────

  it("R4: a headless prompt nobody can see is answered with its cancel value and reported after the grace period", async () => {
    vi.useFakeTimers();
    const h = harness({ mode: "rpc", unattendedMs: 1_000 });
    h.setOwners(0);
    const pending = confirmDialog(h.ui, "Save?", "yes/no");
    const { id } = h.requests()[0]!;

    await vi.advanceTimersByTimeAsync(999);
    expect(h.events.some((e) => e.waitedMs !== undefined)).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(false);

    const report = h.events.find((e) => e.waitedMs !== undefined);
    expect(report).toMatchObject({ id, kind: "confirm", title: "Save?" });
    expect(h.events.at(-1)?.winner).toBe("unattended");
    expect(h.notifies().map((n) => n.id)).toContain(id);
    expect(h.desktop().signal?.aborted).toBe(true);
    expect(m(h).hasPending()).toBe(false);
  });

  it("R4: an attaching owner cancels the auto-cancel; the last owner leaving re-arms it", async () => {
    vi.useFakeTimers();
    const h = harness({ mode: "rpc", unattendedMs: 1_000 });
    h.setOwners(0);
    const pending = confirmDialog(h.ui, "Save?", "yes/no");
    const { id } = h.requests()[0]!;

    await vi.advanceTimersByTimeAsync(500);
    h.setOwners(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.events.some((e) => e.waitedMs !== undefined)).toBe(false);
    expect(m(h).hasPending()).toBe(true);

    // The owner answers late: still the app's answer, not an auto-cancel.
    m(h).respond({ type: "extension_ui_response", id, confirmed: true });
    await expect(pending).resolves.toBe(true);

    // A new prompt with the owner gone: the grace period starts over.
    const second = confirmDialog(h.ui, "Again?", "yes/no");
    h.setOwners(0);
    await vi.advanceTimersByTimeAsync(999);
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(second).resolves.toBe(false);
  });

  it("R4: a terminal session is never auto-cancelled", async () => {
    vi.useFakeTimers();
    const h = harness({ mode: "tui", unattendedMs: 1_000 });
    h.setOwners(0);
    let settled = false;
    const pending = confirmDialog(h.ui, "Save?", "yes/no").then((value) => {
      settled = true;
      return value;
    });

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(settled).toBe(false);
    expect(m(h).hasPending()).toBe(true);

    h.desktop().answer(true);
    await expect(pending).resolves.toBe(true);
  });

  it("R4: a grace period of zero disables the auto-cancel", async () => {
    vi.useFakeTimers();
    const h = harness({ mode: "rpc", unattendedMs: 0 });
    h.setOwners(0);
    let settled = false;
    void confirmDialog(h.ui, "Save?", "yes/no").then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(settled).toBe(false);
    expect(m(h).hasPending()).toBe(true);
  });

  it("R4: a frozen UI object installs nothing, leaves it untouched and reports why", () => {
    const h = harness({ install: false, freeze: true });
    const mirror = createUiMirror(h.ui, h.view, h.host, h.hooks);

    expect(mirror).toBeNull();
    expect(h.failures).toHaveLength(1);
    expect(h.failures[0]).toMatch(/select/);
    expect(h.ui.select).toBe(h.pristine.select);
    expect(h.ui.confirm).toBe(h.pristine.confirm);
    expect(h.ui.editor).toBe(h.pristine.editor);
  });

  it("R4: a half-installed hook is rolled back when one method cannot be replaced", () => {
    const h = harness({ install: false });
    // A future Pi could seal a single member. The install order is
    // select, confirm, input, editor, so two methods are already replaced
    // when the third one refuses.
    Object.defineProperty(h.ui, "input", { writable: false });
    const mirror = createUiMirror(h.ui, h.view, h.host, h.hooks);

    expect(mirror).toBeNull();
    expect(h.failures).toHaveLength(1);
    expect(h.failures[0]).toMatch(/input/);
    expect(h.ui.select).toBe(h.pristine.select);
    expect(h.ui.confirm).toBe(h.pristine.confirm);
    expect(h.ui.editor).toBe(h.pristine.editor);
  });

  // ── R5: protocol stays additive ────────────────────────────────────────────

  it("R5: frames carry only the wire fields that existed before plan/190", async () => {
    const h = harness();
    const pending = inputDialog(h.ui, "Name?", "hint");
    const req = h.requests()[0]!;
    expect(Object.keys(req).sort()).toEqual(["id", "method", "placeholder", "title", "type"]);

    m(h).respond({ type: "extension_ui_response", id: req.id, cancelled: true });
    await pending;
    expect(Object.keys(h.notifies().at(-1)!).sort()).toEqual(["id", "message", "method", "type"]);
  });

  it("R5: a response for a pi-ask flow id is left to the pi-ask bridge", () => {
    const h = harness();
    const mirror = m(h);
    expect(mirror.respond({ type: "extension_ui_response", id: "tool:tc_1", confirmed: true })).toBe(false);
    expect(mirror.respond({ type: "extension_ui_response", id: "flow:1:2", cancelled: true })).toBe(false);
    expect(h.sent).toHaveLength(0);
  });

  it("R5: an older app's answer shapes (older app + new extension) resolve the call", async () => {
    const h = harness();
    // The app before plan/190 answers a plain confirm with Submit → confirmed,
    // and its Cancel / header close → cancelled. Both must resolve the call.
    const yes = confirmDialog(h.ui, "Save?", "yes/no");
    m(h).respond({ type: "extension_ui_response", id: h.requests()[0]!.id, confirmed: true });
    await expect(yes).resolves.toBe(true);

    const cancel = confirmDialog(h.ui, "Save?", "yes/no");
    m(h).respond({ type: "extension_ui_response", id: h.requests()[1]!.id, cancelled: true });
    await expect(cancel).resolves.toBe(false);
  });

  it("R5: a pi-ask answer envelope on a mirrored id is consumed as a no-op, never forwarded", async () => {
    // Forwarding it would make pi-ask answer flow_not_found, and the bridge's
    // dismiss notify (same id) would close the sheet of a prompt still open.
    const h = harness();
    const pending = confirmDialog(h.ui, "Save?", "yes/no");
    const { id } = h.requests()[0]!;
    expect(m(h).respond({
      type: "extension_ui_response",
      id,
      ask: { flow_id: id, kind: "cancel" },
    })).toBe(true);
    expect(m(h).hasPending()).toBe(true);
    expect(h.notifies()).toHaveLength(0);

    h.desktop().answer(true);
    await expect(pending).resolves.toBe(true);
  });

  it("R5: a late answer for a resolved rpui prompt gets a terminal notify so a stuck sheet closes", () => {
    const h = harness();
    expect(m(h).respond({ type: "extension_ui_response", id: "rpui-gone", confirmed: true })).toBe(true);
    expect(h.notifies()).toEqual([
      { type: "extension_ui_request", id: "rpui-gone", method: "notify", message: expect.any(String) },
    ]);
  });

  // ── Replay and teardown ───────────────────────────────────────────────────

  it("pendingRequests replays the open prompts, oldest first, and empties as they settle", async () => {
    const h = harness();
    const mirror = m(h);
    const first = confirmDialog(h.ui, "First?", "1");
    const second = selectDialog(h.ui, "Second", ["x"]);
    const titles = () => mirror.pendingRequests().map((r) => (r as InteractiveRequest).title);
    expect(titles()).toEqual(["First?", "Second"]);

    mirror.respond({ type: "extension_ui_response", id: h.requests()[0]!.id, confirmed: true });
    await first;
    expect(titles()).toEqual(["Second"]);

    h.desktop().answer("x");
    await expect(second).resolves.toBe("x");
    expect(mirror.pendingRequests()).toEqual([]);
  });

  it("dispose drops the prompts and their timers without answering the calls", async () => {
    vi.useFakeTimers();
    const h = harness({ mode: "rpc", unattendedMs: 1_000 });
    h.setOwners(0);
    let settled = false;
    void confirmDialog(h.ui, "Save?", "yes/no").then(() => {
      settled = true;
    });

    m(h).dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    expect(h.events.some((e) => e.waitedMs !== undefined)).toBe(false);
    expect(m(h).hasPending()).toBe(false);
  });
});
