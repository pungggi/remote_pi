/**
 * Image + document pipeline — the show_image / show_file tools, the received-
 * image preview renderer, and the context-filter helpers.
 *
 * Extracted from src/index.ts (god-file split). Reaches shared runtime state
 * via `ext` (extension-state.ts) and the pure codec helpers via ./codec.ts.
 * The two cross-cutting concerns it still needs from the host (broadcasting to
 * connected owners + "is any peer active?") are injected through
 * ImagePipelineDeps so this module has NO back-dependency on index.ts (which
 * would be an import cycle).
 *
 * Named without the historical `_` prefix — in a dedicated module these are
 * the module's API, not private helpers of a monolith.
 */

import { randomUUID } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync,
  statSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ClientMessage, ServerMessage } from "../protocol/types.js";
import type { ReceivedImageDetails } from "../extension-state.js";
import { ext } from "../extension-state.js";
import { appendRegistryEntry, registryTargetForCwd } from "../session/file_registry.js";
import {
  RECEIVED_IMAGE_MAX_BYTES,
  IMAGE_PREVIEW_MIME,
  REMOTE_PI_RECEIVED_IMAGE_TYPE,
  decodeImagePayload,
  imageDimensions,
  imageExtension,
  mimeFromPathAndMagic,
  safeFilenameToken,
  safePreviewPath,
} from "./codec.js";

// Tool schemas are hand-written JSON Schema literals, NOT typebox builders
// (plan/143 / issue #61): typebox costs ~0.5 s in the thin entry's static
// graph, and pi validates non-TypeBox parameter schemas natively
// (`coerceWithJsonSchema` in validateToolArguments). `as unknown as never`
// slots the literal into ToolDefinition<TParams extends TSchema> without a
// runtime typebox import.
const jsonSchema = (s: object) => s as unknown as never;

const SHOW_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const SHOW_FILE_TEXT_MAX_BYTES = 1 * 1024 * 1024;
// Plan/158 — raised from 10 MiB (user decision). With the metadata-only flip
// the bytes never cross the live envelope, so the cap only gates fetchability.
const SHOW_FILE_PDF_MAX_BYTES = 20 * 1024 * 1024;
// Plan/162 — generic binary kind (`file`): save/share-only card, no viewer.
// Same reasoning as the PDF cap: chunked fetch serves from disk, the cap
// only bounds how much a phone pull can cost. Covers .jwlibrary backups
// (the jwl workflow) and zip/apk/office documents.
const SHOW_FILE_BINARY_MAX_BYTES = 50 * 1024 * 1024;
const IMAGE_CACHE_PREFIX = "pi-app-";
// plan/179 — vendored Bass TAB viewer template (source of truth: the music
// repo; sync with scripts/sync-tab-template.mjs — see vendor/tab-viewer/README.md).
// Resolved relative to this module so it works identically from src/ (tsx dev)
// and dist/ (installed package; "vendor" ships via the files array).
const TAB_TEMPLATE_URL = new URL(
  "../../vendor/tab-viewer/tab-viewer.template.html",
  import.meta.url,
);
const TAB_TEMPLATE_PLACEHOLDER = "__TAB_DATA__";

export interface BassTabDocument {
  format: "bass-tab-v1";
  title?: unknown;
  measures?: unknown;
  [key: string]: unknown;
}

type BassTabParse =
  | { ok: true; doc: BassTabDocument }
  | { ok: false; reason: string };

/** Structural gate for a bass-tab-v1 document (plan/179). Deep per-measure
 *  validation stays in the renderer: the bundled viewer draws broken measures
 *  with red bars and a problem list instead of failing, which beats refusing
 *  the push. The extension only checks what would make the push pointless or
 *  the wire kind wrong: parseable JSON object, `format: "bass-tab-v1"`, and a
 *  `measures` array. */
export function parseBassTabDocument(bytes: Buffer): BassTabParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    return { ok: false, reason: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "top level must be a JSON object" };
  }
  const doc = parsed as BassTabDocument;
  if (doc.format !== "bass-tab-v1") {
    return { ok: false, reason: `format is ${JSON.stringify(doc.format ?? null)}, expected "bass-tab-v1"` };
  }
  if (!Array.isArray(doc.measures)) {
    return { ok: false, reason: "missing measures array" };
  }
  return { ok: true, doc };
}

/** Serialize a validated document for embedding in the template's
 *  `<script type="application/json" id="tab-data">`. Every `<` becomes
 *  `\u003c`: the only way raw JSON can break out of a script element is a
 *  literal `</script` (or `<!--`) sequence inside a string, and `<` never
 *  appears outside strings in JSON. JSON.parse decodes the escape back. */
export function serializeTabData(doc: BassTabDocument): string {
  return JSON.stringify(doc).replace(/</g, "\\u003c");
}

/** Fill the template. Throws when the placeholder count is wrong (a template
 *  that drifted from the contract must fail the push, not emit a broken
 *  document). The replacer is a function so `$`-sequences in the data are
 *  never interpreted as replace patterns. */
export function fillTabTemplate(template: string, tabData: string): string {
  const occurrences = template.split(TAB_TEMPLATE_PLACEHOLDER).length - 1;
  if (occurrences !== 1) {
    throw new Error(`template has ${occurrences} ${TAB_TEMPLATE_PLACEHOLDER} placeholders, expected 1`);
  }
  return template.replace(TAB_TEMPLATE_PLACEHOLDER, () => tabData);
}

/** The vendored template, read once per process (a push costs one fill + one
 *  cache write; the ~55 KB template read is memoized). Missing template =
 *  packaging bug: throws and fails the push loudly. */
let tabTemplateCache: string | undefined;
function loadTabTemplate(): string {
  if (tabTemplateCache === undefined) {
    tabTemplateCache = readFileSync(TAB_TEMPLATE_URL, "utf8");
  }
  return tabTemplateCache;
}
export type ReceivedImagePreviewDelivery = "immediate" | "defer";

/** The user_message variant off the wire. */
type ClientUserMessage = Extract<ClientMessage, { type: "user_message" }>;

/** Cross-cutting concerns injected by the host (src/index.ts) to avoid a
 *  back-dependency / import cycle. */
export interface ImagePipelineDeps {
  /** Broadcast a ServerMessage to every connected owner. */
  broadcast: (msg: ServerMessage) => void;
  /** Is at least one paired owner currently connected? */
  anyPeerActive: () => boolean;
}

function imageCacheRootDir(): string {
  if (ext.imageCacheDir) {
    try { mkdirSync(ext.imageCacheDir, { recursive: true, mode: 0o700 }); } catch {}
    try { chmodSync(ext.imageCacheDir, 0o700); } catch {}
    return ext.imageCacheDir;
  }
  const dir = mkdtempSync(join(tmpdir(), IMAGE_CACHE_PREFIX));
  try { chmodSync(dir, 0o700); } catch {}
  ext.imageCacheDir = dir;
  return dir;
}

function cleanupPreviewFile(previewPath: string): void {
  try {
    if (existsSync(previewPath)) unlinkSync(previewPath);
  } catch {
    // best effort
  }
}

async function renderablePngPathFromImage(
  imageData: string,
  mime: string,
  previewPath: string,
): Promise<string | undefined> {
  if (mime === IMAGE_PREVIEW_MIME) return undefined;

  try {
    // Dynamic import (plan/143): the SDK is ~1.9 s of module graph and lives
    // outside the thin entry's budget. Received-image previews only happen
    // with a live relay session, long after boot — paying the import here is
    // invisible. (extension.test.ts mocks the SDK module; vi.mock intercepts
    // dynamic imports too.)
    const { convertToPng } = await import("@earendil-works/pi-coding-agent");
    const converted = await convertToPng(imageData, mime);
    if (!converted || converted.mimeType !== IMAGE_PREVIEW_MIME || !converted.data) {
      return undefined;
    }

    const previewBytes = Buffer.from(converted.data, "base64");
    if (previewBytes.length === 0 || previewBytes.length > RECEIVED_IMAGE_MAX_BYTES) {
      return undefined;
    }

    try {
      writeFileSync(previewPath, previewBytes, { mode: 0o600 });
      try { chmodSync(previewPath, 0o600); } catch {}
      return previewPath;
    } catch {
      cleanupPreviewFile(previewPath);
    }
  } catch {
    cleanupPreviewFile(previewPath);
  }

  return undefined;
}

function sendReceivedImagePreviewNow(details: ReceivedImageDetails): void {
  if (!ext.pi) return;
  try {
    ext.pi.sendMessage<ReceivedImageDetails>({
      customType: REMOTE_PI_RECEIVED_IMAGE_TYPE,
      content: "",
      display: true,
      details,
    });
  } catch {
    // TUI preview is best-effort; skip on failure.
  }
}

export function shouldDeferReceivedImagePreview(): boolean {
  return ext.currentTurnId !== null || ext.myRoomMeta?.working === true;
}

function sendReceivedImagePreview(
  details: ReceivedImageDetails,
  delivery: ReceivedImagePreviewDelivery = "immediate",
): void {
  if (delivery === "defer" || shouldDeferReceivedImagePreview()) {
    ext.pendingReceivedImagePreviews.push(details);
    return;
  }
  sendReceivedImagePreviewNow(details);
}

export function flushPendingReceivedImagePreviews(): void {
  if (ext.pendingReceivedImagePreviews.length === 0) return;
  const pending = ext.pendingReceivedImagePreviews.splice(0);
  for (const details of pending) sendReceivedImagePreviewNow(details);
}

async function collectReceivedImagePreviews(msg: ClientUserMessage): Promise<ReceivedImageDetails[]> {
  if (!msg.images || msg.images.length === 0) return [];

  const previews: ReceivedImageDetails[] = [];
  const text = typeof msg.text === "string" ? msg.text : "";
  const dir = imageCacheRootDir();

  for (let i = 0; i < msg.images.length; i += 1) {
    const image = msg.images[i];
    const mime = typeof image?.mime === "string" ? image.mime : "unknown";

    if (!image || typeof image.data !== "string") {
      console.error(`[remote-pi] malformed image in message ${msg.id} index=${i}`);
      previews.push({
        messageId: msg.id,
        index: i,
        mime,
        ...(text ? { text } : {}),
        error: "malformed image payload",
        reason: "missing mime/data payload fields",
      });
      continue;
    }

    const decoded = decodeImagePayload(image.data, image.mime);
    if (!decoded.ok) {
      console.error(`[remote-pi] skipped image id=${msg.id} index=${i}: ${decoded.reason}`);
      previews.push({
        messageId: msg.id,
        index: i,
        mime: image.mime,
        ...(text ? { text } : {}),
        error: "invalid image payload",
        reason: decoded.reason,
      });
      continue;
    }

    const imgExt = imageExtension(image.mime);
    if (!imgExt) {
      console.error(`[remote-pi] unsupported image mime in message ${msg.id} index=${i}: ${image.mime}`);
      previews.push({
        messageId: msg.id,
        index: i,
        mime: image.mime,
        ...(text ? { text } : {}),
        error: "invalid image payload",
        reason: `unsupported mime: ${image.mime}`,
      });
      continue;
    }

    const filename = `${safeFilenameToken(msg.id)}-${i}.${imgExt}`;
    const path = join(dir, filename);

    try {
      writeFileSync(path, decoded.decoded, { mode: 0o600 });
      try { chmodSync(path, 0o600); } catch {}

      const previewPath =
        image.mime === IMAGE_PREVIEW_MIME
          ? undefined
          : await renderablePngPathFromImage(
              image.data,
              image.mime,
              safePreviewPath(dir, msg.id, i),
            );

      previews.push({
        messageId: msg.id,
        index: i,
        mime: image.mime,
        size: decoded.size,
        path,
        ...(previewPath ? { previewPath } : {}),
        ...(text ? { text } : {}),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[remote-pi] failed saving image id=${msg.id} index=${i}: ${detail}`);
      previews.push({
        messageId: msg.id,
        index: i,
        mime: image.mime,
        ...(text ? { text } : {}),
        path,
        error: "failed to save image",
        reason: detail,
      });
    }
  }

  return previews;
}

export async function emitReceivedImagePreviews(
  msg: ClientUserMessage,
  delivery: ReceivedImagePreviewDelivery = "immediate",
): Promise<void> {
  const previews = await collectReceivedImagePreviews(msg);
  for (const preview of previews) sendReceivedImagePreview(preview, delivery);
}

// ── Plan/114 — show_image tool (agent → user image) ───────────────────────
// The agent calls `show_image({path, caption?})` to push an image file from
// the repo to the paired mobile app (full-screen viewer). The handler reads
// + validates the file (MIME whitelist via magic bytes, hard 4 MiB cap),
// broadcasts an `agent_image` ServerMessage with inline base64 to every
// connected owner, and returns ONLY metadata to the model — the image bytes
// never enter the model context (same discipline as plan/49). The
// `agent_image` is a live broadcast (not a persisted SDK message and not
// added to `ext.messageBuffer`), so it naturally never reaches a provider request
// and is not replayed via `session_history` (gap noted in plan/114 risk #2).

interface ShowImageResult {
  shown: boolean;
  path: string;
  mime?: string;
  width?: number;
  height?: number;
  bytes?: number;
  reason?: string;
  error?: string;
}

/** Sniff the image MIME from magic bytes. Returns undefined for non-images or
 *  truncated headers. */
/** Build a `shown:false` tool_result for a failure. The `path` argument MUST be
 *  the agent-supplied `rawPath` (never the resolved `absPath`) so absolute
 *  filesystem paths never leak into model context — see plan/114 review. */
function showImageError(
  error: string,
  path: string,
): { content: { type: "text"; text: string }[]; details: ShowImageResult } {
  return {
    content: [{ type: "text", text: `show_image failed: ${error}` }],
    details: { shown: false, path, error },
  };
}

/** Core handler for the `show_image` tool: read, validate, broadcast, reply. */
function handleShowImage(
  params: { path: string; caption?: string },
  deps: ImagePipelineDeps,
): { content: { type: "text"; text: string }[]; details: ShowImageResult } {
  const rawPath = typeof params.path === "string" ? params.path.trim() : "";
  const caption = typeof params.caption === "string" ? params.caption.trim() : "";
  if (!rawPath) {
    return showImageError("missing image path", "");
  }

  let absPath: string;
  try {
    absPath = resolve(rawPath);
  } catch {
    return showImageError(`invalid path: ${rawPath}`, rawPath);
  }

  let size: number;
  let bytes: Buffer;
  try {
    const s = statSync(absPath);
    if (!s.isFile()) {
      return showImageError(`not a regular file: ${rawPath}`, rawPath);
    }
    if (s.size > SHOW_IMAGE_MAX_BYTES) {
      return showImageError(
        `file too large (${s.size} bytes; max ${SHOW_IMAGE_MAX_BYTES})`,
        rawPath,
      );
    }
    bytes = readFileSync(absPath);
    size = s.size;
  } catch (err) {
    const msg = fsErrorDetail(err);
    return showImageError(`cannot read ${rawPath}: ${msg}`, rawPath);
  }

  const mime = mimeFromPathAndMagic(absPath, bytes);
  if (!mime) {
    return showImageError(
      `unsupported image type (use jpeg/png/webp/gif): ${rawPath}`,
      rawPath,
    );
  }

  const dims = imageDimensions(bytes, mime);
  const data = bytes.toString("base64");

  // Broadcast to every connected owner — the app opens the viewer. Best-effort:
  // when no peer is attached the image is dropped (surfaced to the agent below).
  // `in_reply_to` anchors the bubble to the current turn (empty when the tool
  // is invoked outside any turn — rare).
  deps.broadcast({
    type: "agent_image",
    id: `img_${randomUUID()}`,
    in_reply_to: ext.currentTurnId ?? "",
    image: { data, mime },
    path: rawPath,
    ...(caption ? { caption } : {}),
    ...(dims ? { width: dims.width, height: dims.height } : {}),
  });

  const shown = deps.anyPeerActive();
  const details: ShowImageResult = {
    shown,
    path: rawPath,
    mime,
    bytes: size,
    ...(dims ? { width: dims.width, height: dims.height } : {}),
    ...(!shown ? { reason: "no active peer (no paired device connected)" } : {}),
  };
  const text = shown
    ? `Showing image to user: ${rawPath} (${mime}${dims ? `, ${dims.width}×${dims.height}` : ""}, ${size} bytes).`
    : `Image prepared (${rawPath}) but no paired device is connected right now — it was not displayed.`;
  return { content: [{ type: "text", text }], details };
}

export function registerShowImageTool(pi: ExtensionAPI, deps: ImagePipelineDeps): void {
  const ShowImageParams = jsonSchema({
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Path to an image file in the repo, relative to the session cwd (or absolute). " +
          "Supported: JPEG, PNG, WebP, GIF. Hard cap 4 MiB.",
      },
      caption: {
        type: "string",
        description:
          "Optional caption shown as a subtitle under the image bubble. " +
          "The repo path is used as the full-screen viewer title.",
      },
    },
    required: ["path"],
  });

  pi.registerTool<never, ShowImageResult>({
    name: "show_image",
    label: "Show image to user",
    description:
      "Display an image file from the repo to the user on their paired mobile app " +
      "(opens a full-screen viewer with pinch-zoom). Use when the user asks to " +
      "see/show an image, or when you want to present a chart, screenshot, or " +
      "diagram. The image bytes go directly to the app out-of-band; this tool " +
      "returns only metadata (path, mime, dimensions, size) — never the image " +
      "data — so it does not bloat the model context.",
    promptSnippet:
      "show_image({path, caption?}): display an image file from disk to the user on their phone (full-screen viewer). Returns metadata only.",
    parameters: ShowImageParams,
    execute: async (_toolCallId, params) =>
      handleShowImage(params as { path: string; caption?: string }, deps),
  });
}
// ── Plan/126 — show_file tool (agent → user document: md/text/pdf/html) ───
// Plan/144 adds a fifth kind, `mermaid` (.mmd/.mermaid), rendered by the app's
// bundled mermaid.js WebView.
// Mirrors `show_image` for non-image files. The agent calls
// `show_file({ path, caption?, kind?, allowNetwork? })`; the handler detects
// the kind (markdown/text/pdf/html/mermaid) by extension (explicit `kind`
// overrides), validates per-kind size caps (+ UTF-8 for text kinds), writes a
// metadata record to the per-session file registry (plan/158), and broadcasts
// an `agent_file_ref` — METADATA ONLY, no bytes — to every connected owner.
// The app renders a reference bubble and fetches bytes on demand via
// `agent_file_fetch` (chunked unicast). A push costs one stat + one registry
// append: the file is never read (PDF) or read only to validate UTF-8
// (text kinds, ≤ 1 MiB). Returns ONLY metadata to the model (same
// context-hygiene discipline as plan/49/114). HTML carries an `allow_network`
// flag so the app knows whether the WebView sandbox should permit remote
// resources (default: blocked).

type ShowFileKind = "markdown" | "text" | "pdf" | "html" | "mermaid" | "tab" | "file";

interface ShowFileResult {
  shown: boolean;
  kind?: ShowFileKind;
  path: string;
  mime?: string;
  bytes?: number;
  reason?: string;
  error?: string;
}

/** Extensions rendered as plain text/code in the TextViewer. Anything not in
 *  this set (and not md/markdown/html/pdf) is rejected by `show_file` rather
 *  than guessed — the agent passes `kind=` to force a rendering when needed. */
const SHOW_FILE_TEXT_EXTENSIONS = new Set<string>([
  "txt", "log", "csv", "tsv", "json", "json5", "yaml", "yml", "toml", "ini",
  "conf", "cfg", "env", "properties", "xml", "svg",
  // code
  "dart", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "java",
  "kt", "kts", "swift", "c", "h", "cpp", "hpp", "cc", "hh", "cs", "rb", "php",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "bat", "cmd", "sql", "graphql",
  "gql", "lua", "pl", "r", "scala", "clj", "cljs", "edn", "ex", "exs", "erl",
  "hs", "ml", "fs", "nim", "v", "zig", "gradle", "groovy", "sass", "scss",
  "css", "less", "vue", "svelte", "proto", "makefile", "dockerfile",
]);

/** Extensions auto-detected as the generic `file` kind (plan/162): binary
 *  payloads with no in-app viewer — the card offers save/share only. Anything
 *  else unknown still requires an explicit `kind: "file"` from the agent. */
const SHOW_FILE_BINARY_EXTENSIONS = new Set<string>([
  "jwlibrary", // JW Library backup (zip-based) — the jwl skill workflow
  "zip", "7z", "rar", "tar", "gz", "bz2", "xz",
  "apk", "epub", "mobi",
  "docx", "xlsx", "pptx", "doc", "xls", "ppt",
  "sqlite", "db", "bak",
]);

/** Basenames treated as text when there's no extension (case-insensitive). */
const SHOW_FILE_TEXT_BASENAMES = new Set<string>([
  "readme", "license", "licence", "authors", "contributors", "changelog",
  "makefile", "dockerfile", "gemfile", "rakefile", "procfile", "editorconfig",
  "gitignore", "gitattributes", "npmrc", "yarnrc",
]);

/** Lowercased extension (chars after the last `.`), or "" when none. */
function extOf(absPath: string): string {
  const base = absPath.toLowerCase().split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1);
}

/** MIME that matches each kind — used for the wire `mime` + save/share type. */
function mimeForFileKind(kind: ShowFileKind): string {
  switch (kind) {
    case "markdown": return "text/markdown";
    case "text": return "text/plain";
    case "html": return "text/html";
    case "pdf": return "application/pdf";
    case "mermaid": return "text/vnd.mermaid";
    // plan/179 — the tab KIND's fetchable bytes are the filled HTML page.
    case "tab": return "text/html";
    case "file": return "application/octet-stream";
  }
}

/** Detect the viewer kind from the path. Extension first; then dotfile /
 *  extension-less basenames. A leading-dot file (`.env`, `.gitignore`,
 *  `.editorconfig`) has no real extension so `extOf` returns "" — fall back to
 *  the dot-stripped stem and the common-text basename allowlist
 *  (Makefile, Dockerfile, README, ...). PDF is accepted by extension regardless
 *  of magic bytes (a truncated/corrupt PDF still renders as an error in the
 *  viewer, which is more useful than refusing). Returns undefined when the
 *  name is unknown — the agent can pass `kind=` to force it. */
function detectFileKind(absPath: string): ShowFileKind | undefined {
  const ext = extOf(absPath);
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "html" || ext === "htm" || ext === "xhtml") return "html";
  if (ext === "pdf") return "pdf";
  if (ext === "mmd" || ext === "mermaid") return "mermaid";
  if (SHOW_FILE_BINARY_EXTENSIONS.has(ext)) return "file";
  if (SHOW_FILE_TEXT_EXTENSIONS.has(ext)) return "text";
  const base = (absPath.toLowerCase().split(/[\\/]/).pop() ?? "");
  // Dotfiles have an empty extension — strip the leading dot and match the
  // stem against the extension + basename allowlists (`.env`→`env`,
  // `.gitignore`→`gitignore`, `.editorconfig`→`editorconfig`).
  const stem = base.startsWith(".") ? base.slice(1) : base;
  if (SHOW_FILE_TEXT_EXTENSIONS.has(stem) ||
      SHOW_FILE_TEXT_BASENAMES.has(stem) ||
      SHOW_FILE_TEXT_BASENAMES.has(base)) {
    return "text";
  }
  return undefined;
}

/** Strict UTF-8 validity check. Node's `Buffer.toString("utf8")` silently
 *  replaces bad bytes with U+FFFD, so we validate ourselves to reject binary
 *  files pushed as a text/markdown/html kind (the viewer would show garbage). */
function isValidUtf8(bytes: Buffer): boolean {
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b0 = bytes[i++];
    if (b0 < 0x80) continue; // ASCII
    let n: number;
    let min: number;
    if ((b0 & 0xe0) === 0xc0) { n = 1; min = 0x80; }
    else if ((b0 & 0xf0) === 0xe0) { n = 2; min = 0x800; }
    else if ((b0 & 0xf8) === 0xf0) { n = 3; min = 0x10000; }
    else return false; // invalid lead byte
    if (i + n > len) return false; // truncated sequence
    let cp = b0 & (0x7f >> n);
    for (let k = 0; k < n; k++) {
      const b = bytes[i++];
      if ((b & 0xc0) !== 0x80) return false; // not a continuation byte
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min) return false; // overlong encoding
    if (cp >= 0xd800 && cp <= 0xdfff) return false; // UTF-16 surrogate
    if (cp > 0x10ffff) return false; // out of range
  }
  return true;
}

/** Why a read or registration failed, without Node's own message: fs
 *  errors embed the resolved absolute path (`stat '/home/…/doc.md'`), which
 *  must never reach the model — failures echo the agent-supplied path only
 *  (plan/114 and plan/126 reviews). The error CODE says the same thing.
 *  Exported for its own tests. */
export function fsErrorDetail(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.length > 0) return code;
  // Not a coded fs error: keep the message, but no token that contains a
  // path separator survives — absolute (POSIX or Windows), home-, parent- and
  // dot-relative, with or without spaces between tokens, quoted or not. The
  // code branch above is the guarantee for fs errors; this is the belt for the
  // rest. A path with spaces is redacted token by token (`C:\Program Files\x`
  // → `<path> <path>`), so nothing of it remains; prose around it, quotes
  // and apostrophes included, is left alone. Residual risk, accepted: a bare
  // file name without any separator (`secret.txt`) is the agent's own wording
  // and stays as written.
  return (err instanceof Error ? err.message : String(err))
    .replace(/[^\s'"(),;]*[\\/][^\s'"(),;]*/g, "<path>");
}

/** Build a `shown:false` tool_result for a failure. As with `show_image`, the
 *  `path` argument MUST be the agent-supplied `rawPath` (never the resolved
 *  `absPath`) so absolute filesystem paths never leak into model context. */
function showFileError(
  error: string,
  path: string,
): { content: { type: "text"; text: string }[]; details: ShowFileResult } {
  return {
    content: [{ type: "text", text: `show_file failed: ${error}` }],
    details: { shown: false, path, error },
  };
}

// ── plan/179 — Bass TAB push (bass-tab-v1 → filled template → kind html) ──
// The JSON document is validated, the vendored template is filled with it,
// and the resulting self-contained HTML is what the registry advertises. The
// wire stays `kind: "html"` (every app decodes that) plus the optional
// `viewer: "tab"` hint: new apps route it to the TabViewer (gesture bridge +
// toolbar), old apps ignore the unknown field and render the same bytes in
// the plain HtmlViewer — the page's own zoom buttons and scroll carry them.
// No version exchange, no new wire kind, no decode risk on any app.
function pushTabDocument(
  doc: BassTabDocument,
  rawPath: string,
  caption: string,
  deps: ImagePipelineDeps,
): { content: { type: "text"; text: string }[]; details: ShowFileResult } {
  let filled: string;
  try {
    filled = fillTabTemplate(loadTabTemplate(), serializeTabData(doc));
  } catch (err) {
    return showFileError(
      `could not fill the TAB viewer template: ${err instanceof Error ? err.message : String(err)}`,
      rawPath,
    );
  }

  // The FILLED page is the fetchable artifact: write it to the pushed-files
  // cache (0700 dir, 0600 file) and register THAT path — the plan/158 fetch
  // handler serves it with the usual mtime+size guard, unchanged.
  const cachePath = join(imageCacheRootDir(), `tab-${randomUUID()}.html`);
  const filledBytes = Buffer.from(filled, "utf8");
  try {
    writeFileSync(cachePath, filledBytes, { mode: 0o600 });
  } catch (err) {
    const msg = fsErrorDetail(err);
    return showFileError(`could not write the TAB sheet cache file: ${msg}`, rawPath);
  }
  // Belt-and-braces: `mode` only applies at creation and is masked by umask,
  // so re-assert 0600. Non-fatal (the 0700 cache dir already restricts
  // access) — logged, never silent.
  try {
    chmodSync(cachePath, 0o600);
  } catch (chmodErr) {
    console.warn(
      `[remote-pi] tab: could not chmod 0600 ${cachePath} (non-fatal): ` +
        `${chmodErr instanceof Error ? chmodErr.message : String(chmodErr)}`,
    );
  }
  let mtimeMs: number;
  try {
    mtimeMs = statSync(cachePath).mtimeMs;
  } catch (err) {
    const msg = fsErrorDetail(err);
    cleanupPreviewFile(cachePath);
    return showFileError(`could not stat the TAB sheet cache file: ${msg}`, rawPath);
  }

  const name = basename(rawPath) || rawPath;
  const fileId = `doc_${randomUUID()}`;
  const ts = Date.now();
  try {
    appendRegistryEntry(registryTargetForCwd(process.cwd()), {
      fileId,
      ts,
      kind: "html",
      viewer: "tab",
      mime: "text/html",
      name,
      bytes: filledBytes.length,
      ...(caption ? { caption } : {}),
      absPath: cachePath,
      mtimeMs,
    });
  } catch (err) {
    cleanupPreviewFile(cachePath);
    const msg = fsErrorDetail(err);
    return showFileError(`could not register ${rawPath} for on-demand fetch: ${msg}`, rawPath);
  }

  // Broadcast is best-effort on every pipeline (same as images and generic
  // documents): a throwing transport must not undo the push, because the
  // registry entry already exists by now and the app fetches lazily. A
  // deleted cache file would leave a dangling ref in the sidecar instead.
  deps.broadcast({
    type: "agent_file_ref",
    id: fileId,
    in_reply_to: ext.currentTurnId ?? "",
    file_id: fileId,
    ts,
    kind: "html",
    viewer: "tab",
    mime: "text/html",
    name,
    bytes: filledBytes.length,
    ...(caption ? { caption } : {}),
  });

  const shown = deps.anyPeerActive();
  const measures = Array.isArray(doc.measures) ? doc.measures.length : 0;
  const title = typeof doc.title === "string" && doc.title ? doc.title : undefined;
  const details: ShowFileResult = {
    shown,
    kind: "tab",
    path: rawPath,
    mime: "text/html",
    bytes: filledBytes.length,
    ...(!shown ? { reason: "no active peer (no paired device connected)" } : {}),
  };
  const text = shown
    ? `Presenting bass TAB sheet to user: ${rawPath}` +
      ` (${title ? `"${title}", ` : ""}${measures} measures, rendered HTML ${filledBytes.length} bytes).` +
      " The device shows a reference card and downloads the rendered sheet when the user opens it."
    : `TAB sheet prepared (${rawPath}) but no paired device is connected right now — it was not displayed.`;
  return { content: [{ type: "text", text }], details };
}

/** Core handler for the `show_file` tool: detect kind, read, validate, cap,
 *  broadcast, reply. Bytes never reach the model context (metadata only). */
function handleShowFile(
  params: { path: string; caption?: string; kind?: ShowFileKind; allowNetwork?: boolean },
  deps: ImagePipelineDeps,
): { content: { type: "text"; text: string }[]; details: ShowFileResult } {
  const rawPath = typeof params.path === "string" ? params.path.trim() : "";
  const caption = typeof params.caption === "string" ? params.caption.trim() : "";
  const overrideKind = params.kind;
  const allowNetwork = params.allowNetwork === true;
  if (!rawPath) {
    return showFileError("missing file path", "");
  }

  let absPath: string;
  try {
    absPath = resolve(rawPath);
  } catch {
    return showFileError(`invalid path: ${rawPath}`, rawPath);
  }

  let size: number;
  let mtimeMs: number;
  try {
    const s = statSync(absPath);
    if (!s.isFile()) {
      return showFileError(`not a regular file: ${rawPath}`, rawPath);
    }
    size = s.size;
    mtimeMs = s.mtimeMs;
  } catch (err) {
    const msg = fsErrorDetail(err);
    return showFileError(`cannot read ${rawPath}: ${msg}`, rawPath);
  }

  // Determine kind: explicit override wins; else detect by extension (path
  // only — no bytes needed, so this runs before the file is read into memory).
  const kind: ShowFileKind | undefined = overrideKind ?? detectFileKind(absPath);
  if (!kind) {
    return showFileError(
      `unsupported/unknown file type — pass kind= explicitly, or use a known extension ` +
        `(md/markdown, txt/json/yaml/dart/ts/py/... code, html/htm, pdf, mmd/mermaid, ` +
        `bass-tab-v1 .json): ${rawPath}`,
      rawPath,
    );
  }

  // Per-kind size cap (binary/PDF may be large; text-y kinds small).
  // Checked from stat size — an oversized file is rejected without ever
  // being loaded.
  const cap = kind === "pdf" ? SHOW_FILE_PDF_MAX_BYTES
    : kind === "file" ? SHOW_FILE_BINARY_MAX_BYTES
    : SHOW_FILE_TEXT_MAX_BYTES;
  if (size > cap) {
    return showFileError(
      `file too large (${size} bytes; max ${cap} for kind ${kind})`,
      rawPath,
    );
  }

  // Plan/158 — text-y kinds are read ONLY to validate UTF-8 (reject binary
  // pushed as text; the viewer would show garbage). PDFs and the generic
  // `file` kind skip the read entirely: bytes are served by the fetch handler
  // straight from disk, so a 50 MiB push costs one stat, not 50 MiB of I/O.
  // Hoisted so the plan/179 tab branch below can reuse the validated bytes.
  let textBytes: Buffer | undefined;
  if (kind !== "pdf" && kind !== "file") {
    let bytes: Buffer;
    try {
      bytes = readFileSync(absPath);
    } catch (err) {
      const msg = fsErrorDetail(err);
      return showFileError(`cannot read ${rawPath}: ${msg}`, rawPath);
    }
    if (!isValidUtf8(bytes)) {
      return showFileError(
        `${kind} file is not valid UTF-8 (binary) — use show_image for images or pass a different path: ${rawPath}`,
        rawPath,
      );
    }
    textBytes = bytes;
  }

  // plan/179 — UTF-8-validated text bytes can now ALSO be recognized as a
  // bass-tab-v1 document: explicit kind "tab" always takes the TAB path;
  // a .json file whose format field matches auto-detects (no kind= needed).
  // Non-matching JSON pushes keep the old text-viewer behavior.
  if (kind === "tab" || (kind === "text" && extOf(absPath) === "json")) {
    const bytes = textBytes!; // set: tab/text are neither pdf nor file
    const parsed = parseBassTabDocument(bytes);
    if (kind === "tab") {
      if (!parsed.ok) {
        return showFileError(
          `not a bass-tab-v1 document (${parsed.reason}) — kind "tab" is only for bass-tab-v1 JSON: ${rawPath}`,
          rawPath,
        );
      }
      return pushTabDocument(parsed.doc, rawPath, caption, deps);
    }
    if (parsed.ok) {
      return pushTabDocument(parsed.doc, rawPath, caption, deps);
    }
    // plain JSON: fall through to the regular text push below
  }

  const mime = mimeForFileKind(kind);

  // Plan/158 — registry record: the source of truth for on-demand fetch and
  // history merges. `absPath` stays on the PC (never serialized to the app);
  // a registry failure fails the push — a ref without a record would
  // advertise bytes the fetch handler could never serve.
  const fileId = `doc_${randomUUID()}`;
  const ts = Date.now();
  try {
    appendRegistryEntry(registryTargetForCwd(process.cwd()), {
      fileId,
      ts,
      kind,
      mime,
      name: basename(rawPath) || rawPath,
      bytes: size,
      ...(caption ? { caption } : {}),
      ...(kind === "html" && allowNetwork ? { allowNetwork: true } : {}),
      absPath,
      mtimeMs,
    });
  } catch (err) {
    const msg = fsErrorDetail(err);
    return showFileError(`could not register ${rawPath} for on-demand fetch: ${msg}`, rawPath);
  }

  // Broadcast to every connected owner — METADATA ONLY (plan/158). The app
  // shows a reference bubble and pulls bytes via agent_file_fetch when the
  // user opens/saves/shares. `id` == `file_id` (stable dedupe key across live
  // + journal replay + history merge). `allow_network` is carried only for HTML.
  // Wire key MUST be `file_id` (PROTOCOL.md): the app's AgentFileRef.fromJson
  // reads j['file_id'] strictly — a camelCase key throws at decode and the
  // card silently never renders (regression found 2026-11-07, plan/162).
  deps.broadcast({
    type: "agent_file_ref",
    id: fileId,
    in_reply_to: ext.currentTurnId ?? "",
    file_id: fileId,
    ts,
    kind,
    mime,
    name: basename(rawPath) || rawPath,
    bytes: size,
    ...(caption ? { caption } : {}),
    ...(kind === "html" && allowNetwork ? { allow_network: true } : {}),
  });

  const shown = deps.anyPeerActive();
  const details: ShowFileResult = {
    shown,
    kind,
    path: rawPath,
    mime,
    bytes: size,
    ...(!shown ? { reason: "no active peer (no paired device connected)" } : {}),
  };
  const netNote = kind === "html" ? (allowNetwork ? ", network allowed" : ", network blocked") : "";
  const text = shown
    ? `Showing ${kind} file to user: ${rawPath} (${mime}${netNote}, ${size} bytes). The device shows a reference card and downloads the bytes when the user opens, saves or shares it.`
    : `File prepared (${rawPath}) but no paired device is connected right now — it was not displayed.`;
  return { content: [{ type: "text", text }], details };
}

export function registerShowFileTool(pi: ExtensionAPI, deps: ImagePipelineDeps): void {
  const ShowFileParams = jsonSchema({
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Path to a file in the repo, relative to the session cwd (or absolute). " +
          "Markdown (.md/.markdown), plain text or code (.txt/.json/.yaml/.dart/.ts/.py/...), " +
          "PDF (.pdf), HTML (.html/.htm), Mermaid (.mmd/.mermaid), bass TAB (.json with format " +
          "bass-tab-v1 — auto-detected), or any binary file .jwlibrary/.zip/.apk/.docx/... — " +
          "auto-detected as a save/share-only card. " +
          "Size caps: 1 MiB for text/markdown/html/mermaid/tab, 20 MiB for PDF, 50 MiB for binaries.",
      },
      caption: {
        type: "string",
        description:
          "Optional subtitle shown under the bubble. The repo path is used as the viewer title.",
      },
      kind: {
        type: "string",
        enum: ["markdown", "text", "pdf", "html", "mermaid", "tab", "file"],
        description:
          "Override auto-detection and force this viewer kind. kind=tab presents a JSON file " +
          "as a bass TAB sheet (bass-tab-v1 only; auto-detected without kind= anyway). Use kind=file for " +
          "binary files (archives, .jwlibrary backups, office docs): no preview, the " +
          "user gets a card with Save/Share to pull the raw bytes to their phone.",
      },
      allowNetwork: {
        type: "boolean",
        description:
          "HTML+JS only (kind=html). Default false: JavaScript runs but ALL network is blocked " +
          "(remote <script>/<img>/css, fetch, XHR, websockets) — a safe sandbox. Set true to allow " +
          "remote resources for trusted content. Ignored for non-html kinds.",
      },
    },
    required: ["path"],
  });

  pi.registerTool<never, ShowFileResult>({
    name: "show_file",
    label: "Show file to user",
    description:
      "Display a document file from the repo to the user on their paired mobile app — " +
      "Markdown, plain text/code, PDF, HTML (with JavaScript), a Mermaid diagram, or a bass " +
      "TAB transcription (bass-tab-v1 JSON is auto-detected and rendered as a TAB sheet with " +
      "pan/zoom), each opening " +
      "a full-screen viewer. Binary files (.jwlibrary, .zip, .apk, office docs, ...) render a " +
      "save/share-only card: kind is auto-detected from the extension, or force it with kind=file. " +
      "Use when the user asks to see/read/open/send a file that is not an " +
      "image (use show_image for images). To present a bass TAB transcription to the user, just " +
      "show_file the .json — it renders as an interactive TAB sheet. Only METADATA is broadcast " +
      "(kind, name, mime, size); " +
      "the app downloads the bytes on demand when the user opens/saves/shares the file, so " +
      "large files work. Returns only metadata (kind, path, mime, size) — never the content — " +
      "so it does not bloat the model context. For HTML, JavaScript always runs; network is " +
      "blocked unless you pass allowNetwork:true. Mermaid renders offline from a bundled renderer.",
    promptSnippet:
      "show_file({path, caption?, kind?, allowNetwork?}): display a Markdown/text/PDF/HTML/Mermaid file " +
      "or a bass TAB transcription (bass-tab-v1 JSON) from disk to the user on their phone (full-screen viewer; " +
      "bytes download on demand). HTML runs JS; " +
      "network blocked unless allowNetwork. Mermaid (.mmd) renders offline. TAB JSON renders as an interactive " +
      "bass TAB sheet. Binary files (kind=file: " +
      ".jwlibrary, .zip, .docx, ...) show a save/share card. Returns metadata only.",
    parameters: ShowFileParams,
    execute: async (_toolCallId, params) =>
      handleShowFile(params as {
        path: string;
        caption?: string;
        kind?: ShowFileKind;
        allowNetwork?: boolean;
      }, deps),
  });
}

function isReceivedImageContextMessage(message: unknown): boolean {
  return typeof message === "object"
    && message !== null
    && (message as { role?: unknown }).role === "custom"
    && (message as { customType?: unknown }).customType === REMOTE_PI_RECEIVED_IMAGE_TYPE;
}

export function filterReceivedImageMessagesFromContext<T>(messages: T[] | undefined): T[] {
  return Array.isArray(messages)
    ? messages.filter((message) => !isReceivedImageContextMessage(message))
    : [];
}

export function contentFromUserMessage(
  msg: ClientUserMessage,
): Parameters<ExtensionAPI["sendUserMessage"]>[0] {
  return msg.images && msg.images.length > 0
    ? [
        ...msg.images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mime })),
        { type: "text" as const, text: msg.text },
      ]
    : msg.text;
}

