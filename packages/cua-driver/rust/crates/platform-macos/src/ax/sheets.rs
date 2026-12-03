//! Discover directly attached sheets without walking each window's controls.
//!
//! 各ウィンドウ内のコントロールを走査せず、直接付属するシートを探す。

// 【補足】このファイルの役割: macOS の「シート（AXSheet）」= ウィンドウ上部から垂れ下がる
// モーダルダイアログ（保存ダイアログなど）を、ウィンドウにぶら下がる子要素として探し出す。
// ウィンドウ内の全コントロールを辿ると遅いため、ウィンドウ／シートの直下の子だけを見る浅い探索にしている。
// 主な呼び出し元: ax/tree.rs（ツリー走査でシートを含める）、ax/dialogs.rs、ax/exact_target.rs、
// ax/bindings.rs、capture.rs（スクリーンショットの切り抜き方法の判定）。
// 【補足】AX API（Accessibility API）は他プロセスへの IPC なので、相手アプリが固まると待たされる。
// そのため全体に 500ms の締め切りと件数上限を設け、上限に達したら complete=false を返す設計。
use core_foundation::base::{CFEqual, CFRelease, CFTypeRef};
use std::time::{Duration, Instant};

use super::bindings::*;
use super::tree::AXIdentity;

// 【補足】見つかったシート 1 件。
// - element: シートの AX 要素（AXIdentity が参照カウントを保持＝ Drop 時に解放）
// - window_id: シート自身のウィンドウ ID（取得できない場合 None）
// - root_window_id: そのシートが付属している元のトップレベルウィンドウの ID
pub struct AttachedSheet {
    pub element: AXIdentity,
    pub window_id: Option<u32>,
    pub root_window_id: Option<u32>,
}

/// The roots remain borrowed; each returned sheet owns its AX retain.
/// Incomplete discovery must not establish a unique target or capture geometry.
///
/// ルート要素は引き続き借用のままで、返す各シートは自身の AX 参照を保持する。
/// 探索が不完全な場合は、対象が一意であることやキャプチャ領域を確定してはならない。
///
/// 【補足】戻り値は (見つかったシート一覧, 探索が完全だったか)。処理の流れ:
/// 1. roots（アプリのトップレベル要素）のうち役割（AXRole）が AXWindow / AXSheet のものをキューに入れる
///    （CFEqual で同一要素の重複を除く）。
/// 2. キューを幅優先で処理し、各要素の直下の子を読む。子が AXSheet ならシートとして記録し、
///    シートの上にさらにシートが重なる場合に備えてキューにも追加する。
/// 3. 締め切り 500ms・キュー 64 件・読んだ子 512 件のいずれかを超えたら打ち切り、complete=false。
/// 各 AX 呼び出しには 0.1 秒のメッセージタイムアウトを設定し、応答しないアプリで長く待たないようにする。
/// unsafe なのは生ポインタ（AXUIElementRef）を扱い、参照カウントを手動で CFRelease するため。
pub unsafe fn copy_attached_sheets(roots: &[AXUIElementRef]) -> (Vec<AttachedSheet>, bool) {
    let deadline = Instant::now() + Duration::from_millis(500);
    let mut sheets: Vec<AttachedSheet> = Vec::new();
    let mut queue = Vec::new();
    let mut complete = true;
    for &root in roots {
        if Instant::now() >= deadline || queue.len() >= 64 {
            complete = false;
            break;
        }
        let _ = AXUIElementSetMessagingTimeout(root, 0.1);
        let role = copy_string_attr_with_status(root, "AXRole");
        complete &= role.complete && role.value.is_some();
        if matches!(role.value.as_deref(), Some("AXWindow" | "AXSheet"))
            && !queue
                .iter()
                .any(|&(seen, _)| CFEqual(seen as CFTypeRef, root as CFTypeRef) != 0)
        {
            queue.push((root, ax_get_window_id(root)));
        }
    }
    let mut cursor = 0;
    let mut read_children = 0;
    while cursor < queue.len() {
        if Instant::now() >= deadline || queue.len() > 64 || read_children >= 512 {
            complete = false;
            break;
        }
        let (parent, root_window_id) = queue[cursor];
        cursor += 1;
        // 【補足】copy_* 系は所有権付き（retain 済み）の参照を返すので、使い終わった子は必ず CFRelease する。
        // シートとして残す場合は AXIdentity::retained が別途 retain するため、ここでの解放と矛盾しない。
        let children = copy_children_with_status(parent);
        complete &= children.complete;
        for child in children.elements {
            read_children += 1;
            if Instant::now() >= deadline || read_children > 512 {
                complete = false;
                CFRelease(child as CFTypeRef);
                continue;
            }
            let _ = AXUIElementSetMessagingTimeout(child, 0.1);
            let role = copy_string_attr_with_status(child, "AXRole");
            complete &= role.complete && role.value.is_some();
            if role.value.as_deref() == Some("AXSheet")
                && !sheets.iter().any(|sheet| {
                    CFEqual(sheet.element.as_ptr() as CFTypeRef, child as CFTypeRef) != 0
                })
            {
                sheets.push(AttachedSheet {
                    element: AXIdentity::retained(child),
                    window_id: ax_get_window_id(child),
                    root_window_id,
                });
                if !queue
                    .iter()
                    .any(|&(seen, _)| CFEqual(seen as CFTypeRef, child as CFTypeRef) != 0)
                {
                    queue.push((child, root_window_id));
                }
            }
            CFRelease(child as CFTypeRef);
        }
    }
    if !complete {
        note_incomplete(
            "AXSheet discovery",
            "attachment reads incomplete or bounded",
        );
    }
    (sheets, complete)
}

/// Read-only classification for capture. Ordinary windows keep their existing
/// capture path; only proven attached groups select display-relative cropping.
///
/// キャプチャのための読み取り専用の分類。通常のウィンドウには従来の取得方法を
/// 使い、付属関係を確認できたグループだけをディスプレイ基準で切り抜く。
///
/// 【補足】capture.rs から呼ばれ、window_id が「シートを含むウィンドウ群」に属するかを返す。
/// シート自身か、シートの付属元ウィンドウであれば true。読み取りが不完全なら Err を返し、
/// 呼び出し側は unwrap_or(true) で「グループ扱い（安全側）」に倒す。
pub fn window_is_in_attached_group(pid: i32, window_id: u32) -> anyhow::Result<bool> {
    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            anyhow::bail!("could not read AX application for capture group classification");
        }
        let _ = AXUIElementSetMessagingTimeout(app, 0.1);
        let roots_read = copy_ax_windows_with_status(app);
        let roots = roots_read.elements;
        let (sheets, complete) = copy_attached_sheets(&roots);
        let grouped = complete
            && (sheets.iter().any(|sheet| {
                sheet.window_id == Some(window_id) || sheet.root_window_id == Some(window_id)
            }) || roots.iter().any(|&root| {
                ax_get_window_id(root) == Some(window_id)
                    && copy_string_attr(root, "AXRole").as_deref() == Some("AXSheet")
            }));
        for root in roots {
            CFRelease(root as CFTypeRef);
        }
        CFRelease(app as CFTypeRef);
        if !roots_read.complete || !complete {
            anyhow::bail!("could not completely read attached window groups");
        }
        Ok(grouped)
    }
}
