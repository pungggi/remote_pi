import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:app/ui/core/themes/themes.dart';
import 'package:flutter/material.dart';
import 'package:path_provider/path_provider.dart';
import 'package:webview_flutter/webview_flutter.dart';

/// plan/179 - Bass TAB viewer for a `bass-tab-v1` transcription the agent
/// pushed via `show_file`. The Pi extension fills its VENDORED single-file
/// template with the document, so [bytes] are already a complete,
/// self-contained TAB page (the template ships inside the extension; the app
/// bundles nothing). This widget is the native shell around that page.
///
/// OFFLINE SANDBOX (mirrors [HtmlViewer]'s plan/126 discipline): a strict CSP
/// is injected before loading (`default-src 'none'`, `connect-src 'none'`,
/// inline script/style only), so the sheet renders fully offline and no
/// remote resource is ever fetched. The template is verified under exactly
/// this CSP by the music repo's device check.
///
/// Gesture model (plan/144 lesson, applied): ALL motion gestures are tracked
/// on the Flutter side by a raw [Listener] around the WebView — the TLHC
/// platform view loses the gesture arena to surrounding detectors, so
/// touchmove streams are unreliable inside the page. The Listener drives pan
/// (window.tabPanBy, CSS px on the transformed sheet) and pinch
/// (window.tabZoomBy) via runJavaScript. The injected bootstrap sets
/// `window.tabHostDrivesGestures = true` (template ≥ c19b72d): the page's own
/// touch handlers check it on every event and leave all touches to the host,
/// so the sheet is never moved by both layers at once. An injected
/// `touch-action: none` on the sheet scroller additionally keeps the
/// WebView's native touch actions (scroll/pinch/overscroll) out of the way.
/// Zoom buttons (＋/－/fit) call the same entry points, so zoom always works
/// even where gestures cannot. The page's own header controls (fit, print)
/// remain tappable — taps carry no meaningful move delta, so the bridge
/// stays silent on them.
class TabViewer extends StatefulWidget {
  final Uint8List bytes;

  /// Tab pushes are always sandboxed today (the extension never sets
  /// allow_network on a tab ref); the parameter exists so DocViewerPage can
  /// forward the wire field without the viewer having to know the routing.
  final bool allowNetwork;

  const TabViewer({super.key, required this.bytes, this.allowNetwork = false});

  @override
  State<TabViewer> createState() => _TabViewerState();
}

class _TabViewerState extends State<TabViewer> {
  late final WebViewController _controller;
  bool _loading = true;
  String? _loadError;

  /// Temp file written by `_load` so the WebView can `loadFile` it. Deleted
  /// in [dispose] (mirrors [HtmlViewer]'s cleanup discipline).
  File? _tempFile;

  /// Locates the WebView's render box to convert screen-global pointer
  /// positions into WebView-local CSS px (pan deltas are offset-invariant,
  /// but the local frame keeps the math consistent with the mermaid bridge).
  final GlobalKey _webViewKey = GlobalKey();

  /// Active pointers for the Flutter-side pinch bridge: the TLHC platform
  /// view does not deliver a second finger to the page, so a [Listener]
  /// measures the pinch and drives the in-page zoom via runJavaScript.
  final Map<int, Offset> _pinchPointers = {};
  double? _pinchDist;

  /// Accumulated single-finger pan delta since the last tabPanBy eval (the
  /// JS bridge is only hit every ~2px so slow drags don't spam platform
  /// calls).
  Offset _panAcc = Offset.zero;

  /// Strict offline CSP — identical to [HtmlViewer]'s sandbox: the TAB page
  /// is inline-only by construction (single-file build).
  static const String _sandboxCsp =
      "default-src 'none'; "
      "script-src 'unsafe-inline' 'unsafe-eval'; "
      "style-src 'unsafe-inline'; "
      "img-src data: blob:; "
      "font-src data:; "
      "media-src data: blob:; "
      "connect-src 'none'; "
      "base-uri 'none'; "
      "form-action 'none'; "
      "frame-ancestors 'none';";

  @override
  void initState() {
    super.initState();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(Colors.transparent)
      ..addJavaScriptChannel(
        'TabNotify',
        onMessageReceived: (msg) {
          // The injected bootstrap posts 'rendered' on window load and
          // 'error:...' on uncaught page errors; echoed to logcat so device
          // tests can follow the lifecycle.
          debugPrint('[tab] ${msg.message}');
          if (mounted && _loading) setState(() => _loading = false);
        },
      )
      ..setNavigationDelegate(
        NavigationDelegate(
          onProgress: (p) {
            // Fallback so a lost channel message can never spin forever.
            if (mounted && _loading && p >= 100) setState(() => _loading = false);
          },
          onPageFinished: (_) {
            if (mounted && _loading) setState(() => _loading = false);
          },
          onWebResourceError: (e) {
            if (e.isForMainFrame == true && mounted) {
              setState(() {
                _loading = false;
                _loadError = e.description;
              });
            }
          },
          // Defense-in-depth alongside CSP: only the local temp file itself
          // may load; any navigation attempt is blocked.
          onNavigationRequest: (req) {
            if (req.url.startsWith('file://') ||
                req.url.startsWith('about:blank')) {
              return NavigationDecision.navigate;
            }
            return NavigationDecision.prevent;
          },
        ),
      );
    _load();
  }

  @override
  void dispose() {
    final f = _tempFile;
    if (f != null) _deleteTempFile(f);
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final html = utf8.decode(widget.bytes, allowMalformed: true);
      final prepared = widget.allowNetwork
          ? injectTabBootstrap(html, csp: null)
          : injectTabBootstrap(html, csp: _sandboxCsp);
      final dir = await getTemporaryDirectory();
      // The viewer may have been closed while the platform call was pending;
      // then nothing may be written, since [dispose] has already run and
      // would never delete the file.
      if (!mounted) return;
      await _writeAndLoad(dir, prepared);
    } catch (e) {
      if (mounted) {
        setState(() {
          _loading = false;
          _loadError = '$e';
        });
      }
    }
  }

  /// Writes [prepared] to a per-viewer temp file and loads it. A failed or
  /// interrupted write must not outlive the viewer: if the widget is gone by
  /// the time the write completes, the file is deleted right here (dispose
  /// already ran and cannot do it).
  Future<void> _writeAndLoad(Directory dir, String prepared) async {
    final file = File(
      '${dir.path}${Platform.pathSeparator}${tabTempFileName(this, DateTime.now())}',
    );
    // Tracked BEFORE the write so a failed/partial write is still cleaned
    // up by [dispose] (a leaked temp file on a full disk would otherwise
    // outlive the viewer).
    _tempFile = file;
    await file.writeAsString(prepared);
    if (!mounted) {
      _deleteTempFile(file);
      return;
    }
    await _controller.loadFile(file.path);
  }

  static void _deleteTempFile(File f) {
    try {
      if (f.existsSync()) f.deleteSync();
    } catch (_) {
      // Best-effort; OS temp dir is GC'd anyway.
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Stack(
      children: [
        if (_loadError != null)
          Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Text(
                'Failed to render TAB sheet:\n$_loadError',
                style: context.typo.sansBody.copyWith(color: colors.error),
              ),
            ),
          )
        else
          _pinchBridge(
            WebViewWidget(key: _webViewKey, controller: _controller),
          ),
        if (_loading && _loadError == null)
          Center(
            child: CircularProgressIndicator(
              color: colors.accent,
              strokeWidth: 2,
            ),
          ),
        // Offline badge — same trust-signal discipline as the HTML viewer.
        Positioned(
          top: 8,
          right: 12,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
            decoration: BoxDecoration(
              color: colors.bg.withValues(alpha: 0.7),
              borderRadius: BorderRadius.circular(6),
              border: Border.all(color: colors.border),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.shield_outlined, size: 12, color: colors.muted2),
                const SizedBox(width: 4),
                Text(
                  'bass tab · offline',
                  style: context.typo.monoSmall.copyWith(
                    color: colors.muted2,
                    fontSize: 10,
                  ),
                ),
              ],
            ),
          ),
        ),
        // Zoom controls: the Android platform view may not deliver
        // multi-touch to the page, so these buttons drive the same in-page
        // transform via runJavaScript — zoom always works. Shown once the
        // page is up: before that there is no bridge to call.
        if (_loadError == null && !_loading)
          Positioned(
            left: 8,
            top: 0,
            bottom: 0,
            child: Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  _ZoomBtn(Icons.add, () => _eval('window.tabZoomBy && window.tabZoomBy(1.3);')),
                  const SizedBox(height: 8),
                  _ZoomBtn(Icons.remove, () => _eval('window.tabZoomBy && window.tabZoomBy(${1 / 1.3});')),
                  const SizedBox(height: 8),
                  _ZoomBtn(Icons.filter_center_focus_outlined, _fit),
                ],
              ),
            ),
          ),
      ],
    );
  }

  /// Raw-pointer wrapper around the WebView. A [Listener] (unlike a
  /// GestureDetector) observes every pointer regardless of the gesture
  /// arena, so finger 2 — which the TLHC platform view never forwards to the
  /// page — still reaches Dart and drives the pinch zoom.
  Widget _pinchBridge(Widget child) => Listener(
        onPointerDown: _onPointer,
        onPointerMove: _onPointer,
        onPointerUp: _onPointerEnd,
        onPointerCancel: _onPointerEnd,
        child: child,
      );

  /// Screen-global → WebView-local. Null before the first layout. Both the
  /// stored pointer positions and the pan deltas live in this local frame
  /// (never mixed with global event positions), so a drag stays correct even
  /// if the WebView's frame moves mid-gesture (keyboard, inset change).
  Offset? _webViewLocal(Offset global) {
    final ro = _webViewKey.currentContext?.findRenderObject();
    if (ro is RenderBox && ro.hasSize) return ro.globalToLocal(global);
    return null;
  }

  void _onPointer(PointerEvent e) {
    final local = _webViewLocal(e.position);
    if (local == null) return;
    final prev = _pinchPointers[e.pointer];
    _pinchPointers[e.pointer] = local;
    // Single-pointer motion pans — but only outside an active pinch. The
    // stored position keeps updating during a pinch, so handing back to one
    // finger continues the pan without a jump.
    if (e is PointerMoveEvent &&
        _pinchPointers.length == 1 &&
        _pinchDist == null &&
        prev != null) {
      _panAcc += local - prev;
      if (_panAcc.dx.abs() + _panAcc.dy.abs() >= 2) {
        _eval(
          'window.tabPanBy && window.tabPanBy('
          '${_panAcc.dx.toStringAsFixed(1)}, ${_panAcc.dy.toStringAsFixed(1)});',
        );
        _panAcc = Offset.zero;
      }
    }
    _updatePinch();
  }

  void _onPointerEnd(PointerEvent e) {
    _pinchPointers.remove(e.pointer);
    _updatePinch();
  }

  void _updatePinch() {
    if (_pinchPointers.length != 2) {
      if (_pinchDist != null) _pinchDist = null;
      return;
    }
    final pts = _pinchPointers.values.toList();
    final d = (pts[0] - pts[1]).distance;
    final last = _pinchDist;
    if (last == null) {
      // Pinch begins.
      _pinchDist = d;
      return;
    }
    // Only eval when the distance moved meaningfully (~0.5%) — keeps the JS
    // bridge quiet while still feeling continuous. We call tabZoomBy without
    // a focal point, so the page anchors the zoom at the stage centre (the
    // template ≥ c19b72d also accepts (factor, cx, cy) if ever needed).
    if (last > 0 && (d / last - 1).abs() > 0.005) {
      _eval(
        'window.tabZoomBy && window.tabZoomBy(${(d / last).toStringAsFixed(4)});',
      );
      _pinchDist = d;
    }
  }

  /// Best-effort JS eval: the page may not be ready yet, so a rejected
  /// future is expected during load and must not surface as an error. It is
  /// logged rather than swallowed so device tests can see a bridge that is
  /// permanently broken (every call failing after `rendered`).
  void _eval(String js) {
    _controller.runJavaScript(js).catchError((Object e) {
      debugPrint('[tab] JS eval failed: $e');
    });
  }

  void _fit() => _eval('window.tabFit && window.tabFit();');
}

class _ZoomBtn extends StatelessWidget {
  final IconData icon;
  final VoidCallback onTap;

  const _ZoomBtn(this.icon, this.onTap);

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Material(
      color: colors.bg.withValues(alpha: 0.7),
      shape: const CircleBorder(),
      child: InkWell(
        customBorder: const CircleBorder(),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(6),
          child: Icon(icon, size: 18, color: colors.text),
        ),
      ),
    );
  }
}

/// Name of the temp file a TAB viewer writes its prepared page to.
/// Unique per viewer STATE, not per millisecond: two viewers opened in the
/// same ms (double-tap on the card) must never share a temp path, or the one
/// that closes first would delete the other's page. [owner] is the state that
/// will own the file; [now] is a parameter only so the test can pin it.
String tabTempFileName(Object owner, DateTime now) =>
    'agent-tab-${identityHashCode(owner)}-${now.millisecondsSinceEpoch}.html';

/// Prepare a filled TAB page for the app's WebView: inject the sandbox CSP
/// `<meta>` as the first child of `<head>` (CSPs combine as an intersection,
/// so the restrictive policy dominates anything the document ships — same
/// reasoning as HtmlViewer), then the bootstrap `<style>` + `<script>` just
/// before `</body>`:
///
/// - `touch-action: none` on the sheet scroller so the WebView's native
///   touch actions (scroll/pinch/overscroll) never fight the Flutter-side
///   pan/pinch bridge.
/// - `display: none` for the page's desktop-only file loading controls
///   (`#btnOpen` "Open JSON…", the hidden `#fileInput`, and the drag-drop
///   zone): the app has no file picker and no desktop drop, so inside the
///   WebView they would be dead buttons at best and a touch-hijacking
///   overlay at worst.
/// - `window.tabHostDrivesGestures = true` (template ≥ c19b72d): the page's
///   gesture handlers check this flag on every event and leave all touches
///   to the host Listener, so the sheet is never moved twice.
/// - a `TabNotify` postMessage shim: `rendered` on window load (dismisses
///   the app's spinner) and `error:...` on uncaught page errors.
///
/// Tolerates a document with no `</body>` (appends at the end). Public (not
/// a private method) so widget tests can assert on the prepared page.
String injectTabBootstrap(String html, {String? csp}) {
  var out = html;
  if (csp != null) {
    final meta = '<meta http-equiv="Content-Security-Policy" content="$csp">';
    final headMatch = RegExp(r'<head[^>]*>', caseSensitive: false).firstMatch(out);
    if (headMatch != null) {
      out = out.replaceRange(headMatch.end, headMatch.end, meta);
    } else {
      final htmlMatch = RegExp(r'<html[^>]*>', caseSensitive: false).firstMatch(out);
      if (htmlMatch != null) {
        out = out.replaceRange(htmlMatch.end, htmlMatch.end, '<head>$meta</head>');
      } else {
        out = '<!DOCTYPE html><html><head>$meta</head><body>$out</body></html>';
      }
    }
  }
  const bootstrap =
      '<style>#sheetScroller{touch-action:none;}'
      '#btnOpen,#fileInput,.drop-hint,.drop-overlay{display:none !important;}</style>'
      '<script>(function(){'
      'window.tabHostDrivesGestures=true;'
      'function post(k,m){try{window.TabNotify&&window.TabNotify.postMessage(m?k+\':\'+m:k);}catch(_){}}'
      'window.addEventListener(\'error\',function(e){post(\'error\',String(e&&e.message||e));});'
      'window.addEventListener(\'load\',function(){post(\'rendered\');});'
      '})();</script>';
  final bodyClose = out.toLowerCase().lastIndexOf('</body>');
  if (bodyClose < 0) return out + bootstrap;
  return out.replaceRange(bodyClose, bodyClose, bootstrap);
}
