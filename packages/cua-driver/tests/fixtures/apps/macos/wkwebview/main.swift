// CuaTestHarness.WKWebView — macOS analogue of the Windows WebView2 harness.
//
// A minimal AppKit NSWindow hosting a WKWebView (Apple WebKit, NOT Chromium)
// that loads the SAME shared web DOM as the WebView2 / Electron harnesses
// (tests/fixtures/shared/web/index.html). The build script copies that shared
// file into the app bundle's Resources/web/ so the harness is self-contained
// and reuses the canonical web content rather than duplicating it in source.
//
// Window title is "CuaTestHarness WKWebView" (substring-matched by the
// cua-driver harness-discovery tooling). The content size is pinned and
// isRestorable=false so the window geometry does not drift between launches
// (mirrors the fixed-size fix applied to the other macOS harnesses), which
// keeps pixel-coordinate calibration stable for the modality recorder.
// CuaTestHarness.WKWebView は、Windows の WebView2 ハーネスに相当する macOS 版。
//
// 最小構成の AppKit の NSWindow に、Apple WebKit ベースの WKWebView を載せる。Chromium は使わない。
// 表示する DOM は WebView2 版および Electron 版のハーネスと共通で、
// 元ファイルは tests/fixtures/shared/web/index.html にある。ビルドスクリプトが
// これをアプリバンドルの Resources/web/ にコピーするので、ハーネスを単独で実行でき、
// テスト用の Web コンテンツもソースに重複して持たずに済む。
//
// ウィンドウのタイトルは「CuaTestHarness WKWebView」。cua-driver のハーネス検出ツールは
// タイトルの部分一致で探す。他の macOS ハーネスと同様に、コンテンツのサイズを固定し、
// isRestorable=false とすることで、再起動時にウィンドウの位置・寸法がずれるのを防ぐ。
// このため、入力方式ごとの動作を記録するツールでも、ピクセル座標の
// キャリブレーション結果を繰り返し使える。

import AppKit
import WebKit

let kWindowTitle = "CuaTestHarness WKWebView"
let kContentSize = NSSize(width: 700, height: 820)

final class HarnessAppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    var window: NSWindow!
    var webView: WKWebView!

    func applicationDidFinishLaunching(_ note: Notification) {
        let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable]
        window = NSWindow(
            contentRect: NSRect(origin: NSPoint(x: 100, y: 100), size: kContentSize),
            styleMask: style, backing: .buffered, defer: false)
        window.title = kWindowTitle
        window.isRestorable = false
        // Pin the content size so the window cannot resize / drift.
        // ウィンドウの大きさが変化しないよう、コンテンツのサイズを固定する。
        window.contentMinSize = kContentSize
        window.contentMaxSize = kContentSize
        window.setContentSize(kContentSize)

        let config = WKWebViewConfiguration()
        let journalURL = ProcessInfo.processInfo.environment["CUA_E2E_FIXTURE_JOURNAL_URL"] ?? ""
        if let encoded = try? JSONEncoder().encode(journalURL),
           let literal = String(data: encoded, encoding: .utf8) {
            let source = "window.__CUA_E2E_FIXTURE_JOURNAL_URL = \(literal);"
            config.userContentController.addUserScript(WKUserScript(
                source: source,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: false))
        }
        webView = WKWebView(frame: NSRect(origin: .zero, size: kContentSize), configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        window.contentView = webView

        // Load the shared web harness copied into the bundle at build time.
        // ビルド時にバンドルにコピーした共通の Web ハーネスを読み込む。
        if let url = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "web") {
            webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        } else {
            webView.loadHTMLString(
                "<h2>FATAL: bundled web/index.html missing</h2>", baseURL: nil)
        }

        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { true }
}

@main
struct CuaWKWebViewHarness {
    // Retained for the lifetime of the process (NSApplication.delegate is weak).
    // NSApplication.delegate は弱参照なので、プロセスの存続中はここでデリゲートを保持する。
    static let delegate = HarnessAppDelegate()

    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        app.delegate = delegate
        app.run()
    }
}
