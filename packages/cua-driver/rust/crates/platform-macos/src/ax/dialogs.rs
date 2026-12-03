//! Bounded, read-only dialog identities for PID-scoped window discovery.
//!
//! PID を指定したウィンドウ探索用に、対象を限定してダイアログの識別情報を読み取る。

// 【補足】このファイルの役割: 指定 PID のアプリが出しているダイアログ（シート、AXDialog、
// モーダルウィンドウ）のウィンドウ ID を集める。読み取り専用で、時間・件数に上限を設けている。
// 呼び出し元:
// - windows.rs: ダイアログウィンドウをウィンドウ一覧に含めるための探索
// - tools/hotkey.rs: 対象ウィンドウがダイアログならメニュー経由のショートカット実行を避ける
// 相手アプリが応答しない場合でもツール全体が止まらないよう、上限付きで読むのが設計上の要点。
use core_foundation::base::{CFRelease, CFTypeRef};
use std::collections::HashSet;
use std::time::{Duration, Instant};

use super::bindings::*;

// 【補足】ダイアログと判定する条件。AXSheet は常にダイアログ。AXWindow の場合は、
// サブロールが AXDialog / AXSystemDialog であるか、AXModal が true であることを条件とする。
// 「明確な証拠があるときだけダイアログとみなす」（不明な値 None はダイアログ扱いしない）。
fn is_dialog(role: Option<&str>, subrole: Option<&str>, modal: Option<bool>) -> bool {
    role == Some("AXSheet")
        || (role == Some("AXWindow")
            && (matches!(subrole, Some("AXDialog" | "AXSystemDialog")) || modal == Some(true)))
}

// 【補足】処理の流れ:
// 1. アプリ全体の AX 要素を作り、AX メッセージのタイムアウトを 0.1 秒に設定する
// 2. トップレベルのウィンドウ一覧を取得（取得が不完全なら何も返さない＝誤判定を避ける）
// 3. 先頭 64 個まで、ロール・サブロール・必要なら AXModal を読んでダイアログか判定し、ID を集める
// 4. 時間が残っていれば、ウィンドウに付いたシート（sheets.rs）の ID も追加する
// 全体で 500ms の期限を持ち、期限を過ぎたらその時点の結果を返す。
// CF/AX のオブジェクトは参照カウント管理なので、最後に CFRelease で解放する（Java の GC とは違い手動）。
pub(crate) fn dialog_window_ids(pid: i32) -> HashSet<u32> {
    let mut ids = HashSet::new();
    let deadline = Instant::now() + Duration::from_millis(500);
    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return ids;
        }
        let _ = AXUIElementSetMessagingTimeout(app, 0.1);
        let roots = copy_ax_windows_with_status(app);
        CFRelease(app as CFTypeRef);
        if roots.complete {
            for &root in roots.elements.iter().take(64) {
                if Instant::now() >= deadline {
                    break;
                }
                let _ = AXUIElementSetMessagingTimeout(root, 0.1);
                let role = copy_string_attr(root, "AXRole");
                if !matches!(role.as_deref(), Some("AXWindow" | "AXSheet")) {
                    continue;
                }
                if Instant::now() >= deadline {
                    break;
                }
                let subrole = copy_string_attr(root, "AXSubrole");
                let modal = if !is_dialog(role.as_deref(), subrole.as_deref(), None)
                    && Instant::now() < deadline
                {
                    copy_bool_attr(root, "AXModal")
                } else {
                    None
                };
                if is_dialog(role.as_deref(), subrole.as_deref(), modal)
                    && Instant::now() < deadline
                {
                    if let Some(id) = ax_get_window_id(root) {
                        ids.insert(id);
                    }
                }
            }
            if Instant::now() < deadline {
                let (sheets, complete) = super::sheets::copy_attached_sheets(&roots.elements);
                if complete {
                    ids.extend(sheets.iter().filter_map(|sheet| sheet.window_id));
                }
            }
        }
        for root in roots.elements {
            CFRelease(root as CFTypeRef);
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】ダイアログ判定が「明確な証拠があるときだけ」真になることを確認する。
    // 通常ウィンドウ（AXStandardWindow かつ非モーダル）、ロール不明、AXMenu などは除外される。
    #[test]
    fn admission_requires_positive_window_dialog_evidence() {
        assert!(is_dialog(Some("AXWindow"), Some("AXDialog"), Some(true)));
        assert!(is_dialog(Some("AXWindow"), Some("AXSystemDialog"), None));
        assert!(is_dialog(
            Some("AXWindow"),
            Some("AXStandardWindow"),
            Some(true)
        ));
        assert!(is_dialog(Some("AXSheet"), None, None));
        assert!(!is_dialog(
            Some("AXWindow"),
            Some("AXStandardWindow"),
            Some(false)
        ));
        assert!(!is_dialog(Some("AXWindow"), None, None));
        assert!(!is_dialog(Some("AXMenu"), Some("AXDialog"), Some(true)));
        assert!(!is_dialog(None, Some("AXDialog"), Some(true)));
    }
}
