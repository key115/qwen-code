// Adapted from trycua/cua #4188, Copyright (c) 2025 Cua AI. MIT license.
//! Pure routing facts for Linux background pixel clicks.
//!
//! Kept free of X11, AT-SPI, and `/proc` I/O so the decisions are unit-tested
//! on every host, not only on Linux.
//!
//! Linux のバックグラウンドでのピクセルクリックに使う、入力経路の判定条件。
//!
//! Linux 以外のホストでも判定を単体テストできるよう、
//! X11、AT-SPI、`/proc` の入出力から独立させる。

// 【補足】このファイルの役割: CUA ドライバー（Computer-Use Agent がデスクトップ操作に使う
// ネイティブ部分）の Linux 実装で、「座標指定クリックをどの経路で実行すべきか」の判断に使う
// 純粋関数（副作用のない関数）を集めたもの。
// - is_top_level_shell_role: atspi/native.rs の座標→要素ヒットテストで、外枠（frame 等）を候補から外すのに使う。
// - cmdline_is_chromium_helper: tools/impl_.rs の is_chromium_embedder() が `/proc/<pid>/cmdline`
//   を読んだ結果の判定に使い、Chromium 系アプリでは AT-SPI 経由のテキスト入力成功を鵜呑みにしない。
// I/O を持たないので、Linux 以外の CI でも `cargo test` で判定ロジックだけ検証できる。

/// AT-SPI roles of an application's top-level shell: the application node,
/// its frames and windows. A pixel hit test that resolves only to one of
/// these did not find the control under the point. Chromium on Linux is the
/// common case: until its accessibility tree is populated, the page content
/// is a bare `frame` whose `doDefault` does nothing. Firing that action and
/// reporting a click is a false success, so the shell is never an at-point
/// click target; the caller falls through to its pointer route or refuses.
///
/// アプリケーションノード、フレーム、ウィンドウは、アプリの外枠を
/// 表す AT-SPI ロール。ピクセル位置のヒットテストでこれらしか見つから
/// なければ、その位置のコントロールは特定できていない。
/// Linux 上の Chromium が典型例で、アクセシビリティツリーが構築される
/// まではページの中身が単なる `frame` であり、`doDefault` は何もしない。
/// ここでクリック成功を報告するのは誤りなので、外枠を座標指定クリックの
/// 対象から除き、呼び出し元でポインター経路を使うか要求を拒否する。
// 【補足】`pub(crate)` は Java の package-private に近い「同一クレート内だけ公開」。
// `matches!` はパターンに一致するかを bool で返すマクロ。前後空白を除き小文字化してから比較するので
// " Frame " のような表記ゆれも外枠と判定される（テスト参照）。
pub(crate) fn is_top_level_shell_role(role: &str) -> bool {
    matches!(
        role.trim().to_ascii_lowercase().as_str(),
        "application" | "frame" | "window" | "desktop frame"
    )
}

/// Whether one `/proc/<pid>/cmdline` belongs to a Chromium helper process
/// (renderer, zygote, or GPU process).
///
/// The kernel separates arguments with NUL, but Chromium rewrites its own
/// process title with `setproctitle`, which joins the whole command line
/// with spaces into a single NUL-terminated string. Matching only
/// NUL-separated arguments misses every Google Chrome and Chromium helper,
/// so both separators are accepted.
///
/// `/proc/<pid>/cmdline` の内容が Chromium のヘルパープロセス
/// （レンダラー、zygote、GPU プロセス）に属するかを判定する。
///
/// カーネルは引数を NUL で区切るが、Chromium は `setproctitle` で
/// 自分のプロセス名を書き換え、コマンドライン全体を空白で
/// 連結した1つの NUL 終端文字列にする。NUL 区切りだけ
/// を照合すると Google Chrome と Chromium のヘルパーを
/// すべて見落とすため、両方の区切りを受け付ける。
///
/// 【補足】`from_utf8_lossy` は不正な UTF-8 を置換文字にして必ず文字列化する（失敗しない）。
/// 引数をトークンに分けて完全一致で比べるので、`--type=renderer-like` のような部分一致は誤検出しない。
pub(crate) fn cmdline_is_chromium_helper(raw: &[u8]) -> bool {
    String::from_utf8_lossy(raw)
        .split(|ch: char| ch == '\0' || ch.is_whitespace())
        .any(|arg| {
            matches!(
                arg,
                "--type=renderer" | "--type=zygote" | "--type=gpu-process"
            )
        })
}

// 【補足】`#[cfg(test)]` 付きモジュールはテストビルド時だけコンパイルされる（Java の src/test 相当を同一ファイルに置く Rust の慣習）。
#[cfg(test)]
mod tests {
    use super::{cmdline_is_chromium_helper, is_top_level_shell_role};

    // 【補足】外枠ロール（表記ゆれ含む）が必ずクリック対象外になること。誤ってクリック成功と報告しないための保証。
    #[test]
    fn application_frames_and_windows_are_never_click_targets() {
        for role in ["frame", "window", "application", "desktop frame", " Frame "] {
            assert!(is_top_level_shell_role(role), "{role:?}");
        }
    }

    // 【補足】逆に、ボタンや "internal frame" など外枠に似た名前の通常要素は除外されないこと（除外しすぎの防止）。
    #[test]
    fn controls_and_documents_remain_click_targets() {
        for role in [
            "push button",
            "button",
            "link",
            "check box",
            "menu item",
            "document web",
            "internal frame",
            "dialog",
            "panel",
        ] {
            assert!(!is_top_level_shell_role(role), "{role:?}");
        }
    }

    // 【補足】カーネル標準の NUL 区切り cmdline でヘルパーを検出できること。
    #[test]
    fn nul_separated_chromium_helper_is_detected() {
        assert!(cmdline_is_chromium_helper(
            b"/usr/lib/chromium/chromium\0--type=renderer\0--lang=en-US\0"
        ));
        assert!(cmdline_is_chromium_helper(
            b"/opt/app/app\0--type=zygote\0--no-zygote-sandbox\0"
        ));
    }

    // 【補足】setproctitle で空白連結に書き換えられた実機 Chrome の cmdline でも検出できること（この対応が本関数の主目的）。
    #[test]
    fn setproctitle_rewritten_chrome_helper_is_detected() {
        // Google Chrome 151 renderer as `/proc/<pid>/cmdline` shows it after
        // Chromium's setproctitle: one space-joined string.
        // Google Chrome 151 のレンダラーの例。Chromium の setproctitle の後、
        // `/proc/<pid>/cmdline` には空白で連結した1つの文字列が現れる。
        assert!(cmdline_is_chromium_helper(
            b"/opt/google/chrome/chrome --type=renderer --crashpad-handler-pid=7960 \
              --enable-crash-reporter --lang=en-US --num-raster-threads=4\0"
        ));
        assert!(cmdline_is_chromium_helper(
            b"/opt/google/chrome/chrome --type=gpu-process --ozone-platform=x11\0\0\0"
        ));
    }

    // 【補足】無関係なプロセス、似た文字列（renderer-like）、WebKit、空入力を誤検出しないこと。
    #[test]
    fn unrelated_processes_are_not_chromium_helpers() {
        assert!(!cmdline_is_chromium_helper(
            b"/usr/bin/gedit\0--new-window\0"
        ));
        assert!(!cmdline_is_chromium_helper(
            b"/usr/bin/python3 tool.py --type=renderer-like\0"
        ));
        assert!(!cmdline_is_chromium_helper(
            b"/usr/lib/webkit2gtk-4.1/WebKitWebProcess 7 12\0"
        ));
        assert!(!cmdline_is_chromium_helper(b""));
    }
}
