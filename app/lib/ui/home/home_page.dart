import 'package:app/data/actions/actions_repository.dart' show ActionFailure;
import 'package:app/data/preferences/preferences.dart'
    show HomeGroupBy, HomeSortBy, KeepAliveMode;
import 'package:app/data/transport/epk_encoding.dart';
import 'package:app/pairing/storage.dart';
import 'package:app/protocol/protocol.dart'
    show RoomInfo, OpenTerminalResult, PlanUsage, WireWorktree;
import 'package:app/routing/adaptive.dart';
import 'package:app/routing/routes.dart';
import 'package:app/ui/chat/widgets/linkify.dart' show openUrl;
import 'package:app/ui/core/themes/themes.dart';
import 'package:app/ui/core/widgets/branch_name_dialog.dart';
import 'package:app/ui/home/states/home_state.dart';
import 'package:app/ui/settings/settings_sheet.dart';
import 'package:app/ui/home/viewmodels/home_viewmodel.dart';
import 'package:app/ui/home/viewmodels/session_cleanup_report.dart'
    show CleanupBatchPrep;
import 'package:app/ui/home/widgets/widgets.dart';
import 'package:app/ui/update/widgets/update_banner.dart';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:provider/provider.dart';

/// Plan-18 follow-up — iOS-style large title that collapses into a
/// compact bar when scrolled. Built with `SliverAppBar +
/// FlexibleSpaceBar`. Subtitle shows the first paired Mac + relay
/// status. Body is sectioned by the selected model/repository grouping.
class HomePage extends StatelessWidget {
  const HomePage({super.key});

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final vm = context.watch<HomeViewModel>();
    final state = vm.state;

    // Plan/tablet — tell the adaptive shell whether Home has anything to
    // list. On a zero-state (no Pi paired / empty list) the shell drops
    // the two-pane split and shows this page full-width + centered. Done
    // post-frame so we never notify mid-build.
    final isZeroState = switch (state) {
      HomeLoading() => false,
      HomeNoPeer() => true,
      HomeList() => state.items(normalizeEpk: toStandardB64).isEmpty,
    };
    final shell = context.read<ShellLayout>();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      shell.setZeroState(isZeroState);
    });

    return Scaffold(
      backgroundColor: colors.bg,
      body: SafeArea(
        child: RefreshIndicator(
          onRefresh: vm.refreshGitStatus,
          color: colors.accent,
          child: CustomScrollView(
            slivers: [
              _buildLargeTitleBar(context, vm, state),
              // Plan 44 — Android-only update notice. Sits at the top of the
              // scroll content (below the title, above the list); shrinks to
              // zero height when there's nothing to announce, so it's invisible
              // on iOS and when no newer version exists.
              const SliverToBoxAdapter(child: UpdateBanner()),
              // Plan/188 — gate filter/sort/group controls on the UNFILTERED
              // list so hiding every bucket never hides the chips themselves.
              if (state is HomeList && vm.allItems.isNotEmpty) ...[
                SliverToBoxAdapter(
                  child: HomeStatusFilterControl(
                    selected: vm.statusFilter,
                    counts: vm.statusCounts,
                    onToggle: vm.toggleStatus,
                  ),
                ),
                SliverToBoxAdapter(
                  child: HomeSortControl(
                    sortBy: vm.sortBy,
                    direction: vm.sortDirection,
                    onSortByChanged: vm.setSortBy,
                    onDirectionChanged: vm.setSortDirection,
                  ),
                ),
                SliverToBoxAdapter(
                  child: HomeGroupingControl(
                    value: vm.groupBy,
                    enabled: vm.sortBy == HomeSortBy.name,
                    onChanged: vm.setGroupBy,
                  ),
                ),
              ],
              // Plan 116 — sustained-offline (> 60 s) reliability nudge.
              if (state is HomeList && state.showReliabilityBanner)
                SliverToBoxAdapter(child: _ReliabilityBanner(vm: vm)),
              // Security fix 2026-08 (H2) — Online but over a plaintext
              // `ws://` LAN dial: the traffic is readable by anyone on the
              // same network. Persistent (not dismissable) while true.
              if (state is HomeList &&
                  state.showInsecureTransportBanner &&
                  !state.showReliabilityBanner)
                const SliverToBoxAdapter(child: _InsecureTransportBanner()),
              switch (state) {
                HomeLoading() => SliverFillRemaining(
                  hasScrollBody: false,
                  child: Center(
                    child: CircularProgressIndicator(color: colors.accent),
                  ),
                ),
                HomeNoPeer() => const SliverFillRemaining(
                  hasScrollBody: false,
                  child: _EmptyState(),
                ),
                HomeList() => _buildListSlivers(context, vm, state),
              },
            ],
          ),
        ),
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Large title (iOS-style)
  // ---------------------------------------------------------------------------

  Widget _buildLargeTitleBar(
    BuildContext context,
    HomeViewModel vm,
    HomeState state,
  ) {
    final colors = context.colors;
    final subtitle = _subtitleFor(context, vm, state);
    const maxExpanded = 124.0;
    return SliverAppBar(
      backgroundColor: colors.bg,
      surfaceTintColor: colors.bg,
      elevation: 0,
      scrolledUnderElevation: 0,
      pinned: true,
      stretch: false,
      expandedHeight: maxExpanded,
      collapsedHeight: 56,
      toolbarHeight: 56,
      automaticallyImplyLeading: false,
      actions: [
        // Plan/158 — batch cleanup of finished sessions. Shown when at least
        // one offline tile exists (the candidate pool); eligibility is
        // refined at tap time (registry fetch per PC).
        if (state is HomeList && vm.offlineCleanupItems().isNotEmpty)
          IconButton(
            tooltip: 'Clean up finished sessions',
            icon: Icon(LucideIcons.eraser, color: colors.muted2),
            onPressed: () => _showCleanupBatch(context, vm),
          ),
        // Plan/121 — Projects list (discovered repos on the paired PC).
        IconButton(
          tooltip: 'Projects',
          icon: Icon(LucideIcons.folderGit, color: colors.muted2),
          onPressed: () => context.push(RoutePaths.projects),
        ),
        IconButton(
          tooltip: 'Settings',
          icon: Icon(LucideIcons.settings, color: colors.muted2),
          // Tablet → bottom sheet (keeps the chat in context); phone →
          // full-screen push. See openSettings.
          onPressed: () => openSettings(context),
        ),
        const SizedBox(width: 4),
      ],
      // Title rendering happens entirely inside flexibleSpace so the
      // large form (expanded) and compact form (collapsed) never
      // overlap. Using `SliverAppBar.title` here
      // would overlay the compact title on top of the large one
      // while expanded — that was the "two app bars" bug.
      flexibleSpace: LayoutBuilder(
        builder: (ctx, constraints) {
          final maxH = constraints.maxHeight;
          const minH = 56.0;
          // t=1 → fully expanded; t=0 → fully collapsed.
          final t = ((maxH - minH) / (maxExpanded - minH)).clamp(0.0, 1.0);
          return Stack(
            fit: StackFit.expand,
            children: [
              Container(color: colors.bg),
              // Large title block — fades OUT as we collapse.
              Positioned(
                left: 20,
                right: 20,
                bottom: 8,
                child: IgnorePointer(
                  ignoring: t < 0.05,
                  child: Opacity(
                    opacity: t,
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          'Piper',
                          style: brandTextStyle(
                            fontSize: 32,
                            fontWeight: FontWeight.w700,
                            color: colors.text,
                            letterSpacing: -0.5,
                            height: 1.05,
                          ),
                        ),
                        const SizedBox(height: 6),
                        subtitle,
                      ],
                    ),
                  ),
                ),
              ),
              // Compact title — only appears once almost collapsed.
              // A mid-scroll cross-fade showed BOTH Piper labels at once.
              Positioned(
                left: 20,
                right: 64, // leave space for the actions icon
                top: 0,
                height: 56,
                child: IgnorePointer(
                  ignoring: t >= 0.05,
                  child: Opacity(
                    opacity: t < 0.05 ? 1 : 0,
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: Text(
                        'Piper',
                        style: brandTextStyle(
                          fontSize: 16,
                          fontWeight: FontWeight.w600,
                          color: colors.text,
                          letterSpacing: -0.2,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              // Bottom divider — only shows once collapsed.
              Positioned(
                left: 0,
                right: 0,
                bottom: 0,
                child: Opacity(
                  opacity: 1 - t,
                  child: Divider(color: colors.border, height: 1, thickness: 1),
                ),
              ),
            ],
          );
        },
      ),
    );
  }

  /// Subtitle line under "Piper": ● Relay · [Connected|Awaiting pairing|Offline].
  /// Reflects the app→relay WS state (not per-Pi presence) so the
  /// user always knows whether the app itself is reachable.
  ///
  /// `HomeNoPeer` is the special case where no peer is paired yet —
  /// the WS is never opened (its URL embeds the destination peer's
  /// pubkey), so `isRelayConnected` is false but that doesn't mean
  /// the relay is down. Render a neutral "Awaiting pairing" instead
  /// of the alarming amber "Offline".
  Widget _subtitleFor(BuildContext context, HomeViewModel vm, HomeState state) {
    final colors = context.colors;
    final connected = vm.isRelayConnected;
    final sleeping = vm.isSleeping;
    final awaitingPairing = state is HomeNoPeer;
    // Sleeping and Offline both support an explicit reconnect action.
    final canReconnect = !connected && !awaitingPairing;
    final Color dotColor;
    final String statusLabel;
    final Color statusColor;
    if (connected) {
      dotColor = colors.success;
      statusLabel = 'Connected';
      statusColor = colors.muted;
    } else if (awaitingPairing) {
      dotColor = colors.muted;
      statusLabel = 'Awaiting pairing';
      statusColor = colors.muted;
    } else if (sleeping) {
      dotColor = colors.muted;
      statusLabel = 'Sleeping';
      statusColor = colors.muted;
    } else {
      dotColor = colors.warning;
      statusLabel = 'Offline';
      statusColor = colors.warning;
    }
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          width: 7,
          height: 7,
          decoration: BoxDecoration(shape: BoxShape.circle, color: dotColor),
        ),
        const SizedBox(width: 8),
        Text(
          'Relay',
          style: TextStyle(
            fontFamily: kMonoFamily,
            color: colors.text,
            fontSize: 13,
          ),
        ),
        const SizedBox(width: 6),
        Text(
          '·',
          style: TextStyle(
            fontFamily: kMonoFamily,
            color: colors.muted,
            fontSize: 13,
          ),
        ),
        const SizedBox(width: 6),
        () {
          final label = Text(
            statusLabel,
            style: TextStyle(
              fontFamily: kMonoFamily,
              color: statusColor,
              fontSize: 13,
            ),
          );
          if (!canReconnect) return label;
          // Plan 114 (B) — tap "Offline" to reset the backoff and redial now.
          return Tooltip(
            message: 'Reconnect now',
            child: GestureDetector(onTap: vm.reconnect, child: label),
          );
        }(),
      ],
    );
  }

  // ---------------------------------------------------------------------------
  // List body
  // ---------------------------------------------------------------------------

  Widget _buildListSlivers(
    BuildContext context,
    HomeViewModel vm,
    HomeList state,
  ) {
    final all = vm.allItems;
    if (all.isEmpty) {
      return const SliverFillRemaining(
        hasScrollBody: false,
        child: _LonelyEmptyState(),
      );
    }
    final visible = vm.visibleItems;
    if (visible.isEmpty) {
      return SliverFillRemaining(
        hasScrollBody: false,
        child: _FilteredEmptyState(onShowAll: vm.showAllStatuses),
      );
    }

    // One combined list, either flat (lastUse sort) or sectioned by the
    // selected provider/repository mode. Cross-device lists keep a device
    // label on every tile so identical room names stay unambiguous.
    final showDeviceLabels =
        visible.map((item) => item.peer.remoteEpk).toSet().length > 1;
    final children = <Widget>[];
    if (vm.sortBy == HomeSortBy.lastUse) {
      // Plan/188 — flat list without group/model headers.
      for (final item in visible) {
        children.add(
          _buildItemRowAt(
            context,
            vm,
            state,
            item,
            showDeviceLabel: showDeviceLabels,
            showLastUse: true,
          ),
        );
      }
    } else if (vm.groupBy == HomeGroupBy.provider) {
      // Plan/161 — provider ▸ model nesting: the provider header carries
      // the subscription usage ONCE (account-scoped), the model rows are
      // compact sub-labels.
      for (final section in vm.visibleProviderSections) {
        final sectionUsage = vm.planUsageForSection(section);
        children.add(
          SessionGroupHeader(
            label: section.label,
            count: section.itemCount,
            // Plan/156 — quota text + bar, only when an online session of
            // this provider published one.
            usage: sectionUsage,
            // Plan/157 — 🔄×N chip; confirm dialog + send live here (the
            // header only reports the tap and renders per the usage rules).
            onRedeemResetCard: sectionUsage != null
                ? (kind) =>
                    _confirmRedeemResetCard(context, vm, kind, sectionUsage)
                : null,
          ),
        );
        for (final model in section.models) {
          children.add(ModelGroupLabel(label: model.label, count: model.items.length));
          for (final item in model.items) {
            children.add(
              _buildItemRowAt(
                context,
                vm,
                state,
                item,
                showDeviceLabel: showDeviceLabels,
              ),
            );
          }
        }
      }
    } else {
      for (final group in vm.visibleGroups) {
        children.add(
          SessionGroupHeader(
            label: group.label,
            count: group.items.length,
          ),
        );
        for (final item in group.items) {
          children.add(
            _buildItemRowAt(
              context,
              vm,
              state,
              item,
              showDeviceLabel: showDeviceLabels,
            ),
          );
        }
      }
    }
    return SliverPadding(
      padding: const EdgeInsets.fromLTRB(0, 0, 0, 24),
      sliver: SliverList(
        delegate: SliverChildBuilderDelegate(
          (ctx, i) => children[i],
          childCount: children.length,
        ),
      ),
    );
  }

  Widget _buildItemRowAt(
    BuildContext context,
    HomeViewModel vm,
    HomeList state,
    HomeItem it, {
    required bool showDeviceLabel,
    bool showLastUse = false,
  }) {
    final colors = context.colors;
    final isLive = vm.isRoomOnline(it);
    final isReconnecting = !vm.isRelayConnected;
    final isWorking = vm.isRoomWorking(it.peer.remoteEpk, it.room.roomId);
    // Plan/134 — the tri-state input: waiting beats working in the tile's
    // 5-state dot.
    final isWaitingForInput = vm.isRoomWaitingForInput(
      it.peer.remoteEpk,
      it.room.roomId,
    );
    // Plan/170 — pending-ask fanout hint (covers rooms the app is not
    // attached to); feeds the same warning color as waiting-for-input.
    final isAsking = vm.isRoomAsking(it.peer.remoteEpk, it.room.roomId);
    // Plan/tablet — highlight the open session, but only in the two-pane
    // layout (on phone the list is covered by the pushed chat, so a
    // persistent highlight would be meaningless).
    final isSelected =
        isWideLayout(context) &&
        context.watch<SessionSelection>().matches(
          it.peer.remoteEpk,
          it.room.roomId,
        );
    // Plan/160 — the row's swiped subtitle position lives in the
    // HomeViewModel keyed by 'epk|roomId', so it follows the session through
    // group reordering, rebuilds AND lazy scroll-outs. (SliverList child
    // state is matched positionally — a StatefulWidget's phase would reset
    // on any reorder or scroll-out; review f1, PR #103.)
    final sessionKey = '${toStandardB64(it.peer.remoteEpk)}|${it.room.roomId}';
    return KeyedSubtree(
      key: ValueKey('session-tile|$sessionKey'),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          // Plan/149 — rebuild the tile when unread changes (msgs row
          // delivery or read-marker advance), independent of rooms stream
          // updates. The listenable merges the session's msgs box and the
          // read-markers box.
          ListenableBuilder(
            listenable: vm.unreadListenable(it.peer.remoteEpk, it.room.roomId),
            builder: (context, _) => SessionTile(
              peer: it.peer,
              isLive: isLive,
              isReconnecting: isReconnecting,
              isWorking: isWorking,
              isWaitingForInput: isWaitingForInput,
              isAsking: isAsking,
              isSelected: isSelected,
              notifyOnDone: vm.notifyOnDone(it.peer.remoteEpk, it.room.roomId),
              room: it.room,
              deviceLabel: showDeviceLabel ? _deviceFor(it.peer) : null,
              git:
                  it.room.git ??
                  state
                      .gitByKey['${toStandardB64(it.peer.remoteEpk)}|${it.room.roomId}'],
              groupBy: vm.groupBy,
              lastPrompt: vm.lastUserPrompt(it.peer.remoteEpk, it.room.roomId),
              lastResponseAt: vm.lastResponseAt(
                it.peer.remoteEpk,
                it.room.roomId,
              ),
              lastUseAt: vm.lastUseAt(it),
              showLastUse: showLastUse,
              unread: vm.unreadCount(it.peer.remoteEpk, it.room.roomId),
              subtitlePhase: vm.subtitlePhaseFor(sessionKey),
              onCycleSubtitle: (delta) => vm.cycleSubtitle(sessionKey, delta),
              onOpenRef: _openRefUrl(context, it.room),
              onOpen: () => _open(context, vm, it.peer, it.room),
              onLongPress: () =>
                  _showSessionMenu(context, vm, it, isLive: isLive),
            ),
          ),
          Divider(color: colors.border, height: 1),
        ],
      ),
    );
  }

  /// Plan/149 — the slot tap opens the linked GitHub ref (PR wins over
  /// issue). No URL on the slot → the tap falls through to the row
  /// (open chat).
  VoidCallback? _openRefUrl(BuildContext context, RoomInfo room) {
    final url = room.ghRef?.display?.url;
    if (url == null || url.isEmpty) return null;
    return () => openUrl(context, url);
  }

  // ---------------------------------------------------------------------------
  // Long-press menu (preserved from prior plan-17 wiring)
  // ---------------------------------------------------------------------------

  void _showSessionMenu(
    BuildContext context,
    HomeViewModel vm,
    HomeItem it, {
    required bool isLive,
  }) {
    // Plan/148 (PR #70 review) — NO worktree fetch here: opening the menu must
    // never route the shared connection, or the chat visible in the tablet
    // split view would have its next send routed to whatever room the fetch
    // used. The cleanup entry shows optimistically on offline tiles; the
    // route + registry fetch + match happen at TAP time in _deleteWorktree,
    // where the modal barrier blocks the chat for the whole detour.
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: context.colors.bg,
      builder: (sheetCtx) {
        final colors = sheetCtx.colors;
        // Scrollable: the menu is now tall enough to overflow the sheet cap
        // on small screens (PR #70 review).
        return SafeArea(
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                // Plan/132 — per-session completion notification toggle.
                // Lives at the top (the session's own setting) and keeps the
                // sheet open so the user can see the state flip. Stateful so
                // the switch repaints without closing the menu; the tile's
                // bell badge updates via the HomeViewModel re-emit.
                StatefulBuilder(
                  builder: (sheetCtx, setSheetState) {
                    final enabled = vm.notifyOnDone(
                      it.peer.remoteEpk,
                      it.room.roomId,
                    );
                    final mode = vm.keepAliveMode;
                    final hint = switch (mode) {
                      KeepAliveMode.off =>
                        'Background connection is off — turn Keep-alive on in '
                            'Settings to receive these.',
                      KeepAliveMode.whenCharging =>
                        'Fires while the app is backgrounded and connected '
                            '(charging by default — see Settings).',
                      KeepAliveMode.always =>
                        'Fires while the app is backgrounded and connected.',
                      KeepAliveMode.balanced =>
                        'Fires while connected, or by a validated '
                            'UnifiedPush wake.',
                    };
                    return SwitchListTile(
                      secondary: Icon(
                        enabled ? LucideIcons.bellRing : LucideIcons.bell,
                        color: colors.accent,
                      ),
                      title: Text(
                        'Notify when finished',
                        style: TextStyle(color: colors.text),
                      ),
                      subtitle: Text(
                        hint,
                        style: TextStyle(color: colors.muted, fontSize: 11),
                      ),
                      value: enabled,
                      onChanged: (value) async {
                        final granted = await vm.setNotifyOnDone(
                          it.peer.remoteEpk,
                          it.room.roomId,
                          value,
                        );
                        setSheetState(() {});
                        if (!value || granted) return;
                        if (!sheetCtx.mounted) return;
                        ScaffoldMessenger.of(sheetCtx).showSnackBar(
                          const SnackBar(
                            duration: Duration(seconds: 4),
                            content: Text(
                              'Notification permission is off for Piper — '
                              'enable it in system settings to get alerts.',
                            ),
                          ),
                        );
                      },
                    );
                  },
                ),
                // Plan/124 — bring this OFFLINE session back to life in its own
                // cwd: resume the existing conversation (no new worktree, no
                // pin). Only offered when the room is offline — an online
                // session is already alive.
                if (!isLive)
                  ListTile(
                    leading: Icon(LucideIcons.zap, color: colors.accent),
                    title: Text(
                      'Start session',
                      style: TextStyle(color: colors.text),
                    ),
                    subtitle: Text(
                      'Resume this session on the computer.',
                      style: TextStyle(color: colors.muted, fontSize: 11),
                    ),
                    onTap: () {
                      Navigator.of(sheetCtx).pop();
                      _startSession(context, vm, it);
                    },
                  ),
                // Plan/108 — open a terminal for THIS session straight from
                // the list (same worktree+pi flow as the Quick Actions sheet).
                ListTile(
                  leading: Icon(
                    LucideIcons.terminalSquare,
                    color: colors.accent,
                  ),
                  title: Text(
                    'Open terminal',
                    style: TextStyle(color: colors.text),
                  ),
                  subtitle: Text(
                    'New pi tab in a worktree off this folder.',
                    style: TextStyle(color: colors.muted, fontSize: 11),
                  ),
                  onTap: () {
                    Navigator.of(sheetCtx).pop();
                    _openTerminal(context, vm, it);
                  },
                ),
                // Plan/158 — THE consolidated cleanup: one entry that removes
                // the worktree + branch (when tracked), makes the PC forget
                // the room (no keeper resurrection — plan/148's missing
                // half), and drops the phone-side record. Replaces plan/17's
                // "Delete session (local only)" + plan/148's worktree-only
                // entry. Shown on offline tiles (keeper mirrors count as
                // offline); whether the folder is really a tracked worktree
                // is validated at tap time — the menu itself never touches
                // the shared connection (PR #70 review).
                if (!isLive && vm.mayOfferCleanup(it))
                  ListTile(
                    leading: Icon(LucideIcons.eraser, color: colors.error),
                    title: Text(
                      'Clean up session…',
                      style: TextStyle(color: colors.text),
                    ),
                    subtitle: Text(
                      'Worktree, PC memory and phone copy — in one go.',
                      style: TextStyle(color: colors.muted, fontSize: 11),
                    ),
                    onTap: () {
                      Navigator.of(sheetCtx).pop();
                      _cleanupSession(context, vm, it);
                    },
                  ),
                ListTile(
                  leading: Icon(LucideIcons.pencil, color: colors.accent),
                  title: Text(
                    'Rename session',
                    style: TextStyle(color: colors.text),
                  ),
                  onTap: () {
                    Navigator.of(sheetCtx).pop();
                    _promptRename(context, vm, it);
                  },
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  /// Plan/158 — confirm + execute the CONSOLIDATED cleanup for an offline
  /// session. Tap time is the first moment the shared connection may be
  /// routed (PR #70 review): resolve the registry match (null = untracked
  /// folder, which is fine — the dialog then offers only forget + local
  /// delete), confirm with the itemized dialog, then run the VM's
  /// [HomeViewModel.cleanupSession]. A git refusal keeps the tile; a
  /// success drops it (the VM deletes the phone record).
  Future<void> _cleanupSession(
    BuildContext context,
    HomeViewModel vm,
    HomeItem it,
  ) async {
    // Capture the messenger first: dialogs run on the root navigator and
    // the toasts must survive the awaits regardless of navigation.
    final messenger = ScaffoldMessenger.of(context);
    _toast(messenger, 'Checking worktree…', isError: false);
    WireWorktree? worktree;
    try {
      worktree = await vm.findWorktreeFor(
        epk: it.peer.remoteEpk,
        roomId: it.room.roomId,
      );
    } on ActionFailure catch (e) {
      _toast(messenger, e.message, isError: true);
      return;
    } catch (_) {
      _toast(messenger, 'Could not reach the computer', isError: true);
      return;
    }
    if (!context.mounted) return;
    final request = await showCleanupSessionDialog(
      context,
      sessionTitle: _titleFor(it.peer, it.room),
      worktree: worktree,
      ghRef: it.room.ghRef,
    );
    if (request == null) return;
    try {
      final report = await vm.cleanupSession(
        epk: it.peer.remoteEpk,
        roomId: it.room.roomId,
        worktree: worktree,
        removeWorktree: request.removeWorktree,
        deleteHistory: request.deleteHistory,
      );
      _toast(messenger, report.message, isError: !report.ok);
    } on ActionFailure catch (e) {
      _toast(messenger, e.message, isError: true);
    } catch (_) {
      _toast(messenger, 'Could not clean up the session', isError: true);
    }
  }

  /// Plan/108 — open a terminal (worktree + `pi` tab) for a specific
  /// session from the Home list. Prompts for the new worktree's branch
  /// name (the Pi validates it), routes the action to that session's Pi,
  /// and toasts the Pi's outcome. Mirrors the Quick Actions flow but
  /// targets the tapped tile's (peer, room, cwd).
  Future<void> _openTerminal(
    BuildContext context,
    HomeViewModel vm,
    HomeItem it,
  ) async {
    // Capture the messenger before any dialog — dialogs run on the root
    // navigator and we want the toast to survive regardless.
    final messenger = ScaffoldMessenger.of(context);
    final branch = await _promptBranchName(context);
    if (!context.mounted || branch == null) return; // cancelled
    if (branch.isEmpty) {
      _toast(messenger, 'Enter a branch name', isError: true);
      return;
    }
    final OpenTerminalResult r;
    // Issue #144 — a repair under way says so while this call is pending.
    final notices = vm.notices.listen((m) => _toast(messenger, m, isError: false));
    try {
      r = await vm.openTerminal(
        epk: it.peer.remoteEpk,
        roomId: it.room.roomId,
        cwd: it.room.cwd,
        branch: branch,
      );
    } on ActionFailure catch (e) {
      _toast(messenger, e.message, isError: true);
      return;
    } catch (_) {
      _toast(messenger, 'Could not open terminal', isError: true);
      return;
    } finally {
      await notices.cancel();
    }
    if (!context.mounted) return;
    _toast(messenger, r.message, isError: !r.ok);
  }

  /// Plan/124 + plan/152 — bring an offline session back to life in its own
  /// cwd (no new worktree, no pin). The device daemon resumes a stored Pi
  /// session ID in a terminal, or uses visible `pi --continue` for older rooms.
  /// The room re-announces and the tile flips live via the rooms push.
  Future<void> _startSession(
    BuildContext context,
    HomeViewModel vm,
    HomeItem it,
  ) async {
    final messenger = ScaffoldMessenger.of(context);
    final cwd = it.room.cwd;
    if (cwd == null || cwd.isEmpty) {
      _toast(messenger, 'This session has no folder to revive', isError: true);
      return;
    }
    _toast(messenger, 'Starting session…', isError: false);
    // Issue #144 — a repair under way says so while this call is pending.
    final notices = vm.notices.listen((m) => _toast(messenger, m, isError: false));
    try {
      final result = await vm.startSession(
        epk: it.peer.remoteEpk,
        cwd: cwd,
        name: it.room.name,
      );
      if (!context.mounted) return;
      // The spawned pi re-announces the same room; the tile flips live via
      // the rooms push. Prefer the PC's specific terminal-resume message.
      _toast(
        messenger,
        result.message.isNotEmpty
            ? result.message
            : 'Session started — coming online',
        isError: false,
      );
    } on ActionFailure catch (e) {
      if (!context.mounted) return;
      _toast(messenger, e.message, isError: true);
    } catch (_) {
      if (!context.mounted) return;
      _toast(messenger, 'Could not start session', isError: true);
    } finally {
      await notices.cancel();
    }
  }

  /// Plan/112b — prompts for the new worktree's git branch name. Returns
  /// null on cancel, an empty string on Create-with-no-input (caller
  /// validates), or the trimmed name. The branch also names the worktree
  /// folder (`<project-basename>_<branch>`).
  Future<String?> _promptBranchName(BuildContext context) {
    // BranchNameDialog owns its TextEditingController in State (disposed
    // during element teardown, after the EditableText unsubscribes) — the
    // old `whenComplete(controller.dispose)` disposed it too early, before
    // the deferred focus teardown, which crashed under the switchTo storm.
    return showDialog<String>(
      context: context,
      builder: (_) => const BranchNameDialog(),
    );
  }

  void _toast(
    ScaffoldMessengerState messenger,
    String message, {
    required bool isError,
  }) {
    // The action can resolve after the page was disposed (user navigated
    // away mid-await); showSnackBar throws on a disposed messenger, so
    // drop the toast silently instead of crashing.
    if (!messenger.mounted) return;
    final colors = messenger.context.colors;
    messenger.showSnackBar(
      SnackBar(
        backgroundColor: colors.surface,
        behavior: SnackBarBehavior.floating,
        content: Text(
          message,
          style: TextStyle(
            fontFamily: kMonoFamily,
            fontSize: 12,
            color: isError ? colors.error : colors.accent,
          ),
        ),
        duration: const Duration(seconds: 3),
      ),
    );
  }

  /// Plan/157 — the confirm gate. Returns true ONLY on the explicit
  /// Redeem press; barrier-dismiss and Cancel both yield false. Static so
  /// the consent rule is unit-testable without a full page harness.
  @visibleForTesting
  static Future<bool> showResetCardConfirm(
    BuildContext context, {
    required bool weekly,
    required int remainingAfter,
    String? earliestExpire,
  }) {
    return showDialog<bool>(
      context: context,
      builder: (dCtx) {
        final colors = dCtx.colors;
        return AlertDialog(
          backgroundColor: colors.bg,
          title: Text(
            weekly ? 'Redeem weekly reset card?' : 'Redeem 5h reset card?',
            style: TextStyle(color: colors.text),
          ),
          content: Text(
            '${weekly ? 'Resets the weekly limit (and the 5h window). ' : 'Resets the 5h window. '}'
            '$remainingAfter card(s) left after this.'
            '${earliestExpire == null ? '' : '\nEarliest card expires $earliestExpire.'}'
            '\n\nThis cannot be undone.',
            style: TextStyle(color: colors.muted, fontSize: 13, height: 1.4),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dCtx).pop(false),
              child: Text('Cancel', style: TextStyle(color: colors.muted)),
            ),
            TextButton(
              onPressed: () => Navigator.of(dCtx).pop(true),
              child: Text(
                'Redeem',
                style: TextStyle(
                  color: colors.error,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ],
        );
      },
    ).then((v) => v ?? false);
  }

  /// Plan/157 — the ONLY path that redeems a z.ai reset card: explicit
  /// confirm dialog → typed request → typed reply → toast. Nothing sends
  /// without the dialog's Redeem press (extension double-checks provider
  /// + single-flight on its side).
  Future<void> _confirmRedeemResetCard(
    BuildContext context,
    HomeViewModel vm,
    String kind,
    PlanUsage usage,
  ) async {
    final cards = usage.resetCards;
    final weekly = kind == 'week';
    final count = weekly ? cards?.week.count ?? 0 : cards?.fiveHour.count ?? 0;
    final expire = weekly
        ? cards?.week.earliestExpire
        : cards?.fiveHour.earliestExpire;
    // Captured BEFORE the dialog awaits — the toast may fire long after.
    final messenger = ScaffoldMessenger.maybeOf(context);
    final confirmed = await showResetCardConfirm(
      context,
      weekly: weekly,
      remainingAfter: count - 1,
      earliestExpire: expire,
    );
    if (!confirmed) return;

    try {
      final result = await vm.redeemResetCard(kind);
      if (messenger == null) return;
      if (result.ok) {
        _toast(
          messenger,
          result.remaining > 0
              ? 'Reset card redeemed — ${result.remaining} left. Quota refreshes shortly.'
              : 'Reset card redeemed. Quota refreshes shortly.',
          isError: false,
        );
      } else {
        _toast(
          messenger,
          'Redemption failed: ${result.message ?? 'unknown error'}',
          isError: true,
        );
      }
    } on ActionFailure catch (e) {
      if (messenger == null) return;
      _toast(messenger, 'Redemption failed: ${e.message}', isError: true);
    }
  }

  Future<void> _promptRename(
    BuildContext context,
    HomeViewModel vm,
    HomeItem it,
  ) async {
    final controller = TextEditingController(text: it.room.name ?? '');
    final result = await showDialog<String?>(
      context: context,
      builder: (dCtx) {
        final colors = dCtx.colors;
        return AlertDialog(
          backgroundColor: colors.bg,
          title: Text('Rename session', style: TextStyle(color: colors.text)),
          content: TextField(
            controller: controller,
            autofocus: true,
            style: TextStyle(color: colors.text, fontFamily: kMonoFamily),
            decoration: InputDecoration(
              hintText: it.room.cwd ?? 'Session',
              hintStyle: TextStyle(color: colors.muted),
              enabledBorder: OutlineInputBorder(
                borderSide: BorderSide(color: colors.border),
              ),
              focusedBorder: OutlineInputBorder(
                borderSide: BorderSide(color: colors.accent),
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dCtx).pop(null),
              child: Text('Cancel', style: TextStyle(color: colors.muted)),
            ),
            TextButton(
              onPressed: () => Navigator.of(dCtx).pop(controller.text.trim()),
              child: Text('Save', style: TextStyle(color: colors.accent)),
            ),
          ],
        );
      },
    );
    if (result == null) return;
    await vm.renameRoom(it.peer.remoteEpk, it.room.roomId, result);
  }

  // Plan/158 — the plan/17 "Delete session (local only)" entry was folded
  // into the consolidated "Clean up session…" flow (see [_cleanupSession]):
  // a local-only delete always resurrected the tile via the keeper, so it
  // was a trap, not a feature.

  /// Plan/158 — batch cleanup from the app bar: resolve candidates at tap
  /// time (one registry fetch per PC), open the sheet, run the confirmed
  /// selection. The sheet owns selection/history-toggle/results UI; the VM
  /// owns per-item isolation and routing.
  Future<void> _showCleanupBatch(BuildContext context, HomeViewModel vm) async {
    final messenger = ScaffoldMessenger.of(context);
    _toast(messenger, 'Checking finished sessions…', isError: false);
    final candidates = vm.offlineCleanupItems();
    final CleanupBatchPrep prep;
    try {
      prep = await vm.batchCleanupCandidates(candidates);
    } on ActionFailure catch (e) {
      _toast(messenger, e.message, isError: true);
      return;
    } catch (_) {
      _toast(messenger, 'Could not reach the computer', isError: true);
      return;
    }
    if (!context.mounted) return;
    if (prep.plans.isEmpty) {
      _toast(
        messenger,
        prep.unreachablePeers.isEmpty
            ? 'No finished sessions to clean up.'
            : 'Could not reach ${prep.unreachablePeers.join(', ')} — nothing '
                  'checked.',
        isError: prep.unreachablePeers.isNotEmpty,
      );
      return;
    }
    await showModalBottomSheet<void>(
      context: context,
      backgroundColor: context.colors.bg,
      isScrollControlled: true,
      builder: (sheetCtx) => CleanupBatchSheet(
        prep: prep,
        onConfirm: (plans, deleteHistory) {
          // Map the selected plan rows back to their items (identity is
          // (epk, roomId); the tile list can't have changed under the modal
          // barrier, but match defensively anyway).
          final byKey = {
            for (final c in candidates)
              '${c.peer.remoteEpk}|${c.room.roomId}': c,
          };
          final items = [
            for (final p in plans)
              if (byKey['${p.epk}|${p.roomId}'] != null)
                byKey['${p.epk}|${p.roomId}']!,
          ];
          return vm.cleanupFinishedSessions(
            items: items,
            removeWorktrees: true,
            deleteHistory: deleteHistory,
          );
        },
      ),
    );
  }

  static Future<void> _open(
    BuildContext context,
    HomeViewModel vm,
    PeerRecord peer,
    RoomInfo room,
  ) async {
    // Sets prefs (selectedPeerEpk + room) + switchRoom so a fresh
    // ChatViewModel binds to this session.
    await vm.openSession(peer.remoteEpk, roomId: room.roomId);
    if (!context.mounted) return;
    final title = _titleFor(peer, room);
    // Plan/32g — the device (Mac) name we already know here. The Chat AppBar's
    // line 2 renders this immediately instead of flickering empty/room-title
    // until the PeerRecord loads async.
    final device = _deviceFor(peer);
    // Plan/32g — the live state of this tile (the green dot). Passed so the
    // Chat AppBar's status dot starts correct instead of flashing
    // "reconnecting" before the runtime is read.
    final online = vm.isRoomLive(peer.remoteEpk, room.roomId);
    // Mark the UI selection — drives the tablet detail pane AND the
    // highlighted tile. Set AFTER openSession so the detail's fresh
    // ChatViewModel reads the already-updated prefs.
    context.read<SessionSelection>().select(
      peer.remoteEpk,
      room.roomId,
      title,
      device,
      online,
    );
    // Phone: full-screen chat (root push → native back/swipe). Tablet:
    // the detail pane reacts to the selection above — no nav needed.
    if (!isWideLayout(context)) {
      context.push(
        '/chat',
        extra: {'title': title, 'device': device, 'online': online},
      );
    }
  }

  /// Plan/32g — the paired-device label for the Chat AppBar's line 2
  /// (nickname → sessionName → epk prefix). Mirrors [ChatPage]'s own peer
  /// resolution so there's no change when the PeerRecord finishes loading.
  static String _deviceFor(PeerRecord peer) =>
      (peer.nickname?.isNotEmpty ?? false)
      ? peer.nickname!
      : peer.sessionName.isNotEmpty
      ? peer.sessionName
      : peer.remoteEpk.substring(0, 8);

  /// Plan/24-fix-title: the peer/room label we already know here, so the
  /// Chat AppBar doesn't show '—' / 'Piper' until the ChatViewModel
  /// loads the PeerRecord + the first room_meta_updated arrives. Prefers
  /// room.name (per-cwd title) → cwd tail → nickname → sessionName.
  static String _titleFor(PeerRecord peer, RoomInfo room) {
    final roomCwdTail = room.cwd
        ?.split('/')
        .where((s) => s.isNotEmpty)
        .lastOrNull;
    return (room.name?.isNotEmpty ?? false)
        ? room.name!
        : (roomCwdTail != null && roomCwdTail.isNotEmpty)
        ? roomCwdTail
        : (peer.nickname?.isNotEmpty ?? false)
        ? peer.nickname!
        : peer.sessionName.isNotEmpty
        ? peer.sessionName
        : peer.remoteEpk.substring(0, 8);
  }
}

/// Plan/188 — empty state shown when sessions exist but the active status
/// filter hides every one of them. Offers a one-tap "Show all" reset.
class _FilteredEmptyState extends StatelessWidget {
  final VoidCallback onShowAll;

  const _FilteredEmptyState({required this.onShowAll});

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: kMaxContentWidth),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 32, vertical: 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(LucideIcons.slidersHorizontal, color: colors.muted, size: 36),
              const SizedBox(height: 12),
              Text(
                'No sessions match the active filters.',
                textAlign: TextAlign.center,
                style: TextStyle(
                  fontFamily: kMonoFamily,
                  color: colors.muted2,
                  fontSize: 13,
                ),
              ),
              const SizedBox(height: 12),
              OutlinedButton(
                onPressed: onShowAll,
                style: OutlinedButton.styleFrom(
                  foregroundColor: colors.accent,
                  side: BorderSide(color: colors.border),
                  textStyle: const TextStyle(
                    fontFamily: kMonoFamily,
                    fontSize: 12,
                  ),
                ),
                child: const Text('Show all'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Plan-17 follow-up — soft empty state for paired-but-no-rooms.
class _LonelyEmptyState extends StatelessWidget {
  const _LonelyEmptyState();

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: kMaxContentWidth),
        child: Opacity(
          opacity: 0.35,
          child: Padding(
            padding: const EdgeInsets.all(32),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(LucideIcons.moon, color: colors.muted, size: 56),
                const SizedBox(height: 18),
                Text(
                  'Nothing here…',
                  style: TextStyle(
                    fontFamily: kMonoFamily,
                    color: colors.muted2,
                    fontSize: 14,
                    fontWeight: FontWeight.w500,
                  ),
                ),
                const SizedBox(height: 6),
                Text(
                  'When a paired Pi opens a session, it shows up here.',
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    fontFamily: kMonoFamily,
                    color: colors.muted,
                    fontSize: 11,
                    height: 1.4,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _EmptyState extends StatelessWidget {
  const _EmptyState();

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: kMaxContentWidth),
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(LucideIcons.scanQrCode, color: colors.muted, size: 48),
              const SizedBox(height: 16),
              Text(
                'No pairings yet',
                style: TextStyle(color: colors.muted2, fontSize: 14),
              ),
              const SizedBox(height: 6),
              Text(
                'Scan a QR from your Mac to start.',
                style: TextStyle(color: colors.muted, fontSize: 12),
              ),
              const SizedBox(height: 24),
              FilledButton.icon(
                onPressed: () => context.push('/pair'),
                style: FilledButton.styleFrom(
                  backgroundColor: colors.accent,
                  foregroundColor: colors.onAccent,
                ),
                icon: const Icon(LucideIcons.scanQrCode, size: 18),
                label: const Text('Scan QR'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Plan 116 — proactive nudge shown after the relay has been non-Online for
/// > 60 s. Tapping opens the connection-reliability page (battery exemption +
/// Tailscale deep-links); the ✕ dismisses until the connection recovers.
/// Security fix 2026-08 (H2) — persistent warning while the app is Online
/// over a NON-confidential transport: the default LAN dial is `ws://` to the
/// relay's RFC1918 address. Everything the app sends/receives (chat, code,
/// images) is readable by any device on the same WLAN, and a MITM holding
/// the relay key could impersonate the Pi. Not dismissable — it's a
/// property of the connection, not a nudge; it clears when the user points
/// the app at `https://` or an overlay (Tailscale) relay and reconnects.
class _InsecureTransportBanner extends StatelessWidget {
  const _InsecureTransportBanner();

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
      child: Material(
        color: colors.warning.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(10),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
          child: Row(
            children: [
              Icon(LucideIcons.shieldAlert, size: 18, color: colors.warning),
              const SizedBox(width: 10),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Text(
                    'Insecure connection — relay over ws://. '
                    'Traffic is unencrypted on this network. '
                    'Use https:// or an overlay (Tailscale) relay.',
                    style: TextStyle(
                      fontFamily: kMonoFamily,
                      fontSize: 12,
                      color: colors.text,
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ReliabilityBanner extends StatelessWidget {
  const _ReliabilityBanner({required this.vm});
  final HomeViewModel vm;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
      child: Material(
        color: colors.warning.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(10),
        child: InkWell(
          onTap: () => context.push('/settings/reliability'),
          borderRadius: BorderRadius.circular(10),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
            child: Row(
              children: [
                Icon(LucideIcons.wifiOff, size: 18, color: colors.warning),
                const SizedBox(width: 10),
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 8),
                    child: Text(
                      'Connection unreliable — improve reliability',
                      style: TextStyle(
                        fontFamily: kMonoFamily,
                        fontSize: 12,
                        color: colors.text,
                      ),
                    ),
                  ),
                ),
                IconButton(
                  tooltip: 'Dismiss',
                  icon: Icon(LucideIcons.x, size: 16, color: colors.muted2),
                  visualDensity: VisualDensity.compact,
                  onPressed: vm.dismissReliabilityBanner,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
