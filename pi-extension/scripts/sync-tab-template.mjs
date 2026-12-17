#!/usr/bin/env node
// plan/179 — sync the vendored Bass TAB viewer template from its source of
// truth, the music repo. The vendored copy under vendor/tab-viewer/ is a
// BUILD ARTIFACT: never edit it by hand. Edit the music repo sources, rebuild
// there (node viewer/build-standalone.js --template), then re-run this script.
//
// Usage:
//   node scripts/sync-tab-template.mjs [--from <music repo dir>]
//
// Source resolution order:
//   1. --from <dir>
//   2. env MUSIC_TAB_VIEWER_DIR
//   3. the sibling checkout …/source/music_work_tab-viewer, i.e. next to the
//      `pi/` folder that contains this repo's `packages/` directory — fails
//      with a clear message when that is absent
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dest = join(pkgRoot, "vendor", "tab-viewer", "tab-viewer.template.html");

const fromIdx = process.argv.indexOf("--from");
const argFrom = fromIdx > 0 ? process.argv[fromIdx + 1] : undefined;
// <repo>/pi-extension → up four levels is the folder that holds `pi/`; the
// music repo is expected next to it (…/source/music_work_tab-viewer).
const defaultRoot = resolve(pkgRoot, "..", "..", "..", "..", "music_work_tab-viewer");
const srcRoot = resolve(argFrom ?? process.env.MUSIC_TAB_VIEWER_DIR ?? defaultRoot);
const src = join(srcRoot, "viewer", "dist", "tab-viewer.template.html");

if (!existsSync(src)) {
  console.error(`[sync-tab-template] template not found at ${src}`);
  console.error("[sync-tab-template] Pass --from <music repo dir>, set MUSIC_TAB_VIEWER_DIR,");
  console.error("[sync-tab-template] or build it first in the music repo: node viewer/build-standalone.js --template");
  process.exit(1);
}

const bytes = readFileSync(src);
if (bytes.length === 0) {
  console.error("[sync-tab-template] source template is empty — refusing to copy");
  process.exit(1);
}
if (!bytes.includes("__TAB_DATA__")) {
  console.error("[sync-tab-template] source template has no __TAB_DATA__ placeholder — refusing");
  process.exit(1);
}

mkdirSync(dirname(dest), { recursive: true });
copyFileSync(src, dest);

const sha = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
const mtime = statSync(src).mtime.toISOString();
console.log(`[sync-tab-template] synced ${bytes.length} bytes (sha256 ${sha}, source mtime ${mtime})`);
console.log(`[sync-tab-template] from ${src}`);
console.log(`[sync-tab-template] to   ${dest}`);
