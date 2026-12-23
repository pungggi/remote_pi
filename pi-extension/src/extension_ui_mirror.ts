// Plan/190 — mirror EVERY blocking ctx.ui dialog (select / confirm / input /
// editor) of EVERY extension to the paired app, not only pi-ask flows.
//
// Why this module exists: Pi hands all extensions one shared UI object
// (`ctx.ui`, ExtensionRunner.wrapUIPromptContext). A call such as
// `ctx.ui.confirm("Save downloaded video?", ...)` opens the TUI dialog and
// blocks the tool call until the desktop answers. Pi emits `ui_prompt_start`
// with `kind` and `title` only, so the phone learned "waiting" and never what
// for. In headless mode the RPC adapter prints the request and waits for an
// answer the Piper supervisor never sends.
//
// What it does: replaces `select / confirm / input / editor` on that shared
// object with wrappers that
//   1. send the dialog as an `extension_ui_request` to the paired app,
//   2. run the mode's own dialog behind it, and
//   3. let the first answer win.
// The app's answer closes the local dialog through its own `opts.signal`
// (the supported way to dismiss a Pi dialog). The desktop's answer sends a
// terminal `notify` so the phone sheet closes.
//
// pi-ask flows are NOT handled here. They render through `ctx.ui.custom` and
// their own `pi.events` contract; see extension_ui_bridge.ts (plan/100).
//
// Protocol: no new fields. The frames use the `extension_ui_request` /
// `extension_ui_response` shapes that existed before this plan, so an older
// app answers a mirrored dialog with its existing buttons.
//
// This module is light on purpose (type-only imports), like the bridge.

import type { ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import type { ExtensionUiResponseWire, ServerMessage } from "./protocol/types.js";

export type MirroredPromptKind = "select" | "confirm" | "input" | "editor";

/** Who ended the prompt. `unattended` = nobody could see it (plan/190 R4). */
export type PromptWinner = "app" | "local" | "unattended";

export interface MirroredPromptEvent {
  id: string;
  kind: MirroredPromptKind;
  title: string;
}

/** What the running remote-pi runtime provides. Reads are live: the mirror
 *  must see the relay and owner state at call time, not at install time. */
export interface UiMirrorHost {
  /** A relay room exists, so a prompt can be mirrored and replayed. */
  armed(): boolean;
  /** Owner channels attached right now. */
  ownersAttached(): number;
  /** Send a frame to every attached owner. */
  broadcast(msg: ServerMessage): void;
  /** Grace period (ms) for a prompt nobody can see. `0` disables the
   *  auto-cancel. */
  unattendedMs(): number;
}

export interface UiMirrorHooks {
  /** A dialog opened and was sent to the app. */
  onOpen?(event: MirroredPromptEvent): void;
  /** The dialog is over: answered on one side, or auto-cancelled. Fired once
   *  per prompt, after it left the pending set. */
  onSettled?(event: MirroredPromptEvent & { winner: PromptWinner }): void;
  /** Plan/190 R4 — a prompt nobody could see was answered with its cancel
   *  value. The host logs it and shows it in the local UI. */
  onUnattended?(event: MirroredPromptEvent & { waitedMs: number }): void;
  /** The hook could not be installed. Dialogs behave as before plan/190. */
  onInstallFailed?(reason: string): void;
}

export interface UiMirror {
  /** The `ctx.ui` object this mirror hooked. */
  readonly target: object;
  /** Apply an app answer. Returns `true` when the id belongs to this mirror
   *  (open prompt, or a `rpui-` id that is already resolved). */
  respond(msg: ExtensionUiResponseWire): boolean;
  /** Open prompts, oldest first, for owners that attach or sync late. */
  pendingRequests(): ServerMessage[];
  hasPending(): boolean;
  /** Call whenever the attached-owner count changes. */
  ownersChanged(): void;
  /** Drop every prompt and timer. The waiting calls are left to the mode. */
  dispose(): void;
}

type DialogOptions = ExtensionUIDialogOptions;

type InteractiveRequest = Extract<
  ServerMessage,
  { type: "extension_ui_request"; method: "select" | "confirm" | "input" | "editor" }
>;

/** The part of the SDK's `ExtensionUIContext` this module wraps. `select`
 *  options are read defensively: Pi 1.11 passes labels, a later Pi could
 *  pass `{ label, value }` items. */
interface UiMethods {
  select(title: string, options: readonly unknown[], opts?: DialogOptions): Promise<string | undefined>;
  confirm(title: string, message: string, opts?: DialogOptions): Promise<boolean>;
  input(title: string, placeholder?: string, opts?: DialogOptions): Promise<string | undefined>;
  editor(title: string, prefill?: string): Promise<string | undefined>;
}

type PromptFields = Partial<Record<"options" | "message" | "placeholder" | "prefill", unknown>>;

interface PendingPrompt {
  id: string;
  kind: MirroredPromptKind;
  title: string;
  request: InteractiveRequest;
  /** What the mode returns when the dialog is dismissed: `false` for
   *  confirm, `undefined` for the rest. */
  cancelValue: unknown;
  openedAt: number;
  /** Aborts the mode's dialog. `null` for `editor` (it takes no options). */
  abortLocal: AbortController | null;
  detachCallerSignal: (() => void) | null;
  unattendedTimer: ReturnType<typeof setTimeout> | null;
  /** Maps the app's `value` back to what the mode would have returned. */
  fromAnswer: (value: string) => unknown;
  /** Ends the prompt from outside the local branch. */
  answer: ((value: unknown, winner: PromptWinner) => void) | null;
}

const KINDS: readonly MirroredPromptKind[] = ["select", "confirm", "input", "editor"];

/** Prompt ids never collide with pi-ask flow ids (`tool:` / `flow:`). */
const ID_PREFIX = "rpui-";

/** One mirror per `ctx.ui` object, however often a host asks to install. */
const hooked = new WeakMap<object, UiMirror>();

const DISMISS_MESSAGE: Record<PromptWinner, string> = {
  app: "Answered in the app.",
  local: "Answered on the desktop terminal.",
  unattended: "Cancelled automatically: nobody could see this dialog.",
};

function text(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionLabel(option: unknown): string {
  if (option !== null && typeof option === "object" && "label" in option) {
    return text((option as { label: unknown }).label);
  }
  return text(option);
}

/** The app answers a `select` with the label it showed. Restore the value
 *  the mode would have returned for that label. */
function optionValue(options: readonly unknown[], label: string): unknown {
  const match = options.find((option) => optionLabel(option) === label);
  if (match !== null && typeof match === "object" && "value" in match) {
    const value = (match as { value: unknown }).value;
    if (value !== undefined) return value;
  }
  return label;
}

/** A positive finite number, else `0`. */
function positiveOrZero(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function createUiMirror(
  target: unknown,
  view: { mode: unknown; hasUI: unknown },
  host: UiMirrorHost,
  hooks: UiMirrorHooks = {},
): UiMirror | null {
  // Print and JSON modes bind `noOpUIContext`: confirm returns false, the
  // others undefined. Nothing blocks, so there is nothing to mirror.
  if (view.hasUI !== true) return null;
  if (target === null || (typeof target !== "object" && typeof target !== "function")) return null;
  const existing = hooked.get(target);
  if (existing) return existing;

  const ui = target as UiMethods;
  const originals: Partial<UiMethods> = {};
  for (const kind of KINDS) {
    const method: unknown = (ui as unknown as Record<string, unknown>)[kind];
    if (typeof method === "function") (originals as Record<string, unknown>)[kind] = method;
  }
  if (Object.keys(originals).length === 0) return null;

  // Only the TUI has someone who can answer a dialog on the spot. Every other
  // dialog-capable mode (RPC) depends on the app.
  const hasTerminal = view.mode === "tui";
  const pending = new Map<string, PendingPrompt>();
  let disposed = false;
  let seq = 0;

  /** Run a host hook. A throwing hook must never break a dialog, so its
   *  error is contained here (same contract as the pi-ask bridge). */
  const hook = (run: () => void): void => {
    try {
      run();
    } catch {
      // Contained by contract: the dialog matters more than the observer.
    }
  };

  /** Each host read is guarded the same way: a host that throws reads as
   *  "not armed", "no owner", "no grace period", so the dialog still runs. */
  const armed = (): boolean => {
    try {
      return host.armed() === true;
    } catch {
      return false;
    }
  };
  const ownerCount = (): number => {
    try {
      return positiveOrZero(host.ownersAttached());
    } catch {
      return 0;
    }
  };
  const graceMs = (): number => {
    try {
      return positiveOrZero(host.unattendedMs());
    } catch {
      return 0;
    }
  };

  /** A failing send is logged: a dialog that reached nobody must leave a
   *  trace (plan/190 R4). */
  const send = (msg: ServerMessage): void => {
    try {
      host.broadcast(msg);
    } catch (err) {
      console.warn(
        `[remote-pi] ui mirror: could not send ${msg.type}` +
          ` (${"method" in msg ? String(msg.method) : ""}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const newId = (): string => {
    seq += 1;
    return `${ID_PREFIX}${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  };

  const dismiss = (id: string, winner: PromptWinner): ServerMessage => ({
    type: "extension_ui_request",
    id,
    method: "notify",
    message: DISMISS_MESSAGE[winner],
  });

  const clearTimer = (p: PendingPrompt): void => {
    if (p.unattendedTimer !== null) {
      clearTimeout(p.unattendedTimer);
      p.unattendedTimer = null;
    }
  };

  /** R4 — a prompt nobody can see (no terminal, no app) is auto-cancelled
   *  after the grace period. Any attached owner cancels that until the last
   *  one leaves again. */
  const refreshUnattended = (p: PendingPrompt): void => {
    const grace = graceMs();
    if (hasTerminal || ownerCount() > 0 || grace === 0) {
      clearTimer(p);
      return;
    }
    if (p.unattendedTimer !== null) return;
    p.unattendedTimer = setTimeout(
      (prompt: PendingPrompt) => {
        prompt.unattendedTimer = null;
        if (disposed || !pending.has(prompt.id)) return;
        const waitedMs = Date.now() - prompt.openedAt;
        hook(() => hooks.onUnattended?.({ id: prompt.id, kind: prompt.kind, title: prompt.title, waitedMs }));
        prompt.answer?.(prompt.cancelValue, "unattended");
      },
      grace,
      p,
    );
    // A pending dialog alone must never keep the process alive.
    (p.unattendedTimer as { unref?: () => void }).unref?.();
  };

  const open = (
    kind: MirroredPromptKind,
    title: string,
    fields: PromptFields,
    cancelValue: unknown,
    fromAnswer: (value: string) => unknown,
  ): PendingPrompt => {
    const id = newId();
    const p: PendingPrompt = {
      id,
      kind,
      title,
      request: { type: "extension_ui_request", id, method: kind, title, ...fields } as InteractiveRequest,
      cancelValue,
      fromAnswer,
      openedAt: Date.now(),
      abortLocal: null,
      detachCallerSignal: null,
      unattendedTimer: null,
      answer: null,
    };
    pending.set(id, p);
    hook(() => hooks.onOpen?.({ id, kind, title }));
    send(p.request);
    refreshUnattended(p);
    return p;
  };

  const close = (p: PendingPrompt, winner: PromptWinner): void => {
    if (pending.delete(p.id)) {
      clearTimer(p);
      p.detachCallerSignal?.();
      p.detachCallerSignal = null;
      hook(() => hooks.onSettled?.({ id: p.id, kind: p.kind, title: p.title, winner }));
      // The app keeps its sheet open until this frame, whichever side won.
      if (armed()) send(dismiss(p.id, winner));
    }
    // R3 — close the mode's dialog through its own signal. The TUI and the
    // RPC adapter both resolve the cancel value on abort. `editor` takes no
    // options, so its dialog stays open and its late result is ignored.
    p.abortLocal?.abort(new Error(`remote-pi: dialog ${winner === "unattended" ? "cancelled" : "answered"} (${winner})`));
  };

  /** The options handed to the mode's dialog: the caller's, plus a signal
   *  this mirror controls. The caller's own signal is forwarded to it. */
  const localOptions = (p: PendingPrompt, opts: DialogOptions | undefined): DialogOptions | undefined => {
    if (p.kind === "editor") return opts;
    const controller = new AbortController();
    p.abortLocal = controller;
    const caller = opts?.signal;
    if (caller) {
      const forward = (): void => controller.abort(caller.reason);
      if (caller.aborted) {
        forward();
      } else {
        caller.addEventListener("abort", forward, { once: true });
        p.detachCallerSignal = () => caller.removeEventListener("abort", forward);
      }
    }
    return { ...(opts ?? {}), signal: controller.signal };
  };

  /** The race: the first answer wins, the other side is closed. */
  const arm = <TReturn>(
    kind: MirroredPromptKind,
    title: string,
    opts: DialogOptions | undefined,
    spec: { fields: PromptFields; cancelValue: TReturn; fromAnswer: (value: string) => TReturn },
    run: (opts: DialogOptions | undefined) => Promise<TReturn>,
  ): Promise<TReturn> => {
    // Not paired, already torn down, or dismissed before it opened: the
    // dialog is exactly what it was before plan/190.
    if (disposed || !armed() || opts?.signal?.aborted) return run(opts);

    const p = open(kind, title, spec.fields, spec.cancelValue, spec.fromAnswer);
    return new Promise<TReturn>((resolve, reject) => {
      let done = false;
      p.answer = (value: unknown, winner: PromptWinner) => {
        if (done) return;
        done = true;
        close(p, winner);
        resolve(value as TReturn);
      };
      const fail = (err: unknown): void => {
        if (done) return;
        done = true;
        close(p, "local");
        reject(err);
      };
      let local: Promise<TReturn>;
      try {
        local = run(localOptions(p, opts));
      } catch (err) {
        fail(err);
        return;
      }
      local.then(
        (value) => p.answer?.(value, "local"),
        fail,
      );
    });
  };

  const wrappers: Partial<UiMethods> = {};
  if (originals.select) {
    const original = originals.select;
    wrappers.select = (title, options, opts) => {
      const list = Array.isArray(options) ? options : [];
      return arm<string | undefined>(
        "select",
        text(title),
        opts,
        {
          fields: { options: list.map(optionLabel) },
          cancelValue: undefined,
          fromAnswer: (label) => optionValue(list, label) as string | undefined,
        },
        (o) => original.call(ui, title, options, o),
      );
    };
  }
  if (originals.confirm) {
    const original = originals.confirm;
    wrappers.confirm = (title, message, opts) =>
      arm<boolean>(
        "confirm",
        text(title),
        opts,
        {
          fields: { message: text(message) },
          cancelValue: false,
          // A confirm is answered with `confirmed`, never with `value`.
          fromAnswer: () => false,
        },
        (o) => original.call(ui, title, message, o),
      );
  }
  if (originals.input) {
    const original = originals.input;
    wrappers.input = (title, placeholder, opts) =>
      arm<string | undefined>(
        "input",
        text(title),
        opts,
        {
          fields: { placeholder: optionalText(placeholder) },
          cancelValue: undefined,
          fromAnswer: (value) => value,
        },
        (o) => original.call(ui, title, placeholder, o),
      );
  }
  if (originals.editor) {
    const original = originals.editor;
    wrappers.editor = (title, prefill) =>
      arm<string | undefined>(
        "editor",
        text(title),
        undefined,
        {
          fields: { prefill: optionalText(prefill) },
          cancelValue: undefined,
          fromAnswer: (value) => value,
        },
        () => original.call(ui, title, prefill),
      );
  }

  // Install. A sealed member (a future Pi could freeze the context) throws
  // here; everything replaced so far is put back, so no dialog is half hooked.
  const replaced: MirroredPromptKind[] = [];
  const members = ui as unknown as Record<string, unknown>;
  try {
    for (const kind of KINDS) {
      const wrapper = wrappers[kind];
      if (!wrapper) continue;
      members[kind] = wrapper;
      replaced.push(kind);
    }
  } catch (err) {
    for (const kind of replaced) {
      try {
        members[kind] = originals[kind];
      } catch {
        // Restoring failed too: the member is sealed. The wrapper it keeps
        // passes every dialog through, because this mirror stays disposed.
      }
    }
    disposed = true;
    hook(() => hooks.onInstallFailed?.(err instanceof Error ? err.message : String(err)));
    return null;
  }

  const mirror: UiMirror = {
    target,
    respond(msg: ExtensionUiResponseWire): boolean {
      const id = typeof msg.id === "string" ? msg.id : "";
      const p = pending.get(id);
      if (!p) {
        // Not ours: a pi-ask flow, or a malformed frame.
        if (!id.startsWith(ID_PREFIX)) return false;
        // A late or repeated answer for a resolved prompt. Tell the app so a
        // sheet that missed the terminal notify closes instead of spinning.
        if (armed()) send(dismiss(id, "app"));
        return true;
      }
      if ("cancelled" in msg && msg.cancelled === true) {
        p.answer?.(p.cancelValue, "app");
      } else if (p.kind === "confirm") {
        if ("confirmed" in msg) p.answer?.(msg.confirmed === true, "app");
      } else if ("value" in msg && typeof msg.value === "string") {
        p.answer?.(p.fromAnswer(msg.value), "app");
      }
      // Anything else (a pi-ask `ask` envelope on a mirrored id) is a no-op.
      return true;
    },
    pendingRequests: () => [...pending.values()].map((p) => ({ ...p.request })),
    hasPending: () => pending.size > 0,
    ownersChanged: () => {
      for (const p of pending.values()) refreshUnattended(p);
    },
    dispose() {
      disposed = true;
      if (hooked.get(target) === mirror) hooked.delete(target);
      for (const p of pending.values()) {
        clearTimer(p);
        p.detachCallerSignal?.();
        p.detachCallerSignal = null;
      }
      pending.clear();
    },
  };
  hooked.set(target, mirror);
  return mirror;
}
