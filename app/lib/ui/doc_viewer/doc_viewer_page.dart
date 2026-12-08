import 'package:app/ui/core/themes/themes.dart';
import 'package:app/ui/doc_viewer/html_viewer.dart';
import 'package:app/ui/doc_viewer/markdown_viewer.dart';
import 'package:app/ui/doc_viewer/mermaid_viewer.dart';
import 'package:app/ui/doc_viewer/pdf_viewer.dart';
import 'package:app/ui/doc_viewer/tab_viewer.dart';
import 'package:app/ui/doc_viewer/text_viewer.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:share_plus/share_plus.dart';


/// plan/179 — save/share name for a TAB push: the fetched bytes are HTML
/// even though the announced name keeps the JSON identity, so a trailing
/// .json is swapped for .tab.html and anything else gets the suffix appended.
/// Other apps then open the file in a browser, not a JSON editor.
String tabSheetSaveName(String cleaned) {
  var name = cleaned;
  if (name.toLowerCase().endsWith('.json')) {
    name = name.substring(0, name.length - 5);
  }
  return name.isEmpty ? 'tab-sheet.tab.html' : '$name.tab.html';
}

/// Plan/126 - full-screen viewer for a document the agent pushed from the repo
/// (`show_file` tool). Routes by [kind] to the right sub-viewer (Markdown /
/// text / PDF / HTML+JS / Mermaid, plan/144) and provides common chrome: a top bar (title + close)
/// and a bottom Share action. Swipe down dismisses (photo-app convention).
///
/// Mirrors [ImageViewerPage]'s (plan/114) chrome discipline: SystemUiOverlayStyle
/// follows the theme; the route restores the previous style when popped.
class DocViewerPage extends StatefulWidget {
  final Uint8List bytes;
  final String kind; // markdown | text | pdf | html | mermaid | file
  /// plan/179 — optional presentation hint from `agent_file_ref.viewer`,
  /// only ever "tab" (a kind "html" push whose bytes are a filled bass TAB
  /// sheet). Routes html pushes to [TabViewer] instead of [HtmlViewer];
  /// ignored for every other kind. Absent on legacy pushes.
  final String? viewer;
  final String? mime;
  final String title;
  final String caption;
  final bool allowNetwork; // HTML only

  /// Test seam: replaces the kind's sub-viewer with [bodyOverride] when set.
  /// The html and mermaid viewers embed a WebView, which cannot run under the
  /// widget-test binding, while the gesture wiring AROUND the content is what
  /// needs a test (see [_contentOwnsVerticalDrags]). Production code never
  /// passes it.
  @visibleForTesting
  final Widget Function()? bodyOverride;

  const DocViewerPage({
    super.key,
    required this.bytes,
    required this.kind,
    required this.title,
    this.viewer,
    this.mime,
    this.caption = '',
    this.allowNetwork = false,
    this.bodyOverride,
  });

  /// Kinds whose content owns every vertical drag: a WebView-based viewer
  /// (html pages, the TAB sheet, mermaid) scrolls or pans itself. The
  /// swipe-to-dismiss recognizer must then stay OFF the content: on a real
  /// device it won the gesture arena over the platform view, which then only
  /// received touchcancel — the page could not pan vertically at all, and a
  /// fast downward pan closed the viewer instead (device report, plan/179
  /// follow-up; plan/144 hit the same effect on mermaid). For these kinds the
  /// gesture lives on the top bar only. Text, markdown, PDF and the binary
  /// body keep the full-area detector: their own scrollables win the arena
  /// where they scroll, and the swipe-to-dismiss stays available everywhere
  /// else.
  bool get _contentOwnsVerticalDrags => kind == 'html' || kind == 'mermaid';

  @override
  State<DocViewerPage> createState() => _DocViewerPageState();
}

class _DocViewerPageState extends State<DocViewerPage> {
  bool _busy = false;

  static const _filesChannel = MethodChannel('ch.pungitore.piper/files');

  Future<void> _share() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      // Share straight from memory (mirrors ImageViewerPage) — no temp file.
      await SharePlus.instance.share(ShareParams(
        files: [XFile.fromData(widget.bytes, mimeType: _shareMime())],
        fileNameOverrides: [_fileName()],
      ));
    } catch (_) {
      _toast('Share failed');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Plan/158 — copy the bytes into the user's Downloads via MediaStore
  /// (platform channel; works on any device, no file-manager interaction).
  /// Plan/163 — native returns {name, uri}; the snackbar gains an Open
  /// action that VIEWs the saved file. Tolerates an older native side that
  /// still returns only the display-name string (no Open action then).
  Future<void> _save() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final res = await _filesChannel.invokeMethod(
        'saveToDownloads',
        {'name': _fileName(), 'mime': _shareMime(), 'bytes': widget.bytes},
      );
      String? name;
      String? uri;
      if (res is Map) {
        name = res['name'] as String?;
        uri = res['uri'] as String?;
      } else if (res is String) {
        name = res;
      }
      final label = 'Saved to Downloads${name == null ? '' : ' · $name'}';
      if (!mounted) return;
      if (uri == null) {
        _toast(label);
        return;
      }
      final openUri = uri; // promoted non-null; captured by the closure below
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          content: Text(label),
          duration: const Duration(seconds: 4),
          action: SnackBarAction(label: 'Open', onPressed: () => _openSaved(openUri)),
        ),
      );
    } on PlatformException catch (e) {
      _toast(e.message == null || e.message!.isEmpty
          ? 'Save failed'
          : 'Save failed: ${e.message}');
    } catch (_) {
      _toast('Save failed');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Plan/163 — VIEW the saved Downloads file. `false` means Android found
  /// no handler for the MIME type; say so instead of failing silently.
  Future<void> _openSaved(String uri) async {
    try {
      final ok = await _filesChannel.invokeMethod<bool>(
        'openSavedFile',
        {'uri': uri, 'mime': _shareMime()},
      );
      if (ok == false) _toast('No app can open this file type');
    } on PlatformException catch (e) {
      _toast(e.message == null || e.message!.isEmpty
          ? 'Could not open saved file'
          : 'Open failed: ${e.message}');
    } catch (_) {
      _toast('Could not open saved file');
    }
  }

  String _shareMime() => widget.mime ?? switch (widget.kind) {
        'markdown' => 'text/markdown',
        'text' => 'text/plain',
        'html' => 'text/html',
        'pdf' => 'application/pdf',
        'mermaid' => 'text/vnd.mermaid',
        _ => 'application/octet-stream',
      };

  String _fileName() {
    final t = widget.title.trim();
    String base = 'document';
    if (t.isNotEmpty) {
      final parts = t.split(RegExp(r'[/\\]')).where((s) => s.isNotEmpty);
      if (parts.isNotEmpty) base = parts.last;
    }
    String cleaned = base.replaceAll(RegExp(r'[^[0-9A-Za-z_.\-]]'), '_');
    if (cleaned.isEmpty) cleaned = 'document';
    cleaned = cleaned.replaceAll(RegExp(r'\.+$'), '');
    // plan/179 — the tab push's bytes are HTML even though the announced
    // name keeps the JSON identity ("stay-with-me.json"): save/share as a
    // .tab.html file so other apps open it in a browser, not an editor.
    if (widget.kind == 'html' && widget.viewer == 'tab') {
      return tabSheetSaveName(cleaned);
    }
    final ext = switch (widget.kind) {
      'markdown' => 'md',
      'text' => 'txt',
      'html' => 'html',
      'pdf' => 'pdf',
      'mermaid' => 'mmd',
      _ => 'bin',
    };
    // Trust the announced name's own suffix when it looks like an extension.
    // Basenames come from the PC filesystem, so any trailing dot + alphanumeric
    // run is kept as-is — the old 1-5 char cap mangled real ones like
    // `.jwlibrary` (9 chars) into `Backup.jwlibrary.bin` (plan/163 follow-up).
    final hasExt = RegExp(r'\.[A-Za-z0-9]{1,32}$').hasMatch(cleaned);
    return hasExt ? cleaned : '$cleaned.$ext';
  }

  void _toast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(content: Text(msg), duration: const Duration(seconds: 2)),
    );
  }

  Widget _bodyForKind() {
    final override = widget.bodyOverride;
    if (override != null) return override();
    switch (widget.kind) {
      case 'markdown':
        return MarkdownViewer(bytes: widget.bytes);
      case 'text':
        return TextViewer(bytes: widget.bytes);
      case 'pdf':
        return PdfViewer(bytes: widget.bytes);
      case 'html':
        // plan/179 — the tab presentation hint routes to the dedicated
        // Bass TAB viewer (gesture bridge + toolbar); plain html keeps the
        // generic WebView so an unknown viewer value degrades gracefully.
        if (widget.viewer == 'tab') {
          return TabViewer(
            bytes: widget.bytes,
            allowNetwork: widget.allowNetwork,
          );
        }
        return HtmlViewer(
          bytes: widget.bytes,
          allowNetwork: widget.allowNetwork,
        );
      case 'mermaid':
        return MermaidViewer(bytes: widget.bytes);
      case 'file':
        return _BinaryFileBody(
          name: _fileName(),
          bytes: widget.bytes.length,
          mime: _shareMime(),
        );
      default:
        return Center(
          child: Text(
            'Unsupported kind: ${widget.kind}',
            style: context.typo.sansBody.copyWith(color: context.colors.muted),
          ),
        );
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    // System-bar icons follow the theme brightness so they stay legible on both
    // the dark (black) and light (white) scaffold backgrounds (plan/126 #4).
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final iconBrightness = isDark ? Brightness.light : Brightness.dark;
    final Widget page = Column(
      children: [
        // Swipe down fast -> dismiss (photo-app convention). It covers the
        // whole page, or only the top bar for WebView-based viewers whose
        // content must keep its vertical drags (see
        // [_contentOwnsVerticalDrags]).
        if (widget._contentOwnsVerticalDrags)
          _swipeToDismiss(_topBar(context))
        else
          _topBar(context),
        Expanded(child: _bodyForKind()),
        _bottomBar(),
      ],
    );
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle(
        statusBarColor: Colors.transparent,
        statusBarIconBrightness: iconBrightness, // Android
        statusBarBrightness: iconBrightness, // iOS (light content = light icons)
        systemNavigationBarColor: colors.bg,
        systemNavigationBarIconBrightness: iconBrightness,
      ),
      child: Scaffold(
        backgroundColor: colors.bg,
        body: widget._contentOwnsVerticalDrags
            ? page
            : _swipeToDismiss(page),
      ),
    );
  }

  /// Swipe down fast -> dismiss (photo-app convention). The velocity
  /// threshold keeps an ordinary scroll from closing the page.
  Widget _swipeToDismiss(Widget child) => GestureDetector(
        behavior: HitTestBehavior.translucent,
        onVerticalDragEnd: (details) {
          if ((details.primaryVelocity ?? 0) > 600) {
            Navigator.of(context).pop();
          }
        },
        child: child,
      );

  Widget _topBar(BuildContext context) {
    final colors = context.colors;
    return Container(
      decoration: BoxDecoration(
        color: colors.surface,
        border: Border(bottom: BorderSide(color: colors.border)),
      ),
      child: SafeArea(
        bottom: false,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
          child: Row(
            children: [
              IconButton(
                icon: const Icon(Icons.close),
                color: colors.text,
                tooltip: 'Close',
                onPressed: () => Navigator.of(context).pop(),
              ),
              Expanded(
                child: Text(
                  widget.title,
                  style:
                      context.typo.sansBody.copyWith(color: colors.text),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _bottomBar() {
    final colors = context.colors;
    return Container(
      decoration: BoxDecoration(
        color: colors.surface,
        border: Border(top: BorderSide(color: colors.border)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 8),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              _action(Icons.save_alt, 'Save', _save),
              const SizedBox(width: 24),
              _action(Icons.ios_share, 'Share', _share),
            ],
          ),
        ),
      ),
    );
  }

  Widget _action(IconData icon, String label, Future<void> Function() onTap) {
    final colors = context.colors;
    return InkWell(
      onTap: _busy ? null : onTap,
      borderRadius: BorderRadius.circular(24),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 8),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, color: colors.text, size: 26),
            const SizedBox(height: 4),
            Text(
              label,
              style: context.typo.sansBody
                  .copyWith(color: colors.muted, fontSize: 12),
            ),
          ],
        ),
      ),
    );
  }
}

/// Plan/162 — body for the generic `file` kind: no in-app viewer for
/// arbitrary binaries (.jwlibrary backups, archives, office docs). The page
/// exists for its Save (Downloads via MediaStore) + Share actions; the body
/// just states what arrived so the buttons have context.
class _BinaryFileBody extends StatelessWidget {
  final String name;
  final int bytes;
  final String mime;

  const _BinaryFileBody({
    required this.name,
    required this.bytes,
    required this.mime,
  });

  String get _sizeLabel {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(0)} KB';
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.folder_zip_outlined, size: 56, color: colors.accent),
            const SizedBox(height: 12),
            Text(
              name,
              style: context.typo.sansBody.copyWith(
                color: colors.text,
                fontWeight: FontWeight.w600,
              ),
              textAlign: TextAlign.center,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
            ),
            const SizedBox(height: 6),
            Text(
              '$_sizeLabel · $mime',
              style: context.typo.monoSmall.copyWith(color: colors.muted),
            ),
            const SizedBox(height: 16),
            Text(
              'No preview for this file type.\n'
              'Use Save (Downloads) or Share below to keep it —\n'
              'e.g. import a .jwlibrary backup into JW Library from Share.',
              style: context.typo.sansBody.copyWith(color: colors.muted2),
              textAlign: TextAlign.center,
            ),
          ],
        ),
      ),
    );
  }
}
