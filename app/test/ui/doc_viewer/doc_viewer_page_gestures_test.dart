// plan/179 follow-up (device report, 2026-12-09) — which part of DocViewerPage
// owns a vertical drag.
//
// A WebView-based viewer (html pages, the TAB sheet, mermaid) scrolls or pans
// itself. On a real phone the wrapper's swipe-to-dismiss detector sat above
// the WebView and won the gesture arena over the platform view, which then
// only received touchcancel: the page could not pan vertically at all, and a
// fast downward pan closed the viewer instead. The detector now covers only
// the top bar for those kinds.
//
// The real html/mermaid viewers embed a WebView, which cannot run under the
// widget-test binding, so the content is replaced by a plain box through the
// page's test seam. What matters is the wiring AROUND the content.

import 'dart:typed_data';

import 'package:app/ui/doc_viewer/doc_viewer_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _contentKey = Key('content');
const _title = 'sheet';

Widget _app(String kind, {String? viewer}) => MaterialApp(
      home: Builder(
        builder: (context) => Scaffold(
          body: Center(
            child: TextButton(
              onPressed: () => Navigator.of(context).push(
                MaterialPageRoute<void>(
                  builder: (_) => DocViewerPage(
                    bytes: Uint8List(0),
                    kind: kind,
                    viewer: viewer,
                    title: _title,
                    bodyOverride: () =>
                        const SizedBox.expand(key: _contentKey),
                  ),
                ),
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );

void main() {
  /// Opens the viewer over a host route, so a dismiss pops back to 'open'.
  Future<void> open(WidgetTester tester, String kind, {String? viewer}) async {
    await tester.pumpWidget(_app(kind, viewer: viewer));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.byType(DocViewerPage), findsOneWidget);
  }

  /// Fast downward fling: the release velocity is far above the 600 px/s
  /// dismiss threshold.
  Future<void> flingDown(WidgetTester tester, FinderBase<Element> on) async {
    await tester.fling(on, const Offset(0, 240), 2000);
    await tester.pumpAndSettle();
  }

  /// Deliberately slow drag: well under the threshold.
  Future<void> dragSlowly(WidgetTester tester, FinderBase<Element> on) async {
    await tester.timedDrag(on, const Offset(0, 120), const Duration(seconds: 2));
    await tester.pumpAndSettle();
  }

  void expectStillOpen() {
    expect(find.byType(DocViewerPage), findsOneWidget);
    expect(find.text('open'), findsNothing);
  }

  void expectDismissed() {
    expect(find.byType(DocViewerPage), findsNothing);
    expect(find.text('open'), findsOneWidget);
  }

  group('content owns the vertical drag (swipe-to-dismiss stays off it)', () {
    testWidgets('html: a fast downward fling on the page does NOT dismiss',
        (tester) async {
      await open(tester, 'html');
      await flingDown(tester, find.byKey(_contentKey));
      expectStillOpen();
    });

    testWidgets('html + viewer tab: a fling on the sheet does NOT dismiss',
        (tester) async {
      await open(tester, 'html', viewer: 'tab');
      await flingDown(tester, find.byKey(_contentKey));
      expectStillOpen();
    });

    testWidgets('mermaid: a fling on the diagram does NOT dismiss',
        (tester) async {
      await open(tester, 'mermaid');
      await flingDown(tester, find.byKey(_contentKey));
      expectStillOpen();
    });
  });

  group('swipe-to-dismiss stays available', () {
    testWidgets('html: a fast downward fling on the TOP BAR dismisses',
        (tester) async {
      await open(tester, 'html');
      await flingDown(tester, find.text(_title));
      expectDismissed();
    });

    testWidgets('html: a slow drag on the top bar does not dismiss',
        (tester) async {
      await open(tester, 'html');
      await dragSlowly(tester, find.text(_title));
      expectStillOpen();
    });

    testWidgets('html: the Close button still dismisses', (tester) async {
      await open(tester, 'html');
      await tester.tap(find.byTooltip('Close'));
      await tester.pumpAndSettle();
      expectDismissed();
    });
  });

  group('other kinds keep the full-area detector (unchanged behaviour)', () {
    testWidgets('text: a fast downward fling on the content dismisses',
        (tester) async {
      await open(tester, 'text');
      await flingDown(tester, find.byKey(_contentKey));
      expectDismissed();
    });

    testWidgets('file: a fast downward fling on the content dismisses',
        (tester) async {
      await open(tester, 'file');
      await flingDown(tester, find.byKey(_contentKey));
      expectDismissed();
    });
  });
}
