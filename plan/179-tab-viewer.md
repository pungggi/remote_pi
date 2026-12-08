# 179 — Bass TAB viewer (bass-tab-v1 documents in the app)

## Context

The music repo (`C:/Users/Alessandro/source/music_work_tab-viewer`, branch
`work/tab-viewer`) produces bass-guitar transcriptions in the `bass-tab-v1`
JSON format and ships a dependency-free HTML/SVG renderer. The viewer has a
single-file build with a `__TAB_DATA__` placeholder
(`viewer/dist/tab-viewer.template.html`, ~45 KB, verified to render under the
app's exact HTML sandbox CSP on a phone viewport) and a host bridge:
`window.tabZoomBy(factor)`, `window.tabPanBy(dx, dy)`, `window.tabFit()`.

Goal: a Pi agent can present a transcription to the user inside the Piper app
(`show_file`), and the app renders it as a native-quality TAB sheet —
wide SVG document, Flutter-driven pan/pinch, zoom toolbar.

Precedent to follow: plan/144 (MermaidViewer) — bundled renderer + Flutter-side
gesture bridge, because in-page touch streams are unreliable inside the TLHC
platform view. Transport precedent: plan/158 — metadata-only `agent_file_ref` +
on-demand `agent_file_fetch` (the fetch handler serves whatever `absPath` the
registry entry names, guarded by mtime+size, so a *generated* file works with
zero fetch-path changes).

## Chosen design

**The extension fills the template; the wire stays `kind: "html"` with a new
optional `viewer: "tab"` hint.** No version exchange, no new wire kind.

Why this shape (and not a new `tab` wire kind or app-side template filling):

- **No version gate needed.** `agent_file_ref.kind` must stay inside the set
  older apps know: an unknown kind degrades an old app to an
  "Unsupported kind" screen. A `viewer` field is ignored by old apps at decode
  (Dart `fromJson` reads known keys only), so one push serves every app
  version.
- **Old apps still work.** The fetched bytes are a *filled, self-contained*
  TAB page. An old app's HtmlViewer renders it (inline JS is sandboxed but the
  page is verified under exactly that CSP); the page's own −/+ zoom buttons and
  native scroll work by tap.
- **The extension owns the template.** Old-app support *requires* the filled
  HTML to exist, which requires the template on the PC. Bundling a second copy
  in the app would be dead weight: the TabViewer receives already-filled HTML
  and never needs it. (Deviation from the task brief, which suggested bundling
  the template in `app/assets/`; recorded deliberately.)
- **The TabViewer stays thin.** Modeled on MermaidViewer minus rendering: load
  fetched bytes in a WebView, inject a small bootstrap (JS channel + status
  notify + `touch-action: none` on the sheet scroller so pan/pinch has a single
  code path), drive `tabPanBy`/`tabZoomBy`/`tabFit` from a raw `Listener`
  bridge and toolbar buttons.

`show_file` changes:

- `kind` accepts `"tab"` (explicit: "this JSON is a bass-tab-v1 document").
- Auto-detect: a `.json` push whose parsed top-level `format` is
  `"bass-tab-v1"` is presented as a TAB document without `kind=`.

Push flow (metadata-only preserved):

1. Read + UTF-8-check the source JSON (cap: the 1 MiB text cap).
2. Validate: JSON parses, `format === "bass-tab-v1"`, `measures` is an array.
   Deep per-measure validation stays in the renderer (it reports broken
   measures with red bars instead of failing).
3. Fill the vendored template: serialize the JSON, escape `<` → `\u003c`
   (safe inside `<script type="application/json">`; `JSON.parse` decodes it
   back), replace the single `__TAB_DATA__` placeholder.
4. Write `tab-<uuid>.html` into the pushed-files cache dir (0700, files 0600),
   register it (`kind: "html"`, `viewer: "tab"`, `mime: "text/html"`, name =
   JSON basename, bytes = filled size, absPath = cache file), broadcast
   `agent_file_ref` with `viewer: "tab"`.

Wire (addition is one optional field):

```jsonc
{ "type": "agent_file_ref",
  "file_id": "doc_<uuid>", "id": "doc_<uuid>",
  "kind": "html",                   // unchanged — every app decodes this
  "viewer": "tab",                  // NEW, optional: render as Bass TAB
  "mime": "text/html",
  "name": "stay-with-me.json",      // the JSON name stays the identity
  "bytes": 51000,                   // filled size (JSON + template chrome)
  "caption": "..." }
```

The registry sidecar carries `viewer` too, so history replay re-emits the hint
to new apps; old apps replay it as a plain html ref.

### Compat matrix

| extension | app | result |
|---|---|---|
| new | new | bubble "Bass TAB" → TabViewer (bridge + toolbar) |
| new | old | plain html bubble → HtmlViewer renders the filled TAB page (buttons + scroll) |
| old | new | no `viewer` field → HtmlViewer as today |
| history | any | refs replay with `viewer` when present; unknown/absent = plain html |

## Expected structure

- `plan/179-tab-viewer.md` — this file.
- `pi-extension/vendor/tab-viewer/tab-viewer.template.html` — vendored copy
  (generated file; never edited by hand).
- `pi-extension/vendor/tab-viewer/README.md` — provenance + sync rules.
- `pi-extension/scripts/sync-tab-template.mjs` — copies the template from the
  music repo (source of truth) into `vendor/`.
- `pi-extension/src/images/pipeline.ts` — tab detection/validation/fill/push.
- `pi-extension/src/session/file_registry.ts` — `viewer` field.
- `pi-extension/src/protocol/types.ts` + `PROTOCOL.md` — `viewer` on refs.
- `pi-extension/src/main.ts` — history merge re-emits `viewer`.
- `app/lib/protocol/protocol.dart`, `app/lib/data/local/records/message_record.dart`,
  `app/lib/data/sync/sync_service.dart` — `viewer` round-trip.
- `app/lib/ui/chat/widgets/agent_file_bubble.dart` — Bass TAB label/icon.
- `app/lib/ui/doc_viewer/tab_viewer.dart` — new viewer.
- `app/lib/ui/doc_viewer/doc_viewer_page.dart` — route html+viewer=tab.

## Steps

### 1. Plan + vendored template (extension)

- Vendor the template + sync script; add `vendor` to the package `files`.
- **AC**: sync script copies from the music repo and fails loudly when it is
  missing; `node scripts/sync-tab-template.mjs` produces a byte-identical copy.

### 2. Extension tab push

- `pipeline.ts`: kind `"tab"` + auto-detect + validation + fill + cache write +
  registry/ref with `viewer: "tab"`; tool schema/description updated ("present
  a bass TAB transcription to the user").
- `file_registry.ts` + `types.ts` + `main.ts`: `viewer` field end to end.
- **AC** (unit tests beside `show_file.test.ts`): auto-detect pushes as TAB;
  explicit `kind:"tab"` works; non-bass-tab JSON unchanged (text viewer);
  invalid format rejected with a clear error; filled HTML contains the data and
  no placeholder; `</script>` inside strings cannot break out; registry entry +
  broadcast carry `viewer`; tool_result stays metadata-only (no base64).

### 3. App viewer + routing

- Protocol/record/sync `viewer` round-trip; bubble label/icon; DocViewerPage
  routes html+`viewer==tab` to TabViewer; share/save as `.tab.html`, JSON name
  kept as the title; tab exempt from the vertical-drag dismiss (mermaid rule).
- TabViewer: WebView + sandbox CSP + injected bootstrap (notify channel,
  `touch-action: none` on `#sheetScroller`), Listener pan/pinch bridge
  (`tabPanBy` / `tabZoomBy` / `tabFit`), zoom toolbar, offline badge.
- **AC**: `flutter analyze` zero issues; widget/pure tests for the bootstrap
  injection, the `.tab.html` save name, decode of `viewer`, and bubble labels.

### 4. Docs

- PROTOCOL.md: document `viewer` on `agent_file_ref`, the tab push flow, and
  the compat matrix above.
- **AC**: the wire example matches `types.ts` field-for-field.

### 5. Verification

- `pnpm --dir pi-extension test && typecheck && build` green.
- `flutter analyze` (zero issues) + `flutter test` green.
- Performance: build a synthetic ~110-measure document (the real one arrives
  later), fill the template, check filled size ≪ 1 MiB and that render cost is
  the page's own (same code path as the verified 10-measure sample; the SVG
  layout is linear in measures).
- Manual device check: only if a device/emulator is attached — otherwise
  stated explicitly in the handoff.

## DoD

- Everything committed on `feat/tab-viewer` (no merge/publish/tag).
- Both test suites + analyze + typecheck + build green.
- Old-app behavior spelled out and test-covered on the extension side.

## Next plans

- The full ~110-measure `out/stay-with-me.json` transcription arrives in the
  music repo later; a real-device render pass with it is the natural follow-up.
- iOS WKWebView caveat: the template uses CSS `zoom`; Chromium is verified,
  WebKit supports it in current versions — worth one manual iOS pass if TAB
  viewing on iOS matters.
