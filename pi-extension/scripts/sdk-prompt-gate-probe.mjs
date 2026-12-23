// SDK probe for plan/189: what the real Pi SDK does with a prompt that an
// extension hands over while a run is active, at agent_end, and around a
// manual compaction. The extension hands app messages to the SDK through
// `pi.sendUserMessage()`, which reports a refused prompt to its host only.
// This probe is how the facts in plan/189 were established.
//
//   cd pi-extension && node scripts/sdk-prompt-gate-probe.mjs [sdkRoot]
//
// `sdkRoot` defaults to the installed copy in node_modules. Pass the path of
// another install to compare versions. It is a manual tool: not part of the
// build or the test run.
//
// Parts A to G call the SDK the way the extension used to and does now.
// Part X runs the built extension itself against the real SDK, so it needs
// `pnpm build` first and is skipped without `dist/`.
//
// It runs fully isolated: a temporary agent dir and cwd, in-memory settings
// and session, no tools, no discovered extension, a fake provider that
// answers locally. Nothing under the real ~/.pi is read or written.

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const sdkRoot = resolve(
  process.argv[2] ?? join(here, "..", "node_modules", "@earendil-works", "pi-coding-agent"),
);
const sdk = (p) => import(pathToFileURL(join(sdkRoot, p)).href);

const scratch = mkdtempSync(join(tmpdir(), "plan189-sdk-probe-"));
process.env.PI_CODING_AGENT_DIR = scratch;
for (const key of Object.keys(process.env)) {
  if (key.startsWith("REMOTE_PI_")) delete process.env[key];
}

const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } =
  await sdk("dist/index.js");
// pi-ai sits inside the SDK's package on a flat (global npm) install, and
// next to its real location in the pnpm virtual store.
const sdkReal = realpathSync(sdkRoot);
const piAi = [
  join(sdkRoot, "node_modules", "@earendil-works", "pi-ai"),
  join(sdkReal, "..", "pi-ai"),
].find((dir) => existsSync(join(dir, "dist", "index.js")));
if (!piAi) throw new Error(`pi-ai not found next to ${sdkRoot}`);
const { createAssistantMessageEventStream } = await import(
  pathToFileURL(join(piAi, "dist", "index.js")).href
);

const pkg = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8"));
console.log(`# SDK ${pkg.version}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (s) => JSON.stringify(String(s).slice(0, 46));

// Which model calls to hold open, so a prompt can be handed over mid-run.
let holdPredicate = null; // (lastUserText) => boolean
let held = null; // { promise, release } | null

function fakeStream(model, context) {
  const stream = createAssistantMessageEventStream();
  const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
  const content = Array.isArray(lastUser?.content)
    ? lastUser.content
    : [{ type: "text", text: String(lastUser?.content ?? "") }];
  const text = content.filter((c) => c.type === "text").map((c) => c.text).join("|");
  const images = content.filter((c) => c.type === "image").length;
  const reply = `ack(${text.slice(0, 36)};img=${images})`;
  (async () => {
    await sleep(5);
    if (held && holdPredicate?.(text)) await held.promise;
    const base = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
    };
    const usage = {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const withText = { ...base, content: [{ type: "text", text: reply }], usage };
    stream.push({ type: "start", partial: { ...base, content: [], usage, stopReason: "pending" } });
    stream.push({
      type: "text_start",
      contentIndex: 0,
      partial: { ...base, content: [{ type: "text", text: "" }], usage, stopReason: "pending" },
    });
    stream.push({
      type: "text_delta",
      contentIndex: 0,
      delta: reply,
      partial: { ...withText, stopReason: "pending" },
    });
    stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: { ...withText, stopReason: "pending" } });
    stream.end({ ...withText, stopReason: "stop" });
  })();
  return stream;
}

// A valid 1x1 transparent PNG: the SDK keeps it as an image block.
const IMAGE = {
  type: "image",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  mimeType: "image/png",
};
const content = (text) => [{ type: "text", text }, IMAGE];

/** One isolated session with a logging inline extension. */
async function run(name, hooks = {}, extraFactories = []) {
  console.log(`\n=== ${name} ===`);
  let piRef = null;
  const errors = [];
  const fired = new Set();
  // A hook fires once per session, so one that starts another run cannot loop.
  const once = (key, fn) => (...args) => {
    if (fired.has(key)) return;
    fired.add(key);
    fn(...args);
  };
  const say = (s) => console.log("  " + s);
  const factory = (pi) => {
    piRef = pi;
    pi.registerProvider("probe189", {
      name: "Probe 189",
      baseUrl: "http://127.0.0.1:9",
      apiKey: "probe-key",
      api: "probe-189",
      models: [{
        id: "fake",
        name: "Fake",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 8192,
      }],
      streamSimple: fakeStream,
    });
    // What the extension's gate reads: both are live on a real ctx.
    const idle = (ctx) =>
      `idle=${typeof ctx?.isIdle === "function" ? ctx.isIdle() : "?"} signal=${ctx?.signal ? "yes" : "none"}`;
    const userInfo = (m) => {
      const blocks = Array.isArray(m.content) ? m.content : [];
      return `text=${short(blocks.filter((b) => b.type === "text").map((b) => b.text).join("|"))} images=${blocks.filter((b) => b.type === "image").length}`;
    };
    pi.on("input", (e) =>
      say(`input text=${short(e.text)} images=${e.images?.length ?? 0} behavior=${e.streamingBehavior} source=${e.source}`));
    pi.on("before_agent_start", (e, ctx) => say(`before_agent_start images=${e.images?.length ?? 0} ${idle(ctx)}`));
    pi.on("agent_start", (e, ctx) => say(`agent_start ${idle(ctx)}`));
    pi.on("turn_start", (e, ctx) => say(`turn_start ${idle(ctx)}`));
    pi.on("turn_end", (e, ctx) => say(`turn_end ${idle(ctx)}`));
    pi.on("message_start", (e) => {
      if (e.message.role === "user") say(`message_start USER ${userInfo(e.message)}`);
    });
    pi.on("agent_end", (e, ctx) => {
      say(`agent_end ${idle(ctx)}`);
      hooks.onAgentEnd?.(pi, ctx, say, once);
    });
    pi.on("agent_settled", (e, ctx) => {
      say(`agent_settled ${idle(ctx)}`);
      hooks.onSettled?.(pi, ctx, say, once);
    });
    pi.on("session_before_compact", (e, ctx) => say(`session_before_compact reason=${e.reason} ${idle(ctx)}`));
    pi.on("session_compact", (e, ctx) => {
      say(`session_compact ${idle(ctx)}`);
      hooks.onSessionCompact?.(pi, ctx, say, once);
    });
    pi.on("session_compact_failed", (e, ctx) =>
      say(`session_compact_failed ${short(e.errorMessage ?? "")} aborted=${e.aborted} ${idle(ctx)}`));
  };
  // keepRecentTokens 1 lets a two-message session compact at all.
  const settings = {
    compaction: { keepRecentTokens: 1, reserveTokens: 1 },
    images: { autoResize: false },
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd: scratch,
    agentDir: scratch,
    settingsManager: SettingsManager.inMemory(settings),
    extensionFactories: [...extraFactories, factory],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: scratch,
    agentDir: scratch,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory(settings),
    tools: [],
    noTools: "all",
  });
  // What every host does at startup (the RPC host is what the daemon
  // runs): it binds the extension runtime and emits `session_start`, which
  // is where the extension captures its ctx for the gate.
  await session.bindExtensions({ mode: "rpc" });
  await session.setModel({
    id: "fake",
    provider: "probe189",
    api: "probe-189",
    name: "Fake",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
    baseUrl: "http://127.0.0.1:9",
  });
  // The host's listener: the ONLY place the SDK reports a refused prompt.
  session.extensionRunner.onError((err) => {
    errors.push(String(err.error));
    say(`!! EXT-ERROR event=${err.event} error=${short(err.error)}`);
  });
  const unsubscribe = session.subscribe((ev) => {
    if (ev.type !== "agent_settled" && ev.type !== "compaction_end") return;
    say(`session-event ${ev.type}${ev.reason ? " reason=" + ev.reason : ""}${ev.errorMessage ? " error=" + short(ev.errorMessage) : ""}`);
  });
  const userRows = () =>
    session.messages
      .filter((m) => m.role === "user")
      .map((m) =>
        (Array.isArray(m.content) ? m.content.filter((c) => c.type === "text").map((c) => c.text).join("|") : m.content)
          .slice(0, 22),
      )
      .join(" , ");
  const tail = () => `end: pending=${session.pendingMessageCount} idle=${session.isIdle} userRows=${userRows()}`;
  return {
    session,
    pi: () => piRef,
    say,
    tail,
    errors,
    done: () => {
      unsubscribe();
      session.dispose();
    },
  };
}

function hold(predicate) {
  let release;
  held = { promise: new Promise((res) => (release = res)), release: () => release() };
  holdPredicate = predicate;
  return () => {
    holdPredicate = null;
    const h = held;
    held = null;
    h?.release();
  };
}

// A. idle handoff with an image: the delivery mode is ignored when idle.
{
  const r = await run("A idle: sendUserMessage([text,image], {deliverAs:'steer'})");
  r.pi().sendUserMessage(content("A-idle-image"), { deliverAs: "steer" });
  await sleep(120);
  r.say(r.tail());
  r.done();
}

// B. steer with an image while the run streams.
{
  const release = hold((t) => t.includes("B-primary"));
  const r = await run("B streaming: steer [text,image]");
  r.pi().sendUserMessage("B-primary", { deliverAs: "steer" });
  await sleep(15);
  r.say(`before steer: streaming=${r.session.isStreaming} pending=${r.session.pendingMessageCount}`);
  r.pi().sendUserMessage(content("B-steer-image"), { deliverAs: "steer" });
  await sleep(5);
  r.say(`after steer: pending=${r.session.pendingMessageCount} steering=${JSON.stringify([...r.session.getSteeringMessages()])}`);
  release();
  await sleep(200);
  r.say(r.tail());
  r.done();
}

// C. follow-up with an image while the run streams.
{
  const release = hold((t) => t.includes("C-primary"));
  const r = await run("C streaming: followUp [text,image]");
  r.pi().sendUserMessage("C-primary", { deliverAs: "steer" });
  await sleep(15);
  r.pi().sendUserMessage(content("C-followup-image"), { deliverAs: "followUp" });
  await sleep(5);
  r.say(`after followUp: pending=${r.session.pendingMessageCount} followUp=${JSON.stringify([...r.session.getFollowUpMessages()])}`);
  release();
  await sleep(200);
  r.say(r.tail());
  r.done();
}

// D. agent_end handler, plain handoff (no deliverAs): the shape the plan/127
//    follow-up drain used before plan/189.
{
  const r = await run("D agent_end: sendUserMessage('D-x')  [no deliverAs]", {
    onAgentEnd: (pi, _ctx, _say, once) => once("d", () => pi.sendUserMessage("D-x-no-behavior"))(),
  });
  r.pi().sendUserMessage("D-primary", { deliverAs: "steer" });
  await sleep(200);
  r.say(r.tail());
  r.done();
}

// E. agent_end handler with a delivery mode: queued, and run before settle.
{
  const r = await run("E agent_end: sendUserMessage('E-y', {deliverAs:'followUp'})", {
    onAgentEnd: (pi, _ctx, _say, once) =>
      once("e", () => pi.sendUserMessage("E-y-followup", { deliverAs: "followUp" }))(),
  });
  r.pi().sendUserMessage("E-primary", { deliverAs: "steer" });
  await sleep(200);
  r.say(r.tail());
  r.done();
}

// E2. the same with an image.
{
  const r = await run("E2 agent_end: sendUserMessage([text,image], {deliverAs:'followUp'})", {
    onAgentEnd: (pi, _ctx, _say, once) =>
      once("e2", () => pi.sendUserMessage(content("E2-followup-image"), { deliverAs: "followUp" }))(),
  });
  r.pi().sendUserMessage("E2-primary", { deliverAs: "steer" });
  await sleep(200);
  r.say(r.tail());
  r.done();
}

// G. agent_settled handler: the SDK is idle, a plain handoff starts a run.
{
  const r = await run("G agent_settled: sendUserMessage('G-s')  [no deliverAs]", {
    onSettled: (pi, _ctx, _say, once) => once("g", () => pi.sendUserMessage("G-s-after-settled"))(),
  });
  r.pi().sendUserMessage("G-primary", { deliverAs: "steer" });
  await sleep(250);
  r.say(r.tail());
  r.done();
}

// F. manual compaction on an idle session.
async function compactionCase(label, hook, { holdSummarizer = false, midCompaction = null } = {}) {
  const r = await run(label, { onSessionCompact: hook });
  r.pi().sendUserMessage("F-primary one", { deliverAs: "steer" });
  await sleep(80);
  r.pi().sendUserMessage("F-primary two", { deliverAs: "steer" });
  await sleep(80);
  let release = () => {};
  if (holdSummarizer) release = hold(() => true);
  const compacting = r.session.compact().then(
    () => "compact() resolved",
    (err) =>
      `compact() rejected: ${err.message}\n${(err.stack ?? "").split("\n").slice(1, 7).join("\n")}`,
  );
  if (midCompaction) {
    await sleep(30);
    r.say(`during compaction: isIdle=${r.session.isIdle} streaming=${r.session.isStreaming}`);
    midCompaction(r);
  }
  release();
  r.say("  -> " + (await compacting));
  await sleep(200);
  r.say(r.tail());
  r.done();
}

await compactionCase("F1 in the session_compact handler: refused", (pi, _ctx, _say, once) =>
  once("f1", () => pi.sendUserMessage("F1-in-handler", { deliverAs: "steer" }))());
await compactionCase("F2 next macrotask after session_compact: accepted", (pi, _ctx, _say, once) =>
  once("f2", () => setTimeout(() => pi.sendUserMessage("F2-next-macrotask", { deliverAs: "steer" }), 0))());
await compactionCase("F3 poll ctx.isIdle() from session_compact, hand over when idle: accepted", (pi, ctx, say, once) =>
  once("f3", () => {
    const startedAt = Date.now();
    const poll = () => {
      let idle;
      try {
        idle = ctx.isIdle();
      } catch {
        idle = "stale";
      }
      if (idle === true || Date.now() - startedAt > 500) {
        say(`polled idle=${idle} after ${Date.now() - startedAt}ms`);
        pi.sendUserMessage(content("F3-when-idle"), { deliverAs: "steer" });
        return;
      }
      setTimeout(poll, 5);
    };
    poll();
  })());
await compactionCase("F4 hand over while a manual compaction runs: refused", null, {
  holdSummarizer: true,
  midCompaction: (r) => r.pi().sendUserMessage(content("F4-during-compaction"), { deliverAs: "steer" }),
});

// X. The real extension (built) against the real SDK. This is the hand-off
//    the extension performs, with its own ctx probe and queues, not a copy
//    of it. Needs `pnpm build` first.
const distEntry = join(here, "..", "dist", "index.js");
if (!existsSync(distEntry)) {
  console.log("\n(skipped X, the extension end to end: build first with `pnpm build`)");
} else {
  // The extension writes its own state under REMOTE_PI_HOME: keep it in the
  // scratch dir, and set it BEFORE the modules compute their paths.
  process.env.REMOTE_PI_HOME = join(scratch, "piper-home");
  const dist = join(here, "..", "dist");
  const { ext, resetExtensionState } = await import(
    pathToFileURL(join(dist, "extension-state.js")).href
  );
  const main = await import(pathToFileURL(join(dist, "main.js")).href);
  const entry = (await import(pathToFileURL(distEntry).href)).default;
  const OWNER = "ownerA__1234567890";
  const wireImage = { data: IMAGE.data, mime: IMAGE.mimeType };

  /** A channel that only records what the extension sends its owner. */
  const recordingChannel = (frames) =>
    new Proxy({}, {
      get: (target, key) =>
        key in target
          ? target[key]
          : key === "send"
            ? (frame) => frames.push(frame)
            : () => undefined,
    });

  async function withOwner(name, body) {
    resetExtensionState();
    const r = await run(name, {}, [entry]);
    const frames = [];
    ext.activePeers.set(OWNER, recordingChannel(frames));
    ext.heldFlushPollMs = 20;
    const route = (msg) => main._routeClientMessageFrom(recordingChannel([]), msg, {});
    const echoes = (id) => frames.filter((f) => f.type === "user_message" && f.id === id).length;
    const replyTo = (id) =>
      frames
        .filter((f) => f.in_reply_to === id && (f.text !== undefined || f.delta !== undefined))
        .map((f) => f.text ?? f.delta)
        .join("");
    try {
      await body({ r, ext, frames, route, echoes, replyTo });
    } finally {
      resetExtensionState();
      r.done();
    }
  }

  await withOwner(
    "X1 extension end to end: a follow-up with an image while the run is active",
    async ({ r, ext, route, echoes, replyTo }) => {
      const release = hold((t) => t.includes("X1-primary"));
      route({ type: "user_message", id: "m1", text: "X1-primary" });
      await sleep(40);
      route({
        type: "user_message",
        id: "m2",
        text: "then this",
        streaming_behavior: "followUp",
        images: [wireImage],
      });
      await sleep(10);
      r.say(`while running: parked=${ext.pendingFollowUps.length} echoes(m2)=${echoes("m2")}`);
      release();
      await sleep(300);
      r.say(`after the turn: parked=${ext.pendingFollowUps.length} echoes(m2)=${echoes("m2")} reply(m2)=${short(replyTo("m2"))}`);
      r.say(`refused by the SDK: ${r.errors.filter((e) => e.includes("processing")).length}`);
      r.say(r.tail());
    },
  );

  await withOwner(
    "X2 extension end to end: a text follow-up while the run is active",
    async ({ r, ext, route, echoes, replyTo }) => {
      const release = hold((t) => t.includes("X2-primary"));
      route({ type: "user_message", id: "m1", text: "X2-primary" });
      await sleep(40);
      route({ type: "user_message", id: "m2", text: "text follow-up", streaming_behavior: "followUp" });
      await sleep(10);
      release();
      await sleep(300);
      r.say(`after the turn: parked=${ext.pendingFollowUps.length} echoes(m2)=${echoes("m2")} reply(m2)=${short(replyTo("m2"))}`);
      r.say(`refused by the SDK: ${r.errors.filter((e) => e.includes("processing")).length}`);
      r.say(r.tail());
    },
  );

  await withOwner(
    "X3 extension end to end: a message with an image during a manual compaction",
    async ({ r, ext, frames, route, echoes, replyTo }) => {
      route({ type: "user_message", id: "c1", text: "earlier one" });
      await sleep(120);
      route({ type: "user_message", id: "c2", text: "earlier two" });
      await sleep(120);
      const release = hold(() => true);
      const compacting = r.session.compact().then(
        () => "compact() resolved",
        (err) => `compact() rejected: ${err.message}`,
      );
      await sleep(30);
      const probeCtx = ext.lastEventCtx ?? ext.lastCtx;
      let probeValue = "n/a";
      try {
        probeValue = `isIdle=${typeof probeCtx?.isIdle === "function" ? probeCtx.isIdle() : "missing"} signal=${probeCtx?.signal ? "yes" : "none"}`;
      } catch (err) {
        probeValue = `threw: ${err.message.slice(0, 60)}`;
      }
      r.say(`gate sees: ${probeValue} (ctx keys: ${Object.keys(probeCtx ?? {}).join(",")})`);
      route({ type: "user_message", id: "m3", text: "during compaction", images: [wireImage] });
      await sleep(10);
      r.say(`during compaction: held=${ext.heldUserMessages.length} echoes(m3)=${echoes("m3")} idle=${r.session.isIdle}`);
      release();
      r.say("  -> " + (await compacting));
      await sleep(400);
      r.say(`after compaction: held=${ext.heldUserMessages.length} echoes(m3)=${echoes("m3")} reply(m3)=${short(replyTo("m3"))}`);
      r.say(`refused by the SDK: ${r.errors.filter((e) => e.includes("compaction")).length}`);
      r.say(r.tail());
      void frames;
    },
  );
}

console.log("\n# done");
rmSync(scratch, { recursive: true, force: true });
process.exit(0);
