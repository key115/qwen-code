//! Terminal-emulator detection for the Windows `type_text` path.
//!
//! Terminal emulators (Windows Terminal, mintty / Git-Bash, Vim, NeoVim,
//! legacy `cmd.exe`) consume keyboard input through console / conpty
//! channels, not through the GUI's WM_CHAR queue. PostMessage(WM_CHAR)
//! against those hosts is silently dropped — the user reports
//! "type was acknowledged but nothing appeared". We detect the target
//! by window class name; in background, type_text to a terminal returns
//! `background_unavailable` (escalate to `delivery_mode:"foreground"`,
//! which delivers via SendInput Unicode) rather than fronting it. Native
//! ConsoleHost on ARM64 is the exception: it can accept those Unicode events
//! without delivering them, so both modes return a hard refusal.
//!
//! Adding a new terminal: append a class-name prefix to
//! [`TERMINAL_CLASS_PREFIXES`] and a coverage entry in the tests.
//!
//! Windows の `type_text` で使うターミナルエミュレーターの判定。
//!
//! Windows Terminal、mintty／Git Bash、Vim、NeoVim、従来の `cmd.exe` などの
//! 端末は GUI の WM_CHAR キューでなく、コンソールまたは conpty 経由でキー入力を受け取る。
//! これらのホストに PostMessage(WM_CHAR) を送ると黙って破棄され、「入力は受理されたのに何も
//! 表示されない」という症状になる。ウィンドウのクラス名で判別し、バックグラウンドの type_text では
//! 前面化せず `background_unavailable` を返す。`delivery_mode:"foreground"` で再実行すると
//! SendInput の Unicode 入力経由で配送できる。ただし ARM64 のネイティブ ConsoleHost は
//! イベントを受理しても入力先に届かないことがあるため、どちらのモードも拒否する。
//!
//! 新しい端末に対応するには、クラス名の接頭辞を
//! [`TERMINAL_CLASS_PREFIXES`] に追加し、テストにも確認用の例を加える。

// 【補足】このファイルの役割:
// AI エージェントが `type_text` ツールで文字入力するとき、対象ウィンドウが端末かどうかで
// 配送方法（バックグラウンドの PostMessage か、前面での SendInput か、拒否か）を決める判定部分。
// - 主な呼び出し元: tools/impl_.rs の type_text 処理が type_text_policy() を呼び、
//   Unsupported なら native_consolehost_type_text_error() のエラーを返し、
//   ForegroundRequired なら background_unavailable を返して前面モードでの再試行を促す。
// - クラス名による判定（文字列の前方一致）と、実際の HWND からクラス名を読む部分を分けてあるので、
//   判定ロジックは Windows 以外の環境でも単体テストできる。
// macOS / Linux 版にも同名の terminal.rs があり、それぞれバンドル ID やプロセス名で判定している。

/// Window class names (or class-name prefixes) of Windows terminal
/// hosts. PostMessage(WM_CHAR) is unreliable against any class on
/// this list; the `type_text` tool falls back to SendInput Unicode
/// key events when the target HWND matches.
///
/// - `CASCADIA_HOSTING_WINDOW_CLASS`: Windows Terminal (wt.exe) /
///   modern conhost.
/// - `mintty`: Git Bash / Cygwin / MSYS2.
/// - `ConsoleWindowClass`: legacy console host (cmd.exe, powershell.exe).
/// - `Vim`, `nvim`: GVim and NeoVim host windows; both consume keys
///   through their own VT input pipeline, so WM_CHAR drops on the
///   floor.
///
/// Match is a `starts_with` against the HWND's class name (case-
/// sensitive — class names are registered case-significantly on
/// Windows).
///
/// Windows の端末ホストで使用するウィンドウクラス名またはその接頭辞。これらの
/// クラスでは PostMessage(WM_CHAR) の動作を保証できないので、対象 HWND が一致する
/// 場合、`type_text` は SendInput による Unicode キーイベントの経路を使う。
///
/// `CASCADIA_HOSTING_WINDOW_CLASS` は Windows Terminal（wt.exe）および新しい conhost。
/// `mintty` は Git Bash、Cygwin、MSYS2 で使われる。
/// `ConsoleWindowClass` は cmd.exe や powershell.exe が使う従来のコンソールホスト。
/// `Vim` と `nvim` は GVim と NeoVim のウィンドウ。どちらも
/// 独自の VT 入力経路でキーを受け取るので、WM_CHAR で送った文字は届かない。
///
/// HWND のクラス名に対し `starts_with` で比較する。
/// Windows のクラス名登録に合わせ、大文字・小文字を区別する。
pub const TERMINAL_CLASS_PREFIXES: &[&str] = &[
    "CASCADIA_HOSTING_WINDOW_CLASS",
    "ConsoleWindowClass",
    "mintty",
    "nvim",
    "Vim",
];

/// Whether `type_text` has a known honest delivery route for a window class.
///
/// このクラスのウィンドウに `type_text` の入力が
/// 届くと判断できる、既知の配送経路があるかどうか。
///
/// 【補足】各値の意味:
/// - `Supported`: 通常の経路で入力してよい。
/// - `ForegroundRequired`: 端末なのでバックグラウンド（PostMessage）では届かない。前面モードが必要。
/// - `Unsupported`: どちらのモードでも届いたことを確認できないため拒否する（ARM64 の ConsoleHost）。
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub(crate) enum TypeTextPolicy {
    Supported,
    ForegroundRequired,
    Unsupported,
}

/// Returns `true` when `class_name` (typically the result of
/// `GetClassNameW`) matches a known terminal-host class via prefix.
///
/// `class_name`（通常は `GetClassNameW` の結果）が既知の
/// 端末ホストのクラス名に前方一致すれば `true` を返す。
pub fn class_matches_terminal(class_name: &str) -> bool {
    if class_name.is_empty() {
        return false;
    }
    TERMINAL_CLASS_PREFIXES
        .iter()
        .any(|p| class_name.starts_with(p))
}

/// Decide the terminal route before invoking either PostMessage or SendInput.
///
/// `ConsoleWindowClass` is native ConsoleHost. On Windows 11 ARM64 its input
/// queue can report every `KEYEVENTF_UNICODE` packet as accepted while the
/// prompt remains unchanged. Since the driver has no independent delivery
/// oracle for that surface, foreground delivery must refuse instead of
/// returning a false success.
///
/// PostMessage や SendInput を呼ぶ前に、端末向けの経路を決める。
///
/// `ConsoleWindowClass` はネイティブの ConsoleHost。Windows 11 ARM64 では
/// プロンプトに変化がなくても、入力キューがすべての `KEYEVENTF_UNICODE` パケットを
/// 受理済みと報告する場合がある。ドライバーにはこの画面への配送を独立して
/// 確かめる手段がないので、フォアグラウンドでも成功とはせず、操作を拒否する。
///
/// 【補足】判定の優先順位:
/// 1. ARM64 かつ ConsoleHost → Unsupported（前面でも拒否）。
/// 2. 端末クラスかつバックグラウンド指定 → ForegroundRequired。
/// 3. それ以外（端末を前面で、または端末以外） → Supported。
/// `windows_arm64` を引数で受けるのは、実機のアーキテクチャに依存せずテストできるようにするため。
pub(crate) fn type_text_policy_for_class(
    class_name: &str,
    foreground: bool,
    windows_arm64: bool,
) -> TypeTextPolicy {
    if windows_arm64 && class_name.starts_with("ConsoleWindowClass") {
        TypeTextPolicy::Unsupported
    } else if class_matches_terminal(class_name) && !foreground {
        TypeTextPolicy::ForegroundRequired
    } else {
        TypeTextPolicy::Supported
    }
}

/// Resolve [`TypeTextPolicy`] for a live HWND.
///
/// 実在する HWND について [`TypeTextPolicy`] を決定する。
#[cfg(target_os = "windows")]
pub(crate) fn type_text_policy(hwnd: u64, foreground: bool) -> TypeTextPolicy {
    if hwnd == 0 {
        return TypeTextPolicy::Supported;
    }
    let class = crate::input::delivery::read_class_name(hwnd);
    type_text_policy_for_class(&class, foreground, cfg!(target_arch = "aarch64"))
}

// 【補足】`#[cfg(...)]` は Rust の条件付きコンパイル（Java にはない仕組み）。Windows 以外の
// ビルドでも型チェックやテストが通るよう、同じシグネチャの常に Supported を返す版を用意している。
#[cfg(not(target_os = "windows"))]
pub(crate) fn type_text_policy(_hwnd: u64, _foreground: bool) -> TypeTextPolicy {
    TypeTextPolicy::Supported
}

/// Hard refusal for native ConsoleHost, whose Unicode SendInput acceptance is
/// not evidence that the prompt received the requested text.
///
/// ネイティブ ConsoleHost では Unicode の SendInput を受理しても、要求された
/// テキストがプロンプトに届いた証拠にならないので、明示的に拒否する。
#[cfg(target_os = "windows")]
pub(crate) fn native_consolehost_type_text_error(
    hwnd: u64,
) -> cua_driver_core::protocol::ToolResult {
    let class = crate::input::delivery::read_class_name(hwnd);
    native_consolehost_type_text_error_for_class(class)
}

// 【補足】拒否結果の本体。人間向けメッセージに加え、エージェントが機械的に判断できるよう
// 構造化データ（code / effect / retryable / alternative_route）を付ける。retryable=false と
// alternative_route="process_or_pty" で「同じ操作を再試行せず、プロセス実行や PTY を使え」と伝える。
// テストからも呼べるよう `any(test, target_os = "windows")` でコンパイル対象にしている。
#[cfg(any(test, target_os = "windows"))]
fn native_consolehost_type_text_error_for_class(
    class: String,
) -> cua_driver_core::protocol::ToolResult {
    let suggestion = "Use a process or PTY execution channel for console setup, \
                      or launch a terminal host with a verifiable text-input route.";
    cua_driver_core::protocol::ToolResult::error(format!(
        "type_text is unavailable for native ConsoleHost window class '{class}': \
         Windows can accept synthesized Unicode input without delivering it to \
         the prompt, so Cua Driver refuses rather than reporting a false success. \
         {suggestion}"
    ))
    .with_structured(serde_json::json!({
        "code": "input_delivery_unavailable",
        "target_class": class,
        "event_kind": "text_input",
        "effect": "refused",
        "retryable": false,
        "alternative_route": "process_or_pty",
        "suggestion": suggestion,
    }))
}

/// Returns `true` if the HWND at `hwnd` belongs to a known terminal
/// host. Uses the existing `input::delivery::read_class_name` helper
/// (cheap: one `GetClassNameW` call into a 256-WCHAR buffer).
///
/// `hwnd` の HWND が既知の端末ホストに属する場合に `true` を返す。
/// 既存の `input::delivery::read_class_name` を使い、256 WCHAR の
/// バッファに `GetClassNameW` を1回呼ぶだけで判定できる。
#[cfg(target_os = "windows")]
pub fn is_terminal_hwnd(hwnd: u64) -> bool {
    if hwnd == 0 {
        return false;
    }
    let class = crate::input::delivery::read_class_name(hwnd);
    class_matches_terminal(&class)
}

/// Non-Windows build: there are no HWNDs, so the detector is a
/// constant `false`. Lets cross-target unit tests for
/// [`class_matches_terminal`] live in the same module.
///
/// Windows 以外のビルドには HWND がないため判定結果は常に `false`。これによりターゲットを
/// またいで実行する [`class_matches_terminal`] の単体テストを同じモジュール内に置ける。
#[cfg(not(target_os = "windows"))]
pub fn is_terminal_hwnd(_hwnd: u64) -> bool {
    false
}

// 【補足】テストの概要:
// - matches_documented_terminal_classes / rejects_non_terminal_classes: 前方一致判定が
//   端末を拾い、Chrome・メモ帳・WPF・GTK などの一般アプリを誤判定しないことを確認する。
// - windows_terminal_and_mintty_present: 不具合報告の発端となった 3 種類の回帰防止。
// - native_consolehost_refuses_both_delivery_modes: ARM64 の ConsoleHost は前面でも拒否され、
//   拒否結果の構造化データが規定どおりであること（x64 なら前面で許可）を確認する。
// - other_terminals_still_allow_foreground_delivery: ARM64 でも ConsoleHost 以外の端末は
//   前面なら入力でき、背景なら ForegroundRequired になることを確認する。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_documented_terminal_classes() {
        // Real-world class names observed in the wild.
        // 実際の環境で観測されたウィンドウクラス名。
        for name in [
            "CASCADIA_HOSTING_WINDOW_CLASS",
            "CASCADIA_HOSTING_WINDOW_CLASS_0", // suffixed instance
            // 接尾辞の付いたインスタンス。
            "mintty",
            "mintty_window",
            "ConsoleWindowClass",
            "Vim",
            "nvim",
        ] {
            assert!(
                class_matches_terminal(name),
                "expected terminal class {name:?} to match"
            );
        }
    }

    #[test]
    fn rejects_non_terminal_classes() {
        for name in [
            "Chrome_WidgetWin_0",
            "Chrome_WidgetWin_1",
            "Notepad",
            "WordPadClass",
            "HwndWrapper[default;;abc-123]", // WPF
            "gdkWindowToplevel",             // GTK
            "Edit",
            "Static",
            "",
        ] {
            assert!(
                !class_matches_terminal(name),
                "expected non-terminal class {name:?} to NOT match"
            );
        }
    }

    #[test]
    fn windows_terminal_and_mintty_present() {
        // Spot-check the trio called out in the bug report so the
        // regression that motivated this list can't quietly slip back
        // out during a refactor.
        // 元の報告で挙げられた3種類を個別に確認し、
        // リファクタリングで誤って一覧から外れることを防ぐ。
        assert!(class_matches_terminal("CASCADIA_HOSTING_WINDOW_CLASS"));
        assert!(class_matches_terminal("mintty"));
        assert!(class_matches_terminal("ConsoleWindowClass"));
    }

    #[test]
    fn native_consolehost_refuses_both_delivery_modes() {
        assert_eq!(
            type_text_policy_for_class("ConsoleWindowClass", false, true),
            TypeTextPolicy::Unsupported
        );
        assert_eq!(
            type_text_policy_for_class("ConsoleWindowClass", true, true),
            TypeTextPolicy::Unsupported
        );
        assert_eq!(
            type_text_policy_for_class("ConsoleWindowClass", true, false),
            TypeTextPolicy::Supported
        );

        let refusal =
            native_consolehost_type_text_error_for_class("ConsoleWindowClass".to_string());
        assert_eq!(refusal.is_error, Some(true));
        let structured = refusal.structured_content.expect("structured refusal");
        assert_eq!(structured["code"], "input_delivery_unavailable");
        assert_eq!(structured["effect"], "refused");
        assert_eq!(structured["retryable"], false);
        assert_eq!(structured["alternative_route"], "process_or_pty");
    }

    #[test]
    fn other_terminals_still_allow_foreground_delivery() {
        assert_eq!(
            type_text_policy_for_class("CASCADIA_HOSTING_WINDOW_CLASS", false, true),
            TypeTextPolicy::ForegroundRequired
        );
        assert_eq!(
            type_text_policy_for_class("CASCADIA_HOSTING_WINDOW_CLASS", true, true),
            TypeTextPolicy::Supported
        );
        assert_eq!(
            type_text_policy_for_class("Notepad", false, true),
            TypeTextPolicy::Supported
        );
    }
}
