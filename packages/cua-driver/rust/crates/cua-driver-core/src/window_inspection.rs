//! Cross-platform window-snapshot coverage signals.
//!
//! A browser permission bubble is browser chrome, not page content. Chromium
//! may composite that chrome in the requested window or in a popup/child
//! surface which is visible only in a desktop capture. A single-window backend
//! therefore cannot always prove that no browser-owned blocker exists. Keep
//! that platform-specific limitation explicit and machine-readable.
//!
//! ウィンドウのスナップショットで観測できる範囲を示す、プラットフォーム共通の情報。
//!
//! ブラウザーの許可ポップアップはページの内容ではなく、ブラウザー自身の UI に
//! 属する。Chromium は要求対象のウィンドウに合成することも、デスクトップ全体を
//! 撮影したときだけ見える子ウィンドウなどに表示することもある。そのため
//! 単一ウィンドウのバックエンドでは、操作を妨げるブラウザー UI が存在しないと
//! 常に証明できるわけではない。この OS ごとの制約を機械で読み取れる形で示す。

// 【補足】このファイルの役割: get_window_state ツールの結果（structuredContent の JSON）に
// `capture_coverage` フィールドを付け、「このスナップショットにはブラウザーの許可ダイアログ等が
// 写っていない可能性がある。操作が効かなければ get_desktop_state で画面全体を確認せよ」と
// エージェント（LLM）に伝える。
// - 呼び出し元: platform-macos/src/tools/get_window_state.rs（MayBeIncomplete）、
//   platform-windows/src/tools/impl_.rs（NotObservable）。
// これがないと、エージェントはウィンドウ画像に変化がないことを「クリックが無視された」と誤解し、
// 同じ操作を無限に繰り返す恐れがある。

use serde_json::{json, Value};

// 【補足】JSON に書き込む status 文字列。NotObservable は「ウィンドウ単位では原理的に見えない」、
// MayBeIncomplete は「見える場合もあるが完全とは限らない」を意味する。
pub const BROWSER_CHROME_COVERAGE_STATUS: &str = "not_observable_in_window_scope";
pub const BROWSER_CHROME_MAY_BE_INCOMPLETE_STATUS: &str = "may_be_incomplete_in_window_scope";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BrowserChromeCaptureCoverage {
    NotObservable,
    MayBeIncomplete,
}

impl BrowserChromeCaptureCoverage {
    fn status(self) -> &'static str {
        match self {
            Self::NotObservable => BROWSER_CHROME_COVERAGE_STATUS,
            Self::MayBeIncomplete => BROWSER_CHROME_MAY_BE_INCOMPLETE_STATUS,
        }
    }
}

/// Describe the browser-chrome coverage limit of a Chromium-family window
/// snapshot.
///
/// This deliberately does **not** claim that a prompt is present. Presence is
/// not reliably complete from a single native-window surface on every
/// supported platform. It also carries no prompt text or choices, so routine
/// traces can retain the recovery signal without retaining permission content.
///
/// Chromium 系のブラウザーで、ウィンドウのスナップショットに
/// ブラウザー自身の UI がどこまで含まれるかを説明する。
///
/// プロンプトが実際に表示されているとは**断定しない**。
/// どの OS でもネイティブウィンドウ一つからすべての表示を確実に
/// 把握できるわけではないためである。プロンプトの文言や選択肢も
/// 含めず、通常のトレースには復旧判断に必要な情報だけを残す。
pub fn mark_browser_chrome_capture_coverage(
    structured: &mut Value,
    coverage: Option<BrowserChromeCaptureCoverage>,
) {
    // 【補足】`let ... else` は「パターンに一致しなければ else 節で抜ける」Rust の構文。
    // None（ブラウザー以外のウィンドウ）なら JSON を一切変更しない。
    let Some(coverage) = coverage else { return };

    structured["capture_coverage"] = json!({
        "browser_chrome": {
            "status": coverage.status()
        },
        "recovery": {
            "when": "verified_window_action_ineffective",
            "inspect": "get_desktop_state",
            "act_target": {
                "kind": "desktop",
                "display_id": "primary"
            },
            "verify": "get_desktop_state"
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】ブラウザーのウィンドウでは、ページ内容が同じでも capture_coverage と復旧手順
    // （get_desktop_state で確認しデスクトップを対象に操作）が付き、「許可プロンプトがある」とは
    // 断定しない（browser_chrome_prompt フィールドを付けない）ことを検証する。
    #[test]
    fn browser_window_declares_capture_coverage_without_claiming_presence() {
        let mut before = json!({
            "window_id": 7,
            "pid": 42,
            "tree_markdown": "page=unchanged",
            "screenshot_width": 900,
            "screenshot_height": 640
        });
        let mut after_visible_browser_blocker = before.clone();

        mark_browser_chrome_capture_coverage(
            &mut before,
            Some(BrowserChromeCaptureCoverage::NotObservable),
        );
        mark_browser_chrome_capture_coverage(
            &mut after_visible_browser_blocker,
            Some(BrowserChromeCaptureCoverage::NotObservable),
        );

        // Even when the page-owned state is byte-for-byte unchanged, callers
        // receive an explicit recovery branch instead of treating the window
        // snapshot as proof that the action was ignored.
        // ページが所有する状態がバイト単位で変わらなくても、
        // 呼び出し元には明示的な復旧手順の分岐が届く。ウィンドウの
        // スナップショットだけを根拠に、操作が無視されたと判断せずに済む。
        assert_eq!(before, after_visible_browser_blocker);
        assert_eq!(
            before["capture_coverage"]["browser_chrome"]["status"],
            BROWSER_CHROME_COVERAGE_STATUS
        );
        assert_eq!(
            before["capture_coverage"]["recovery"]["when"],
            "verified_window_action_ineffective"
        );
        assert!(before["capture_coverage"]["recovery"]
            .get("escalate")
            .is_none());
        assert_eq!(
            before["capture_coverage"]["recovery"]["inspect"],
            "get_desktop_state"
        );
        assert_eq!(
            before["capture_coverage"]["recovery"]["act_target"],
            json!({"kind": "desktop", "display_id": "primary"})
        );
        assert!(before.get("browser_chrome_prompt").is_none());
    }

    // 【補足】None ならスナップショットを変更しないこと、および付与する情報にプロンプトの
    // 文言や選択肢（text / allow / deny など）が含まれずプライバシー上最小限であることを検証する。
    #[test]
    fn signal_is_privacy_minimal_and_does_not_change_non_browser_snapshots() {
        let mut ordinary = json!({"window_id": 9, "pid": 3});
        let unchanged = ordinary.clone();
        mark_browser_chrome_capture_coverage(&mut ordinary, None);
        assert_eq!(ordinary, unchanged);

        let mut browser = unchanged;
        mark_browser_chrome_capture_coverage(
            &mut browser,
            Some(BrowserChromeCaptureCoverage::MayBeIncomplete),
        );
        assert_eq!(
            browser["capture_coverage"]["browser_chrome"]["status"],
            BROWSER_CHROME_MAY_BE_INCOMPLETE_STATUS
        );
        let public = browser.to_string();
        for sensitive_key in ["text", "message", "choice", "allow", "deny"] {
            assert!(
                !public.contains(sensitive_key),
                "coverage signal leaked a prompt-content field: {public}"
            );
        }
    }
}
