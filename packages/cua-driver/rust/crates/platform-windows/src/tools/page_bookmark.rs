//! Bookmark-URL-field JavaScript-execution bypass for Chromium-family
//! browsers on Windows.
//!
//! Empirical mechanism (Edge 148.0.3967.70, no debug flag): the
//! Add-favorite / Edit-favorite dialog's URL `Edit` accepts an arbitrary
//! `javascript:` URL via UIA `ValuePattern::SetValue` without scrubbing,
//! and `InvokePattern::Invoke` on the resulting Favorites-bar `ListItem`
//! executes the JS in the active tab's DOM context. The bypass survives
//! Chromium's omnibox `javascript:` paste-scrub because Chromium can't
//! close the bookmark path without breaking bookmarklets, which are a
//! documented Web-platform feature.
//!
//! This module exposes [`try_bookmark_exec`] as a prefix on the existing
//! CDP-based JS-execution path in `tools::page::WindowsPageBackend`.
//! Bookmark exec needs zero config and no `--remote-debugging-port` flag;
//! when it fails for any reason, the caller falls through to the CDP
//! path, preserving the existing behaviour.
//!
//! Threading
//! ---------
//! A process-wide [`Mutex`] (`BOOKMARK_EVAL_MUTEX`) serialises every
//! invocation of [`try_bookmark_exec`]. Concurrent calls would race on the
//! single `cua-driver-eval` bookmark URL (one caller's write would be
//! invoked by another), so we deliberately give up parallelism within the
//! eval primitive itself.
//!
//! Stability caveat
//! ----------------
//! UIA workflows that drive bookmark dialogs and the favorites bar are
//! brittle: AutomationIds can drift between Chromium versions; the
//! Favorites bar can be hidden; right-click context menus open at the
//! cursor and so depend on z-order. Every failure here is logged and
//! returns `Err`, which the caller treats as "try CDP next". No path in
//! this module is allowed to panic.
//!
//! No-foreground contract
//! ----------------------
//! Earlier revisions of this module would synthesize `Ctrl+Shift+B` to
//! summon the favorites bar when it was hidden. That keystroke is routed
//! via [`crate::input::keyboard::send_key_synthesized`], which does a
//! transient `SetForegroundWindow(target) → SendInput →
//! SetForegroundWindow(prev_fg)` swap; the swap is visible to the user
//! and the restore can fail silently under UIPI / UIAccess constraints.
//! That violates the cua-driver no-foreground contract. The current code
//! therefore *requires* the user to have shown the favorites bar once
//! (the setting persists across sessions); if it's hidden we bail out and
//! let `execute_javascript` fall through to the CDP path.
//!
//! One residual foreground-activation source remains and is documented as
//! a known limitation: invoking the bookmark via UIA
//! `InvokePattern::Invoke` causes Chromium to briefly raise the browser
//! window because clicking a bookmark is a user-initiated navigation in
//! Chromium's input model. This activation is Chromium-side and not
//! something we can suppress from the UIA caller; see `WINDOWS.md` for
//! the user-facing note.
//!
//! 日本語
//! Windows 上の Chromium 系ブラウザー向け、ブックマークの URL 欄を使った JavaScript 実行の迂回策。
//!
//! 実測で確認した仕組み（Edge 148.0.3967.70、デバッグフラグなし）: お気に入りの追加 / 編集ダイアログの
//! URL `Edit` 欄は、UIA の `ValuePattern::SetValue` で任意の `javascript:` URL を無加工で受け付ける。
//! そして、その結果お気に入りバーにできた `ListItem` に `InvokePattern::Invoke` を行うと、アクティブなタブの
//! DOM コンテキストで JS が実行される。Chromium はアドレスバー（omnibox）に貼り付けた `javascript:` を除去するが、
//! この迂回策はその影響を受けない。ブックマークレットは Web プラットフォームの正式な機能なので、Chromium は
//! それを壊さずにブックマーク経路を塞ぐことができないためである。
//!
//! このモジュールは [`try_bookmark_exec`] を公開し、`tools::page::WindowsPageBackend` にある既存の
//! CDP ベースの JS 実行経路の前段として使わせる。ブックマーク方式は設定不要で `--remote-debugging-port`
//! フラグも要らない。何らかの理由で失敗した場合、呼び出し側は CDP 経路へ進み、従来の動作を保つ。
//!
//! スレッド処理
//! ------------
//! プロセス全体で共有する [`Mutex`]（`BOOKMARK_EVAL_MUTEX`）で [`try_bookmark_exec`] の呼び出しをすべて
//! 直列化する。同時に呼ぶと、ただ 1 つの `cua-driver-eval` ブックマーク URL を取り合う（ある呼び出し元が
//! 書き込んだスクリプトを別の呼び出し元が実行してしまう）ため、この実行部品の内部では並列性をあえて諦めている。
//!
//! 安定性に関する注意
//! ------------------
//! ブックマークのダイアログやお気に入りバーを UIA で操作する手順は壊れやすい。AutomationId は Chromium の
//! バージョン間で変わり得るし、お気に入りバーは非表示にできるし、右クリックのコンテキストメニューはカーソル位置に
//! 開くため Z 順に依存する。ここでの失敗はすべてログに記録して `Err` を返し、呼び出し側はそれを
//! 「次は CDP を試す」と解釈する。このモジュールのどの経路も panic してはならない。
//!
//! 前面化しないという約束（No-foreground contract）
//! ------------------------------------------------
//! 以前の版では、お気に入りバーが非表示のとき `Ctrl+Shift+B` を合成してバーを呼び出していた。そのキー入力は
//! [`crate::input::keyboard::send_key_synthesized`] を経由し、一時的に `SetForegroundWindow(target) → SendInput →
//! SetForegroundWindow(prev_fg)` と前面ウィンドウを入れ替える。この入れ替えはユーザーに見えてしまい、
//! UIPI / UIAccess の制約下では元に戻す処理が黙って失敗することもある。これは cua-driver の
//! 「前面化しない」約束に反する。そのため現在のコードでは、ユーザーが一度お気に入りバーを表示しておくこと
//! （設定はセッションをまたいで保持される）を *必須* とし、非表示なら処理を中断して `execute_javascript` を
//! CDP 経路へ進ませる。
//!
//! 前面化の原因が 1 つだけ残っており、既知の制限として文書化している: UIA の `InvokePattern::Invoke` で
//! ブックマークを実行すると、Chromium の入力モデルではブックマークのクリックはユーザー起点のナビゲーション扱い
//! なので、ブラウザーのウィンドウが一瞬前面に出る。このアクティブ化は Chromium 側の処理で、UIA の呼び出し側からは
//! 抑止できない。ユーザー向けの説明は `WINDOWS.md` を参照。
//!
//! 【注意: 実装との差異】上の「前面化しないという約束」節は「非表示なら中断する」と書いているが、
//! 現在の try_bookmark_exec_blocking() の手順 2 は、PostMessage（前面化を伴わない）で Ctrl+Shift+B を送って
//! バーを自動表示する処理を復活させている（同関数内の Historical note を参照）。それでも表示されなければ中断する。

// 【補足】このファイルの役割: tools/page.rs の WindowsPageBackend::execute_javascript() から最初に呼ばれる、
// 「CDP なしでブラウザーのページ上の JavaScript を実行する」ための仕組み。全体の流れ（try_bookmark_exec_blocking）:
//   1. (pid, window_id) からブラウザーのトップレベルウィンドウの UIA 要素を得る。
//   2. お気に入りバーを探す（無ければ Ctrl+Shift+B を PostMessage で送って再検索）。
//   3. `cua-driver-eval` という名前のブックマークを探す（無ければエラー。自動作成は未実装）。
//   4. 右クリック → 「編集」ダイアログで、そのブックマークの URL を wrap_javascript() で作った `javascript:` URL に書き換える。
//   5. アクティブタブの元のタイトルを控える。
//   6. ブックマークを Invoke（＝クリック）してページ上で JS を実行し、ブラウザーが奪った前面を元に戻す。
//   7. JS が結果を `document.title` に `CUA:<結果>` の形で書くので、タブ名をポーリングして結果を読み取る。
// 「ページの外から結果を受け取る手段」としてタブのタイトル（UIA で読める）を通信路に使っている点が肝。
// 失敗時は Err を返し、page.rs が CDP 経路にフォールバックする。

use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use windows::core::{Interface, BSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
    IUIAutomationValuePattern, TreeScope_Children, TreeScope_Descendants, TreeScope_Subtree,
    UIA_ButtonControlTypeId, UIA_ControlTypePropertyId, UIA_EditControlTypeId, UIA_InvokePatternId,
    UIA_ListItemControlTypeId, UIA_MenuItemControlTypeId, UIA_NamePropertyId,
    UIA_TabItemControlTypeId, UIA_ToolBarControlTypeId, UIA_ValuePatternId,
    UIA_WindowControlTypeId,
};
use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

// `RPC_E_CHANGED_MODE` mirrors the constant used in `uia::windows_enum`.
// Returned by `CoInitializeEx` when something else on the same thread already
// initialised COM in a different apartment.
// `RPC_E_CHANGED_MODE` は `uia::windows_enum` で使っている定数と同じもの。
// 同じスレッドで既に別のアパートメント（COM のスレッドモデル）として COM が初期化されていると、
// `CoInitializeEx` がこれを返す。【補足】この場合も COM 自体は使えるので、エラー扱いにしない（init_uia() 参照）。
const RPC_E_CHANGED_MODE: i32 = -2147417850; // 0x80010106

/// Process-wide serialisation around the bookmark-exec primitive. See
/// module docs ("Threading").
///
/// 日本語
/// ブックマーク実行の部品をプロセス全体で直列化するためのロック。モジュールドキュメントの「スレッド処理」を参照。
/// 【補足】`Mutex<()>` は保護対象のデータを持たず、「同時に 1 つだけ実行」を保証するためだけのロック
/// （Java の `synchronized (LOCK) { ... }` に近い）。
static BOOKMARK_EVAL_MUTEX: Mutex<()> = Mutex::new(());

/// Name we give our hidden bookmarklet. Visible to the user in the
/// Favorites bar; keep it greppable and ASCII-only.
///
/// 日本語
/// 隠しブックマークレットに付ける名前。お気に入りバー上でユーザーにも見える。grep で探しやすく、ASCII のみにしておく。
const BOOKMARK_NAME: &str = "cua-driver-eval";

/// Per-call timeouts. （呼び出しごとのタイムアウト値）
mod budget {
    use std::time::Duration;
    /// How long we wait for a freshly opened dialog to appear in the tree. （開いたダイアログが UIA ツリーに現れるまで待つ時間）
    pub const DIALOG_APPEAR: Duration = Duration::from_millis(2500);
    /// How long we wait for the page's title to start with our marker. （ページのタイトルがマーカーで始まるまで待つ時間）
    pub const TITLE_RESULT: Duration = Duration::from_secs(5);
    /// UIA settle gap between Set + Invoke pairs. （値の設定と Invoke の間に UIA を落ち着かせるための待ち時間）
    pub const UIA_SETTLE: Duration = Duration::from_millis(80);
}

/// Try the bookmark-URL bypass to run `javascript` in the page hosted by
/// the Edge / Chromium top-level window identified by `(pid, window_id)`.
///
/// On success returns the JS expression's result, serialised by the
/// wrapper installed via [`wrap_javascript`] — JSON-stringified for
/// JSON-stringifiable values; the value's `toString()` otherwise.
///
/// On any failure (UIA call returns an error, favorites bar not present
/// and not summonable, bookmark creation pre-conditions not met, title
/// poll exceeds [`budget::TITLE_RESULT`]) returns `Err` so the caller
/// can fall back to CDP.
///
/// 日本語
/// `(pid, window_id)` で特定される Edge / Chromium のトップレベルウィンドウ上のページで、ブックマーク URL の
/// 迂回策を使って `javascript` の実行を試みる。
///
/// 成功時は JS 式の結果を返す。結果は [`wrap_javascript`] で組み込んだラッパーが文字列化したもので、
/// JSON 化できる値なら JSON 文字列、そうでなければ値の `toString()`。
///
/// 何らかの失敗（UIA 呼び出しがエラーを返す、お気に入りバーが無く呼び出せない、ブックマーク作成の前提条件を
/// 満たさない、タイトルのポーリングが [`budget::TITLE_RESULT`] を超える）では `Err` を返し、呼び出し側が
/// CDP にフォールバックできるようにする。
///
/// 【補足】UIA 操作はブロッキングなので spawn_blocking で別スレッドに移し、その中で BOOKMARK_EVAL_MUTEX を取る。
/// `_g` はロックガード（スコープを抜けると自動でロック解放）。lock() が失敗するのは、以前の保持者が panic して
/// ロックが「毒化（poisoned）」された場合だけ。
pub async fn try_bookmark_exec(pid: i32, window_id: u32, javascript: &str) -> Result<String> {
    if javascript.is_empty() {
        bail!("javascript expression is empty");
    }
    let js = javascript.to_owned();
    tokio::task::spawn_blocking(move || -> Result<String> {
        let _g = BOOKMARK_EVAL_MUTEX
            .lock()
            .map_err(|_| anyhow!("bookmark-exec mutex poisoned"))?;
        unsafe { try_bookmark_exec_blocking(pid, window_id, &js) }
    })
    .await
    .map_err(|e| anyhow!("bookmark-exec join error: {e}"))?
}

/// Build the `javascript:` URL we install into the bookmark.
///
/// The wrapper:
/// - runs the user expression inside a try/catch so we surface exceptions
///   without leaving the page in a broken state,
/// - stringifies the result with `JSON.stringify` when possible, falling
///   back to `String(value)`,
/// - sets `document.title` to `CUA:<result>` (or `CUA_ERR:<message>`) so
///   we can detect completion via UIA's `NamePropertyId` on the active
///   `TabItem` — UIA tracks title changes cheaply and without focus or
///   CDP,
/// - schedules a 500 ms restore of the original title so the user
///   doesn't see "CUA:42" persist in the tab strip.
///
/// `original_title` is the title we sample immediately before invoking
/// the bookmark; the JS captures it via the IIFE argument so the restore
/// is robust against re-renders that change the title mid-flight.
///
/// 日本語
/// ブックマークに書き込む `javascript:` URL を組み立てる。
///
/// ラッパーの働き:
/// - ユーザーの式を try/catch の中で実行し、例外をページを壊さずに報告できるようにする。
/// - 結果は可能なら `JSON.stringify` で文字列化し、だめなら `String(value)` を使う。
/// - `document.title` を `CUA:<結果>`（または `CUA_ERR:<メッセージ>`）に設定し、アクティブな `TabItem` の
///   UIA `NamePropertyId` から完了を検出できるようにする。UIA はタイトル変更を安価に追跡でき、
///   フォーカスも CDP も要らない。
/// - 500 ms 後に元のタイトルへ戻す処理を予約し、タブに「CUA:42」が残り続けないようにする。
///
/// `original_title` は、ブックマークを実行する直前に取得したタイトル。JS は IIFE（即時実行関数）の引数で
/// それを受け取るので、実行中に再描画でタイトルが変わっても確実に元に戻せる。
///
/// 【注意: 実装との差異】この関数に `original_title` という引数は無い。実際には生成した JS が実行時点の
/// `document.title` を IIFE の引数 `_orig` として受け取り、それを復元に使っている。
/// 【補足】生成例: 入力 `document.title` →
///   `javascript:(function(_orig){try {var __r = eval('document.title'); ... document.title = 'CUA:' + __r; ...}})(document.title);`
pub fn wrap_javascript(user_js: &str) -> String {
    // Lex-normalise the user JS:
    //   - Replace \r / \n with spaces so the bookmark URL stays one line
    //     (Edge's URL field strips line breaks silently otherwise; the
    //     replacement keeps statements parseable since JS lexer treats
    //     newlines as whitespace outside ASI-relevant cases).
    //   - Embed as a JS string literal that `eval` consumes — match CDP
    //     `Runtime.evaluate` semantics: the user passes an expression
    //     (e.g. `document.title`), gets its value, no `return` keyword
    //     needed. (Previously the wrapper used `(function(){ ... })()`
    //     which silently returned undefined for any caller that didn't
    //     write `return X` themselves — wrong for CDP-style callers.)
    //
    // 日本語
    // ユーザーの JS を字句的に正規化する:
    //   - \r / \n を空白に置き換え、ブックマーク URL を 1 行に保つ（そうしないと Edge の URL 欄が
    //     改行を黙って削除する。JS の字句解析器は ASI（自動セミコロン挿入）が関わる場合を除き改行を空白として
    //     扱うので、置き換えても文は解析可能なまま）。
    //   - `eval` に渡す JS 文字列リテラルとして埋め込む。CDP の `Runtime.evaluate` と同じ意味論にするため。
    //     利用者は式（例 `document.title`）を渡せばその値が返り、`return` キーワードは要らない。
    //     （以前のラッパーは `(function(){ ... })()` を使っており、自分で `return X` と書かない呼び出し元には
    //     黙って undefined を返していた。CDP 方式の呼び出し元にとっては誤り。）
    let safe_user_js = user_js.replace('\r', " ").replace('\n', " ");
    // Escape for inclusion inside a single-quoted JS string literal.
    // 単一引用符の JS 文字列リテラル内に入れるためにエスケープする（バックスラッシュを先に二重化してから ' をエスケープ）。
    let escaped = safe_user_js.replace('\\', "\\\\").replace('\'', "\\'");
    format!(
        "javascript:(function(_orig){{\
try {{\
var __r = eval('{escaped}');\
try {{ __r = JSON.stringify(__r); }} catch(e) {{ __r = String(__r); }}\
document.title = 'CUA:' + (__r === undefined ? '' : __r);\
setTimeout(function(){{ document.title = _orig; }}, 500);\
}} catch(e) {{\
document.title = 'CUA_ERR:' + (e && e.message ? e.message : String(e));\
setTimeout(function(){{ document.title = _orig; }}, 500);\
}}\
}})(document.title);"
    )
}

// ── blocking implementation ───────────────────────────────────────────────
// ── ブロッキング処理の実装（spawn_blocking の中で動く本体） ──

// 【補足】ブックマーク実行の本体。手順はファイル冒頭の【補足】の 1〜7 と同じで、コード中の番号コメントに対応する。

unsafe fn try_bookmark_exec_blocking(pid: i32, window_id: u32, javascript: &str) -> Result<String> {
    let automation = init_uia()?;
    let hwnd_raw = window_id as u64;

    // 1) Resolve the Edge/Chromium top-level window matching pid+window_id.
    // 1) pid と window_id に一致する Edge/Chromium のトップレベルウィンドウを特定する。
    let edge_window = root_for_window(&automation, hwnd_raw, pid)
        .context("could not resolve Edge top-level window for (pid, window_id)")?;

    // 2) Ensure the favorites bar is visible. If not, send Ctrl+Shift+B
    //    via PostMessage (no foreground swap — Chromium's
    //    Browser::HandleKeyboardEvent dispatches accelerators from
    //    WM_KEYDOWN LPARAM modifier bits without consulting GetKeyState).
    //
    // Historical note: PR #1668 removed the auto-toggle here because it
    // used `send_key_synthesized` (SendInput + SetForegroundWindow swap)
    // which violated the no-foreground contract. With `post_key`
    // (PostMessage) routing — verified safe on every Chromium browser +
    // Electron app — the auto-toggle is restored. If the bar STILL isn't
    // visible after a brief settle, we bail with the same actionable
    // error (covers locked-down browser policies / classic Edge profiles).
    //
    // 日本語
    // 2) お気に入りバーが表示されていることを確かめる。表示されていなければ Ctrl+Shift+B を
    //    PostMessage で送る（前面の入れ替えは不要。Chromium の Browser::HandleKeyboardEvent は
    //    GetKeyState を見ずに WM_KEYDOWN の LPARAM の修飾キービットからショートカットを処理するため）。
    //
    // 経緯: PR #1668 では、`send_key_synthesized`（SendInput + SetForegroundWindow の入れ替え）を使っていて
    // 前面化しない約束に反したため、ここの自動切り替えを削除した。`post_key`（PostMessage）経由にしたことで
    // （すべての Chromium ブラウザーと Electron アプリで安全と確認済み）、自動切り替えを復活させた。少し待っても
    // バーが表示されなければ、同じく対処方法を示すエラーで中断する（ブラウザーのポリシーで制限されている場合や
    // 旧 Edge のプロファイルの場合をカバー）。
    let fav_bar = if let Some(bar) = find_favorites_bar(&automation, &edge_window) {
        bar
    } else {
        // No SendInput, no SetForegroundWindow, no UIPI risk.
        // SendInput も SetForegroundWindow も使わないので、UIPI（権限の異なるプロセス間の入力制限）の問題もない。
        // 【補足】送った後 150ms 待ってから再検索する。
        let _ = crate::input::post_key(hwnd_raw, "b", &["ctrl", "shift"]);
        std::thread::sleep(std::time::Duration::from_millis(150));
        find_favorites_bar(&automation, &edge_window).ok_or_else(|| {
            anyhow!(
                "Favorites bar not visible after Ctrl+Shift+B PostMessage \
                 — cua-driver-rs's bookmark-URL JS exec needs the bar so \
                 we can invoke the `cua-driver-eval` bookmark. The toggle \
                 keystroke didn't take (browser policy override, locked-down \
                 profile, or non-Chromium target). Show the bar manually via \
                 Ctrl+Shift+B in the browser — the setting persists across \
                 sessions. `execute_javascript` will fall through to the \
                 CDP fallback if it's configured."
            )
        })?
    };

    // 3) Find or create the cua-driver-eval bookmark.
    // 3) cua-driver-eval ブックマークを探す、または作る（【補足】作成は未実装で、無ければ下でエラーにする）。
    let bookmark = find_bookmark(&automation, &fav_bar, BOOKMARK_NAME);
    if bookmark.is_none() {
        // Creation path requires driving the omnibox + Add-favorite dialog,
        // which is the most fragile part of the workflow.  If we don't yet
        // have a bookmark and a fresh creation attempt fails, surface a
        // clear error so the caller falls through to CDP.
        // 作成するにはアドレスバーと「お気に入りに追加」ダイアログを操作する必要があり、手順全体で最も壊れやすい。
        // まだブックマークが無く、新規作成の試みが失敗した場合は、分かりやすいエラーを出して呼び出し側を CDP へ進ませる。
        bail!(
            "`{BOOKMARK_NAME}` bookmark is not present in the favorites bar. \
             Automatic creation requires navigating the omnibox to \
             edge://favorites which is currently not implemented in this \
             release; create the bookmark manually (any URL is fine — the \
             driver overwrites it on first use) and retry, or relaunch the \
             browser with `--remote-debugging-port=N` to use the CDP path."
        );
    }
    let bookmark = bookmark.unwrap();

    // 4) Edit the bookmark URL via the right-click → Edit dialog.
    // 4) 右クリック →「編集」ダイアログで、ブックマークの URL を書き換える。
    set_bookmark_url(&automation, &bookmark, &wrap_javascript(javascript))?;

    // 5) Capture the active tab's title before invocation. The wrapper
    //    restores this after 500 ms so the user doesn't see our marker.
    // 5) 実行前にアクティブなタブのタイトルを控える。ラッパーが 500 ms 後にこれへ戻すので、
    //    ユーザーにはマーカーが見えない。【補足】ここで控えた値は現在ログ出力にしか使っていない（poll_for_marker 参照）。
    let active_tab = find_active_tab(&automation, &edge_window);
    let original_title = active_tab
        .as_ref()
        .and_then(|t| read_name(t))
        .unwrap_or_default();
    tracing::debug!(
        target: "page.bookmark_exec",
        "captured original tab title: {:?}", original_title
    );

    // 6) Invoke the bookmark with a no-foreground guard around it.
    //
    // Chromium activates the browser window when a bookmark is clicked
    // because `WebContents::OpenURL` treats it as user-initiated
    // navigation (the activation lives in Chromium's window-aura layer,
    // not in our UIA call). Two-layer mitigation:
    //
    //   (a) Capture `GetForegroundWindow()` immediately before the Invoke.
    //   (b) After the Invoke, briefly poll for "Chromium activated the
    //       browser" and `SetForegroundWindow(prev)` the user's window
    //       back. Same pattern `launch_app`'s `FocusRestoreGuard`
    //       successfully uses; the restore is gated on the new
    //       foreground being owned by Chromium so we never yank focus
    //       from a window the user legitimately tabbed to.
    //
    // Without UIAccess (the daemon's normal integrity), the restore
    // SetForegroundWindow may be blocked by the system foreground lock;
    // we log at trace level and continue — the brief activation is
    // unavoidable without forking Chromium, but the dwell time on the
    // browser is < ~150 ms instead of "until next user action".
    //
    // 日本語
    // 6) 前面化を防ぐガードで囲んでブックマークを実行する。
    //
    // Chromium はブックマークがクリックされるとブラウザーのウィンドウをアクティブにする。`WebContents::OpenURL` が
    // それをユーザー起点のナビゲーションとして扱うため（アクティブ化は UIA 呼び出しではなく Chromium の
    // window-aura 層で起きる）。2 段階の緩和策:
    //
    //   (a) Invoke の直前に `GetForegroundWindow()` を取得しておく。
    //   (b) Invoke の後、「Chromium がブラウザーをアクティブにした」ことを短時間ポーリングで検出し、
    //       `SetForegroundWindow(prev)` でユーザーのウィンドウを前面に戻す。`launch_app` の `FocusRestoreGuard` で
    //       実績のある手法と同じ。戻す処理は新しい前面ウィンドウが Chromium のものであるときだけ行うので、
    //       ユーザーが正当に切り替えたウィンドウからフォーカスを奪うことはない。
    //
    // UIAccess なし（デーモンの通常の整合性レベル）では、復元の SetForegroundWindow がシステムの
    // フォアグラウンドロックに阻まれることがある。その場合は trace レベルでログを出して続行する。Chromium を
    // 改造しない限り一瞬のアクティブ化は避けられないが、ブラウザーが前面に居座る時間は「次にユーザーが操作するまで」
    // ではなく約 150 ms 未満になる。
    let prev_fg_for_invoke =
        unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
    invoke_element(&bookmark).context("InvokePattern.Invoke on bookmark failed")?;
    // Restore in a tight loop — at this point the bookmark URL is firing
    // and Chromium is about to activate. Poll for ~600 ms; once we see
    // Chromium grab foreground, swap back. We do this synchronously
    // (not via tokio::spawn) because we WANT to block the poll-marker
    // step below until the foreground is restored — otherwise a slow
    // restore leaves the browser frontmost while we read the title.
    // 間を空けずに復元を試みる。この時点でブックマーク URL が実行され、Chromium がアクティブ化しようとしている。
    // 約 600 ms ポーリングし、Chromium が前面を奪ったのを見たら戻す。tokio::spawn ではなく同期的に行うのは、
    // 前面が戻るまで下のマーカー読み取りを待たせたいから。そうしないと復元が遅いとき、タイトルを読む間
    // ブラウザーが最前面のままになる。
    restore_foreground_after_browser_activation(prev_fg_for_invoke, pid as u32);

    // 7) Poll the active tab's title until it starts with CUA: / CUA_ERR:
    // 7) アクティブなタブのタイトルが CUA: / CUA_ERR: で始まるまでポーリングする。
    // 【補足】CUA_ERR: ならページ内で例外が起きたのでエラーに、CUA: なら接頭辞を除いた残りを結果として返す。
    let result = poll_for_marker(&automation, &edge_window, &original_title)?;

    if let Some(err) = result.strip_prefix("CUA_ERR:") {
        bail!("bookmark-exec page exception: {}", err);
    }
    let payload = result
        .strip_prefix("CUA:")
        .ok_or_else(|| anyhow!("internal: marker poll returned non-CUA result"))?;
    Ok(payload.to_owned())
}

// ── UIA helpers ───────────────────────────────────────────────────────────
// ── UIA のヘルパー ──

// 【補足】COM を初期化して IUIAutomation（UIA の入口オブジェクト）を作る。COINIT_APARTMENTTHREADED（STA）で初期化を試み、
// 既に別モードで初期化済み（RPC_E_CHANGED_MODE）なら問題なしとして無視、それ以外の失敗もログだけ出して続行する。

unsafe fn init_uia() -> Result<IUIAutomation> {
    let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    if hr.is_err() && hr.0 != RPC_E_CHANGED_MODE {
        tracing::debug!(
            target: "page.bookmark_exec",
            "CoInitializeEx returned {hr:?}"
        );
    }
    let automation: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        .map_err(|e| anyhow!("CoCreateInstance(CUIAutomation) failed: {e}"))?;
    Ok(automation)
}

/// Resolve the IUIAutomation element for `(pid, window_id)`. We validate
/// the ProcessId matches because callers occasionally pass a stale HWND
/// for a different process.
///
/// 日本語
/// `(pid, window_id)` に対応する IUIAutomation の要素を取得する。呼び出し元が別プロセスの古い HWND を
/// 渡してくることがたまにあるため、ProcessId が一致するかを検証する。
/// 【補足】HWND は再利用されることがあるので、ウィンドウが閉じた後に別アプリの同じ番号を操作しないための安全策。
unsafe fn root_for_window(
    automation: &IUIAutomation,
    hwnd_raw: u64,
    expected_pid: i32,
) -> Result<IUIAutomationElement> {
    let hwnd = HWND(hwnd_raw as *mut _);
    if hwnd.0.is_null() {
        bail!("invalid hwnd 0");
    }
    // Sanity-check the pid lines up before we go any further.
    // 先に進む前に、pid が一致するか確認する。
    let mut actual_pid: u32 = 0;
    let _ = GetWindowThreadProcessId(hwnd, Some(&mut actual_pid));
    if actual_pid as i32 != expected_pid {
        bail!("hwnd 0x{hwnd_raw:x} belongs to pid {actual_pid}, not the expected {expected_pid}");
    }
    automation
        .ElementFromHandle(hwnd)
        .map_err(|e| anyhow!("ElementFromHandle(0x{hwnd_raw:x}) failed: {e}"))
}

/// Find the favorites bar inside the Edge window.  Chromium exposes it as
/// a `ToolBar` named "Favorites bar".  Some Edge builds expose it as a
/// `Pane`; we tolerate both by walking by Name first, then by ControlType.
///
/// 日本語
/// Edge のウィンドウ内でお気に入りバーを探す。Chromium はこれを「Favorites bar」という名前の `ToolBar` として
/// 公開する。Edge のビルドによっては `Pane` として公開するため、まず名前で、次に ControlType で探して両方に対応する。
/// 【注意: 実装との差異】ControlType による代替検索は `ToolBar` だけを対象としており、`Pane` は名前一致でしか見つからない。
/// また名前の比較は英語表記（"Favorites bar" / "Bookmarks bar"）なので、英語以外の UI 言語では見つからない可能性がある【推測】。
unsafe fn find_favorites_bar(
    automation: &IUIAutomation,
    root: &IUIAutomationElement,
) -> Option<IUIAutomationElement> {
    // Cheap path: a single Name lookup. Chromium has used "Favorites bar"
    // as the bar's Name for years across Edge/Chrome.
    // 安価な経路: 名前で 1 回検索する。Chromium は Edge/Chrome を通じて長年「Favorites bar」をバーの名前にしている。
    let name_cond = automation
        .CreatePropertyCondition(UIA_NamePropertyId, &BSTR::from("Favorites bar").into())
        .ok()?;
    if let Ok(bar) = root.FindFirst(TreeScope_Subtree, &name_cond) {
        return Some(bar);
    }
    // Fallback: any visible ToolBar inside the chrome.
    // 代替手段: ブラウザーの枠（chrome）内にある ToolBar を順に調べ、名前で判定する。
    let ctrl_cond = automation
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &(UIA_ToolBarControlTypeId.0).into(),
        )
        .ok()?;
    let arr = root.FindAll(TreeScope_Subtree, &ctrl_cond).ok()?;
    let count = arr.Length().unwrap_or(0);
    for i in 0..count {
        let elem = match arr.GetElement(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if let Some(name) = read_name(&elem) {
            if name.eq_ignore_ascii_case("favorites bar")
                || name.eq_ignore_ascii_case("bookmarks bar")
            {
                return Some(elem);
            }
        }
    }
    None
}

// 【補足】お気に入りバーの中から、指定した名前（通常は BOOKMARK_NAME）のブックマーク項目を探す。
unsafe fn find_bookmark(
    automation: &IUIAutomation,
    fav_bar: &IUIAutomationElement,
    name: &str,
) -> Option<IUIAutomationElement> {
    // Bookmarks bar entries are exposed differently by browser:
    //   - Edge: ListItem under a Pane under the outer ToolBar
    //   - Chrome: Button directly under the ToolBar (with autogenerated
    //     AutomationId like `view_NNNN`)
    // FindAll(Descendants, ListItem|Button) covers both. Filter by Name
    // afterward so we don't pick up unrelated buttons (overflow chevron,
    // "Add favorite" entry, etc.).
    //
    // 日本語
    // ブックマークバーの項目の公開のされ方はブラウザーごとに異なる:
    //   - Edge: 外側の ToolBar の下の Pane の下にある ListItem
    //   - Chrome: ToolBar の直下にある Button（`view_NNNN` のような自動生成の AutomationId 付き）
    // FindAll(Descendants, ListItem|Button) で両方を拾える。関係ないボタン（あふれメニューの山形ボタンや
    // 「お気に入りに追加」項目など）を拾わないよう、その後で名前によって絞り込む。
    let listitem_cond = automation
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &(UIA_ListItemControlTypeId.0).into(),
        )
        .ok()?;
    let button_cond = automation
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &(UIA_ButtonControlTypeId.0).into(),
        )
        .ok()?;
    let cond = automation
        .CreateOrCondition(&listitem_cond, &button_cond)
        .ok()?;
    let items = fav_bar.FindAll(TreeScope_Descendants, &cond).ok()?;
    let count = items.Length().unwrap_or(0);
    for i in 0..count {
        let elem = match items.GetElement(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if read_name(&elem).as_deref() == Some(name) {
            return Some(elem);
        }
    }
    None
}

// 【補足】要素の Name（画面上の表示名）を読む。取得失敗と空文字はどちらも None。read_automation_id も同様。
unsafe fn read_name(elem: &IUIAutomationElement) -> Option<String> {
    let s = elem.CurrentName().ok()?.to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

unsafe fn read_automation_id(elem: &IUIAutomationElement) -> Option<String> {
    let s = elem.CurrentAutomationId().ok()?.to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// Drive the right-click → Edit dialog so the `cua-driver-eval` bookmark
/// gets its URL replaced with `new_url`.
///
/// The dialog has AutomationId "control" on the URL `Edit` element (Edge
/// 148) — we pin by ControlType + position in the tree if the
/// AutomationId varies.
///
/// 日本語
/// 右クリック →「編集」ダイアログを操作し、`cua-driver-eval` ブックマークの URL を `new_url` に置き換える。
///
/// ダイアログの URL `Edit` 要素の AutomationId は「control」（Edge 148）。AutomationId が変わる場合に備えて、
/// ControlType とツリー内の位置で特定する。
/// 【補足】実際の手順: (1) ブックマーク中心を右クリック → (2) メニューの「Edit」を Invoke → (3) 編集ダイアログを待つ
/// → (4) URL 欄に SetValue → (5) 「Save」/「Done」ボタンを Invoke。各段で見つからなければ Err を返す。
unsafe fn set_bookmark_url(
    automation: &IUIAutomation,
    bookmark: &IUIAutomationElement,
    new_url: &str,
) -> Result<()> {
    // Open the right-click context menu via UIA.  Chromium's ListItem
    // doesn't reliably expose ShowContextMenuPattern; the standard
    // workaround is a synthetic right-click at the element's centre.
    // We don't have BoundingRect handy at this layer — but the
    // bookmark's center is what we want, and the existing
    // `input::post_click_screen` helper handles screen-coord routing.
    //
    // 日本語
    // UIA で右クリックのコンテキストメニューを開く。Chromium の ListItem は ShowContextMenuPattern を
    // 確実には公開しないので、要素の中心を合成的に右クリックするのが定番の回避策。この層には
    // BoundingRect が手元に無いが、欲しいのはブックマークの中心で、既存の `input::post_click_screen`
    // ヘルパーが画面座標の振り分けを処理してくれる。
    // 【補足】実際には直後に CurrentBoundingRectangle() で矩形を取得し、その中心 (cx, cy) を使っている。
    let rect = bookmark
        .CurrentBoundingRectangle()
        .map_err(|e| anyhow!("CurrentBoundingRectangle on bookmark failed: {e}"))?;
    let cx = (rect.left + rect.right) / 2;
    let cy = (rect.top + rect.bottom) / 2;
    let bookmark_hwnd = bookmark
        .CurrentNativeWindowHandle()
        .ok()
        .map(|h| h.0 as u64)
        .unwrap_or(0);
    // post_click_screen requires the HWND the click targets; bookmark
    // items inherit the favorites bar's NativeWindowHandle which is the
    // Edge top-level HWND.  If that lookup returned 0, bail — we can't
    // route a click through a null HWND.
    // post_click_screen にはクリック先の HWND が必要。ブックマーク項目はお気に入りバーの NativeWindowHandle
    // （Edge のトップレベル HWND）を受け継ぐ。その取得結果が 0 なら中断する。null の HWND にはクリックを送れないため。
    if bookmark_hwnd == 0 {
        bail!("bookmark item has no associated NativeWindowHandle");
    }
    crate::input::post_click_screen(bookmark_hwnd, cx, cy, 1, "right")
        .context("right-click on bookmark for Edit menu failed")?;

    // The context menu opens asynchronously; poll for the "Edit"
    // MenuItem to show up under the desktop root (Chromium menus are
    // popup windows, not children of the bookmark in the UIA tree).
    // Edge labels this "Edit"; Chrome labels it "Edit..." (and may show
    // additional context depending on profile state). Match either.
    //
    // 日本語
    // コンテキストメニューは非同期に開くので、デスクトップのルート配下に「Edit」の MenuItem が現れるのを
    // ポーリングで待つ（Chromium のメニューはポップアップウィンドウで、UIA ツリー上はブックマークの子ではない）。
    // Edge の表記は「Edit」、Chrome は「Edit...」（プロファイルの状態によって追加項目が出ることもある）。どちらにも一致させる。
    let edit_item = wait_for_menu_item(automation, &["Edit", "Edit..."], budget::DIALOG_APPEAR)
        .context("Edit menu item did not appear after right-click on bookmark")?;
    invoke_element(&edit_item).context("InvokePattern.Invoke on Edit menu item failed")?;

    // The Edit dialog is a top-level UIA Window. Edge 148 names it
    // "Edit favorite"; Chrome 148 names it "Edit bookmark". Both ship
    // alongside the larger "Edit bookmarks" bookmark-manager page so we
    // match the dialog by full Name (covered by `wait_for_window`'s
    // substring fallback too).
    //
    // 日本語
    // 編集ダイアログはトップレベルの UIA Window。Edge 148 では「Edit favorite」、Chrome 148 では「Edit bookmark」と
    // いう名前になる。どちらにも、より大きなブックマーク管理ページ「Edit bookmarks」が別に存在するので、
    // ダイアログは完全な名前で照合する（`wait_for_window` の部分一致による代替でもカバーされる）。
    let dialog = wait_for_window(
        automation,
        &["Edit favorite", "Edit bookmark"],
        budget::DIALOG_APPEAR,
    )
    .context("Edit-bookmark dialog did not appear")?;

    // Inside the dialog, find the URL Edit. Edge 148 names it "Favorite
    // URL"; Chrome 148 names it "Bookmark URL". `find_edit_in_dialog`
    // matches by Name with both exact + substring semantics; the
    // AutomationId fallback (`"control"`) catches Edge builds where the
    // Name drifts. Chrome's `id="input"` aliasing between URL and Name
    // fields is resolved by the substring match on "URL".
    //
    // 日本語
    // ダイアログ内で URL の Edit を探す。Edge 148 では「Favorite URL」、Chrome 148 では「Bookmark URL」という名前。
    // `find_edit_in_dialog` は完全一致と部分一致の両方で名前を照合する。名前が変わった Edge のビルドには
    // AutomationId（`"control"`）による代替で対応する。Chrome で URL 欄と名前欄の `id="input"` が重複する問題は、
    // 「URL」の部分一致で解決される。
    let url_edit = find_edit_in_dialog(
        automation,
        &dialog,
        &["Favorite URL", "Bookmark URL", "URL"],
    )
    .context("URL edit element not found in Edit-bookmark dialog")?;

    // SetValue. Use a brief settle between writes so the validator
    // doesn't toss the change.
    // 値を設定する。入力検証で変更が捨てられないよう、書き込みの間に少し待つ。
    set_value(&url_edit, new_url)?;
    std::thread::sleep(budget::UIA_SETTLE);

    // Save: find the Save / Done button.
    // 保存: 「Save」/「Done」ボタンを探して押す。
    let save_btn = find_button_in_dialog(automation, &dialog, &["Save", "Done"])
        .context("Save button not found in Edit favorite dialog")?;
    invoke_element(&save_btn).context("InvokePattern.Invoke on Save button failed")?;
    std::thread::sleep(budget::UIA_SETTLE);
    Ok(())
}

// 【補足】デスクトップ全体（GetRootElement）から、指定名のメニュー項目が現れるまで最大 budget の間、
// 60ms 間隔でポーリングして探す。見つかればその要素、時間切れなら Err。
unsafe fn wait_for_menu_item(
    automation: &IUIAutomation,
    accepted_names: &[&str],
    budget: Duration,
) -> Result<IUIAutomationElement> {
    let root = automation
        .GetRootElement()
        .map_err(|e| anyhow!("GetRootElement failed: {e}"))?;
    let cond = automation
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &(UIA_MenuItemControlTypeId.0).into(),
        )
        .map_err(|e| anyhow!("CreatePropertyCondition(MenuItem) failed: {e}"))?;
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline {
        if let Ok(items) = root.FindAll(TreeScope_Subtree, &cond) {
            let count = items.Length().unwrap_or(0);
            for i in 0..count {
                let elem = match items.GetElement(i) {
                    Ok(e) => e,
                    Err(_) => continue,
                };
                let elem_name = read_name(&elem).unwrap_or_default();
                // Edge labels its context-menu items literally ("Edit");
                // Chrome adds ellipses ("Edit..."). Accept exact match,
                // ellipsis-stripped match, and prefix-up-to-ellipsis match.
                // Edge はコンテキストメニュー項目をそのまま（「Edit」）表記し、Chrome は省略記号を付ける（「Edit...」）。
                // 完全一致、省略記号を除いた一致、省略記号までの前方一致を受け付ける。
                // 【補足】実装上は「両側の末尾の . / … を除いて大文字小文字無視で比較」で後者 2 つを兼ねている。
                let trimmed = elem_name
                    .trim_end_matches(|c: char| c == '.' || c == '…')
                    .trim();
                if accepted_names.iter().any(|n| {
                    let n_trimmed = n.trim_end_matches(|c: char| c == '.' || c == '…').trim();
                    elem_name.eq_ignore_ascii_case(n) || trimmed.eq_ignore_ascii_case(n_trimmed)
                }) {
                    return Ok(elem);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    Err(anyhow!(
        "MenuItem matching {accepted_names:?} not found within {budget:?}"
    ))
}

// 【補足】デスクトップ直下（TreeScope_Children）のトップレベル Window から、名前が完全一致または
// 部分一致（大文字小文字無視）するものが現れるまで、80ms 間隔でポーリングする。
unsafe fn wait_for_window(
    automation: &IUIAutomation,
    accepted_names: &[&str],
    budget: Duration,
) -> Result<IUIAutomationElement> {
    let root = automation
        .GetRootElement()
        .map_err(|e| anyhow!("GetRootElement failed: {e}"))?;
    let cond = automation
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &(UIA_WindowControlTypeId.0).into(),
        )
        .map_err(|e| anyhow!("CreatePropertyCondition(Window) failed: {e}"))?;
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline {
        if let Ok(windows) = root.FindAll(TreeScope_Children, &cond) {
            let count = windows.Length().unwrap_or(0);
            for i in 0..count {
                let elem = match windows.GetElement(i) {
                    Ok(e) => e,
                    Err(_) => continue,
                };
                let elem_name = read_name(&elem).unwrap_or_default();
                let elem_lower = elem_name.to_ascii_lowercase();
                if accepted_names.iter().any(|n| {
                    elem_name.eq_ignore_ascii_case(n)
                        || elem_lower.contains(&n.to_ascii_lowercase())
                }) {
                    return Ok(elem);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    Err(anyhow!(
        "Window matching {accepted_names:?} not found within {budget:?}"
    ))
}

// 【補足】ダイアログ内の Edit（テキスト入力欄）を名前で探す。名前で見つからない場合、呼び出し元が
// URL 欄を求めているときに限り AutomationId == "control" の欄を代替として採用する。
unsafe fn find_edit_in_dialog(
    automation: &IUIAutomation,
    dialog: &IUIAutomationElement,
    accepted_names: &[&str],
) -> Result<IUIAutomationElement> {
    let cond = automation
        .CreatePropertyCondition(UIA_ControlTypePropertyId, &(UIA_EditControlTypeId.0).into())
        .map_err(|e| anyhow!("CreatePropertyCondition(Edit) failed: {e}"))?;
    let edits = dialog
        .FindAll(TreeScope_Descendants, &cond)
        .map_err(|e| anyhow!("FindAll(Edit) in dialog failed: {e}"))?;
    let count = edits.Length().unwrap_or(0);
    for i in 0..count {
        let elem = match edits.GetElement(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = read_name(&elem).unwrap_or_default();
        if accepted_names.iter().any(|n| {
            name.eq_ignore_ascii_case(n)
                || name.to_ascii_lowercase().contains(&n.to_ascii_lowercase())
        }) {
            return Ok(elem);
        }
        // Edge 148: the URL edit's AutomationId is sometimes "control".
        // Edge 148: URL 欄の AutomationId が「control」になっていることがある。
        if let Some(aid) = read_automation_id(&elem) {
            if aid == "control" && accepted_names.iter().any(|n| n.contains("URL")) {
                // This is the URL field iff it's the URL we're looking
                // for. We only fall back to AutomationId when the Name
                // didn't resolve and the caller asked for a URL field.
                // これが URL 欄なのは、探している URL 欄である場合に限る。名前で特定できず、
                // かつ呼び出し元が URL 欄を求めたときだけ AutomationId による代替を使う。
                return Ok(elem);
            }
        }
    }
    Err(anyhow!(
        "no Edit element matching {:?} found in dialog",
        accepted_names
    ))
}

// 【補足】ダイアログ内のボタンを名前の完全一致（大文字小文字無視）で探す。
unsafe fn find_button_in_dialog(
    automation: &IUIAutomation,
    dialog: &IUIAutomationElement,
    accepted_names: &[&str],
) -> Result<IUIAutomationElement> {
    let cond = automation
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &(UIA_ButtonControlTypeId.0).into(),
        )
        .map_err(|e| anyhow!("CreatePropertyCondition(Button) failed: {e}"))?;
    let buttons = dialog
        .FindAll(TreeScope_Descendants, &cond)
        .map_err(|e| anyhow!("FindAll(Button) in dialog failed: {e}"))?;
    let count = buttons.Length().unwrap_or(0);
    for i in 0..count {
        let elem = match buttons.GetElement(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = read_name(&elem).unwrap_or_default();
        if accepted_names.iter().any(|n| name.eq_ignore_ascii_case(n)) {
            return Ok(elem);
        }
    }
    Err(anyhow!(
        "no Button matching {:?} found in dialog",
        accepted_names
    ))
}

// 【補足】UIA の ValuePattern（値を持つ要素の操作インターフェース）で文字列を書き込む。
// GetCurrentPattern は汎用の IUnknown 相当を返すので、cast() で具体的なインターフェースに変換する
// （Java のダウンキャストに近いが、内部では COM の QueryInterface が呼ばれる）。
unsafe fn set_value(elem: &IUIAutomationElement, value: &str) -> Result<()> {
    let pattern = elem
        .GetCurrentPattern(UIA_ValuePatternId)
        .map_err(|e| anyhow!("element does not support ValuePattern: {e}"))?;
    let vp: IUIAutomationValuePattern = pattern
        .cast()
        .map_err(|e| anyhow!("cast to IUIAutomationValuePattern failed: {e}"))?;
    vp.SetValue(&BSTR::from(value))
        .map_err(|e| anyhow!("ValuePattern.SetValue failed: {e}"))?;
    Ok(())
}

// 【補足】UIA の InvokePattern で要素を「実行」する（ボタンを押す・項目を選ぶのに相当）。マウス入力は使わない。
unsafe fn invoke_element(elem: &IUIAutomationElement) -> Result<()> {
    let pattern = elem
        .GetCurrentPattern(UIA_InvokePatternId)
        .map_err(|e| anyhow!("element does not support InvokePattern: {e}"))?;
    let inv: IUIAutomationInvokePattern = pattern
        .cast()
        .map_err(|e| anyhow!("cast to IUIAutomationInvokePattern failed: {e}"))?;
    inv.Invoke()
        .map_err(|e| anyhow!("InvokePattern.Invoke failed: {e}"))?;
    Ok(())
}

/// Belt-and-suspenders foreground restore after the bookmark Invoke.
///
/// Chromium's bookmark click triggers `WebContents::OpenURL` →
/// `Browser::ActivateContents` → `SetForegroundWindow` on the browser
/// frame. This happens whether we like it or not, in Chromium-side code
/// we don't control. The mitigation: capture `prev_fg` immediately
/// before our `InvokePattern.Invoke` (the caller does this), then poll
/// for "the browser pid grabbed foreground" and call `SetForegroundWindow(prev_fg)`
/// the user's window back. Mirrors `launch_app`'s `FocusRestoreGuard`
/// (PR #1668, fixed by CodeRabbit feedback on PR #1668 to gate on PID
/// ownership rather than any foreground change).
///
/// Synchronous (not tokio::spawn) because the caller's next step is
/// `poll_for_marker`, which reads the active tab's title via UIA — that
/// must happen against the now-restored foreground state so we don't
/// see transient state.
///
/// Best-effort: when Windows' foreground-lock denies the restore (we're
/// not at UIAccess), the dwell time on the browser is still bounded to
/// the ~600 ms poll budget. Without this guard the browser stays
/// frontmost until the next user action.
///
/// 日本語
/// ブックマークの Invoke 後に念には念を入れて前面ウィンドウを元に戻す処理。
///
/// Chromium のブックマーククリックは `WebContents::OpenURL` → `Browser::ActivateContents` → ブラウザーの
/// フレームに対する `SetForegroundWindow` を引き起こす。これは我々が制御できない Chromium 側のコードで、
/// 望むと望まざるとにかかわらず起きる。緩和策: `InvokePattern.Invoke` の直前に `prev_fg` を取得しておき
/// （呼び出し元が行う）、「ブラウザーの pid が前面を奪った」ことをポーリングで検出したら、
/// `SetForegroundWindow(prev_fg)` でユーザーのウィンドウを前面に戻す。`launch_app` の `FocusRestoreGuard` と
/// 同じ手法（PR #1668。同 PR への CodeRabbit の指摘を受け、任意の前面変化ではなく PID の所有で判定するよう修正）。
///
/// tokio::spawn ではなく同期的に行う。呼び出し元の次の手順は `poll_for_marker` で、UIA でアクティブなタブの
/// タイトルを読む。一時的な状態を見ないよう、それは前面が復元された後の状態に対して行う必要がある。
///
/// ベストエフォート: Windows のフォアグラウンドロックが復元を拒否した場合（UIAccess を持たない場合）でも、
/// ブラウザーが前面にいる時間は約 600 ms のポーリング予算内に収まる。このガードが無いと、ブラウザーは
/// ユーザーが次に操作するまで最前面に居座る。
/// 【補足】判定の流れ（50ms ごと、最大 600ms）:
///   1. 前面がまだ prev_fg のまま → 待って再確認。
///   2. 前面が変わったが、ブラウザー以外の pid → ユーザーが自分で切り替えたとみなし何もしない。
///   3. 前面がブラウザーの pid → prev_fg がまだ有効なら SetForegroundWindow で戻す（成否はログのみ）。
unsafe fn restore_foreground_after_browser_activation(
    prev_fg: windows::Win32::Foundation::HWND,
    browser_pid: u32,
) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId, IsWindow, SetForegroundWindow,
    };

    if prev_fg.0.is_null() {
        tracing::trace!(
            target: "page.bookmark_exec.focus_restore",
            "no prior foreground to restore — skipping"
        );
        return;
    }
    if browser_pid == 0 {
        tracing::trace!(
            target: "page.bookmark_exec.focus_restore",
            "no browser pid — skipping restore (no ownership signal)"
        );
        return;
    }

    // Poll for ~600 ms in 50 ms steps. Chromium's activation typically
    // lands within ~150 ms but the URL-load can stretch the window.
    // 50 ms 刻みで約 600 ms ポーリングする。Chromium のアクティブ化は通常 150 ms 以内に起きるが、
    // URL の読み込みによってはそれより遅れることがある。
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(600);
    while std::time::Instant::now() < deadline {
        let fg_now = GetForegroundWindow();
        if fg_now == prev_fg {
            // Chromium didn't (yet) grab foreground — keep polling
            // briefly; if it never does we just exit cleanly.
            // Chromium はまだ前面を奪っていない。少しの間ポーリングを続け、最後まで奪わなければそのまま正常終了する。
            std::thread::sleep(std::time::Duration::from_millis(50));
            continue;
        }
        let mut fg_pid: u32 = 0;
        let _ = GetWindowThreadProcessId(fg_now, Some(&mut fg_pid));
        if fg_pid != browser_pid {
            // Foreground changed but to something we didn't expect
            // (user Alt-Tabbed mid-eval). Leave it alone.
            // 前面は変わったが、想定外のウィンドウになった（実行中にユーザーが Alt+Tab した等）。触らずにおく。
            tracing::trace!(
                target: "page.bookmark_exec.focus_restore",
                "foreground changed to non-browser pid {fg_pid} (expected {browser_pid}) — leaving as-is"
            );
            return;
        }
        // Chromium grabbed foreground — restore the user's window.
        // Chromium が前面を奪ったので、ユーザーのウィンドウを戻す。
        if !IsWindow(prev_fg).as_bool() {
            tracing::trace!(
                target: "page.bookmark_exec.focus_restore",
                "prev foreground HWND no longer valid — skipping restore"
            );
            return;
        }
        let ok = SetForegroundWindow(prev_fg).as_bool();
        if ok {
            tracing::debug!(
                target: "page.bookmark_exec.focus_restore",
                "restored foreground to HWND 0x{:x} after browser pid {browser_pid} activation",
                prev_fg.0 as usize
            );
        } else {
            tracing::trace!(
                target: "page.bookmark_exec.focus_restore",
                "SetForegroundWindow returned FALSE (foreground-lock denial; need UIAccess) — \
                 browser will keep focus until next user action"
            );
        }
        return;
    }
    tracing::trace!(
        target: "page.bookmark_exec.focus_restore",
        "browser pid {browser_pid} did not steal foreground within 600ms — no restore needed"
    );
    let _ = HWND::default(); // silence "unused import" possibility on cfg （cfg の組み合わせで「未使用 import」警告が出る可能性を抑える）
}

/// Find the TabItem that's currently selected — Chromium exposes the
/// active tab as the only TabItem whose `IsSelected` is true.  We don't
/// strictly need IsSelected: a fallback is "the first TabItem in the tab
/// strip", which works for single-tab windows.
///
/// 日本語
/// 現在選択されている TabItem を探す。Chromium はアクティブなタブを、`IsSelected` が真の唯一の TabItem として
/// 公開する。IsSelected は厳密には必須ではなく、代替として「タブ列の最初の TabItem」を使う。これはタブが 1 つの
/// ウィンドウなら正しく動く。
/// 【補足】タブが複数あって IsSelected が取れない場合、最初のタブを返すため誤ったタブのタイトルを読む可能性がある。
unsafe fn find_active_tab(
    automation: &IUIAutomation,
    root: &IUIAutomationElement,
) -> Option<IUIAutomationElement> {
    let cond = automation
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &(UIA_TabItemControlTypeId.0).into(),
        )
        .ok()?;
    let tabs = root.FindAll(TreeScope_Subtree, &cond).ok()?;
    let count = tabs.Length().unwrap_or(0);
    if count == 0 {
        return None;
    }
    // Try SelectionItemPattern.IsSelected for a clean match.
    // 確実に特定するため、まず SelectionItemPattern.IsSelected を試す。
    use windows::Win32::UI::Accessibility::{
        IUIAutomationSelectionItemPattern, UIA_SelectionItemPatternId,
    };
    for i in 0..count {
        let elem = match tabs.GetElement(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if let Ok(pat) = elem.GetCurrentPattern(UIA_SelectionItemPatternId) {
            if let Ok(sip) = pat.cast::<IUIAutomationSelectionItemPattern>() {
                if sip.CurrentIsSelected().unwrap_or_default().as_bool() {
                    return Some(elem);
                }
            }
        }
    }
    // Fall back to the first one.
    // 見つからなければ最初のタブを使う。
    tabs.GetElement(0).ok()
}

/// Poll the active tab's `Name` property until it starts with `CUA:` or
/// `CUA_ERR:`. Returns the full marker line (including prefix). Times
/// out per `budget::TITLE_RESULT`.
///
/// 日本語
/// アクティブなタブの `Name` プロパティが `CUA:` または `CUA_ERR:` で始まるまでポーリングする（100ms 間隔）。
/// 接頭辞を含むマーカー部分全体を返す。`budget::TITLE_RESULT` でタイムアウトする。
unsafe fn poll_for_marker(
    automation: &IUIAutomation,
    edge_window: &IUIAutomationElement,
    original_title: &str,
) -> Result<String> {
    let deadline = Instant::now() + budget::TITLE_RESULT;
    let _ = original_title; // currently unused; kept for diagnostic logs. （現在は未使用。診断ログ用に残している）
    while Instant::now() < deadline {
        if let Some(tab) = find_active_tab(automation, edge_window) {
            if let Some(name) = read_name(&tab) {
                // Chromium concatenates the page title with the tab's
                // status — e.g. "CUA:42 - Edge". Find the prefix
                // anywhere at the start of the title segment.
                // Chromium はページタイトルにタブの状態を連結する（例: "CUA:42 - Edge"）。タイトル部分の
                // 先頭にある接頭辞を探す。【補足】接頭辞の前が空白だけのときに限り一致とみなす。
                if let Some(idx) = name.find("CUA:") {
                    if idx == 0 || name[..idx].chars().all(char::is_whitespace) {
                        return Ok(extract_marker(&name, "CUA:"));
                    }
                }
                if let Some(idx) = name.find("CUA_ERR:") {
                    if idx == 0 || name[..idx].chars().all(char::is_whitespace) {
                        return Ok(extract_marker(&name, "CUA_ERR:"));
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(anyhow!(
        "active tab title did not produce a CUA: / CUA_ERR: marker within {:?}",
        budget::TITLE_RESULT
    ))
}

/// Split `s` at the prefix and strip Chromium's trailing
/// ` - <browser name>` only — must not corrupt payloads that
/// legitimately contain ` - ` in their JSON content (e.g.
/// `CUA:"a - b"`).
///
/// We rsplit from the END (so only the last `" - "` is a candidate
/// separator) and only strip the suffix when it looks like one of the
/// known Chromium-family browser names. Anything else stays in the
/// payload verbatim.
///
/// 日本語
/// `s` を接頭辞の位置で切り出し、Chromium が末尾に付ける ` - <ブラウザー名>` だけを取り除く。JSON の内容として
/// 正当に ` - ` を含むペイロード（例: `CUA:"a - b"`）を壊してはならない。
///
/// 末尾から rsplit する（最後の `" - "` だけを区切り候補にする）うえ、その後ろが既知の Chromium 系ブラウザー名に
/// 見えるときだけ取り除く。それ以外はペイロードにそのまま残す。
/// 【補足】例: "CUA:42 - Microsoft Edge" → "CUA:42"、"CUA:result - notabrowser" → そのまま。
fn extract_marker(s: &str, prefix: &str) -> String {
    let start = s.find(prefix).unwrap_or(0);
    let after = &s[start..];
    if let Some((left, right)) = after.rsplit_once(" - ") {
        let right_lc = right.to_ascii_lowercase();
        let looks_like_browser = right_lc.contains("edge")
            || right_lc.contains("chrome")
            || right_lc.contains("chromium")
            || right_lc.contains("brave")
            || right_lc.contains("arc")
            || right_lc.contains("vivaldi")
            || right_lc.contains("opera");
        if looks_like_browser {
            return left.to_owned();
        }
    }
    after.to_owned()
}

// 【補足】単体テスト。UIA やブラウザーを必要としない純粋関数（wrap_javascript と extract_marker）だけを検証する。
// wrap_javascript は「生成する JS が壊れていないか（エスケープ・改行除去）」、extract_marker は
// 「タブ名から結果を正しく切り出せるか（ペイロード内の ' - ' を壊さないか）」を確認する。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrap_javascript_emits_expected_shape() {
        // CDP-style: caller passes an expression, NOT a function body
        // with `return`. The eval-based wrapper returns its value.
        // CDP 方式: 呼び出し元は `return` 付きの関数本体ではなく式を渡す。eval ベースのラッパーはその値を返す。
        let js = "document.title";
        let wrapped = wrap_javascript(js);
        assert!(wrapped.starts_with("javascript:"));
        assert!(wrapped.contains("try"));
        assert!(wrapped.contains("JSON.stringify"));
        assert!(wrapped.contains("setTimeout"));
        assert!(wrapped.contains("CUA:"));
        assert!(wrapped.contains("CUA_ERR:"));
        // The user expression is embedded as a single-quoted string
        // literal passed to eval — that's the CDP-compatible semantics.
        // ユーザーの式は、eval に渡す単一引用符の文字列リテラルとして埋め込まれる。これが CDP 互換の意味論。
        assert!(wrapped.contains("eval('document.title')"));
        // Original-title capture argument should be present.
        // 元のタイトルを受け取る引数が存在すること。
        assert!(wrapped.contains("_orig"));
        assert!(wrapped.contains("document.title"));
    }

    #[test]
    fn wrap_javascript_escapes_single_quotes() {
        // Single quotes in the user JS must be escaped so they don't
        // close the eval string literal early.
        // ユーザー JS 内の単一引用符は、eval の文字列リテラルを途中で閉じないようエスケープされていなければならない。
        let js = "var x = 'hi'; x";
        let wrapped = wrap_javascript(js);
        assert!(wrapped.contains(r"eval('var x = \'hi\'; x')"));
    }

    #[test]
    fn wrap_javascript_escapes_backslashes() {
        // Backslashes inside the user JS must be doubled so the literal
        // survives eval-string-literal decoding.
        // ユーザー JS 内のバックスラッシュは、eval の文字列リテラルとして復号された後も残るよう二重化されていなければならない。
        let js = r"'a\nb'";
        let wrapped = wrap_javascript(js);
        // The user JS already contains the literal sequence `'a\nb'`;
        // after escaping, single quotes become \' and the `\n` becomes
        // `\\n` (literal backslash + n).
        // ユーザー JS には `'a\nb'` という文字の並びがそのまま含まれている。エスケープ後は、単一引用符が \' に、
        // `\n` が `\\n`（バックスラッシュ文字 + n）になる。
        assert!(wrapped.contains(r"eval('\'a\\nb\'')"));
    }

    #[test]
    fn wrap_javascript_strips_newlines() {
        let js = "var x = 1;\nvar y = 2;\r\nx + y";
        let wrapped = wrap_javascript(js);
        // Bookmark URL must stay one line.
        // ブックマーク URL は 1 行のままでなければならない。
        assert!(!wrapped.contains('\n'));
        assert!(!wrapped.contains('\r'));
        // Replacement keeps the statements parseable as ASI-friendly JS.
        // 置き換え後も、ASI に配慮した JS として文が解析可能なこと（\r\n は空白 2 つになる）。
        assert!(wrapped.contains("eval('var x = 1; var y = 2;  x + y')"));
    }

    // 【補足】既知のブラウザー名の接尾辞（" - Microsoft Edge" など）が除去され、接頭辞より前の文字列も切り捨てられることを確認する。
    #[test]
    fn extract_marker_strips_chromium_suffix() {
        assert_eq!(extract_marker("CUA:42", "CUA:"), "CUA:42");
        assert_eq!(extract_marker("CUA:42 - Microsoft Edge", "CUA:"), "CUA:42");
        assert_eq!(extract_marker("CUA:42 - Google Chrome", "CUA:"), "CUA:42");
        assert_eq!(extract_marker("Foo CUA:42 - Edge", "CUA:"), "CUA:42");
        assert_eq!(
            extract_marker("CUA_ERR:not defined - Edge", "CUA_ERR:"),
            "CUA_ERR:not defined"
        );
    }

    #[test]
    fn extract_marker_preserves_dash_in_payload() {
        // Payload "a - b" must NOT be truncated at the embedded " - ".
        // (The previous `find(" - ")` implementation would return
        // `CUA:"a` here — wrong.)
        // ペイロード "a - b" が埋め込まれた " - " で切り詰められてはならない。
        // （以前の `find(" - ")` による実装では、ここで `CUA:"a` を返していた。誤り。）
        assert_eq!(
            extract_marker("CUA:\"a - b\" - Microsoft Edge", "CUA:"),
            "CUA:\"a - b\""
        );
        // No browser suffix present → keep the whole payload, even with
        // a stray " - " in the middle.
        // ブラウザー名の接尾辞が無い → 途中に " - " があってもペイロード全体を残す。
        assert_eq!(
            extract_marker("CUA:\"foo - bar\"", "CUA:"),
            "CUA:\"foo - bar\""
        );
        // The suffix must look like a known browser to be stripped —
        // an arbitrary trailing " - X" stays in the payload.
        // 取り除くのは既知のブラウザー名に見える接尾辞だけ。任意の末尾 " - X" はペイロードに残る。
        assert_eq!(
            extract_marker("CUA:result - notabrowser", "CUA:"),
            "CUA:result - notabrowser"
        );
    }
}
