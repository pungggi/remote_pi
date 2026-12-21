# 188 — Home: filter sessions by status, sort by last use

## Context

Home shows every session in one combined list: live rooms, cached offline
rooms and keeper mirrors (plans 140, 148, 158). With a dozen worktrees and
several devices, sessions that are working right now sit between sessions
that went offline days ago. Nothing on Home separates the two, and an
offline tile does not say when it was last used.

That costs the owner time on every check. Finding the running sessions
means scanning the whole list. Finding stale offline sessions for cleanup
(plans 148 and 158) means opening them one by one.

Owner request (2026-12-21):

- Filter the Home list by session status: working, online, offline.
- Offline sessions must be sortable by last use.

Owner decisions (ask_user, 2026-12-21):

- **Filter**: freely combinable chips. Working, Online and Offline each
  toggle on and off.
- **Last use**: the later of "last message the app knows" and "last opened
  in the app".
- **Sort**: "Last use" switches the list to one flat list without group
  headers.

Out of scope: no protocol change and no edit under `pi-extension/` (see
Next plans).

## Status buckets

One pure function maps a `HomeItem` to a `HomeStatusBucket`. It uses the
same inputs as the tile's status colour (`session_tile.dart`,
`_statusColor`), so a tile never lands in a bucket that contradicts its
colour. The three buckets are mutually exclusive and exhaustive.

| Bucket | Members | Why |
|---|---|---|
| `working` | relay `working` flag, or waiting for input, or pending ask | The run is in flight. A session blocked on a prompt is in flight and needs the user, so hiding it under Online would be the one miss that hurts |
| `online` | in the live set and not a keeper mirror, including rooms with a provider error | Reachable now |
| `offline` | keeper mirrors and cached rooms outside the live set | Same definition plans 140 C and 148 already use |

Rules that need a test each:

- **A relay outage keeps the bucket.** `isRoomLive`, `isRoomWorking` and
  `isRoomWaitingForInput` all return `false` when the WebSocket drops. A
  classifier built on them alone would move every session to `offline` on a
  flaky link and empty the Online filter. The bucket reads the last-known
  live set (`_liveRoomIds`) instead. Verify by test that a dropped socket
  leaves that set untouched and that each relay snapshot replaces it.
- **Cold start without a relay**: the hydrated cache carries no live set,
  so every session counts as offline until the first snapshot arrives. This
  is honest. Nothing is known.
- **Device room** stays excluded from the list (`kDeviceRoom`, plan 120).

## Last use

`lastUseAt(epk, roomId)` is the later of two stamps:

- **Last message the app knows**: the newest `MessageRecord.ts` of any role
  in the session's `msgs` box. History sync (plans 128, 145) refreshes it
  when an idle session is opened. `SessionIndexRecord.lastMessageAt` is not
  enough: `SyncService._setActivity` writes it only for the attached room.
- **Last opened in the app**: a new durable stamp, written when the app
  attaches to a session for reading.

`null` means unknown. An unknown session shows "unknown" and always sorts
last, in both directions.

The message stamp needs no migration. Existing boxes already hold the rows.
Scan like plan 160's `lastAssistantTs` (map field reads, no JSON parsing)
and cache per session key, so a sort never scans a box inside `build`.

## Expected structure

- `app/lib/ui/home/states/home_state.dart`
  - `enum HomeStatusBucket { working, online, offline }`
  - `enum HomeSortBy { name, lastUse }`
  - `enum HomeSortDirection { newestFirst, oldestFirst }`
  - Pure `homeStatusBucketFor(...)` with explicit bool inputs (`isLive`,
    `lastKnownLive`, `keeper`, `working`, `waitingForInput`, `asking`,
    `relayConnected`), so tests drive it without a `ConnectionManager`.
  - `HomeList` carries `statusFilter`, `sortBy` and `sortDirection`.
- `app/lib/data/transport/connection_manager.dart`
  - `isRoomLiveAsOfLastSnapshot(epk, roomId)`: the ungated twin of
    `isRoomLive` (no `StatusOnline` gate, same keeper rule as
    `isRoomRealLive`). Existing gated methods keep their behaviour.
- `app/lib/data/local/boxes.dart`
  - `lastMessageTs(epk, roomId)` next to `lastAssistantTs`.
  - The open stamp lives in its own small box, modelled on `read_markers`
    (key `LocalBoxes.sessionKey(epk, roomId)`, value epoch ms):
    `lastOpenedBox()`, `lastOpenedAt(...)`, `markOpened(...)`.
  - Remove the stamp wherever plan 158's cleanup deletes a session's
    `msgs` box, so a removed session leaves no orphan.
- `app/lib/data/preferences/preferences.dart`
  - `homeStatusFilter` (default: all three buckets), `homeSortBy` (default
    `name`), `homeSortDirection` (default `newestFirst`). Load them in
    `load()` and persist them like `homeGroupBy`.
- `app/lib/ui/home/viewmodels/home_viewmodel.dart`
  - `bucketOf(item)`, `statusCounts` over ALL items (a hidden bucket still
    shows its count), `toggleStatus(bucket)`, `showAllStatuses()`,
    `setSortBy(...)`, `setSortDirection(...)`.
  - `allItems` is today's unfiltered list. `visibleItems` is `allItems`
    filtered by the enabled buckets.
  - `lastUseAt(item)` cached per session key and refreshed by that
    session's box events.
  - Stamp `markOpened` at the chokepoint where the app attaches to a
    session for reading, skipping the device room.
- `app/lib/ui/home/home_page.dart` + `widgets/`
  - `HomeStatusFilterControl`: label `SHOW`, horizontally scrollable
    `FilterChip`s with counts.
  - `HomeSortControl`: label `SORT`, `Name | Last use`, plus a direction
    toggle that is enabled only for `Last use`.
  - Controls render when the UNFILTERED list is non-empty. Today's gate
    (`vm.visibleItems.isNotEmpty`) would hide the chips together with the
    list they emptied.
  - `lastUse` active: one flat `SliverList`, no `SessionGroupHeader` and no
    `ModelGroupLabel`. The grouping control stays visible but disabled, so
    the layout does not jump.
  - `SessionTile` shows the last-use time when sort is `lastUse`.
  - A filtered-empty state with a "Show all" action. An unfiltered-empty
    list keeps `_LonelyEmptyState`.
- UI strings stay English, like the existing tile strings.

## Steps with acceptance criteria

1. **Classifier and accessor**
   - Every bucket is reachable; waiting beats idle; a keeper mirror is
     offline; a room with a provider error is online.
   - Relay down: the bucket is the one from before the outage.
   - Cold start with no relay: offline.
2. **Last use**
   - The later of both stamps wins; each stamp alone works; neither is
     unknown.
   - The open stamp survives a restart and is deleted by session cleanup.
   - A Home tap and a deep link into a chat both stamp.
   - No box scan runs inside a widget `build`.
3. **Preferences**
   - Round-trip for all three values; defaults on a fresh store; an unknown
     stored value falls back to its default.
4. **ViewModel**
   - Counts cover all items, also for hidden buckets.
   - All chips off gives an empty visible list.
   - `name` keeps today's order and grouping, so existing Home tests pass
     unchanged.
   - `lastUse` orders the whole filtered list, both directions, unknown
     last.
   - The order follows a changed stamp without leaving Home.
5. **Home UI**
   - Chips toggle independently, show counts, and survive a restart.
   - `lastUse` renders no group headers and disables the grouping control.
   - Each tile shows its last-use time in `lastUse` mode.
   - Both empty states render in the right situation; "Show all" restores
     every bucket.
6. **Verification**
   - `flutter analyze`: no new issues.
   - `flutter test`: green.

## DoD

- [ ] Default settings reproduce today's Home: all buckets on, sort `name`,
      same order, same headers.
- [ ] `flutter analyze` and `flutter test` are clean.
- [ ] Manual check with at least one working, one idle-online and two
      offline sessions: toggle each chip, sort oldest first, restart the
      app, settings kept.
- [ ] No file changed outside `app/`.

## Next plans

- **Extension-published `last_activity_at`** in room meta (additive,
  optional field): accurate for sessions that ran while the app was away.
  Cross-package, so it gets its own plan.
- **A fourth chip "Waiting"** if the merged Working bucket proves too
  coarse in daily use.
