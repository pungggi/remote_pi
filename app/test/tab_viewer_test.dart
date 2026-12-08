import 'dart:io';

import 'package:app/data/local/records/message_record.dart';
import 'package:app/domain/session_state.dart';
import 'package:app/protocol/protocol.dart';
import 'package:app/ui/doc_viewer/doc_viewer_page.dart';
import 'package:app/ui/doc_viewer/tab_viewer.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('plan/179 — AgentFileRef viewer hint (live push)', () {
    test('parses viewer: "tab" from the wire', () {
      final msg = ServerMessage.fromJson({
        'type': 'agent_file_ref',
        'id': 'doc_1',
        'in_reply_to': '',
        'file_id': 'doc_1',
        'ts': 1730000000000,
        'kind': 'html',
        'viewer': 'tab',
        'mime': 'text/html',
        'name': 'stay-with-me.json',
        'bytes': 51000,
        'caption': 'the transcription',
      });

      expect(msg, isA<AgentFileRef>());
      final ref = msg as AgentFileRef;
      expect(ref.kind, 'html');
      expect(ref.viewer, 'tab');
      expect(ref.mime, 'text/html');
      expect(ref.name, 'stay-with-me.json');
    });

    test('viewer stays null on a plain html push (older extensions)', () {
      final msg = ServerMessage.fromJson({
        'type': 'agent_file_ref',
        'id': 'doc_2',
        'in_reply_to': '',
        'file_id': 'doc_2',
        'kind': 'html',
        'mime': 'text/html',
      });

      final ref = msg as AgentFileRef;
      expect(ref.viewer, isNull);
    });

    test('an unknown viewer value decodes untouched (forward tolerant)', () {
      final msg = ServerMessage.fromJson({
        'type': 'agent_file_ref',
        'id': 'doc_3',
        'in_reply_to': '',
        'file_id': 'doc_3',
        'kind': 'html',
        'viewer': 'piano',
      });

      // The hint is carried as-is; routing only matches 'tab', so anything
      // else degrades to the plain HtmlViewer.
      expect((msg as AgentFileRef).viewer, 'piano');
    });
  });

  group('plan/179 — AgentFileRefEvt viewer hint (history replay)', () {
    test('parses viewer: "tab" from a history event', () {
      final msg = SessionHistoryEvent.fromJson({
        'ts': 1730000000000,
        'type': 'agent_file_ref',
        'file_id': 'doc_4',
        'kind': 'html',
        'viewer': 'tab',
        'mime': 'text/html',
        'name': 'song.json',
        'bytes': 123,
        'caption': '',
      });

      expect(msg, isA<AgentFileRefEvt>());
      final evt = msg as AgentFileRefEvt;
      expect(evt.viewer, 'tab');
      expect(evt.kind, 'html');
    });

    test('viewer stays null when absent', () {
      final msg = SessionHistoryEvent.fromJson({
        'ts': 1730000000000,
        'type': 'agent_file_ref',
        'file_id': 'doc_5',
        'kind': 'pdf',
      });

      expect((msg as AgentFileRefEvt).viewer, isNull);
    });
  });

  group('plan/179 — MessageFile viewer round-trip', () {
    test('viewer survives toJson/fromJson', () {
      const file = MessageFile(
        kind: 'html',
        viewer: 'tab',
        mime: 'text/html',
        fileId: 'doc_6',
        name: 'song.json',
        bytes: 51000,
      );

      final restored = MessageFile.fromJson(file.toJson());
      expect(restored, file);
      expect(restored.viewer, 'tab');
    });

    test('viewer is omitted from JSON when absent', () {
      const file = MessageFile(kind: 'html', mime: 'text/html');
      expect(file.toJson().containsKey('viewer'), isFalse);
      expect(MessageFile.fromJson(file.toJson()).viewer, isNull);
    });
  });

  group('plan/179 — AgentFileMsg domain round-trip', () {
    test('toChatMessage carries the viewer hint', () {
      final record = MessageRecord(
        id: 'doc_7',
        seq: 1,
        role: MsgRole.assistant,
        text: '',
        file: MessageFile(
          kind: 'html',
          viewer: 'tab',
          mime: 'text/html',
          fileId: 'doc_7',
          name: 'song.json',
          bytes: 51000,
        ),
        ts: DateTime.fromMillisecondsSinceEpoch(1730000000000),
      );

      final msg = record.toChatMessage();
      expect(msg, isA<AgentFileMsg>());
      expect((msg as AgentFileMsg).viewer, 'tab');
    });
  });

  group('plan/179 — tabSheetSaveName', () {
    test('swaps a .json name to .tab.html', () {
      expect(tabSheetSaveName('stay-with-me.json'), 'stay-with-me.tab.html');
      expect(tabSheetSaveName('STAY-WITH-ME.JSON'), 'STAY-WITH-ME.tab.html');
    });

    test('appends the suffix when there is no .json tail', () {
      expect(tabSheetSaveName('groove'), 'groove.tab.html');
      expect(tabSheetSaveName('take.1'), 'take.1.tab.html');
    });

    test('never returns an empty name', () {
      expect(tabSheetSaveName('.json'), 'tab-sheet.tab.html');
      expect(tabSheetSaveName(''), 'tab-sheet.tab.html');
    });
  });

  group('plan/179 — tabTempFileName', () {
    test('two viewers opened in the same millisecond never share a path', () {
      final now = DateTime.fromMillisecondsSinceEpoch(1730000000000);
      final a = tabTempFileName(Object(), now);
      final b = tabTempFileName(Object(), now);
      expect(a, isNot(b));
      expect(a, endsWith('-1730000000000.html'));
      expect(b, endsWith('-1730000000000.html'));
    });

    test('same owner at different times yields different names', () {
      final owner = Object();
      final t0 = DateTime.fromMillisecondsSinceEpoch(1730000000000);
      expect(
        tabTempFileName(owner, t0),
        isNot(tabTempFileName(owner, t0.add(const Duration(milliseconds: 1)))),
      );
    });

    test('is a plain file name that can be written inside a temp dir', () {
      final owner = Object();
      final dir = Directory.systemTemp.createTempSync('tab-name-test-');
      try {
        final name = tabTempFileName(owner, DateTime.now());
        // No separators: it is a single path segment, so it can only ever
        // land directly in the directory the caller chose.
        expect(name, isNot(contains('/')));
        expect(name, isNot(contains(RegExp(r'\\'))));
        final f = File('${dir.path}${Platform.pathSeparator}$name')
          ..writeAsStringSync('<html></html>');
        expect(f.existsSync(), isTrue);
        f.deleteSync();
      } finally {
        dir.deleteSync(recursive: true);
      }
    });
  });

  group('plan/179 — injectTabBootstrap', () {
    const csp =
        "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; connect-src 'none';";

    test('injects the CSP meta as the first child of <head>', () {
      final page = injectTabBootstrap(
        '<!DOCTYPE html><html><head><title>t</title></head>'
        '<body><p>x</p></body></html>',
        csp: csp,
      );
      expect(
        page,
        contains('<head><meta http-equiv="Content-Security-Policy" '
            'content="$csp"><title>t</title>'),
      );
    });

    test('injects the bootstrap before the closing body tag', () {
      final page = injectTabBootstrap(
        '<html><head></head><body><div id="sheetScroller"></div></body></html>',
        csp: csp,
      );
      final bodyIdx = page.indexOf('<body>');
      // Marker: the first injected rule (the style block is one <style> with
      // several selectors; anchor on its stable opening).
      const marker = '<style>#sheetScroller{touch-action:none;}';
      final styleIdx = page.indexOf(marker);
      expect(styleIdx, greaterThan(bodyIdx));
      // Still inside the body element.
      expect(page.indexOf('</body>'), greaterThan(styleIdx));
    });

    test('the bootstrap registers the TabNotify shim', () {
      final page = injectTabBootstrap(
        '<html><body></body></html>',
        csp: csp,
      );
      expect(page, contains('window.TabNotify'));
      expect(page, contains("post('rendered')"));
      expect(page, contains("post('error'"));
    });

    test('hides the desktop-only file loading controls', () {
      // The page ships an "Open JSON…" button, a file input and a drag-drop
      // zone. None can work inside the app's WebView (no picker, no drop),
      // and the drop overlay would otherwise swallow drags meant for pan.
      final page = injectTabBootstrap(
        '<html><body>'
        '<button id="btnOpen">Open JSON…</button>'
        '<input id="fileInput" type="file">'
        '<div class="drop-hint">drop a file</div>'
        '</body></html>',
        csp: csp,
      );
      expect(
        page,
        contains('#btnOpen,#fileInput,.drop-hint,.drop-overlay{display:none !important;}'),
      );
      // Injected before the page's own markup is reached at </body>.
      expect(page.indexOf('.drop-overlay{display:none'), lessThan(page.indexOf('</body>')));
    });

    test('host-drives-gestures flag set before the shim listeners (template >= c19b72d)', () {
      final page = injectTabBootstrap(
        '<html><body></body></html>',
        csp: csp,
      );
      // The page's touch handlers check this per event; setting it first
      // guarantees no gesture is ever processed before the flag exists.
      final flagIdx = page.indexOf('window.tabHostDrivesGestures=true;');
      final loadIdx = page.indexOf("post('rendered')");
      expect(flagIdx, greaterThanOrEqualTo(0));
      expect(loadIdx, greaterThan(flagIdx));
      // Present regardless of sandbox mode (the flag is about gestures,
      // not CSP).
      final noCsp = injectTabBootstrap('<html><body></body></html>', csp: null);
      expect(noCsp, contains('window.tabHostDrivesGestures=true;'));
    });

    test('tolerates a document without a body close tag', () {
      final page = injectTabBootstrap(
        '<html><body><p>fragment',
        csp: csp,
      );
      expect(page, contains('window.TabNotify'));
      // Appended right after the fragment when there is no </body>.
      expect(page, contains('fragment<style>'));
    });

    test('a hostile caption inside the data element stays escaped', () {
      // The extension escapes < on push; the injection must not undo it.
      final page = injectTabBootstrap(
        '<html><head></head><body>'
        '<script type="application/json" id="tab-data">'
        '{"title":"\\u003c/script\\u003e"}'
        '</script></body></html>',
        csp: csp,
      );
      expect(page, contains('\\u003c/script\\u003e'));
      expect(page, isNot(contains('{"title":"</script>')));
    });

    test('allowNetwork (csp: null) injects only the bootstrap', () {
      final page = injectTabBootstrap(
        '<html><head><meta name="x"></head><body></body></html>',
        csp: null,
      );
      expect(page, isNot(contains('Content-Security-Policy')));
      expect(page, contains('window.TabNotify'));
    });
  });
}
