import 'package:app/data/preferences/preferences.dart'
    show HomeSortBy, HomeSortDirection, HomeStatusBucket;
import 'package:app/ui/core/themes/themes.dart';
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

/// Plan/188 — horizontally scrollable status filter chips (`Working`, `Online`,
/// `Offline`) with counts across ALL unfiltered sessions.
class HomeStatusFilterControl extends StatelessWidget {
  final Set<HomeStatusBucket> selected;
  final Map<HomeStatusBucket, int> counts;
  final ValueChanged<HomeStatusBucket> onToggle;

  const HomeStatusFilterControl({
    super.key,
    required this.selected,
    required this.counts,
    required this.onToggle,
  });

  static String _labelFor(HomeStatusBucket bucket, int count) =>
      switch (bucket) {
        HomeStatusBucket.working => 'Working ($count)',
        HomeStatusBucket.online => 'Online ($count)',
        HomeStatusBucket.offline => 'Offline ($count)',
      };

  static Color _dotColorFor(AppColors colors, HomeStatusBucket bucket) =>
      switch (bucket) {
        HomeStatusBucket.working => colors.working,
        HomeStatusBucket.online => colors.success,
        HomeStatusBucket.offline => colors.muted,
      };

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 12, 20, 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'SHOW',
            style: TextStyle(
              fontFamily: kMonoFamily,
              fontSize: 11,
              color: colors.muted,
              fontWeight: FontWeight.w600,
              letterSpacing: 1.0,
            ),
          ),
          const SizedBox(height: 8),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                for (var i = 0; i < HomeStatusBucket.values.length; i++) ...[
                  if (i > 0) const SizedBox(width: 8),
                  _buildChip(colors, HomeStatusBucket.values[i]),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildChip(AppColors colors, HomeStatusBucket bucket) {
    final isSelected = selected.contains(bucket);
    final count = counts[bucket] ?? 0;
    final dotColor = _dotColorFor(colors, bucket);
    return FilterChip(
      key: ValueKey('home-status-chip-${bucket.name}'),
      selected: isSelected,
      showCheckmark: false,
      onSelected: (_) => onToggle(bucket),
      avatar: Container(
        width: 8,
        height: 8,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          color: isSelected ? dotColor : colors.muted.withValues(alpha: 0.45),
        ),
      ),
      label: Text(
        _labelFor(bucket, count),
        style: TextStyle(
          fontFamily: kMonoFamily,
          fontSize: 12,
          color: isSelected ? colors.text : colors.muted,
        ),
      ),
      backgroundColor: colors.bg,
      selectedColor: colors.surface,
      side: BorderSide(color: isSelected ? dotColor : colors.border),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
      materialTapTargetSize: MaterialTapTargetSize.padded,
      visualDensity: VisualDensity.compact,
    );
  }
}

/// Plan/188 — `SORT` control switching between `Name` (grouped) and
/// `Last use` (flat), plus a direction toggle enabled only for `Last use`.
class HomeSortControl extends StatelessWidget {
  final HomeSortBy sortBy;
  final HomeSortDirection direction;
  final ValueChanged<HomeSortBy> onSortByChanged;
  final ValueChanged<HomeSortDirection> onDirectionChanged;

  const HomeSortControl({
    super.key,
    required this.sortBy,
    required this.direction,
    required this.onSortByChanged,
    required this.onDirectionChanged,
  });

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final canToggleDirection = sortBy == HomeSortBy.lastUse;
    final isNewestFirst = direction == HomeSortDirection.newestFirst;
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 8, 20, 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'SORT',
            style: TextStyle(
              fontFamily: kMonoFamily,
              fontSize: 11,
              color: colors.muted,
              fontWeight: FontWeight.w600,
              letterSpacing: 1.0,
            ),
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Expanded(
                child: SegmentedButton<HomeSortBy>(
                  segments: const [
                    ButtonSegment(value: HomeSortBy.name, label: Text('Name')),
                    ButtonSegment(
                      value: HomeSortBy.lastUse,
                      label: Text('Last use'),
                    ),
                  ],
                  selected: {sortBy},
                  showSelectedIcon: false,
                  onSelectionChanged: (selection) =>
                      onSortByChanged(selection.first),
                  style: ButtonStyle(
                    minimumSize: const WidgetStatePropertyAll(Size(48, 48)),
                    backgroundColor: WidgetStateProperty.resolveWith(
                      (states) => states.contains(WidgetState.selected)
                          ? colors.surface
                          : colors.bg,
                    ),
                    foregroundColor: WidgetStateProperty.resolveWith(
                      (states) => states.contains(WidgetState.selected)
                          ? colors.text
                          : colors.muted,
                    ),
                    side: WidgetStatePropertyAll(
                      BorderSide(color: colors.border),
                    ),
                    textStyle: const WidgetStatePropertyAll(
                      TextStyle(fontFamily: kMonoFamily, fontSize: 12),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              SizedBox(
                width: 48,
                height: 48,
                child: IconButton(
                  key: const ValueKey('home-sort-direction-toggle'),
                  tooltip: isNewestFirst ? 'Newest first' : 'Oldest first',
                  onPressed: canToggleDirection
                      ? () => onDirectionChanged(
                          isNewestFirst
                              ? HomeSortDirection.oldestFirst
                              : HomeSortDirection.newestFirst,
                        )
                      : null,
                  style: IconButton.styleFrom(
                    backgroundColor: canToggleDirection
                        ? colors.surface
                        : colors.bg,
                    foregroundColor: colors.text,
                    disabledForegroundColor: colors.muted.withValues(
                      alpha: 0.45,
                    ),
                    side: BorderSide(color: colors.border),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(24),
                    ),
                  ),
                  icon: Icon(
                    isNewestFirst ? LucideIcons.arrowDown : LucideIcons.arrowUp,
                    size: 16,
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
