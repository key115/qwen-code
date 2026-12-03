//! Terminal-emulator detection for the macOS `type_text` path.
//!
//! Terminal emulators expose an `AXTextArea` for their grid, but
//! `AXSelectedText` writes are dropped on the floor — the value-set
//! never reaches the pty, so `type_text` reports success while the
//! shell sees nothing. The user-visible symptom is "type was
//! acknowledged but nothing appeared", reported repeatedly against
//! Ghostty, iTerm2, and Apple's Terminal.app.
//!
//! Detection here is intentionally a small, explicit list — adding a
//! new terminal is a one-line append below. Match is done against the
//! target pid's bundle id (resolved via `NSRunningApplication`); the
//! call is cheap (one Objective-C method) and we only run it when
//! `type_text` is about to issue an AX value-set.
//!
//! Adding a new terminal: append the bundle id to [`TERMINAL_BUNDLE_IDS`]
//! and add a coverage line in the unit tests below.
//!
//! macOS の `type_text` で使うターミナルエミュレーターの判定。
//!
//! ターミナルエミュレーターは画面の文字グリッドを `AXTextArea` として公開するが、
//! `AXSelectedText` への書き込みは破棄され、擬似端末には届かない。その結果 `type_text` が
//! 成功してもシェルに入力されない。「入力は受理されたのに何も表示されない」
//! という症状が Ghostty、iTerm2、Apple の Terminal.app で繰り返し報告されている。
//!
//! 判定対象は意図的に少数の端末を明示したリストとし、新しい端末は1行の追加で対応できる。
//! `NSRunningApplication` から対象 PID のバンドル ID を取得して照合する。Objective-C の
//! メソッド1回で取得でき、`type_text` が AX 経由で値を書こうとするときだけ実行する。
//!
//! 新しい端末に対応するには、バンドル ID を [`TERMINAL_BUNDLE_IDS`] に
//! 追加し、下の単体テストに確認用の例を加える。

// 【補足】このファイルの役割:
// - 文字入力ツール type_text が「対象アプリはターミナルか」を判定するための一覧と関数。
// - ターミナルなら AX（アクセシビリティ API）で値を書き込む方法は効かないので、
//   代わりにキーボード操作をそのまま模倣（CGEvent でキー押下イベントを合成）して入力する。
// - 呼び出し元: platform-macos/src/tools/type_text.rs（is_terminal_pid() を使用）。

/// Bundle identifiers of macOS terminal emulators where AX value-set is
/// known to be silently dropped — `type_text` skips the AX path and
/// goes straight to CGEvent key-event synthesis when the target pid's
/// bundle id is in this list.
///
/// Add new terminals here. Keep alphabetical so diffs stay sane.
///
/// AX 経由で書き込んだ値が黙って破棄されることが判明している macOS の
/// ターミナルエミュレーターのバンドル ID。対象 PID のバンドル ID がここにあれば、
/// `type_text` は AX 経由の処理を省き、CGEvent でキーイベントを生成する。
///
/// 新しい端末を追加する場所。差分を読みやすくするためアルファベット順を保つ。
pub const TERMINAL_BUNDLE_IDS: &[&str] = &[
    "co.zeit.hyper",          // Hyper
    "com.apple.Terminal",     // Apple Terminal.app （Apple 標準のターミナル）
    "com.github.wez.wezterm", // WezTerm （WezTerm というターミナル）
    "com.googlecode.iterm2",  // iTerm2
    "com.mitchellh.ghostty",  // Ghostty （Ghostty というターミナル）
    "dev.warp.Warp-Stable",   // Warp
    "dev.zed.Zed.Helper",     // Zed's embedded terminal helper （Zed の組み込み端末用ヘルパー）
    "io.alacritty",           // Alacritty (newer bundle id) （Alacritty の新しいバンドル ID）
    "net.kovidgoyal.kitty",   // kitty
    "org.alacritty",          // Alacritty (older bundle id) （Alacritty の古いバンドル ID）
];
// dev.zed.Zed.Helper は Zed の組み込み端末用ヘルパー。
// io.alacritty は Alacritty の新しい方のバンドル ID。
// org.alacritty は Alacritty の古い方のバンドル ID。

/// Returns `true` when `bundle_id` matches a known terminal emulator
/// from [`TERMINAL_BUNDLE_IDS`]. Case-sensitive, exact match — bundle
/// ids are reverse-DNS and case-significant per Apple's convention.
///
/// `bundle_id` が [`TERMINAL_BUNDLE_IDS`] にある既知のターミナルエミュレーターと
/// 一致すれば `true` を返す。Apple の慣例ではバンドル ID は逆 DNS 形式で
/// 大文字・小文字を区別するため、大小を区別して完全一致で比較する。
pub fn is_terminal_bundle_id(bundle_id: &str) -> bool {
    TERMINAL_BUNDLE_IDS.contains(&bundle_id)
}

/// Returns `true` when `pid` belongs to a known terminal emulator.
/// Resolves the bundle id via [`crate::apps::bundle_id_for_pid`]; if
/// resolution fails (unbundled process), returns `false` so the caller
/// keeps the existing AX path.
///
/// `pid` が既知のターミナルエミュレーターなら `true` を返す。バンドル ID は
/// [`crate::apps::bundle_id_for_pid`] で取得する。バンドルなしのプロセスなど、
/// 取得できない場合は `false` を返して、既存の AX 経路を使えるようにする。
pub fn is_terminal_pid(pid: i32) -> bool {
    match crate::apps::bundle_id_for_pid(pid) {
        Some(bid) => is_terminal_bundle_id(&bid),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】一覧に載せたすべての ID が判定に一致することを検証する。
    #[test]
    fn matches_documented_terminals() {
        for bid in TERMINAL_BUNDLE_IDS {
            assert!(
                is_terminal_bundle_id(bid),
                "documented terminal {bid:?} must match"
            );
        }
    }

    // 【補足】ブラウザやエディタなど非ターミナルのアプリ（と空文字）は一致しないことを検証する。
    // 誤判定すると、AX で正しく入力できるアプリまでキーイベント経由になってしまう。
    #[test]
    fn rejects_non_terminal_bundles() {
        for bid in [
            "com.apple.Safari",
            "com.apple.TextEdit",
            "com.apple.finder",
            "com.google.Chrome",
            "com.microsoft.VSCode",
            "com.tinyspeck.slackmacgap",
            "",
        ] {
            assert!(
                !is_terminal_bundle_id(bid),
                "non-terminal {bid:?} must not match"
            );
        }
    }

    #[test]
    fn ghostty_iterm_terminal_apple_all_present() {
        // Spot-check the trio called out in the bug report so the
        // regression that motivated this list can't quietly slip back
        // out of the list during a refactor.
        // 不具合の報告に挙がった3種類を明示的に確認し、リファクタリングで
        // 誤って一覧から外れたときに検出できるようにする。
        assert!(is_terminal_bundle_id("com.mitchellh.ghostty"));
        assert!(is_terminal_bundle_id("com.googlecode.iterm2"));
        assert!(is_terminal_bundle_id("com.apple.Terminal"));
    }

    #[test]
    fn case_sensitive_match() {
        // Bundle ids are case-significant — a capital-T variant must
        // not slip through if some path lower-cases the id.
        // バンドル ID は大文字・小文字を区別する。途中で小文字に変換され、
        // T だけが大文字の別名が一致してしまうことがないようにする。
        assert!(!is_terminal_bundle_id("COM.APPLE.TERMINAL"));
        assert!(!is_terminal_bundle_id("com.apple.terminal"));
    }
}
