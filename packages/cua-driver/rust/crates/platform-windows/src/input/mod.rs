//! Background input synthesis for Windows.
//!
//! Strategy (matches CuaDriver.Win reference):
//! - Mouse: PostMessageW(WM_LBUTTONDOWN/UP) with packed LPARAM(x,y).
//!   PostMessage is async and does NOT activate the target window.
//! - Keyboard text: PostMessageW(WM_CHAR) per character.
//! - Key press: PostMessageW(WM_KEYDOWN) + PostMessageW(WM_KEYUP).
//!
//! For clicks, coordinates are window-client-relative (ScreenToClient applied
//! if screen coords are given). We pack with MAKELPARAM(x,y).
//!
//! Windows のバックグラウンド入力を合成する。
//!
//! CuaDriver.Win のリファレンスに合わせ、次の方式を使う。
//! - マウスは LPARAM(x,y) に座標を詰め、PostMessageW(WM_LBUTTONDOWN/UP) で
//! 送る。PostMessage は非同期で、対象ウィンドウをアクティブにしない。
//! - テキスト入力は一文字ごとに PostMessageW(WM_CHAR) で送る。
//! - キーの押下には PostMessageW(WM_KEYDOWN) と PostMessageW(WM_KEYUP) を使う。
//!
//! クリック座標はウィンドウのクライアント領域を基準にする。画面座標が渡された
//! 場合は ScreenToClient で変換する。座標は MAKELPARAM(x,y) で詰める。

// 【補足】このファイルの役割:
// - Windows 入力合成モジュール群の入口（Java でいうパッケージの package-info + 公開 API 集約）。
//   `pub mod` で子モジュール（delivery / inject / keyboard / mouse / user_input）を宣言し、
//   `pub use` で主要関数を `crate::input::xxx` として再公開している。
// - ツール実装（platform-windows/src/tools 配下の click / type_text / hotkey など）はここ経由で呼ぶ。
// - 自身では UIPI（整合性レベルの違いによる入力遮断）の事前チェックを提供する。
//   昇格（管理者権限）アプリへの入力は黙って捨てられるため、送る前に検出して分かるエラーにする。
// - `pub(crate)` は「クレート内だけ公開」（Java の package-private に近いがクレート全体が範囲）。

pub mod delivery;
pub mod inject;
pub mod keyboard;
pub mod mouse;
mod user_input;

pub(crate) use inject::{force_foreground_assisted, force_foreground_attached};
pub use inject::{
    inject_click_screen, point_in_window_bounds, point_on_virtual_desktop, window_is_iconic,
    ForegroundLockGuard, NoActivateGuard,
};
pub use keyboard::{
    is_xaml_host_hwnd, post_char, post_key, post_type_text, post_type_text_with_delay,
    send_key_synthesized, send_key_synthesized_after_focus, send_text_synthesized,
    send_text_synthesized_after_focus, wait_for_focused_descendant,
};
pub use mouse::{
    has_chromium_descendant, is_chromium_target_window, post_click, post_click_screen,
    send_click_synthesized, send_click_synthesized_active_mods, send_click_synthesized_mods,
    send_wheel_synthesized,
};

use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TokenUIAccess, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

/// Windows mandatory integrity-level RIDs. Higher = more privileged. See
/// https://learn.microsoft.com/en-us/windows/win32/secauthz/mandatory-integrity-control
///
/// Windows の必須整合性レベルを表す RID。値が高いほど権限が強い。
/// https://learn.microsoft.com/en-us/windows/win32/secauthz/mandatory-integrity-control を参照。
#[allow(dead_code)]
mod il {
    pub const UNTRUSTED: u32 = 0x0000;
    pub const LOW: u32 = 0x1000;
    pub const MEDIUM: u32 = 0x2000;
    pub const MEDIUM_PLUS: u32 = 0x2100;
    pub const HIGH: u32 = 0x3000;
    pub const SYSTEM: u32 = 0x4000;
}

// 【補足】RID の数値を人が読める名前に変換する（エラーメッセージ用）。
fn il_name(rid: u32) -> &'static str {
    match rid {
        il::UNTRUSTED => "Untrusted",
        il::LOW => "Low",
        il::MEDIUM => "Medium",
        il::MEDIUM_PLUS => "Medium+",
        il::HIGH => "High",
        il::SYSTEM => "System",
        _ => "unknown",
    }
}

// 【補足】UIPI で遮断されるときに呼び出し元（最終的には AI エージェント）へ返す説明文を組み立てる。
// 「バックグラウンド配送を選んだせい」と誤解されないよう、前面 SendInput でも同じく遮断される旨を明記する
// （下のテスト uipi_diagnostic_does_not_imply_background_delivery がこの文言を固定している）。
fn uipi_blocked_message(hwnd: u64, pid: u32, target: u32, own: u32) -> String {
    format!(
        "UIPI: target hwnd 0x{hwnd:x} (pid {pid}) is at {} integrity; \
         cua-driver is at {} integrity. Windows blocks input from a \
         lower-integrity process to a higher-integrity window. This \
         applies to both background PostMessage and foreground SendInput; \
         this error does not mean background delivery was selected. \
         Common cause: \
         a Win32 app whose application manifest requests \
         `requireAdministrator` (most Program-Files installs of Notepad++, \
         VS Code system-scope, etc. land at High integrity). Run the \
         daemon elevated to drive these, or use a non-elevated copy of \
         the target. See https://learn.microsoft.com/en-us/windows/win32/winauto/uipi",
        // 【補足】上の英語メッセージの要旨: 対象ウィンドウの整合性レベルが cua-driver より高いため
        // Windows が入力を遮断する。PostMessage・SendInput どちらにも当てはまる。よくある原因は
        // `requireAdministrator` マニフェストを持つアプリ。デーモンを管理者権限で動かすか、非昇格の対象を使う。
        il_name(target),
        il_name(own),
    )
}

/// Read the mandatory integrity level (the last sub-authority of the
/// integrity SID) of a process handle. Returns `None` on any API failure.
///
/// プロセスハンドルの必須整合性レベル（整合性 SID の最後の
/// サブオーソリティ）を読み取る。API 呼び出しに失敗した場合は `None` を返す。
///
/// 【補足】手順: (1) プロセストークンを開く → (2) TokenIntegrityLevel を 2 回呼びでサイズ確認と取得
/// → (3) 得た TOKEN_MANDATORY_LABEL の SID から最後のサブオーソリティ（= 整合性 RID、例 0x2000=Medium）を読む。
/// 生ポインタを扱うので `unsafe fn`。トークンハンドルは早期 return 時も含め CloseHandle で必ず閉じている。
unsafe fn process_integrity_rid(process: HANDLE) -> Option<u32> {
    let mut token = HANDLE::default();
    if OpenProcessToken(process, TOKEN_QUERY, &mut token).is_err() {
        return None;
    }
    let mut needed: u32 = 0;
    // First call: probe required buffer size. Returns ERROR_INSUFFICIENT_BUFFER
    // and writes `needed`; we don't check the error because we always need a
    // second call to actually populate `buf`.
    // 最初の呼び出しで必要なバッファーサイズを調べる。ERROR_INSUFFICIENT_BUFFER が
    // 返り、`needed` に必要量が入る。`buf` に実データを入れるには、
    // いずれにしても2回目の呼び出しが要るため、ここではエラーを調べない。
    let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed);
    if needed == 0 {
        let _ = CloseHandle(token);
        return None;
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = GetTokenInformation(
        token,
        TokenIntegrityLevel,
        Some(buf.as_mut_ptr() as _),
        needed,
        &mut needed,
    )
    .is_ok();
    let _ = CloseHandle(token);
    if !ok {
        return None;
    }
    let tml = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
    let sid = tml.Label.Sid;
    let count_ptr = GetSidSubAuthorityCount(sid);
    if count_ptr.is_null() {
        return None;
    }
    let count = *count_ptr;
    if count == 0 {
        return None;
    }
    let rid_ptr = GetSidSubAuthority(sid, (count - 1) as u32);
    if rid_ptr.is_null() {
        return None;
    }
    Some(*rid_ptr)
}

/// If input from the current process to `hwnd` would be blocked by UIPI (User
/// Interface Privilege Isolation), return a diagnostic string the caller
/// should surface as an actionable error. Otherwise `None`.
///
/// UIPI blocks `PostMessage` / `SendMessage` of input-class messages
/// (`WM_KEYDOWN`, `WM_KEYUP`, `WM_CHAR`, `WM_LBUTTONDOWN`, etc.) from a
/// lower-integrity process to a higher-integrity window. Crucially, the
/// `PostMessage` call still returns `TRUE` — the message is queued but the
/// elevated target's message pump filters it out before delivery. The lower-
/// integrity sender has no way to detect this from the return value, so
/// without an explicit check upstream, `type_text` / `hotkey` / `click`
/// silently no-op against elevated apps.
///
/// This check is shared by background `PostMessage` and foreground `SendInput`
/// paths. Returning a diagnostic before either attempt is the minimum honest
/// behavior: the caller learns it can't drive this target and why.
///
/// 現在のプロセスから `hwnd` への入力が UIPI（ユーザーインターフェース特権の
/// 分離）でブロックされるなら、呼び出し元が対処可能なエラーとして
/// 表示するための診断文を返す。それ以外は `None`。
///
/// このチェックは、バックグラウンドの `PostMessage` と
/// フォアグラウンドの `SendInput` の両方で使う。送信前に診断結果を
/// 返せば、呼び出し元は対象を操作できないことと、その理由を把握できる。
///
/// 【補足】UIPI は、低い整合性のプロセスから高い整合性のウィンドウへ送られる入力系メッセージ
/// （`WM_KEYDOWN`・`WM_CHAR`・`WM_LBUTTONDOWN` など）を遮断する。厄介なのは `PostMessage` 自体は
/// `TRUE` を返す点で、送信側は失敗に気づけず、昇格アプリへの `type_text` などが黙って無視される。
///
/// 判定手順: ウィンドウ → 所有プロセス ID → 自プロセスと対象プロセスの整合性 RID を比較し、
/// 対象の方が高ければ診断文を返す。情報が取れない場合（`?` 演算子で早期 return）は
/// 遮断なしとみなして `None`（判定不能で操作自体を止めない、という寛容側の設計）。
pub fn post_message_blocked_by_uipi(hwnd: u64) -> Option<String> {
    let h = HWND(hwnd as *mut _);
    let mut pid: u32 = 0;
    if unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) } == 0 || pid == 0 {
        return None;
    }
    let own = unsafe { process_integrity_rid(GetCurrentProcess()) }?;
    let target_handle =
        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let target = unsafe { process_integrity_rid(target_handle) };
    let _ = unsafe { CloseHandle(target_handle) };
    let target = target?;
    if target > own {
        Some(uipi_blocked_message(hwnd, pid, target, own))
    } else {
        None
    }
}

// 【補足】前面 SendInput 経路用の UIPI 判定。自プロセスのトークンに UIAccess が付いていれば
// 遮断されないので `None`、無ければ PostMessage 用と同じ判定にフォールバックする。
pub(crate) fn send_input_blocked_by_uipi(hwnd: u64) -> Option<String> {
    // UIAccess permits foreground SendInput across integrity levels. Keep the
    // stricter guard for posted messages and synthetic pointer injection.
    // UIAccess 権限（アクセシビリティツール向けの特別なトークン属性）があれば、
    // 前面への SendInput は整合性レベルを越えて届く。PostMessage や合成ポインター注入では
    // より厳しい判定（post_message_blocked_by_uipi）を維持する。
    let ui_access = unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            false
        } else {
            let mut value = 0u32;
            let mut needed = 0;
            let size = std::mem::size_of_val(&value) as u32;
            let read = GetTokenInformation(
                token,
                TokenUIAccess,
                Some((&mut value as *mut u32).cast()),
                size,
                &mut needed,
            );
            let _ = CloseHandle(token);
            read.is_ok() && needed == size && value != 0
        }
    };
    if ui_access {
        None
    } else {
        post_message_blocked_by_uipi(hwnd)
    }
}

// 【補足】テスト: UIPI 診断文が「前面・背面の両方に当てはまる」「背面配送を選んだ意味ではない」
// という文言を含むことを確認する。AI エージェントが誤って配送モードを変えて再試行しないための文言保証。
#[cfg(test)]
mod tests {
    use super::{il, uipi_blocked_message};

    #[test]
    fn uipi_diagnostic_does_not_imply_background_delivery() {
        let message = uipi_blocked_message(0x1234, 42, il::HIGH, il::MEDIUM);

        assert!(message.contains("background PostMessage and foreground SendInput"));
        assert!(message.contains("does not mean background delivery was selected"));
    }
}
