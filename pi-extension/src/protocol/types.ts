export type PairErrorCode =
  | "token_expired"
  | "token_consumed"
  | "token_unknown"
  | "internal_error";

/** Plan/127 — delivery mode for a user_message while the room is working.
 *  `"steer"` injects into the active streaming turn (a mid-flight correction);
 *  `"followUp"` queues the message to start a fresh turn after the current
 *  one ends. Omitted entirely on idle sends (a normal fresh turn). */
export type StreamingBehavior = "steer" | "followUp";

// ── Plan/173 — which agent a started terminal runs ──────────────────────────

/** Plan/173 — the agent a started terminal runs. `pi` is the default on
 *  every device; `agy` (the Antigravity CLI) only where `device_info_result`
 *  lists it. An unknown value is an error on the extension side, never a
 *  silent fallback to Pi: the user asked for AGY, and starting Pi instead
 *  would look like success. */
export type AgentKind = "pi" | "agy";

/** Plan/173 — coarse host class of a paired device, for the places the app
 *  branches on it (the "Open in Termux" action is Android-only, for one). */
export type DevicePlatform = "windows" | "android" | "macos" | "linux" | "other";

/** Plan/173 — how the device describes itself in `device_info_result`. */
export interface WireDeviceHost {
  platform: DevicePlatform;
  /** Machine name (OS hostname). */
  label: string;
  /** How a started terminal appears on this device: `wt` (Windows Terminal
   *  tab), `window` (console-window fallback), `tmux` (a detached tmux
   *  session on a Termux host) or `none` (no launcher here). */
  terminal: "wt" | "window" | "tmux" | "none";
}

export type QueuedMessageItem = {
  id: string;
  text: string;
  editable: boolean;
  created_at: number;
};

// ── Plan/100 — extension_ui_request bridge (mirror SDK RPC contract) ───────
// The paired app renders interactive extension prompts (ask_user today, via
// @eko24ive/pi-ask) natively instead of stranding the mobile user. The wire
// mirrors the SDK's `pi --mode rpc` extension_ui_request/response contract
// (RpcExtensionUIRequest/Response in dist/modes/rpc/rpc-types.d.ts) so the
// mobile app and the Cockpit share one interactive-UI vocabulary. Casing is
// snake_case to match the rest of the relay protocol (mirror is semantic, not
// literal). pi-ask's richer schema (multi/preview/notes) rides in an optional
// `ask` envelope; strict clients ignore it. Inert when pi-ask is absent.

export type ExtensionUiMethod =
  | "select"
  | "confirm"
  | "input"
  | "editor"
  | "notify";

export type AskQuestionWireType = "single" | "multi" | "preview";

export interface AskOptionWire {
  value: string;
  label: string;
  description?: string;
  /** Preview-pane content (preview questions only). */
  preview?: string;
  /** pi-ask addition: option allows freeform custom entry. */
  freeform?: boolean;
  /** pi-ask 1.2.0 addition: presentation-only marker (never affects submit). */
  recommended?: boolean;
}

export interface AskQuestionWire {
  id: string;
  label: string;
  prompt: string;
  type: AskQuestionWireType;
  required: boolean;
  /** pi-ask addition: type actually presented after live toggle / policy. */
  presentedType?: AskQuestionWireType;
  /** pi-ask addition: type originally requested by the model. */
  requestedType?: AskQuestionWireType;
  options: AskOptionWire[];
}

/** Optional pi-ask enrichment on an extension_ui_request — lets the app render
 *  the full flow (multi/preview/notes) instead of the degraded SDK select. A
 *  flow maps to ONE request carrying every question; the app renders a
 *  full-screen modal and submits ONE response with all answers (pi-ask resolves
 *  a flow in a single submit). When `ask` is absent the SDK method/options
 *  drive rendering (future generic prompts). */
export interface AskEnrichmentWire {
  flow_id: string;
  tool_call_id: string | null;
  /** pi-ask RemoteAskSource: "tool" | "answer" | "answer:again" | "ask:replay". */
  source: string;
  title: string | null;
  questions: AskQuestionWire[];
}

/** pi-ask RemoteAskAnswer — one question's answered parts.
 *
 *  CASING EXCEPTION: inside the `ask` envelope the keys mirror pi-ask's own
 *  schema VERBATIM (camelCase: `presentedType`, `requestedType`, `customText`,
 *  `optionNotes`) so the bridge can forward the response to pi-ask's submit
 *  event without a remap pass. The snake_case convention of this protocol
 *  applies at the frame level (`flow_id`, `tool_call_id`, `notify_type`). */
export interface AskAnswerWire {
  values?: string[];
  customText?: string;
  note?: string;
  optionNotes?: Record<string, string>;
}

/** Optional pi-ask enrichment on an extension_ui_response — carries the
 *  structured answer so multi/preview/notes survive the round-trip. */
export type AskResponseEnrichmentWire =
  | {
      flow_id: string;
      kind: "answer";
      mode?: "submit" | "elaborate";
      answers: Record<string, AskAnswerWire>;
    }
  | { flow_id: string; kind: "cancel" };

/** ServerMessage: interactive extension prompt. Mirrors RpcExtensionUIRequest
 *  (select/confirm/input/editor/notify). The `ask` envelope is present when the
 *  prompt originates from a pi-ask flow, carrying the full question schema. */
export type ExtensionUiRequestWire =
  | {
      type: "extension_ui_request";
      id: string;
      method: "select";
      title: string;
      options: string[];
      ask?: AskEnrichmentWire;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "confirm";
      title: string;
      message: string;
      ask?: AskEnrichmentWire;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "input";
      title: string;
      placeholder?: string;
      ask?: AskEnrichmentWire;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "editor";
      title: string;
      prefill?: string;
      ask?: AskEnrichmentWire;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "notify";
      message: string;
      notify_type?: "info" | "warning" | "error";
    };

/** ClientMessage: response to an extension_ui_request. Mirrors
 *  RpcExtensionUIResponse (value / confirmed / cancelled). The `ask` envelope
 *  carries pi-ask's structured answer when the app rendered the rich flow. */
export type ExtensionUiResponseWire =
  | {
      type: "extension_ui_response";
      id: string;
      value: string;
      ask?: AskResponseEnrichmentWire;
    }
  | {
      type: "extension_ui_response";
      id: string;
      confirmed: boolean;
      ask?: AskResponseEnrichmentWire;
    }
  | {
      type: "extension_ui_response";
      id: string;
      cancelled: true;
      ask?: AskResponseEnrichmentWire;
    }
  // Rich pi-ask answer: a client that rendered the full flow from the `ask`
  // envelope submits ONLY the envelope — no value/confirmed/cancelled
  // discriminator (the structured `answers` supersede them). This is the
  // shape the app actually sends for rich submits; routing keys off
  // `ask.kind` before any discriminator is read.
  | {
      type: "extension_ui_response";
      id: string;
      ask: AskResponseEnrichmentWire;
    };

import type { ResetCardKind } from "../plan-usage.js";

export type ClientMessage =
  | { type: "pair_request"; id: string; token: string; device_name: string }
  // Plan/30: optional `images` carry inline base64 attachments (one today).
  // Omitted entirely on text-only messages — the no-image path is unchanged.
  | {
      type: "user_message";
      id: string;
      text: string;
      images?: WireImage[];
      streaming_behavior?: StreamingBehavior;
      /** Plan/109 — one-shot model override: send THIS message with a
       *  different model without changing the session default. The Pi
       *  extension switches the live model, injects the message, then
       *  reverts on turn_end. Omitted on the normal send path. */
      model?: { provider: string; id: string };
    }
  | { type: "queued_message_set"; id: string; text: string }
  | { type: "queued_message_clear"; id: string; target_id?: string }
  | { type: "approve_tool"; id: string; tool_call_id: string; decision: "allow" | "deny" }
  | { type: "cancel"; id: string; target_id: string }
  | { type: "ping"; id: string }
  // Plan/128 — `before` is an opaque backward cursor (the app threads the
  // `next_before` it received). Omitted ⇒ newest N (legacy shape). The
  // server now honors `limit` up to a payload-guard max instead of clamping
  // to the old 30-event window.
  | { type: "session_sync"; id: string; limit?: number; before?: string }
  // Plan/145 — delivery ledger: the app reports the last contiguously applied
  // broadcast `seq` (under `epoch`) so the Pi can replay the missing range from
  // its in-memory journal instead of waiting for a turn-boundary heuristic.
  // Answered with the replayed frames themselves, or one `sync_needed` when
  // the journal can't cover the gap.
  | { type: "report_seq"; id: string; seq: number; epoch: number }
  // Plan/28 — Typed app actions on the paired Pi session. Each carries a
  // structured payload (no string parsing) and gets either `action_ok` or
  // `action_error` back. Visible side-effects (chat output, model change
  // broadcasts, compaction notice) still flow through the normal channels.
  | { type: "session_new"; id: string }
  | { type: "session_shutdown"; id: string; defer_if_busy?: boolean }
  | { type: "session_compact"; id: string }
  | { type: "model_set"; id: string; provider: string; model_id: string }
  | { type: "thinking_set"; id: string; level: ThinkingLevel }
  // Plan/173 — `agent` selects the catalogue: absent/`pi` is Pi's registry
  // (unchanged behaviour); `agy` lists the Antigravity CLI's models of that
  // device. The reply echoes it as `models_list.agent`.
  // Plan/181 — `include_all` bypasses `hidden:true` and unconfigured-AGY
  // filtering on the agent tool surface.
  | { type: "list_models"; id: string; agent?: AgentKind; include_all?: boolean }
  // Plan/107 — on-demand git status snapshot for the session-info dialog.
  // The Pi runs `git status --porcelain=2 --branch` in the session cwd and
  // replies with `git_status_result` (status null when not a git repo).
  | { type: "git_status_request"; id: string }
  // Plan/108 — open a new terminal tab at a project folder (remote `/ps
  // clone`). `cwd` optional (null/omitted → use the session cwd); `runPi`
  // default true launches `pi` in the new tab (plain shell when false).
  // Plan/112 — `worktree_path` reopens an existing tracked worktree (skip
  // creation, just open a terminal there); mutually exclusive with spawning
  // a new one.
  | {
      type: "open_terminal_request";
      id: string;
      cwd?: string | null;
      runPi?: boolean;
      worktree_path?: string | null;
      /** Plan/112b — name for the new worktree's git branch. Validated with
       *  `git check-ref-format`; also drives the worktree folder name
       *  (`<basename>_<sanitized>`). Falls back to `work/<stamp>` when null. */
      branch?: string | null;
      /** Plan/173 — the agent the new terminal runs (default `pi`). `agy`
       *  starts `remote-pi agy` instead; only honored together with `runPi`
       *  (a bare shell has no agent). */
      agent?: AgentKind;
      /** Plan/173 — optional start model for THIS session only (both or
       *  neither). Pi gets `--model <provider>/<id>`; AGY uses `model_id`
       *  alone, because it has no provider half. The session's saved default
       *  model is never changed. */
      provider?: string | null;
      model_id?: string | null;
    }
  // Plan/112 — worktree tracking: list tracked worktrees (optionally
  // filtered by base repo path) and remove one by id.
  | { type: "list_worktrees_request"; id: string; base?: string | null }
  | { type: "remove_worktree_request"; id: string; worktree_id: string }
  // Plan/158 — make the PC FORGET a past session: prune the rooms.json
  // registry entry (the keeper then releases the room on its next sweep, so
  // it stops re-announcing and the phone tile never resurrects) and
  // optionally delete the session's chat-history transcripts under
  // ~/.pi/agent/sessions/<encoded cwd>/. Consolidated with remove_worktree
  // by the app's "Clean up session" flow; served by the device daemon like
  // the other offline-session actions.
  | {
      type: "forget_room_request";
      id: string;
      room_id: string;
      /** Delete the room's transcripts on the PC (opt-in, default false). */
      delete_history?: boolean;
    }
  // Plan/121 — list git projects discovered under the configured roots
  // (served by the always-on device daemon so the phone can show a Projects
  // list with no live pi). The chosen project is then spawned as a worktree
  // via open_terminal_request.
  | { type: "list_projects_request"; id: string }
  // Plan/168 — supervisor-level repair ops for the phone, served by the
  // room keeper (inside the supervisor) when the device daemon's room is
  // dark, and by a still-live device daemon itself (status natively;
  // restart = ack + crash-exit so the supervisor respawns with --continue).
  // This is deliberately OUTSIDE the pi process: a wedged daemon cannot
  // process any in-band verb, so the repair path must not depend on it.
  // Honors `allow_remote_session_control:false` like session control.
  | { type: "daemon_control"; id: string; op: "restart" | "status"; daemon?: string }
  // api.changeLayout — apply a NAMED `.ckp` layout on the PC (Cockpit
  // orchestration). The daemon resolves `layout` (a plain basename, no
  // extension) to a `.ckp` under the configured projects roots and runs the
  // Cockpit CLI's `orchestrate` verb; see actions/change_layout.ts.
  | { type: "change_layout_request"; id: string; layout: string }
  // Plan/124 + plan/152 — bring an offline session back to life in its OWN
  // cwd (no new worktree, no pin). A registry-stored Pi session ID opens a
  // terminal with `pi --session-id <id>`: opened, or created when that
  // session has no file (issue #142). Older rooms open the same visible
  // terminal with `pi --continue` instead of hidden RPC. Both re-announce
  // the same room. `name` scopes custom-named sessions (omit/default → legacy
  // cwd-only room). The request shape is unchanged by plan/152.
  | {
      type: "start_session_request";
      id: string;
      cwd: string;
      name?: string | null;
      /** Plan/173 — the agent to start and its optional one-session model,
       *  with the same meaning as on `open_terminal_request`. */
      agent?: AgentKind;
      provider?: string | null;
      model_id?: string | null;
    }
  // Plan/173 — ask the paired device what it is and which agents it can
  // start (served by the device daemon, so it works with no live pi).
  | { type: "device_info_request"; id: string }
  // Plan/149 — store (or clear, gh_ref null) the GitHub ref for a session
  // room. Served by BOTH the live session extension (when room_id is its own
  // room: updates room_meta + registry) and the device daemon (any other
  // room_id: registry-only write, so the manual link works while the session
  // is offline). `gh_ref.source` is forced to "manual" — this is the only
  // user-driven ingest path.
  | {
      type: "set_session_ref_request";
      id: string;
      room_id: string;
      gh_ref: WireGhRef | null;
      /** Fallback cwd for rooms never registered on the PC (sessions that
       *  predate plan/140): lets the daemon CREATE the registry entry.
       *  Null/omitted for rooms the app knows are registered. */
      cwd?: string | null;
    }
  // Plan/157 — redeem ONE z.ai quota reset card (5h or weekly). Only sent
  // by the app AFTER an explicit confirm dialog, and only offered when the
  // window is exhausted AND cards are available. The extension re-fetches
  // the inventory, picks the earliest-expiring available card, and POSTs
  // with a one-shot requestId (no retry). Reply: plan_reset_card_result.
  | { type: "plan_reset_card_request"; id: string; kind: ResetCardKind }
  // Plan/158 — fetch one chunk of a pushed agent_file (registry sidecar is
  // the source of truth). Answered UNICAST to the sender: one
  // `agent_file_payload` per request (window = 1 — the app sends the next
  // fetch only after this reply), or one `agent_file_error`. `offset` is a
  // raw byte cursor; reply echoes it with `total` (current file size).
  // PROTOCOL.md wire key: `file_id` (snake — the app sends exactly this).
  | { type: "agent_file_fetch"; id: string; file_id: string; offset: number }
  // Plan/100 — interactive extension prompt response (ask_user via pi-ask).
  // Mirrors RpcExtensionUIResponse; the optional `ask` envelope carries
  // pi-ask's structured answer so multi/preview/notes survive the round-trip.
  | ExtensionUiResponseWire;

/**
 * Plan/30 — one inline image attachment on a `user_message`. Mirrors the
 * SDK's `ImageContent` ({@link https }) split across the wire: `data` is the
 * base64-encoded (compressed) image bytes, `mime` its content type
 * (e.g. `"image/jpeg"`). The Pi maps `{ data, mime }` → the SDK's
 * `{ type:"image", data, mimeType }` before handing it to the model.
 */
export interface WireImage {
  /** Base64-encoded image bytes (compressed app-side). */
  data: string;
  /** MIME type, e.g. `"image/jpeg"`. Maps to the SDK's `mimeType`. */
  mime: string;
}

export type Usage = { input_tokens: number; output_tokens: number };

export type KnownErrorCode =
  | "tool_approval_required"
  | "invalid_message"
  | "unsupported_type"
  | "too_large"
  | "rate_limited"
  | "timeout"
  | "internal_error";

// aberto para forward-compat — receivers toleram codes desconhecidos
export type ErrorCode = KnownErrorCode | (string & {});

export type SessionHistoryEvent =
  // Plan/30: `images` replayed in history so a re-sync rebuilds the image
  // bubble (the bytes live in `_messageBuffer`). Omitted on text-only inputs.
  // Plan/178: `origin_id` is the id the app sent in its `user_message`, the
  // one the echo carries. Absent for a row typed in the terminal or sent
  // over RPC, and on every Pi before plan/178. Attached only when known,
  // so the text-only path stays byte-identical.
  | {
      ts: number;
      type: "user_input";
      id: string;
      text: string;
      images?: WireImage[];
      origin_id?: string;
    }
  | {
      ts: number;
      type: "tool_request";
      tool_call_id: string;
      tool: string;
      args: Record<string, unknown>;
    }
  // Plan/172 — NOTE: a `tool_request` event's `ts` is the timestamp of the
  // ASSISTANT MESSAGE that carries the tool call (when that LLM reply started),
  // not the execution start — the SDK records no per-call start. The execution
  // window comes from the matching `tool_result`: start = `ts - duration_ms`.
  // `duration_ms` is replayed from the SDK's `ToolResultMessage.durationMs` and
  // is absent on legacy sessions (older SDK never recorded it).
  | {
      ts: number;
      type: "tool_result";
      tool_call_id: string;
      result?: unknown;
      error?: string;
      duration_ms?: number;
    }
  | {
      ts: number;
      type: "agent_message";
      // Reply context: the id of the user message this answers (stable across
      // re-syncs). NOTE: all text blocks of one turn share this value — it is
      // NOT a unique row key.
      in_reply_to: string;
      // Plan/145 (verification round) — the UNIQUE, stable row key for this
      // text block: `amsg_<message-ts>` / `amsg_<message-ts>_<n>` for the
      // n-th extra block of a multi-block assistant message. Older apps key
      // rows by `in_reply_to` and collapse multi-block turns (first block
      // wins); newer apps prefer `id` when present. Absent only on events
      // from pre-fix extensions.
      id?: string;
      text: string;
      usage?: Usage;
    }
  // Plan/32: a context-compaction marker, replayed in history (survives
  // re-sync like images) so the app re-renders the "context compacted" notice.
  | { ts: number; type: "compaction"; summary: string; tokens_before: number }
  // Plan/158 — a pushed document's reference record (from the per-session
  // file registry sidecar), merged into the history timeline by ts. The app
  // renders an agent_file bubble from metadata and fetches bytes on demand
  // via `agent_file_fetch`. NEVER carries payload data — history wire + app
  // DB stay free of base64 file bytes. PROTOCOL.md wire key: `file_id`.
  | {
      ts: number;
      type: "agent_file_ref";
      file_id: string;
      kind: "markdown" | "text" | "pdf" | "html" | "mermaid" | "file";
      mime?: string;
      name?: string;
      bytes?: number;
      caption?: string;
      allow_network?: boolean;
      /** plan/179 — optional presentation hint; only ever "tab" (kind "html"
       *  whose bytes are a filled bass TAB sheet). Older apps ignore unknown
       *  fields and render the html; new apps route to the TabViewer. */
      viewer?: "tab";
    };

export type ServerMessage =
  | {
      type: "pair_ok";
      in_reply_to: string;
      session_name: string;
      session_started_at: number;
      room_id: string;
      /**
       * Plan/27 Wave A: identifies the host coding agent driving this
       * pi-extension instance. `name` is hardcoded to "Pi coding agent"
       * today; future Pi forks (Claude Code, OpenCode) populate their own
       * here. `version` is the pi-extension `package.json` version.
       * Optional in the wire schema so app-side parsing tolerates older
       * Pi builds that predate this field — every new pairing emits both.
       */
      harness?: { name: string; version: string };
      /**
       * Plan/27 Wave A: `os.hostname()` of the machine the Pi runs on.
       * App displays it in the device list so the user can distinguish
       * two paired PCs that happen to share a nickname or sit in the
       * same project folder.
       */
      hostname?: string;
    }
  | { type: "pair_error"; in_reply_to: string; code: PairErrorCode; message: string }
  | { type: "user_input"; id: string; text: string; streaming_behavior?: StreamingBehavior; ts?: number }
  // Echo of an app-originated user_message, broadcast by the Pi to every
  // connected owner (including the sender). Source-of-truth model: each
  // app waits for this echo to render the message it sent, so all owners
  // see the same session timeline regardless of who typed.
  // Field shape mirrors the inbound ClientMessage `user_message` exactly,
  // and `id` is the sender-provided id — Pi never re-generates it (lets
  // future dedup logic use id as a stable key). See plan/24 W2D fix.
  // Plan/30: `images` echoed back so every owner renders the same image bubble.
  | {
      type: "user_message";
      id: string;
      text: string;
      images?: WireImage[];
      streaming_behavior?: StreamingBehavior;
      /** Plan/109 — echoed so other owners see the one-shot override model. */
      model?: { provider: string; id: string };
      /** Plan/172 — epoch ms on the PI clock when the input was accepted.
       *  The app adopts it over its optimistic send time, so a transcript runs
       *  on one clock. Absent on extensions built before plan/172 (the app
       *  then keeps the phone's send time). */
      ts?: number;
    }
  | { type: "queued_message_state"; id?: string; text?: string; items?: QueuedMessageItem[] }
  | { type: "steer_consumed"; id: string }
  // Plan/189 — a Stop returns the messages the phone saw echoed as queued
  // (follow-ups behind the stopped turn, messages held for a compaction):
  // they did not run and will not. The app takes their bubbles out of the
  // transcript and puts an attachment (`images`) back in the composer.
  // Additive: an older app ignores the unknown type.
  | {
      type: "queued_returned";
      reason: "stopped";
      items: { id: string; text: string; images?: WireImage[] }[];
    }
  // Plan/172 — `ts` is the reply START: the SDK's assistant-message timestamp,
  // identical for every chunk of one LLM message and equal to the `ts` the
  // same block carries when replayed as an `agent_message`. The app stamps
  // its streamed row with the first chunk's value. Absent on pre-172 extensions.
  | { type: "agent_chunk"; in_reply_to: string; delta: string; ts?: number }
  // Reconciliation fallback (2026-08-22, "final answer never renders"): `text`
  // carries the turn's CUMULATIVE streamed text (same accumulator the daemon
  // replays for mid-run attaches — `_turnText`). Omitted when the turn
  // produced no text (tool-only turns). Receivers that streamed the turn live
  // use it only to heal a lost TAIL (their local text must be a prefix); it
  // is authoritative for nothing else — session_history remains the replay
  // source of truth.
  | { type: "agent_done"; in_reply_to: string; usage?: Usage; text?: string }
  | { type: "agent_message"; in_reply_to: string; text: string; usage?: Usage }
  // Plan/114 — image the agent pushes to the user from a file in the repo.
  // Triggered by the `show_image` tool (see src/index.ts `_registerShowImageTool`).
  // The bytes travel inline base64 to every connected owner so each device
  // renders the same bubble + viewer; the tool_result back to the model carries
  // ONLY metadata (never bytes) — same context-hygiene discipline as plan/49.
  // Relay is unchanged (opaque `ct`); `agent_image` is a live broadcast, not
  // replayed via `session_history` (plan/114 risk #2). Anchored to the turn via
  // `in_reply_to` like `agent_chunk`/`agent_done`.
  | {
      type: "agent_image";
      id: string;
      in_reply_to: string;
      image: WireImage;
      /** Repo path the agent read from (display only). */
      path?: string;
      /** Optional caption shown under the bubble and as the viewer title. */
      caption?: string;
      width?: number;
      height?: number;
    }
  // Plan/126 — LEGACY (plan/158 flipped the live push to metadata-only):
  // an inline-base64 document broadcast, emitted only by PRE-158 extensions.
  // New extensions emit `agent_file_ref` instead; new apps keep parsing this
  // shape so a new app paired against an old extension still opens files.
  // Triggered by the `show_file` tool. `kind` drives which viewer the app
  // opens. `allow_network` is HTML-only: when true the WebView sandbox
  // permits remote resources; default (absent/false) blocks all network
  // (JS still runs inline).
  | {
      type: "agent_file";
      id: string;
      in_reply_to: string;
      kind: "markdown" | "text" | "pdf" | "html" | "mermaid" | "file";
      /** Base64-encoded raw file bytes. Text kinds are valid UTF-8. */
      data: string;
      /** Original MIME for display/save (text/markdown, text/plain, text/html,
       *  application/pdf, text/vnd.mermaid). */
      mime?: string;
      /** Repo path the agent read from (display / save name). */
      path?: string;
      /** Optional caption shown under the bubble and as the viewer title. */
      caption?: string;
      /** Raw file size in bytes. */
      size?: number;
      /** HTML only: when true the app's WebView allows remote resources
       *  (scripts/images/fetch/ws). Absent/false = sandboxed (JS runs, network
       *  blocked). Ignored for non-html kinds. */
      allow_network?: boolean;
    }
  // Plan/158 — metadata-only live push for a `show_file` document (replaces
  // the inline-base64 `agent_file` broadcast). The app renders the bubble
  // from metadata and fetches bytes on demand via `agent_file_fetch`.
  // Broadcast + ledger-stamped like every session frame, so journal replay
  // re-delivers it to owners that attach mid-turn. `id` == `file_id` (stable
  // dedupe key across live + journal replay + history merge). PROTOCOL.md
  // wire key: `file_id` — the app parses `j['file_id']` STRICTLY, so a
  // camelCase `fileId` here throws at decode and the card never renders
  // (plan/162 investigation, 2026-11-07).
  | {
      type: "agent_file_ref";
      id: string;
      in_reply_to: string;
      file_id: string;
      ts: number;
      kind: "markdown" | "text" | "pdf" | "html" | "mermaid" | "file";
      mime?: string;
      /** Basename of the pushed path (display / save name). */
      name?: string;
      /** Raw file size in bytes. */
      bytes?: number;
      caption?: string;
      /** HTML only: when true the WebView sandbox permits remote resources. */
      allow_network?: boolean;
      /** plan/179 — optional presentation hint, only ever "tab" (a filled
       *  bass TAB sheet pushed as kind "html"). Old apps ignore the unknown
       *  field and open the same bytes in the plain HtmlViewer (the page's
       *  own controls still work); new apps open the TabViewer with the
       *  native gesture bridge. NEVER a new decode-time kind. */
      viewer?: "tab";
    }
  // Plan/158 — one raw chunk (≤ 1 MiB before base64) of a pushed file,
  // answering a specific `agent_file_fetch`. UNICAST to the requesting peer:
  // never broadcast, never journaled (per-sender query answer, like
  // `session_history` — a stamp would look like a stream gap).
  | {
      type: "agent_file_payload";
      in_reply_to: string;
      file_id: string;
      /** Raw byte offset this chunk serves (echoes the request). */
      offset: number;
      /** Current file size in bytes (progress total + change detection). */
      total: number;
      /** Base64-encoded raw chunk bytes. */
      data: string;
      /** False on the final chunk. */
      more: boolean;
    }
  // Plan/158 — a fetch that could not be served. Codes: `not_found`
  // (unknown fileId / no registry), `gone` (file deleted), `changed`
  // (mtime/size differ from the push-time registry entry — covers both
  // pre-serve and mid-read mutations), `busy` (a fetch is already in flight
  // on this channel — client retries once after a short delay).
  | {
      type: "agent_file_error";
      in_reply_to: string;
      file_id: string;
      code: "not_found" | "gone" | "changed" | "busy";
    }
  // Plan/32: pushed after a context compaction (live, and replayed on history
  // re-sync). `tokens_before` is the pre-compaction token count.
  | { type: "compaction"; summary: string; tokens_before: number; ts?: number }
  // Plan/172 — live tool timing, all on the PI clock (absent on pre-172
  // extensions; the app then falls back to frame-arrival time):
  //   `ts`       — when the tool STARTED executing (`tool_execution_start`).
  //   `reply_ts` — when the LLM reply that issued this call started (the SDK's
  //                assistant-message timestamp; the same value the call's
  //                replayed `tool_request` event carries as `ts`). Omitted when
  //                no assistant message is in flight (e.g. a synthetic pair).
  | {
      type: "tool_request";
      tool_call_id: string;
      tool: string;
      args: Record<string, unknown>;
      ts?: number;
      reply_ts?: number;
    }
  // Plan/172 — `ts` = when the tool FINISHED (`tool_execution_end`);
  // `duration_ms` = wall time of `execute()` on a monotonic clock, omitted when
  // the tool did not run. A replayed tool_result carries the same two fields,
  // so the app derives start/end/duration identically live and after a re-sync.
  | {
      type: "tool_result";
      tool_call_id: string;
      result?: unknown;
      error?: string;
      ts?: number;
      duration_ms?: number;
    }
  | { type: "error"; in_reply_to?: string; code: ErrorCode; message: string }
  | { type: "cancelled"; in_reply_to: string; target_id: string }
  | { type: "pong"; in_reply_to: string }
  | { type: "bye"; reason: ByeReason }
  | {
      type: "session_history";
      in_reply_to: string;
      session_started_at: number;
      events: SessionHistoryEvent[];
      eos: boolean;
      truncated: boolean;
      // Plan/128 — cursor pagination for durable full-history paging.
      // `next_before` is the cursor to send back to fetch the page OLDER than
      // this one (omitted when nothing older remains). `has_more` is the
      // boolean form of `truncated`. Both optional for back-compat with older
      // clients/servers; `truncated` mirrors `has_more`.
      next_before?: string;
      has_more?: boolean;
      // Plan/145 — the room's ledger seq at snapshot time. The app re-baselines
      // its contiguous-applied cursor to this after merging the history, which
      // closes the sync race: a frame broadcast DURING the sync computation is
      // either inside the snapshot (its live copy is dropped by the seq rule)
      // or applies cleanly as `current_seq + 1`.
      current_seq?: number;
    }
  // Plan/28 — Replies for typed app actions.
  // `action_ok` / `action_error` carry the original `ActionName` so the
  // app can demultiplex by action type rather than having to remember
  // every in-flight request id.
  // `models_list` is the response to a `list_models` request; the optional
  // `current` echoes the model the Pi is using right now so the app can
  // highlight the selected row without a second round-trip.
  | { type: "action_ok"; in_reply_to: string; action: ActionName; result?: DaemonControlResult }
  | { type: "action_error"; in_reply_to: string; action: ActionName; error: string }
  // Plan/173 — `agent` is present when the request asked for a catalogue
  // other than Pi's (absent = Pi's registry, the original shape).
  // Plan/181 — optional `agy_models`, `agy_available`, and hidden counts carry
  // curated AGY models alongside Pi on agent-tool `list_models()` calls.
  | {
      type: "models_list";
      in_reply_to: string;
      models: WireModel[];
      current?: WireModel;
      agent?: AgentKind;
      agy_models?: WireModel[];
      agy_available?: boolean;
      agy_hidden_count?: number;
      pi_hidden_count?: number;
    }
  // Plan/173 — reply to `device_info_request`. `ok` is false only when the
  // device could not describe itself; then `agents` is empty, `host` is
  // absent and `message` says why. Nothing is stored at pairing time, so the
  // app re-reads this whenever it needs the device picker.
  | {
      type: "device_info_result";
      in_reply_to: string;
      ok: boolean;
      host?: WireDeviceHost;
      agents: AgentKind[];
      /** The pi-extension version running on the device. */
      version: string;
      message?: string;
    }
  // Plan/107 — Reply to `git_status_request`. `status` is null when the cwd
  // isn't a git repo or git is unavailable.
  | { type: "git_status_result"; in_reply_to: string; status: WireGitStatus | null }
  // Plan/157 — answer to plan_reset_card_request. `remaining` = cards of
  // the kind still available after the attempt (0 when it failed and the
  // inventory said none left). `message` carries the provider error text on
  // failure, null on success.
  | {
      type: "plan_reset_card_result";
      in_reply_to: string;
      ok: boolean;
      kind: ResetCardKind;
      remaining: number;
      message: string | null;
    }
  // Plan/108 — Reply to `open_terminal_request`. `ok` is false when the
  // platform is unsupported, the path is missing, or the launcher failed.
  // `method` describes what was launched: "wt" (Windows Terminal tab),
  // "window" (console-window fallback), "tmux" (detached tmux session on a
  // Termux host, plan/173), or "none" (never spawned).
  | {
      type: "open_terminal_result";
      in_reply_to: string;
      ok: boolean;
      message: string;
      method?: "wt" | "window" | "tmux" | "none";
      /** Plan/112 — the newly-created worktree (absent on reopen / failure). */
      worktree?: WireWorktree;
    }
  // Plan/112 — worktree tracking replies.
  | {
      type: "list_worktrees_result";
      in_reply_to: string;
      ok: boolean;
      worktrees: WireWorktree[];
    }
  | {
      type: "remove_worktree_result";
      in_reply_to: string;
      ok: boolean;
      message: string;
    }
  // Plan/158 — reply to forget_room_request. `registry_removed` is false when
  // the room was never registered (idempotent retry — still ok:true). The
  // history fields are present only when `delete_history` was requested:
  // `history_removed` says whether anything was deleted, `history_note`
  // spells out what happened ("deleted" / "kept: <reason>") so the app can
  // toast the truth instead of guessing.
  | {
      type: "forget_room_result";
      in_reply_to: string;
      ok: boolean;
      message: string;
      registry_removed: boolean;
      history_removed?: boolean;
      history_note?: string;
    }
  // Plan/121 — reply to list_projects_request. `ok:false` only if discovery
  // itself threw (best-effort; an empty list is a valid, ok:true answer).
  | {
      type: "list_projects_result";
      in_reply_to: string;
      ok: boolean;
      projects: WireProject[];
      message?: string;
    }
  // api.changeLayout — reply to change_layout_request. `created`/`skipped`
  // mirror the Cockpit orchestrate report (panes created vs. merged away
  // because a tab of the same name already existed). `ok:false` + `message`
  // for unknown layout name, Cockpit CLI missing, or Cockpit not running.
  | {
      type: "change_layout_result";
      in_reply_to: string;
      ok: boolean;
      created: string[];
      skipped: string[];
      message?: string;
    }
  // Plan/124 — reply to start_session_request. `room_id` is the room the
  // spawned pi will (re)announce = roomIdFor(cwd, name); the app can sanity-
  // check it against the tapped tile's room. `ok:false` (with `message`)
  // when the supervisor is offline or the cwd is invalid.
  | {
      type: "start_session_result";
      in_reply_to: string;
      ok: boolean;
      room_id?: string;
      message?: string;
    }
  // Plan/149 — reply to set_session_ref_request.
  | {
      type: "set_session_ref_result";
      in_reply_to: string;
      ok: boolean;
      message?: string;
    }
  // Plan/145 — the journal cannot cover the client's reported gap (the
  // missing frames fell out of the ring) or the epoch moved on: the app must
  // fall back to a full `session_sync`.
  | { type: "sync_needed"; reason: "epoch" | "overflow" }
  // Plan/100 — interactive extension prompt (ask_user via pi-ask). Mirrors
  // RpcExtensionUIRequest (select/confirm/input/editor/notify); the optional
  // `ask` envelope carries pi-ask's full question so the app renders richly.
  | ExtensionUiRequestWire
  // Plan/170 — pending-ask fanout. Broadcast ONLY in the `device` room by
  // the device daemon's extension (on a $rp_control ask_notice envelope from
  // the asking session over the UDS mesh): tells the phone that session
  // `room_id` has an open (or just cleared) ask flow the app is not attached
  // to. A HINT, never the source of truth — the sheet itself still comes
  // from the session room's own session_sync replay. Journaled by the
  // plan/145 ledger like every _broadcastToActive frame, so a phone that
  // re-attaches to the device room later catches up via report_seq.
  | {
      type: "pending_ask";
      /** The asking session's App↔Pi room id. */
      room_id: string;
      /** pi-ask flow id — dedupe key together with room_id. */
      flow_id: string;
      /** true = flow opened; false = cleared (answered/cancelled/disposed). */
      open: boolean;
      /** Human title for the notification (the flow's title, when present). */
      title?: string;
      /** Number of questions in the flow, when known. */
      question_count?: number;
      /** Sender timestamp (ms) — display/ordering aid only. */
      ts: number;
    };

/**
 * Plan/28 — Stable names for the typed actions the app can request. Kept
 * as a closed string union so a switch in either side gets exhaustiveness
 * checking from the compiler. `daemon_control` (plan/168) is supervisor-
 * level, not a session action, but rides the same reply channel so the
 * app demultiplexes identically.
 */
export type ActionName =
  | "session_new"
  | "session_shutdown"
  | "session_compact"
  | "model_set"
  | "thinking_set"
  | "daemon_control";

// ── Plan/168 — device-daemon repair from the phone ──────────────────────────

/** One fleet row in a `daemon_control {op:"status"}` result. Mirrors the
 *  supervisor's DaemonInfo (control_protocol.ts) plus the relay-side
 *  freshness the watchdog also uses. */
export interface DaemonControlStatusRow {
  id: string;
  cwd: string;
  state: "running" | "stopped" | "starting" | "crashed";
  pid?: number;
  uptime_s?: number;
  restart_count?: number;
  /** Seconds since the room registry last saw this daemon's room
   *  (`rooms.json` lastSeenAt, refreshed by the daemon's 60 s heartbeat —
   *  plan/168 step 4). Missing when the registry has no entry. */
  last_seen_age_s?: number;
}

/** Payload on `action_ok` for `daemon_control` replies. */
export type DaemonControlResult =
  | {
      op: "restart";
      daemon: string;
      /** True when the supervisor killed + respawned the daemon. False with
       *  a `note` when it refused (e.g. a registry entry shadows the device
       *  daemon's home cwd). */
      restarted: boolean;
      pid?: number;
      note?: string;
    }
  | { op: "status"; daemons: DaemonControlStatusRow[] };

// ── Plan/161 — agent mesh session control ────────────────────────────────────

/**
 * Plan/161 — the plan/28 typed-action ClientMessage variants the mesh
 * control path can execute on a peer. `session_shutdown` joined in
 * plan/166 (with `defer_if_busy:true` — see the variant above); only
 * `thinking_set` stays app-only. The Pi-side dispatch
 * (`_dispatchSessionAction` in main.ts) synthesizes members of this union
 * with a fresh `id` taken from the control envelope, so the app path and
 * the agent path run IDENTICAL code.
 */
export type SessionActionMessage =
  | Extract<ClientMessage, { type: "session_new" }>
  | Extract<ClientMessage, { type: "session_compact" }>
  | Extract<ClientMessage, { type: "model_set" }>
  | Extract<ClientMessage, { type: "list_models" }>
  | Extract<ClientMessage, { type: "session_shutdown" }>;

/** Ops a `$rp_control` envelope may request (plan/161; shutdown added in
 *  plan/166). The five session ops map 1:1 onto `SessionActionMessage`
 * variants; `spawn_worktree` reuses the plan/108 worktree machinery and has
 * no ClientMessage counterpart. */
export type RpControlOp =
  | "session_compact"
  | "session_new"
  | "model_set"
  | "list_models"
  | "session_shutdown"
  | "spawn_worktree"
  | "ask_notice";

/** Envelope body an agent sends to control another peer's session. Carried
 *  by ordinary `agent_send`/`peer.request`; the TARGET's extension
 *  intercepts it in `peer.onMessage` BEFORE conversational delivery — a
 *  control envelope never enters the target's LLM context. */
export interface RpControlRequest {
  $rp_control: {
    op: RpControlOp;
    /** model_set only. */
    provider?: string;
    /** model_set only. */
    model_id?: string;
    /** spawn_worktree only: branch to create (default `work/<stamp>`). */
    branch?: string;
    /** spawn_worktree only: base repo (default: the target's session cwd). */
    base?: string;
    /** spawn_worktree only (plan/167): spawn a HEADLESS worker — a
     *  transient `pi --mode rpc` child under the Piper supervisor instead of
     *  a visible terminal. Requires the supervisor to be running. */
    headless?: boolean;
    /** spawn_worktree only: the thinking level the new Pi is started with
     *  (`pi --thinking <level>`), one of `SPAWN_THINKING_LEVELS`. Valid
     *  without a model: Pi clamps it to the model it picks. Pi only — AGY
     *  has no thinking flag, so the combination is refused. */
    thinking?: SpawnThinkingLevel;
    /** ask_notice only (plan/170): true = flow opened, false = cleared. */
    open?: boolean;
    /** ask_notice only: the asking session's App↔Pi room id. */
    room_id?: string;
    /** ask_notice only: the pi-ask flow id (dedupe key with room_id). */
    flow_id?: string;
    /** ask_notice only: human title for the notification. */
    title?: string;
    /** ask_notice only: number of questions in the flow. */
    question_count?: number;
    /** Plan/173 — `list_models`: which catalogue (`agy` = the Antigravity CLI
     *  on the target). `spawn_worktree`: which agent to start in the new
     *  worktree (`agy` cannot be combined with `headless`). Absent = Pi (plus
     *  configured AGY on plan/181 `list_models`). */
    agent?: AgentKind;
    /** Plan/181 — `list_models` only: include explicitly hidden models and
     *  unconfigured AGY models that are filtered out by default. */
    include_all?: boolean;
  };
}

/** Reply body for a `$rp_control` request, sent as a normal envelope with
 *  `re=<request-id>`. Mirrors `action_ok`/`action_error`/`models_list`
 *  semantics; `path`/`branch`/`message` carry the spawn result. Tagged with
 *  `rp_control_result` so it can never be confused with conversational
 *  content. */
export interface RpControlResult {
  rp_control_result: {
    ok: boolean;
    action: RpControlOp;
    error?: string;
    /** list_models only. */
    models?: WireModel[];
    /** list_models only. */
    current?: WireModel;
    /** Plan/181 — list_models only: agent catalogue echo (`"agy"` when AGY-only). */
    agent?: AgentKind;
    /** Plan/181 — list_models only: curated AGY models alongside Pi when agent was omitted. */
    agy_models?: WireModel[];
    /** Plan/181 — list_models only: true when AGY CLI is installed on the host. */
    agy_available?: boolean;
    /** Plan/181 — list_models only: count of unconfigured/hidden AGY models filtered out. */
    agy_hidden_count?: number;
    /** Plan/181 — list_models only: count of explicitly hidden Pi models filtered out. */
    pi_hidden_count?: number;
    /** spawn_worktree only. */
    message?: string;
    /** spawn_worktree only: the worktree path (terminal runs `pi` there). */
    path?: string;
    /** spawn_worktree only: the branch created/reused. */
    branch?: string;
    /** ask_notice only (plan/171): ledger seq + epoch of the broadcast
     *  `pending_ask` frame (absent when the daemon has no started session, so
     *  the frame travelled unstamped) and the number of owner channels it
     *  reached. The sender logs them as its audit trail. */
    seq?: number;
    epoch?: number;
    recipients?: number;
  };
}

/** Model token guard (plan/161): charset-safe provider/model ids that may
 *  be interpolated into `pi --model <provider>/<id>` command lines and mesh
 *  envelopes. Single source — main.ts (spawn), session/control_tools.ts
 *  (client-side pre-check) and mcp/mesh_server.ts (MCP pre-check) all
 *  import it; nothing may grow a local copy (ai-review #107 r4). The
 *  lookahead rejects `..` segments so no path-like id (e.g. `a/../../x`)
 *  reaches a CLI flag (ai-review #107 r6). */
export const SAFE_MODEL_TOKEN = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

/** The thinking levels a spawned Pi may be STARTED with. This is the CLI's
 *  `--thinking` set, which has one level more than the wire `ThinkingLevel`
 *  below: Pi clamps the level to the model's capabilities itself, so a spawn
 *  passes every level the CLI accepts and lets Pi decide. Not the app's
 *  control: the wire type stays at its six buttons. */
export const SPAWN_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type SpawnThinkingLevel = (typeof SPAWN_THINKING_LEVELS)[number];

/** Narrow an arbitrary value to a spawn thinking level. Absent and null mean
 *  "none" (the session's own default); anything else must be one of the CLI's
 *  levels, or the spawn is refused rather than started with a typo level. */
export function parseSpawnThinking(raw: unknown): { ok: true; level: SpawnThinkingLevel | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, level: null };
  if (typeof raw !== "string" || !(SPAWN_THINKING_LEVELS as readonly string[]).includes(raw)) {
    return {
      ok: false,
      message: `unknown thinking level ${JSON.stringify(raw)} (expected one of ${SPAWN_THINKING_LEVELS.join(", ")})`,
    };
  }
  return { ok: true, level: raw as SpawnThinkingLevel };
}

/** Why a spawn cannot start AGY with a thinking level. One text for every
 *  surface that refuses the combination (the Pi tool, the MCP tool, the
 *  spawn itself, the command builder), so a reader greps one string. */
export const AGY_THINKING_PROBLEM =
  "spawn_worktree cannot start AGY with a thinking level (AGY has no thinking flag); omit thinking.";

/**
 * Plan/28 — Mirror of the SDK's `ThinkingLevel` (defined in
 * `@earendil-works/pi-agent-core/types`). Re-declared locally so the wire
 * protocol owns its own enum and we don't leak SDK-internal types onto
 * the app's network surface.
 *
 * Note: `"xhigh"` is only honored by select model families — the SDK uses
 * each `Model.thinkingLevelMap` to decide if the requested level is
 * supported, falling back to a sensible neighbour when not. The app
 * surfaces all 6 buttons but can grey out unsupported ones using the
 * model's metadata if the picker fetches it later.
 */
export type ThinkingLevel =
  | "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

/**
 * Plan/28 — Wire shape for one model entry in the app's model picker.
 *
 * Subset of the SDK's `Model<Api>` interface — only the fields the app
 * actually renders. Cost / max-tokens / API class are left off the wire
 * deliberately; if the app's picker grows to need them, they get added
 * here and to the handler's mapping in `index.ts` in one diff.
 */
/** Plan/181 — user-configured strength tier from `~/.pi/piper/models.json`. */
export type ModelTier = "fast" | "mid" | "strong" | "frontier";

export interface WireModel {
  /** Stable identifier inside the provider's catalog. E.g. `"claude-opus-4-7"`. */
  id: string;
  /** Display name for the picker row. E.g. `"Claude Opus 4.7"`. */
  name: string;
  /** Provider slug. E.g. `"anthropic"`, `"openai"`. */
  provider: string;
  /** Whether the model supports the thinking surface (`reasoning: true`
   *  in the SDK). Useful so the app can decide whether the thinking
   *  segmented control should be enabled when this model is selected. */
  reasoning: boolean;
  /** Context window in tokens, for display in the picker subtitle. */
  context_window: number;
  /** Plan/30: true when the model accepts image input (SDK `Model.input`
   *  includes `"image"`). The app uses it to enable/disable the attach
   *  button — a text-only model greys out image attachments. */
  vision: boolean;
  /** Plan/181 — optional strength tier (`fast` | `mid` | `strong` | `frontier`). */
  tier?: ModelTier;
  /** Plan/181 — optional role/capability tags (e.g. `["coding", "review"]`). */
  tags?: string[];
  /** Plan/181 — optional short user note (e.g. `"17-01 UTC flat-rate"`). */
  note?: string;
  /** Plan/181 — optional UTC availability window (`"HH-HH"`, end exclusive). */
  window_utc?: string;
  /** Plan/181 — live evaluation of `window_utc` (`false` = outside window now). */
  in_window?: boolean;
}

/**
 * Plan/107 — Git status snapshot of the session cwd (the same data
 * pi-posh-git renders in its footer). Computed on demand by the
 * pi-extension; the app shows it in session subtitles and uses its repository
 * identity to group Home tiles.
 */
export interface WireGitStatus {
  branch: string;
  /** Remote owner/repository slug, or the local repository folder name. */
  repository: string | null;
  upstream: string | null;
  aheadBy: number;
  behindBy: number;
  upstreamGone: boolean;
  indexAdded: number;
  indexModified: number;
  indexDeleted: number;
  indexUnmerged: number;
  workingAdded: number;
  workingModified: number;
  workingDeleted: number;
  workingUnmerged: number;
  stashCount: number;
}

/**
 * Plan/112 — one tracked git worktree created by "Open terminal". The
 * pi-extension persists these in `~/.pi/piper/worktrees.json` so the app
 * can list / reopen / remove them. `id` == the stamp == the folder name ==
 * the `work/<id>` branch suffix.
 */
export interface WireWorktree {
  id: string;
  base: string;
  path: string;
  branch: string;
  created_at: string;
}

/**
 * Plan/121 — one discovered git project (main repo) for the phone's Projects
 * list. `path` is the repo root; `name` is `basename(path)` (display name).
 */
export interface WireProject {
  path: string;
  name: string;
}

/**
 * Plan/149 — one GitHub ref slot (a PR or an Issue number + URL).
 * `state` (open|closed|merged) is only known when the ref came from
 * `gh pr view`; manual / chat-sourced refs carry null.
 */
export interface WireGhRefSlot {
  number: number;
  url?: string | null;
  state?: string | null;
}

/**
 * Plan/149 — the GitHub ref linked to a session (`room_meta.gh_ref`, and
 * mirrored in the plan/140 rooms registry). Both slots are kept; the PR
 * wins the display. `source` records how it got here and drives the
 * ingest precedence manual > gh > chat-suggestion.
 */
export interface WireGhRef {
  pr?: WireGhRefSlot | null;
  issue?: WireGhRefSlot | null;
  /** "manual" | "gh" | "chat" — opaque to the relay. */
  source?: string | null;
}

/**
 * Plan/149 — session activity counters (`room_meta.stats`). Counted in the
 * extension (turns on agent_end, user_msgs on message_end role=user) and
 * pushed only at turn boundaries. The rooms registry is the durable source;
 * this is the live view.
 */
export interface WireSessionStats {
  turns: number;
  user_msgs: number;
}

export type ByeReason = "peer_stop" | "session_replaced" | "shutdown";

/**
 * Plan/145 — a broadcast frame after stamping in `_broadcastToActive`.
 *
 * Stamping contract:
 * - ONLY owner-bound broadcasts (frames fanned out via `_broadcastToActive`,
 *   including the extension-ui bridge trampoline) carry `seq`/`epoch`.
 * - Per-sender query answers (`session_history`, `pendingRequests()` replays,
 *   attach-time queued state, `pair_ok`, …) are NEVER stamped: they are not
 *   stream members, so a stamp would look like a gap to the receiver.
 * - `seq` is a per-room monotone int starting at 1; `epoch` is
 *   `ext.sessionStartedAt` (already the app's Pi-restart detector). A session
 *   reset restamps the epoch and restarts the seq at 1.
 * - Old extensions don't stamp (both keys absent) and old apps ignore the
 *   keys: the ledger degrades gracefully to the pre-145 heuristic healers.
 */
export type JournaledFrame = ServerMessage & { seq: number; epoch: number };
