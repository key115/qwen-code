// Portions adapted from trycua/cua 0.35.4, Copyright (c) 2025 Cua AI. MIT license.
//! Background routes through an app's scripting interface (Apple Events).
//!
//! Some commands cannot run in a background app through accessibility or key
//! events. TextEdit keeps File > Save disabled while it is not the active app
//! (AppKit validates Save against the main window, and a background app has
//! none), and background key events never reach a menu's key equivalents.
//! Finder closes an inline rename field when it is not active, and an AXValue
//! write to a file's name cell changes only the list. An Apple Event runs the
//! same command inside the app without activating it, raising a window, or
//! touching the pointer, so these routes keep the user's front app untouched.
//!
//! Apple Events need the user's Automation consent for each target app. The
//! permission is read first without asking. When macOS has never asked, it
//! shows its consent prompt once, on the first route that needs that app.
//! When the user has turned it off, the caller gets an honest refusal.
//!
//! アプリのスクリプトインターフェース（Apple
//! Events）を通じて、バックグラウンドで操作する経路。
//!
//! アクセシビリティやキーイベントだけでは、バックグラウンドのアプリで実行できないコマンドが
//! ある。TextEdit ではアプリがアクティブでないと「ファイル」メニューの「保存」が
//! 無効になる。AppKit がメインウィンドウを基準に保存の可否を判断し、バックグラウンドの
//! アプリにはメインウィンドウがないためである。またバックグラウンド宛てのキーイベントは
//! メニューのキーショートカットまで届かない。Finder はアクティブでなくなると項目名の
//! 編集欄を閉じ、ファイル名のセルに AXValue を書いても変わるのは一覧表示だけである。
//! Apple Event なら、アプリのアクティブ化、ウィンドウの前面表示、ポインター操作を行わずに
//! 同じコマンドをアプリ内で実行できる。利用者が最前面で操作中のアプリはそのままにできる。
//!
//! Apple Events には対象アプリごとに利用者から「オートメーション」の同意を
//! 得る必要がある。最初に、プロンプトを出さずに許可状態を読む。macOS がまだ一度も
//! 尋ねていなければ、そのアプリが必要な操作を初めて行うときに1回だけ同意画面を
//! 表示する。利用者が許可を無効にしていれば、呼び出し元にはその旨を示して拒否する。

use std::ffi::c_void;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

// 【補足】このファイルの役割: macOS アプリを AppleScript（Apple Events）経由で操作する経路をまとめたもの。
// - 主な呼び出し元:
//   - src/tools/set_value.rs: Finder のファイル名セルへの値設定を finder_rename() に置き換える。
//   - src/tools/menu_equivalent.rs: 「保存」メニュー相当の操作を save_document() で行う。
//   - src/document_edit.rs: 文書の未保存状態を document_modified() で確認する。
// - 実際の送信は `/usr/bin/osascript` を子プロセスとして起動し、標準入力にスクリプトを流し込む方式。
// - ユーザーが使っている最前面アプリを奪わずに操作できるのが利点だが、macOS の
//   「オートメーション」許可（アプリごとの同意）が必要になる。
// - 失敗は ScriptRefusal（機械判定用の code ＋ 人間向けの reason）で返し、
//   エージェント（LLM）が次の行動を判断できるようにしている。

/// Whether this process may send Apple Events to an app.
///
/// このプロセスがアプリに Apple Events を送ることを許可されているかどうか。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutomationPermission {
    Granted,
    /// macOS has not asked the user yet; the first event shows its prompt.
    ///
    /// macOS は利用者にまだ確認していない。最初のイベント送信時に同意画面が出る。
    NeedsConsent,
    /// The user turned it off in System Settings > Privacy & Security >
    /// Automation.
    ///
    /// 利用者が「システム設定」>「プライバシーと
    /// セキュリティ」>「オートメーション」で無効にした。
    Denied,
    /// The target app is not running.
    ///
    /// 対象アプリが起動していない。
    NotRunning,
    // 【補足】上記以外の OSStatus。数値をそのまま保持する（Rust の enum はこのように値を持てる。
    // Java の enum よりも代数的データ型に近い）。
    Unknown(i32),
}

// 【補足】Apple Event の記述子（AEDesc）の C 構造体と同じ配置。`#[repr(C)]` で C 互換のメモリ配置にし、
// CoreServices フレームワークの C 関数（下の extern "C" ブロック）に直接渡せるようにする。
#[repr(C)]
struct AeDesc {
    descriptor_type: u32,
    data_handle: *mut c_void,
}

#[link(name = "CoreServices", kind = "framework")]
extern "C" {
    fn AECreateDesc(
        type_code: u32,
        data_ptr: *const c_void,
        data_size: isize,
        result: *mut AeDesc,
    ) -> i16;
    fn AEDisposeDesc(desc: *mut AeDesc) -> i16;
    fn AEDeterminePermissionToAutomateTarget(
        target: *const AeDesc,
        event_class: u32,
        event_id: u32,
        ask_user_if_needed: u8,
    ) -> i32;
}

// 【補足】Apple の「4 文字コード」（FourCC）。"bund" の 4 バイトをビッグエンディアンの u32 に詰めた値。
// TYPE_WILDCARD（"****"）は「どのイベントクラス・ID でも」を意味する。
const TYPE_APPLICATION_BUNDLE_ID: u32 = u32::from_be_bytes(*b"bund");
const TYPE_WILDCARD: u32 = u32::from_be_bytes(*b"****");

// 【補足】AEDeterminePermissionToAutomateTarget の戻り値を enum に変換する。
// 0=許可、-1743=errAEEventNotPermitted（拒否）、-1744=errAEEventWouldRequireUserConsent（未確認）、
// -600=procNotFound（対象アプリが起動していない）。
fn permission_from_status(status: i32) -> AutomationPermission {
    match status {
        0 => AutomationPermission::Granted,
        -1743 => AutomationPermission::Denied,
        -1744 => AutomationPermission::NeedsConsent,
        -600 => AutomationPermission::NotRunning,
        other => AutomationPermission::Unknown(other),
    }
}

/// Read this process's Automation permission for `bundle_id` without asking.
///
/// `bundle_id` に対するこのプロセスのオートメーション許可を、プロンプトを出さずに読む。
///
/// 【補足】手順: 1) バンドル ID から対象アプリの AEDesc を作る → 2) 最後の引数 0
/// （ask_user_if_needed=false）で許可状態を問い合わせる → 3) AEDesc を解放する。
/// 解放（AEDisposeDesc）は Rust の自動解放の対象外なので、手動で呼ぶ必要がある。
pub fn automation_permission(bundle_id: &str) -> AutomationPermission {
    let mut desc = AeDesc {
        descriptor_type: 0,
        data_handle: std::ptr::null_mut(),
    };
    let bytes = bundle_id.as_bytes();
    let created = unsafe {
        AECreateDesc(
            TYPE_APPLICATION_BUNDLE_ID,
            bytes.as_ptr().cast(),
            bytes.len() as isize,
            &mut desc,
        )
    };
    if created != 0 {
        return AutomationPermission::Unknown(created as i32);
    }
    let status =
        unsafe { AEDeterminePermissionToAutomateTarget(&desc, TYPE_WILDCARD, TYPE_WILDCARD, 0) };
    unsafe { AEDisposeDesc(&mut desc) };
    permission_from_status(status)
}

/// A route that did not run, in words a caller can act on.
///
/// 実行しなかった経路を、呼び出し元が対応を判断できる言葉で示す。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptRefusal {
    // 【補足】`code` は "automation_denied"、"automation_timeout"、"name_taken" など機械判定用の短い識別子。
    // `&'static str` はプログラム全体の寿命を持つ文字列リテラルへの参照。
    pub code: &'static str,
    pub reason: String,
}

/// Run `script` with `osascript`, passing `args` to its `on run argv`
/// handler. Arguments never become script source, so a file name cannot
/// inject AppleScript. Returns the script's result text.
///
/// `osascript` で `script` を実行し、`on run argv` ハンドラーに `args` を渡す。
/// 引数がスクリプトのソースに埋め込まれることはないため、ファイル名から
/// AppleScript が挿入されることはない。スクリプトの結果をテキストで返す。
///
/// 【補足】処理の流れ:
/// 1. `osascript - arg1 arg2 ...` を起動する（`-` は「スクリプトを標準入力から読む」の意味）。
/// 2. スクリプト本文を標準入力に書き込み、`take()` で stdin を取り出してドロップ＝閉じる（EOF を伝える）。
/// 3. 25ms 間隔で終了を確認し、`timeout` を過ぎたらプロセスを kill して automation_timeout を返す。
///    初回の同意ダイアログでユーザーの応答待ちになると osascript が戻らないため、この上限が必要。
/// 4. 正常終了なら標準出力を、失敗なら標準エラーを script_error_refusal() で分類して返す。
pub fn run_script(script: &str, args: &[&str], timeout: Duration) -> Result<String, ScriptRefusal> {
    let mut child = Command::new("/usr/bin/osascript")
        .arg("-")
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| ScriptRefusal {
            code: "automation_failed",
            reason: format!("osascript could not start: {error}"),
        })?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(script.as_bytes());
    }
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ScriptRefusal {
                    code: "automation_timeout",
                    reason: format!(
                        "the app did not answer within {} s (a macOS Automation prompt may be \
                         waiting for the user)",
                        timeout.as_secs()
                    ),
                });
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(error) => {
                return Err(ScriptRefusal {
                    code: "automation_failed",
                    reason: format!("osascript wait failed: {error}"),
                })
            }
        }
    }
    let output = child.wait_with_output().map_err(|error| ScriptRefusal {
        code: "automation_failed",
        reason: format!("osascript output could not be read: {error}"),
    })?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Err(script_error_refusal(&stderr))
}

/// Map an osascript error line ("... (-1743)") to a refusal.
///
/// osascript のエラー行（「... (-1743)」など）を拒否結果に変換する。
fn script_error_refusal(stderr: &str) -> ScriptRefusal {
    if stderr.contains("(-1743)") {
        ScriptRefusal {
            code: "automation_denied",
            reason: "macOS does not allow Cua Driver to control this app (System Settings > \
                     Privacy & Security > Automation)"
                .into(),
        }
    } else {
        // osascript prints "<offset>: execution error: <message> (<code>)".
        // osascript はオフセット、実行エラーのメッセージ、
        // 括弧で囲んだエラーコードの順に表示する。
        let message = stderr
            .split_once("execution error: ")
            .map(|(_, rest)| rest)
            .unwrap_or(stderr);
        ScriptRefusal {
            code: "automation_failed",
            reason: message.to_owned(),
        }
    }
}

/// Check the permission before a route runs: refuse when the user turned it
/// off, so no event is sent.
///
/// 経路を実行する前に許可状態を確認し、利用者が無効にしていればイベントを送らず拒否する。
fn ensure_permitted(bundle_id: &str, app_name: &str) -> Result<(), ScriptRefusal> {
    match automation_permission(bundle_id) {
        AutomationPermission::Denied => Err(ScriptRefusal {
            code: "automation_denied",
            reason: format!(
                "macOS does not allow Cua Driver to control {app_name}. The user can allow it in \
                 System Settings > Privacy & Security > Automation"
            ),
        }),
        AutomationPermission::NotRunning => Err(ScriptRefusal {
            code: "automation_failed",
            reason: format!("{app_name} is not running"),
        }),
        // NeedsConsent: macOS shows its prompt once, on this event.
        // NeedsConsent の場合、このイベントの送信時に macOS が1回だけ同意画面を表示する。
        _ => Ok(()),
    }
}

const FINDER_BUNDLE_ID: &str = "com.apple.finder";

// 【補足】Finder に改名させる AppleScript。argv[1]=対象の POSIX パス、argv[2]=新しい名前。
// `r#"..."#` は Rust の生文字列リテラルで、中の `"` やバックスラッシュをエスケープせずに書ける。
const FINDER_RENAME_SCRIPT: &str = r#"on run argv
	set theItem to (POSIX file (item 1 of argv)) as alias
	tell application id "com.apple.finder"
		set name of theItem to (item 2 of argv)
	end tell
	return "ok"
end run
"#;

/// Whether `name` can be a single file name (no path separators, not empty
/// or a dot entry).
///
/// `name` が単独のファイル名として有効かを確認する。パス区切りを
/// 含まず、空でも「.」や「..」の項目でもないことが条件である。
pub fn valid_file_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains('/') && !name.contains('\0')
}

/// Rename the file or folder at `path` to `new_name` through Finder, then
/// read the folder back. Returns the new path once it exists and the old
/// name is gone.
///
/// Finder で `path` のファイルまたはフォルダーを `new_name` に改名し、その
/// フォルダーを読み直す。新しいパスが存在し、古い名前がなくなったら新しいパスを返す。
///
/// 【補足】処理の流れ:
/// 1. 新しい名前が単独のファイル名か検証する（"a/b" のようなパスは invalid_file_name）。
/// 2. 現在と同じ名前ならイベントを送らず成功扱い。
/// 3. 大文字小文字だけの違いでなく、同名の項目が既にあれば name_taken で拒否（上書き事故を防ぐ）。
/// 4. オートメーション許可を確認し、Finder にスクリプトを送る（最大 30 秒）。
/// 5. 最大 2 秒間、親フォルダを読み直して「新しい名前がある・古い名前がない」ことを確認する。
///    確認できなければ rename_unconfirmed を返す（Finder が受け付けただけでは成功とみなさない）。
pub fn finder_rename(path: &Path, new_name: &str) -> Result<std::path::PathBuf, ScriptRefusal> {
    if !valid_file_name(new_name) {
        return Err(ScriptRefusal {
            code: "invalid_file_name",
            reason: format!("\"{new_name}\" is not a single file name"),
        });
    }
    let parent = path.parent().ok_or_else(|| ScriptRefusal {
        code: "automation_failed",
        reason: "the item has no parent folder".into(),
    })?;
    let target = parent.join(new_name);
    let same_item = path.file_name().and_then(|n| n.to_str()) == Some(new_name);
    if same_item {
        return Ok(target);
    }
    // A name that differs only in case is the same entry on a case-
    // insensitive volume; anything else must not exist yet.
    // 大文字・小文字を区別しないボリュームでは、その違いしかない名前は
    // 同じ項目を指す。それ以外の名前の項目はまだ存在してはならない。
    let case_only = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|old| old.eq_ignore_ascii_case(new_name));
    if !case_only && target.exists() {
        return Err(ScriptRefusal {
            code: "name_taken",
            reason: format!(
                "\"{new_name}\" already exists in {}; nothing was renamed",
                parent.display()
            ),
        });
    }
    ensure_permitted(FINDER_BUNDLE_ID, "Finder")?;
    let path_text = path.to_string_lossy();
    run_script(
        FINDER_RENAME_SCRIPT,
        &[&path_text, new_name],
        Duration::from_secs(30),
    )?;
    // Read the folder back: the new name is listed and the old one is gone.
    // フォルダーを読み直し、新しい名前が一覧にあり、古い名前が消えたことを確かめる。
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if folder_lists(parent, new_name) && (case_only || !path.exists()) {
            return Ok(target);
        }
        if Instant::now() >= deadline {
            return Err(ScriptRefusal {
                code: "rename_unconfirmed",
                reason: format!(
                    "Finder accepted the rename, but {} does not list \"{new_name}\"",
                    parent.display()
                ),
            });
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

// 【補足】フォルダの実際の一覧に `name` と完全一致（大文字小文字も区別）する項目があるか。
// `Path::exists` は大文字小文字を区別しないボリュームで旧名でも true になり得るため、一覧で確認する。
fn folder_lists(folder: &Path, name: &str) -> bool {
    std::fs::read_dir(folder).is_ok_and(|entries| {
        entries
            .flatten()
            .any(|entry| entry.file_name().to_str() == Some(name))
    })
}

/// Save the open document whose file is `path` in the app `bundle_id`
/// through the Cocoa Standard Suite `save` command, then read its modified
/// flag back. Raw codes keep the script independent of the app's
/// terminology: `docu` document, `ppth` its path (TextEdit) or `file` its
/// file (the Standard Suite), `imod` modified, `core/save` save. Returns `false`
/// when the app reports no unsaved changes.
///
/// アプリ `bundle_id` で開いているファイル `path` の文書を Cocoa Standard Suite
/// の `save` コマンドで保存し、変更済みフラグを読み戻す。コードを直接使うこと
/// で各アプリの用語に依存しない。`docu` は文書、`ppth` は TextEdit でのパス、
/// `file` は Standard Suite のファイル、`imod` は変更済み、`core/save` は
/// 保存を表す。アプリが未保存の変更はないと報告すれば `false` を返す。
const SAVE_DOCUMENT_SCRIPT: &str = r#"on run argv
	set thePath to item 1 of argv
	tell application id (item 2 of argv)
		repeat with theDocument in (every «class docu»)
			set theDocumentPath to missing value
			try
				set theDocumentPath to «property ppth» of theDocument
			end try
			if theDocumentPath is missing value then
				try
					set theDocumentPath to POSIX path of ((«property file» of theDocument) as alias)
				end try
			end if
			if theDocumentPath is thePath then
				«event coresave» theDocument
				return («property imod» of theDocument) as text
			end if
		end repeat
	end tell
	return "no-document"
end run
"#;

/// Read the modified flag of the open document whose file is `path`, the
/// same document lookup as [`SAVE_DOCUMENT_SCRIPT`] without saving.
///
/// `path` のファイルを開いている文書の変更済みフラグを読む。
/// [`SAVE_DOCUMENT_SCRIPT`] と同じ方法で文書を探すが、保存はしない。
const DOCUMENT_MODIFIED_SCRIPT: &str = r#"on run argv
	set thePath to item 1 of argv
	tell application id (item 2 of argv)
		repeat with theDocument in (every «class docu»)
			set theDocumentPath to missing value
			try
				set theDocumentPath to «property ppth» of theDocument
			end try
			if theDocumentPath is missing value then
				try
					set theDocumentPath to POSIX path of ((«property file» of theDocument) as alias)
				end try
			end if
			if theDocumentPath is thePath then
				return («property imod» of theDocument) as text
			end if
		end repeat
	end tell
	return "no-document"
end run
"#;

// Excel exposes neither the Standard Suite file nor modified properties.
// Resolve its workbook by name, then guard the full path before the one save.
// Excel は Standard Suite の file プロパティも modified プロパティも
// 公開しない。名前からブックを探し、フルパスを確認したうえで1回だけ保存する。
const EXCEL_DOCUMENT_SCRIPT: &str = r#"on run argv
	set thePath to item 1 of argv
	set theBundle to item 2 of argv
	set theName to item 3 of argv
	set theAction to item 4 of argv
	tell application id theBundle
		considering case
			if («property 1773» of («class X141» theName)) is not thePath then return "no-document"
		end considering
		if theAction is "save" then
			«event coresave» («class X141» theName)
		end if
		return (not («property 1842» of («class X141» theName))) as text
	end tell
end run
"#;

// 【補足】アプリに応じて文書スクリプトを選んで実行する。Excel だけは専用スクリプト
// （ファイル名でブックを探し、フルパスを照合してから保存/読み取り）を使い、
// それ以外は Standard Suite 準拠の汎用スクリプト（save=true なら保存、false なら変更フラグの読み取り）を使う。
// 戻り値は "true"/"false"（未保存の変更があるか）または "no-document"。
fn run_document_script(
    bundle_id: &str,
    path: &Path,
    save: bool,
    timeout: Duration,
) -> Result<String, ScriptRefusal> {
    let path_text = path.to_string_lossy();
    if bundle_id == "com.microsoft.Excel" {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        run_script(
            EXCEL_DOCUMENT_SCRIPT,
            &[
                &path_text,
                bundle_id,
                &name,
                if save { "save" } else { "read" },
            ],
            timeout,
        )
    } else {
        run_script(
            if save {
                SAVE_DOCUMENT_SCRIPT
            } else {
                DOCUMENT_MODIFIED_SCRIPT
            },
            &[&path_text, bundle_id],
            timeout,
        )
    }
}

/// Whether the app reports unsaved changes in the document at `path`.
/// Only reads when Automation is already granted, so a readback never shows
/// the consent prompt; `None` when it cannot tell.
///
/// `path` の文書に未保存の変更があるとアプリが報告するか。
/// オートメーションがすでに許可されている場合だけ読み取るので、
/// 読み戻しで同意画面が出ることはない。判定できなければ `None`。
pub fn document_modified(bundle_id: &str, path: &Path) -> Option<bool> {
    if automation_permission(bundle_id) != AutomationPermission::Granted {
        return None;
    }
    match run_document_script(bundle_id, path, false, Duration::from_secs(5))
        .ok()?
        .as_str()
    {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// Outcome of a background save.
///
/// バックグラウンドでの保存の結果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedDocument {
    /// The file's modification time moved during the save.
    ///
    /// 保存中にファイルの最終更新時刻が変わった。
    pub file_written: bool,
}

/// 【補足】アプリ `bundle_id` で開いている `path` の文書を、アプリをアクティブにせず保存する。
/// menu_equivalent.rs が「保存」ショートカット相当の操作で呼ぶ。手順:
/// 1. オートメーション許可を確認する。
/// 2. 保存前のファイル更新時刻を記録し、保存スクリプトを実行する。
/// 3. 応答が "false"（未保存の変更なし）なら成功。"true" は保存後も変更が残っている（save_unconfirmed）、
///    "no-document" はその文書が開かれていない、それ以外は想定外の応答としてエラーにする。
/// 4. 最大 1.5 秒、ファイルの更新時刻が変わるのを待ち、実際に書き込まれたかを `file_written` に入れる
///    （変更がない文書の保存ではファイルが書き換わらないこともあるため、エラーにはしない）。
pub fn save_document(
    bundle_id: &str,
    app_name: &str,
    path: &Path,
) -> Result<SavedDocument, ScriptRefusal> {
    ensure_permitted(bundle_id, app_name)?;
    let before = modified_time(path);
    let result = run_document_script(bundle_id, path, true, Duration::from_secs(30))?;
    match result.as_str() {
        "false" => {}
        "true" => {
            return Err(ScriptRefusal {
                code: "save_unconfirmed",
                reason: format!(
                    "{app_name} accepted the save, but still reports unsaved changes in {}",
                    path.display()
                ),
            })
        }
        "no-document" => {
            return Err(ScriptRefusal {
                code: "automation_failed",
                reason: format!("{app_name} lists no open document for {}", path.display()),
            })
        }
        other => {
            return Err(ScriptRefusal {
                code: "save_unconfirmed",
                reason: format!("{app_name} answered \"{other}\" to the save"),
            })
        }
    }
    let file_written = wait_for_new_mtime(path, before, Duration::from_millis(1500));
    Ok(SavedDocument { file_written })
}

// 【補足】ファイルの最終更新時刻。取得できなければ None。
pub fn modified_time(path: &Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// Wait up to `timeout` for `path`'s modification time to move past
/// `before`.
///
/// `path` の更新時刻が `before` より後になるのを、最長 `timeout` まで待つ。
pub fn wait_for_new_mtime(
    path: &Path,
    before: Option<std::time::SystemTime>,
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        let now = modified_time(path);
        if now.is_some() && now != before {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The file path of a `file://` URL string, as `AXDocument` and `AXURL`
/// report them.
///
/// `AXDocument` と `AXURL` が報告する `file://` 形式の URL 文字列に対応するファイルパス。
///
/// 【補足】CoreFoundation の CFURL を使ってパーセントエンコーディング（%20 など）を正しく解く。
/// 例: "file:///a%20b.txt" → "/a b.txt"。`wrap_under_create_rule` は「Create 系 API で得た
/// 参照の所有権を Rust 側が引き取り、ドロップ時に解放する」ことを表す。
pub fn file_url_to_path(url: &str) -> Option<std::path::PathBuf> {
    use core_foundation::{base::TCFType, string::CFString, url::CFURL};
    if !url.starts_with("file://") {
        return None;
    }
    let text = CFString::new(url);
    let raw = unsafe {
        core_foundation::url::CFURLCreateWithString(
            std::ptr::null(),
            text.as_concrete_TypeRef(),
            std::ptr::null(),
        )
    };
    if raw.is_null() {
        return None;
    }
    let url = unsafe { CFURL::wrap_under_create_rule(raw) };
    url.to_path()
}

// 【補足】単体テスト。osascript を実際に起動せずに済む部分（コード変換、エラー分類、
// 名前検証、URL 変換、事前チェックでの拒否、スクリプトが引数経由で値を受け取ること）を検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】OSStatus の数値が正しい許可状態に変換されること。
    #[test]
    fn permission_codes_map_to_states() {
        assert_eq!(permission_from_status(0), AutomationPermission::Granted);
        assert_eq!(permission_from_status(-1743), AutomationPermission::Denied);
        assert_eq!(
            permission_from_status(-1744),
            AutomationPermission::NeedsConsent
        );
        assert_eq!(
            permission_from_status(-600),
            AutomationPermission::NotRunning
        );
        assert_eq!(
            permission_from_status(-50),
            AutomationPermission::Unknown(-50)
        );
    }

    // 【補足】-1743 は automation_denied に、それ以外は automation_failed になり、
    // reason から "execution error: " より前の位置情報が取り除かれること。
    #[test]
    fn script_errors_name_a_denied_permission() {
        let denied = script_error_refusal(
            "0:120: execution error: Not authorized to send Apple events to Finder. (-1743)",
        );
        assert_eq!(denied.code, "automation_denied");
        let other = script_error_refusal(
            "0:98: execution error: Finder got an error: The name \"b.txt\" is already taken. (-48)",
        );
        assert_eq!(other.code, "automation_failed");
        assert!(other.reason.starts_with("Finder got an error"));
    }

    // 【補足】空文字・"."・".."・スラッシュ・NUL を含む名前を拒否し、空白や非 ASCII は許すこと。
    #[test]
    fn file_names_are_single_path_components() {
        assert!(valid_file_name("renamed.txt"));
        assert!(valid_file_name("with space é.md"));
        for bad in ["", ".", "..", "a/b", "x\0y"] {
            assert!(!valid_file_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn file_urls_decode_to_paths() {
        assert_eq!(
            file_url_to_path("file:///Users/lume/xfb/te/a%20main.txt"),
            // 【補足】%20 が空白に復号されることを確認する。
            Some("/Users/lume/xfb/te/a main.txt".into())
        );
        assert_eq!(file_url_to_path("https://example.com/a"), None);
        // 【補足】file:// 以外の URL はパスに変換しない。
    }

    // 【補足】一時ディレクトリに a.txt と b.txt を作り、Apple Event を送る前の事前チェックだけで
    // 拒否・成功が決まるケースを確認する（Finder や許可ダイアログなしでテストできる）。
    #[test]
    fn a_rename_onto_an_existing_name_is_refused_before_any_event() {
        let dir = std::env::temp_dir().join(format!("cua-ae-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), "a").unwrap();
        std::fs::write(dir.join("b.txt"), "b").unwrap();
        let refused = finder_rename(&dir.join("a.txt"), "b.txt").unwrap_err();
        assert_eq!(refused.code, "name_taken");
        assert_eq!(
            finder_rename(&dir.join("a.txt"), "x/y").unwrap_err().code,
            "invalid_file_name"
        );
        // Renaming to the current name is already done; nothing is sent.
        // 現在と同じ名前への改名はすでに完了した状態なので、何も送らない。
        assert_eq!(
            finder_rename(&dir.join("a.txt"), "a.txt").unwrap(),
            dir.join("a.txt")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // 【補足】AppleScript インジェクション対策の回帰テスト。値が argv 経由で渡され、
    // スクリプト本文に format! 用の `{` プレースホルダーが紛れ込んでいないことを確認する。
    #[test]
    fn scripts_pass_values_as_arguments_only() {
        // Values reach the scripts through argv, never through the source.
        // 値はソースに埋め込まず、argv を通じてスクリプトに渡す。
        assert!(FINDER_RENAME_SCRIPT.contains("item 1 of argv"));
        assert!(SAVE_DOCUMENT_SCRIPT.contains("item 2 of argv"));
        assert!(EXCEL_DOCUMENT_SCRIPT.contains("item 3 of argv"));
        assert!(!FINDER_RENAME_SCRIPT.contains('{'));
    }
}
