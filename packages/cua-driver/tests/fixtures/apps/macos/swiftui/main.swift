// CuaTestHarness.SwiftUI — deterministic SwiftUI host app for the
// cua-driver-rs test harness. Mirrors the role of CuaTestHarness.WinUI3
// (modern WinUI3 ≈ macOS SwiftUI).
//
// Single-file Swift, compiled with swiftc against SwiftUI + AppKit.
// Wrapped in a minimal .app bundle by build.sh.
//
// Scenarios covered (see ../scenarios/scenarios.json `swiftui` section):
//   counter        — Button increments Text label
//   text_body      — Text with HARNESS_TEXT_MARKER_v1
//   text_input     — TextField + mirror Text
//   click_target   — Button (AX-addressable) records click / double_click
//   slider         — Slider drives drag / set_value (slider_value=)
//   checkable_controls — Toggle(.checkbox) (agreed=)
//   context_menu   — Button + .contextMenu (Cut/Copy/Paste → menu_action=)
//   scroll_target  — ScrollView with a tall body and offset label
//   popover        — sheet/popover (SwiftUI's analogue of XAML Popup)
//   exit           — Button terminates the app
//
// AX identifiers via `.accessibilityIdentifier(_:)`. Window title is
// "CuaTestHarness SwiftUI".
// CuaTestHarness.SwiftUI は、cua-driver-rs のテストを再現可能にする
// SwiftUI ホストアプリ。Windows 側の CuaTestHarness.WinUI3 と
// 同じ役割を担う（現行の WinUI3 に相当する macOS の UI が SwiftUI）。
//
// ソースは Swift ファイル 1 本。swiftc で SwiftUI と AppKit をリンクしてコンパイルし、
// build.sh で最小構成の .app バンドルにまとめる。
//
// 対象シナリオ（../scenarios/scenarios.json の `swiftui` を参照）。
// counter        — Button を押すと Text に表示したカウンターが増える
// text_body      — HARNESS_TEXT_MARKER_v1 を含む Text
// text_input     — TextField と入力内容を写す Text
// click_target   — AX から指定できる Button が click / double_click を記録する
// slider         — Slider で drag / set_value を検証する（slider_value=）
// checkable_controls — Toggle(.checkbox) でチェック状態を示す（agreed=）
// context_menu   — Button の .contextMenu で Cut/Copy/Paste を選ぶ（menu_action=）
// scroll_target  — 縦長の本文とオフセット表示を持つ ScrollView
// popover        — シート／ポップオーバー（XAML の Popup に相当）
// exit           — Button でアプリを終了する
//
// AX 識別子は `.accessibilityIdentifier(_:)` で設定する。ウィンドウの
// タイトルは「CuaTestHarness SwiftUI」。

import SwiftUI
import AppKit

// MARK: - Constants (must match ../scenarios/scenarios.json `swiftui`)
// 定数（../scenarios/scenarios.json の `swiftui` と一致させる）
let kWindowTitle = "CuaTestHarness SwiftUI"
let kIncrementButtonAID = "btn-increment"
let kCounterLabelAID = "lbl-counter"
let kResetButtonAID = "btn-reset"
let kTextBodyAID = "txt-body"
let kTextBodyMarker = "HARNESS_TEXT_MARKER_v1"
let kTextInputAID = "txt-input"
let kTextInputMirrorAID = "lbl-input-mirror"
let kClickTargetAID = "btn-clicktarget"
let kLastActionAID = "lbl-last-action"
let kClickCountAID = "lbl-click-count"
let kSliderAID = "sld-value"
let kSliderValueAID = "lbl-slider-value"
let kCheckboxAID = "chk-agree"
let kCheckStateAID = "lbl-chk-state"
let kContextButtonAID = "btn-context"
let kMenuActionAID = "lbl-menu-action"
let kScrollerAID = "scroll-tall"
let kScrollOffsetAID = "lbl-scroll-offset"
let kScrollTopMarker = "SCROLL_TOP_MARKER_v1"
let kScrollBottomMarker = "SCROLL_BOTTOM_MARKER_v1"
let kPopupTriggerAID = "btn-open-popover"
let kPopupStateAID = "lbl-popover-state"
let kPopupTextAID = "txt-popover-body"
let kPopupMarker = "POPOVER_MARKER_v1"
let kExitButtonAID = "btn-exit"

// MARK: - App entry
// アプリの起動

@main
struct CuaSwiftUIHarnessApp: App {
    init() {
        // Make sure the window can be foregrounded normally.
        // ウィンドウを通常どおり前面に出せるようにする。
        DispatchQueue.main.async {
            NSApp.setActivationPolicy(.regular)
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    var body: some Scene {
        WindowGroup(kWindowTitle) {
            HarnessRootView()
                .frame(minWidth: 640, minHeight: 720)
        }
        .windowStyle(.titleBar)
    }
}

// MARK: - Scroll offset preference
// スクロール位置を伝える Preference

private struct ScrollOffsetKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

// MARK: - Root view
// ルートビュー

struct HarnessRootView: View {
    @State private var counter = 0
    @State private var inputText = ""
    @State private var showPopover = false
    @State private var lastAction = "none"
    @State private var clicks = 0
    @State private var sliderValue = 0.0
    @State private var agreed = false
    @State private var menuAction = "none"
    @State private var scrollOffset = 0

    private func recordClick(_ action: String) {
        clicks += 1
        lastAction = action
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                section("counter")
                HStack(spacing: 12) {
                    Button("Increment") { counter += 1 }
                        .accessibilityIdentifier(kIncrementButtonAID)
                    Button("Reset") { counter = 0 }
                        .accessibilityIdentifier(kResetButtonAID)
                    Text("counter=\(counter)")
                        .font(.system(size: 18, weight: .semibold, design: .monospaced))
                        .accessibilityIdentifier(kCounterLabelAID)
                }

                section("text_body")
                Text("This is the body of the harness test app. Marker: " +
                     "\(kTextBodyMarker). Used to verify get_window_state " +
                     "can extract known text.")
                    .accessibilityIdentifier(kTextBodyAID)
                    .frame(maxWidth: 560, alignment: .leading)

                section("text_input")
                HStack(spacing: 12) {
                    TextField("Type here…", text: $inputText)
                        .accessibilityIdentifier(kTextInputAID)
                        .frame(width: 240)
                    Text(inputText)
                        .font(.system(.body, design: .monospaced))
                        .accessibilityIdentifier(kTextInputMirrorAID)
                }

                // click_target — a Button (AX-addressable: AXPress / pixel tap →
                // click). A pixel double-tap is caught by the simultaneous count:2
                // gesture → double_click. (SwiftUI/AX exposes no distinct right-press
                // action; right-click semantics live in the context_menu scenario.)
                // click_target は AX から指定できる Button。AXPress または画面上のタップで
                // click を記録する。画面上のダブルタップは同時認識の count:2 ジェスチャーで
                // 捕捉し、double_click として記録する。SwiftUI の AX には右クリック専用の
                // 操作がないため、右クリックは context_menu シナリオで検証する。
                section("click_target")
                HStack(spacing: 12) {
                    Button("Click target (left / right / double)") { recordClick("click") }
                        .accessibilityIdentifier(kClickTargetAID)
                        .simultaneousGesture(TapGesture(count: 2).onEnded { recordClick("double_click") })
                    Text("last_action=\(lastAction)")
                        .font(.system(.body, design: .monospaced))
                        .accessibilityIdentifier(kLastActionAID)
                    Text("clicks=\(clicks)")
                        .font(.system(.body, design: .monospaced))
                        .accessibilityIdentifier(kClickCountAID)
                }

                // slider — drives the `drag` / `set_value` tools (AXValue).
                // slider は `drag` / `set_value` ツールで操作する（AXValue）。
                section("slider")
                HStack(spacing: 12) {
                    Slider(value: $sliderValue, in: 0...100)
                        .accessibilityIdentifier(kSliderAID)
                        .frame(width: 320)
                    Text("slider_value=\(Int(sliderValue.rounded()))")
                        .font(.system(.body, design: .monospaced))
                        .accessibilityIdentifier(kSliderValueAID)
                }

                // checkable_controls — Toggle rendered as a checkbox (AXValue).
                // checkable_controls は Toggle をチェックボックスとして表示する（AXValue）。
                section("checkable_controls")
                HStack(spacing: 12) {
                    Toggle("I agree", isOn: $agreed)
                        .toggleStyle(.checkbox)
                        .accessibilityIdentifier(kCheckboxAID)
                    Text("agreed=" + String(agreed))
                        .font(.system(.body, design: .monospaced))
                        .accessibilityIdentifier(kCheckStateAID)
                }

                // context_menu — right-click opens the SwiftUI .contextMenu.
                // context_menu は右クリックで SwiftUI の .contextMenu を開く。
                section("context_menu")
                HStack(spacing: 12) {
                    Button("Right-click for context menu") { }
                        .accessibilityIdentifier(kContextButtonAID)
                        .contextMenu {
                            Button("Cut") { menuAction = "Cut" }
                            Button("Copy") { menuAction = "Copy" }
                            Button("Paste") { menuAction = "Paste" }
                        }
                    Text("menu_action=\(menuAction)")
                        .font(.system(.body, design: .monospaced))
                        .accessibilityIdentifier(kMenuActionAID)
                }

                // scroll_target — tall ScrollView; offset tracked via GeometryReader.
                // scroll_target は縦長の ScrollView。GeometryReader でオフセットを追跡する。
                section("scroll_target")
                Text("scroll_offset=\(scrollOffset)")
                    .font(.system(.body, design: .monospaced))
                    .accessibilityIdentifier(kScrollOffsetAID)
                ScrollView {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(kScrollTopMarker)
                        ForEach(2..<40, id: \.self) { i in
                            Text("line \(i)")
                        }
                        Text(kScrollBottomMarker)
                    }
                    .background(GeometryReader { geo in
                        Color.clear.preference(key: ScrollOffsetKey.self,
                                               value: -geo.frame(in: .named(kScrollerAID)).minY)
                    })
                }
                .coordinateSpace(name: kScrollerAID)
                .onPreferenceChange(ScrollOffsetKey.self) { scrollOffset = Int($0.rounded()) }
                .frame(width: 400, height: 160)
                .border(Color.secondary)
                .accessibilityIdentifier(kScrollerAID)

                section("popover")
                HStack(spacing: 12) {
                    Button("Open popover") { showPopover.toggle() }
                        .accessibilityIdentifier(kPopupTriggerAID)
                        .popover(isPresented: $showPopover) {
                            Text("Popover body. Marker: \(kPopupMarker)")
                                .padding()
                                .accessibilityIdentifier(kPopupTextAID)
                        }
                    Text("popover_open=" + String(showPopover))
                        .font(.system(.body, design: .monospaced))
                        .accessibilityIdentifier(kPopupStateAID)
                }

                Spacer(minLength: 24)
                Button("Exit") { NSApp.terminate(nil) }
                    .accessibilityIdentifier(kExitButtonAID)
            }
            .padding(20)
        }
    }

    @ViewBuilder
    private func section(_ id: String) -> some View {
        Text("▸ \(id)")
            .font(.headline)
            .foregroundColor(.secondary)
    }
}
