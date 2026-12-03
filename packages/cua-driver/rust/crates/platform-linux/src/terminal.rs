//! Terminal-emulator detection for the Linux `type_text` path.
//!
//! Linux already routes terminal typing through pty injection
//! (`inject_terminal_input` in tools/impl_.rs), but that detection is
//! gated on a process-name match. Terminals like Ghostty don't always
//! resolve to a clean `process_name` (the binary is reported as
//! `ghostty` but the WM_CLASS may be the user-facing name), and the
//! WM_CLASS-based fallback below covers the gap.
//!
//! WM_CLASS substrings here are matched case-insensitively against
//! both the instance and class fields of `WM_CLASS`. Adding a new
//! terminal: append a substring to [`TERMINAL_WM_CLASS_SUBSTRINGS`]
//! and to [`TERMINAL_PROCESS_NAMES`] if the binary name is known.
//!
//! Linux の `type_text` で使うターミナルエミュレーターの判定。
//!
//! Linux はもともと端末への入力に tools/impl_.rs の `inject_terminal_input` による
//! 擬似端末経路を使うが、判定はプロセス名の一致が条件だった。Ghostty などでは
//! `process_name` だけで特定できない場合がある。実行ファイルは `ghostty` でも
//! WM_CLASS が画面上の表示名であることがあるため、下で WM_CLASS も判定に使う。
//!
//! ここで指定する文字列を、`WM_CLASS` のインスタンスとクラスの両方に対して大文字・小文字を
//! 区別せず部分一致で調べる。新しい端末の文字列を [`TERMINAL_WM_CLASS_SUBSTRINGS`] に
//! 追加し、実行ファイル名も分かっていれば [`TERMINAL_PROCESS_NAMES`] に追加する。

// 【補足】このファイルの役割: 文字入力ツール `type_text` の送り先がターミナル（端末）かどうかを判定する。
// なぜ必要か: 端末アプリは AT-SPI 上は編集可能なテキスト領域に見えるが、AT-SPI の insertText で書き込んでも
// シェル（pty）には届かず「成功したのに何も表示されない」状態になる。そこで端末と判定したら、
// pty（擬似端末）への直接注入や XTest のキー合成という別経路に切り替える。
// 呼び出し元: `tools/impl_.rs` の type_text 処理で、`is_terminal_process()`（プロセス名で判定、内部で
// `is_terminal_process_name()` を使用）と `is_terminal_window()`（WM_CLASS で判定）のどちらかが true なら端末扱い。
// WM_CLASS は X11 ウィンドウに付く「アプリ識別名」のプロパティで、instance（インスタンス名）と class（クラス名）の 2 つを持つ。

/// Substrings that, when found in a window's `WM_CLASS` instance or
/// class field (case-insensitive), identify a terminal emulator.
///
/// Used by [`is_terminal_window`] to back up the per-pid
/// `is_terminal_process` check — handy when the terminal's binary
/// name doesn't appear in the limited list but its WM_CLASS does.
///
/// ウィンドウの `WM_CLASS` のインスタンスまたはクラスに、大文字・小文字を
/// 区別せずこれらの文字列が含まれていればターミナルエミュレーターと判定する。
///
/// [`is_terminal_window`] から使い、PID ごとの `is_terminal_process` 判定を補う。
/// 端末の実行ファイル名が既知の一覧になくても、WM_CLASS に該当する場合を検出できる。
pub const TERMINAL_WM_CLASS_SUBSTRINGS: &[&str] = &[
    "alacritty",
    "ghostty",
    "gnome-terminal",
    "iterm",
    "kitty",
    "konsole",
    "terminal", // catches "Terminal", "xfce4-terminal-window", etc.
    // 「Terminal」や「xfce4-terminal-window」などにも一致する。
    "tilix",
    "wezterm",
    "xterm",
];

/// Process names (as returned by `process_name(pid)`) for known
/// terminal emulators. Kept in sync with the inline list in
/// `tools/impl_.rs::is_terminal_process` — this constant is the
/// canonical source.
///
/// `process_name(pid)` が返す既知のターミナルエミュレーターのプロセス名。
/// この定数を正とし、`tools/impl_.rs::is_terminal_process` 内の一覧と揃える。
/// 【注意: 実装との差異】現在の `tools/impl_.rs::is_terminal_process` は独自の一覧を持たず、
/// `is_terminal_process_name()` 経由でこの定数を直接参照している。「揃える」必要のある別リストはもう無い。
/// 【補足】WM_CLASS 側と違い完全一致で比較する（`gnome-terminal-server` のように実プロセス名を書く）。
pub const TERMINAL_PROCESS_NAMES: &[&str] = &[
    "alacritty",
    "ghostty",
    "gnome-terminal-server",
    "kitty",
    "konsole",
    "tilix",
    "wezterm-gui",
    "xfce4-terminal",
    "xterm",
];

/// Returns `true` if `process_name` is a known terminal emulator
/// binary name.
///
/// `process_name` が既知のターミナルエミュレーターの
/// 実行ファイル名であれば `true` を返す。
pub fn is_terminal_process_name(process_name: &str) -> bool {
    TERMINAL_PROCESS_NAMES.iter().any(|n| *n == process_name)
}

/// Returns `true` if either the instance or class field of `WM_CLASS`
/// contains (case-insensitively) one of the known terminal-emulator
/// substrings.
///
/// `WM_CLASS` のインスタンスまたはクラスに、既知の端末を示す部分文字列が
/// 大文字・小文字を区別せず含まれていれば `true` を返す。
pub fn wm_class_matches_terminal(instance: &str, class: &str) -> bool {
    let i = instance.to_ascii_lowercase();
    let c = class.to_ascii_lowercase();
    TERMINAL_WM_CLASS_SUBSTRINGS
        .iter()
        .any(|s| i.contains(s) || c.contains(s))
}

// 【補足】X11 ウィンドウ ID（xid）から WM_CLASS を取得し、端末らしい名前か判定する（Linux 版）。
// WM_CLASS が取得できなければ（ウィンドウ消滅・X 接続失敗など）安全側として端末ではない扱い。
// `x11::wm_class_for_window` は X サーバーへの同期通信を行うため、呼び出し元は `spawn_blocking` で別スレッド実行している。
#[cfg(target_os = "linux")]
pub fn is_terminal_window(xid: u64) -> bool {
    match crate::x11::wm_class_for_window(xid) {
        Some((instance, class)) => wm_class_matches_terminal(&instance, &class),
        None => false,
    }
}

/// Non-Linux build: the WM_CLASS-based detector is a no-op (there are
/// no X11 windows). Lets the function be referenced unconditionally
/// without per-call `#[cfg]` guards at the call site.
///
/// Linux 以外のビルドでは X11 ウィンドウがないので、WM_CLASS を使う判定は
/// 何もしない。呼び出し箇所ごとに `#[cfg]` を書かずにこの関数を参照できる。
#[cfg(not(target_os = "linux"))]
pub fn is_terminal_window(_xid: u64) -> bool {
    false
}

// 【補足】判定関数の単体テスト。X11 不要の純粋な文字列照合なので、どの OS でも実行できる
// （`lib.rs` でこのモジュールを cfg で除外していない理由）。
// 端末を見逃すと入力が消え、逆にブラウザ等を端末と誤判定すると AT-SPI 経路が使われなくなるため、両方向を検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】一覧に載せたプロセス名がすべて一致すること（一覧と判定関数の整合性）。
    #[test]
    fn process_names_match_documented_terminals() {
        for n in TERMINAL_PROCESS_NAMES {
            assert!(
                is_terminal_process_name(n),
                "documented terminal process {n:?} must match"
            );
        }
    }

    // 【補足】ブラウザ・エディタ・空文字など端末でないプロセス名を弾くこと。
    #[test]
    fn rejects_non_terminal_process_names() {
        for n in ["firefox", "code", "chrome", "nautilus", "gedit", ""] {
            assert!(
                !is_terminal_process_name(n),
                "non-terminal {n:?} must not match"
            );
        }
    }

    #[test]
    fn wm_class_matches_documented_terminals() {
        // Real-world WM_CLASS pairs observed across distros.
        // 複数のディストリビューションで実際に観測された WM_CLASS の組。
        for (instance, class) in [
            ("alacritty", "Alacritty"),
            ("kitty", "kitty"),
            ("ghostty", "Ghostty"),
            ("Konsole", "konsole"),
            ("gnome-terminal-server", "Gnome-terminal"),
            ("xterm", "XTerm"),
            ("tilix", "Tilix"),
            ("iterm", "iTerm"), // hypothetical port, but the substring matters
                                // この移植例は仮定だが、部分一致の対象となる文字列自体がここでの確認点。
        ] {
            assert!(
                wm_class_matches_terminal(instance, class),
                "WM_CLASS=({instance:?}, {class:?}) must match a terminal"
            );
        }
    }

    // 【補足】部分一致は広く当たりやすいため、代表的な非端末アプリが誤一致しないことを確認する。
    #[test]
    fn wm_class_rejects_browsers_and_editors() {
        for (instance, class) in [
            ("firefox", "Firefox"),
            ("code", "Code"),
            ("chrome", "Google-chrome"),
            ("nautilus", "Org.gnome.Nautilus"),
            ("gedit", "Gedit"),
            ("", ""),
        ] {
            assert!(
                !wm_class_matches_terminal(instance, class),
                "WM_CLASS=({instance:?}, {class:?}) must not match a terminal"
            );
        }
    }

    #[test]
    fn ghostty_matches() {
        // Spot-check Ghostty across casing / field positions — that was
        // the report's primary regression.
        // 元の報告で中心となった Ghostty について、文字の大小と
        // 一致するフィールドの位置を変えて判定を確かめる。
        assert!(wm_class_matches_terminal("ghostty", "Ghostty"));
        assert!(wm_class_matches_terminal("Ghostty", ""));
        assert!(wm_class_matches_terminal("", "ghostty"));
        assert!(is_terminal_process_name("ghostty"));
    }
}
