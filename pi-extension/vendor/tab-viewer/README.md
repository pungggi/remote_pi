# Vendored Bass TAB viewer template — DO NOT EDIT BY HAND

`tab-viewer.template.html` is **vendored** from the music repo, which is the
**source of truth**:

    C:/Users/Alessandro/source/music_work_tab-viewer/viewer/   (branch work/tab-viewer)

The template is a GENERATED file (built there with
`node viewer/build-standalone.js --template`). Never edit the vendored copy by
hand — your change is silently lost on the next sync, and hand edits break the
`__TAB_DATA__` placeholder contract the extension's tab push relies on
(plan/179).

## How to update

    # 1. edit the viewer sources in the music repo, then rebuild there:
    node viewer/build-standalone.js --template

    # 2. sync the built template into this package:
    node scripts/sync-tab-template.mjs
    #    (or: node scripts/sync-tab-template.mjs --from <music repo dir>)

    # 3. run the extension tests, commit both repos' changes together.

## What the extension does with it

`show_file` (plan/179) fills the `__TAB_DATA__` placeholder inside
`<script type="application/json" id="tab-data">` with a validated
`bass-tab-v1` JSON document and pushes the filled, self-contained HTML to the
app as `kind: "html"` + `viewer: "tab"`. The page exposes
`window.tabZoomBy(factor)` / `window.tabPanBy(dx, dy)` / `window.tabFit()` for
the app's TabViewer gesture bridge, and renders fine in the plain HtmlViewer
(older apps): inline JS only, works under the app's sandbox CSP.
