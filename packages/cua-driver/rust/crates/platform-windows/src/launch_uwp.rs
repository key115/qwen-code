//! Launch packaged (Microsoft Store / UWP / MSIX) apps on Windows via
//! `IApplicationActivationManager::ActivateApplication`.
//!
//! ## Why this exists
//!
//! On Win11 many built-in apps (Notepad, Calculator, Paint, …) ship as
//! packaged apps. The legacy `notepad.exe` / `calc.exe` / `mspaint.exe`
//! in `C:\Windows\System32\` are now ~7 KB stubs that activate the
//! packaged equivalent and exit almost immediately. Calling
//! `ShellExecuteExW("notepad")` and reading `GetProcessId(hProcess)`
//! therefore returns the **stub's** pid — gone within milliseconds —
//! rather than the pid of the actual UWP process the user can see.
//! `list_windows(pid)` for that stub pid is always empty.
//!
//! `IApplicationActivationManager::ActivateApplication` is the
//! Microsoft-canonical API for launching packaged apps from outside a
//! packaged context. It returns the **real** UWP process pid via its
//! `pid` out-parameter — the pid whose `MainWindowHandle` is the
//! window the user interacts with.
//!
//! ## Two entry points
//!
//! - [`launch_uwp`] — given an AUMID (App User Model ID, the
//!   `{PackageFamilyName}!{ApplicationId}` form a packaged app exposes),
//!   activate it and return the real pid.
//! - [`resolve_apps_folder_target_by_name`] — given a display name (e.g.
//!   `"Notepad"`), walk `shell:AppsFolder` (the same virtual folder the
//!   Start Menu reads) and return the matching launch target. Packaged apps
//!   use `ActivateApplication`; desktop registrations use their
//!   `shell:AppsFolder` parsing path with `ShellExecuteExW`.
//!
//! Both functions are no-ops / compile errors on non-Windows targets;
//! the module is `#[cfg(target_os = "windows")]`-gated at the crate
//! root.
//!
//! Windows の Microsoft Store／UWP／MSIX パッケージアプリを
//! `IApplicationActivationManager::ActivateApplication` で起動する。
//!
//! この起動処理が必要な理由。
//!
//! Windows 11 のメモ帳、電卓、ペイントなどはパッケージアプリとして出荷されている。
//! `C:\Windows\System32\` にある従来の `notepad.exe`、`calc.exe`、`mspaint.exe` は、
//! 対応するパッケージアプリを起動してすぐに終了する約7 KB のスタブになった。
//! そのため `ShellExecuteExW("notepad")` のあとに `GetProcessId(hProcess)` を
//! 読むと、利用者の目に見える UWP プロセスではなく、数ミリ秒で終了する
//! スタブの PID が返る。この PID での `list_windows(pid)` は常に空になる。
//!
//! `IApplicationActivationManager::ActivateApplication` は、
//! パッケージ化されていない環境からパッケージアプリを起動するため
//! の Microsoft 標準 API。出力パラメーター `pid` で実際の UWP プロセスの PID を
//! 返す。その `MainWindowHandle` が、利用者が操作するウィンドウを指す。
//!
//! 2つの呼び出し口。
//!
//! [`launch_uwp`] は、パッケージアプリが `{PackageFamilyName}!{ApplicationId}` の
//! 形式で公開する AUMID（App User Model ID）を受け取り、
//! アプリをアクティブにして実際の PID を返す。
//! [`resolve_apps_folder_target_by_name`] は `"Notepad"` などの表示名を受け取り、
//! スタートメニューと同じ仮想フォルダー `shell:AppsFolder` をたどって起動対象を探す。
//! パッケージアプリには `ActivateApplication` を使い、デスクトップアプリとして
//! の登録には `shell:AppsFolder` の解析用パスと `ShellExecuteExW` を使う。
//!
//! Windows 以外では両関数は何もしないかコンパイルできない。クレートルートで
//! モジュール全体を `#[cfg(target_os = "windows")]` の条件付きで定義する。

// 【補足】このファイルの役割: launch_app ツール（tools/impl_.rs の LaunchAppTool::invoke）から
// 呼ばれ、Microsoft Store 系アプリの起動と「表示名 → 起動対象」の解決を担当する。
// 呼び出しの流れ（概略）:
//   1. 引数が AUMID 形式なら is_aumid() で判定し、そのまま launch_uwp() で起動する。
//   2. 表示名（"Notepad" など）なら resolve_apps_folder_target_by_name_bounded() で
//      AUMID かシェルの起動パスを探す（タイムアウト・同時実行制限付き）。
//   3. 見つからなければ呼び出し側が ShellExecuteExW（従来の exe 起動）にフォールバックする。
// 起動したアプリがフォーカスを奪わないよう、起動前の最前面ウィンドウを戻す処理もここにある。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant};

use windows::core::{Interface, GUID, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, IBindCtx, CLSCTX_LOCAL_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;
use windows::Win32::UI::Shell::{
    ApplicationActivationManager, BHID_EnumItems, IApplicationActivationManager, IEnumShellItems,
    IShellItem, IShellItem2, SHCreateItemFromParsingName, AO_NONE, SIGDN_NORMALDISPLAY,
};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

/// `PKEY_AppUserModel_ID` (System.AppUserModel.ID) — the property key whose
/// string value on each `shell:AppsFolder` entry is the AUMID we need to
/// hand to `ActivateApplication`.
///
/// Defined inline (rather than pulled from `Win32_Storage_EnhancedStorage`)
/// to keep the windows-rs feature surface narrow — adding an entire
/// `Storage` feature subtree just for one constant is not worth the
/// build-time + binary-size cost.
///
/// Reference: `propkey.h` —
///   `DEFINE_PROPERTYKEY(PKEY_AppUserModel_ID,
///     0x9F4C2855, 0x9F79, 0x4B39, 0xA8,0xD0, 0xE1,0xD4,0x2D,0xE1,0xD5,0xF3, 5);`
///
/// `PKEY_AppUserModel_ID`（System.AppUserModel.ID）は、`shell:AppsFolder` の各項目で
/// 文字列値として AUMID を保持するプロパティキー。その値を `ActivateApplication` に渡す。
///
/// windows-rs で必要とする機能の範囲を絞るため、`Win32_Storage_EnhancedStorage` を
/// 取り込まず定数をここで定義する。定数1つのために `Storage` の
/// 機能ツリーを丸ごと追加すると、ビルド時間とバイナリサイズに見合わない。
const PKEY_APP_USER_MODEL_ID: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3),
    pid: 5,
};

/// Activate a packaged app by AUMID. Returns the **real** process id of
/// the spawned UWP / MSIX process (not a stub pid).
///
/// `args` is forwarded verbatim as the activation `arguments` string;
/// pass `""` if the app takes no launch arguments. `AO_NONE` keeps
/// behavior identical to a user-driven Start Menu click — splash screen
/// shown, error UI shown on failure, default activation kind.
///
/// **Background-launch invariant** — the AppX runtime's default activation
/// brings the newly-activated app to the foreground (same as a Start Menu
/// click). cua-driver's contract is the opposite: launched apps must not
/// steal focus from whatever the human is doing. We snapshot the pre-call
/// foreground window with `GetForegroundWindow` and restore it after
/// activation returns. This matches macOS's `NSWorkspace.openApplication`
/// + `activates=false` + `oapp` AppleEvent invariant.
///
/// Errors propagate the `HRESULT` from `ActivateApplication`. The most
/// common failures:
/// - `E_INVALIDARG` — AUMID not installed for the current user
/// - `HRESULT 0x80073D54` (`ERROR_INSTALL_RESOLVE_DEPENDENCY_FAILED`) —
///   packaged dependency unresolved (rare)
/// - Any COM-init failure on a thread that has previously been
///   initialized with a conflicting apartment model
///
/// AUMID を指定してパッケージアプリをアクティブにし、起動された
/// UWP／MSIX プロセス本体の PID を返す。スタブの PID ではない。
///
/// `args` をアクティブ化の `arguments` 文字列にそのまま転送する。起動引数がなければ `""` を
/// 渡す。`AO_NONE` を使うことで、利用者がスタートメニューでクリックした場合と
/// 同じ既定のアクティブ化になり、スプラッシュ画面と、失敗時のエラー UI も表示される。
///
/// バックグラウンド起動の前提。AppX ランタイムの既定のアクティブ化では、スタートメニューで
/// クリックしたときと同様に、起動したアプリが最前面に出る。一方、cua-driver は起動した
/// アプリが利用者の作業からフォーカスを奪わないことを保証する。`GetForegroundWindow` で
/// 呼び出し前の最前面ウィンドウを記録し、アクティブ化から戻ったら復元する。
/// これは macOS の `NSWorkspace.openApplication` と次の設定を組み合わせる場合と同じ前提である。
/// macOS 側では `activates=false` と `oapp` AppleEvent を組み合わせる。
///
/// エラーには `ActivateApplication` が返す `HRESULT` を
/// そのまま伝える。主な失敗理由は次のとおり。
/// `E_INVALIDARG` は、現在の利用者にその AUMID の
/// アプリがインストールされていないことを示す。
/// `HRESULT 0x80073D54`（`ERROR_INSTALL_RESOLVE_DEPENDENCY_FAILED`）は、
/// 必要なパッケージ依存関係を解決できなかったことを示す。発生はまれ。
/// 異なるアパートメントモデルですでに初期化されたスレッド上で起きた COM 初期化の失敗。
// 【補足】処理手順: (1) セッション 0 なら即エラー → (2) COM を STA で初期化 →
// (3) ApplicationActivationManager を生成 → (4) 現在の最前面ウィンドウを記録 →
// (5) ActivateApplication で起動し PID を得る → (6) 最前面ウィンドウを元に戻す → PID を返す。
// 戻り値 `windows::core::Result<u32>` は、成功時に PID、失敗時に HRESULT 付きのエラーを持つ。
// `?` 演算子は Err ならその場で呼び出し元へエラーを返す（Java の throws による伝播に近い）。
pub fn launch_uwp(aumid: &str, args: &str) -> windows::core::Result<u32> {
    // Session-0 short-circuit: `IApplicationActivationManager::ActivateApplication`
    // relies on the per-user AppX runtime that doesn't exist in services /
    // SSH-launched contexts. Calling it in Session 0 hangs indefinitely
    // (no CPU, no progress, no error). Fail fast with a clear message so
    // tools / tests don't time out silently.
    // セッション 0 なら早期に終了する。`IApplicationActivationManager::ActivateApplication` が
    // 必要とするユーザーごとの AppX ランタイムは、サービスや SSH 経由で
    // 起動した環境に存在しない。その状態で呼び出すと、CPU を使わず、
    // 進捗もエラーもないまま戻らなくなる。ツールやテストが理由も分から
    // ずタイムアウトしないよう、明確なメッセージを返してすぐに失敗させる。
    if matches!(crate::diagnostics::current_session_id(), Some(0)) {
        return Err(windows::core::Error::new(
            windows::core::HRESULT(0x80004005u32 as i32), // E_FAIL
            format!("UWP activation of {aumid:?} requires an interactive session — current process is in Session 0 (services). Re-run from an interactive logon (RDP, console, or scheduled task in the user's session)."),
        ));
    }

    // Apartment model: AAM is a local-server COM object that historically
    // requires STA on the calling thread. `CoInitializeEx` is idempotent
    // per-thread; its HRESULT is intentionally discarded — if the thread
    // was previously initialized with a different model, the subsequent
    // CoCreateInstance call will surface a clear error.
    // AAM はローカルサーバーの COM オブジェクトで、従来から呼び出しスレッドに STA を
    // 要求してきた。`CoInitializeEx` はスレッド単位で冪等なため、HRESULT は意図的に破棄する。
    // 異なるモデルで初期化済みだった場合は、後続の CoCreateInstance が明確なエラーを返す。
    let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };

    let manager: IApplicationActivationManager =
        unsafe { CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_LOCAL_SERVER)? };

    let aumid_h = HSTRING::from(aumid);
    let args_h = HSTRING::from(args);

    // Snapshot prior foreground BEFORE activation — that's our restore
    // target. Captured even if null; the restore step is a no-op then.
    // 復元先として、アクティブ化の前に最前面ウィンドウを記録する。
    // null でも記録し、その場合の復元処理は何もしない。
    let prior_foreground = unsafe { GetForegroundWindow() };

    let pid = unsafe {
        manager.ActivateApplication(PCWSTR(aumid_h.as_ptr()), PCWSTR(args_h.as_ptr()), AO_NONE)?
    };

    // Restore the prior foreground window. AppX activation has already
    // run by this point and may have stolen focus; flip it back so the
    // human's typing context is preserved. The restore is best-effort —
    // failures (null prior, target window destroyed, target hung) are
    // logged at debug level and otherwise swallowed because the launch
    // itself succeeded and we don't want to fail the tool call on a
    // focus-restore corner case.
    // この時点で AppX のアクティブ化は完了しており、フォーカスが移っている場合が
    // ある。入力中だった利用者の作業を維持するため、元の最前面ウィンドウに戻す。
    // 元の値が null、対象が破棄済み、応答しないなどの復元失敗はデバッグログに記録する。
    // 起動自体は成功しているので、こうした例外でツール呼び出しを失敗にしない。
    restore_foreground_best_effort(prior_foreground);

    Ok(pid)
}

/// Best-effort restore of the foreground window. Run in a tight retry
/// loop because UWP activations sometimes push their own window to
/// foreground a few milliseconds AFTER `ActivateApplication` returns —
/// a single immediate SetForegroundWindow call would race the AppX
/// runtime and lose. Three attempts spaced 50ms apart covers the window.
///
/// **Foreground-lock workaround:** Windows restricts SetForegroundWindow
/// to processes that meet specific conditions (foreground process,
/// owner of last input, etc.). The daemon usually meets none of these
/// when launch_app is called from MCP. We inject a single VK_NONAME
/// synthetic keypress via `keybd_event` to claim "owner of last input"
/// status long enough for SetForegroundWindow to succeed. VK_NONAME
/// (0xFC) is the reserved no-name virtual-key code — it does not map
/// to any UI action and is safe to inject without side effects.
///
/// 元の最前面ウィンドウへの復元を可能な範囲で試す。UWP アプリが
/// `ActivateApplication` から戻って数ミリ秒後に自ら最前面になる場合があるため、
/// 戻った直後の SetForegroundWindow を1回だけ実行しても AppX ランタイムと
/// の競合に負ける。50ミリ秒間隔で3回試してその期間をカバーする。
///
/// **フォアグラウンドロックの回避策:** Windows は SetForegroundWindow を呼べるプロセスを、
/// 特定の条件（自身が最前面のプロセスである、最後の入力を受け取ったプロセスである等）を
/// 満たすものに制限している。MCP 経由で launch_app が呼ばれたとき、デーモンは通常どの条件も
/// 満たさない。そこで `keybd_event` で VK_NONAME の合成キー入力を 1 回だけ注入し、
/// SetForegroundWindow が成功する間だけ「最後の入力の所有者」の立場を得る。VK_NONAME（0xFC）は
/// 予約済みの名前なし仮想キーコードで、どの UI 操作にも対応しないため副作用なく注入できる。
fn restore_foreground_best_effort(prior: HWND) {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        keybd_event, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
    };
    use windows::Win32::UI::WindowsAndMessaging::{IsWindow, SetForegroundWindow};

    if prior.0.is_null() {
        tracing::debug!(target: "launch_uwp", "no prior foreground to restore");
        return;
    }

    // Claim "owner of last input" so the next SetForegroundWindow call
    // isn't silently dropped by the foreground lock. VK_NONAME (0xFC)
    // doesn't trigger any application's key handler.
    // 「最後の入力の所有者」の立場を得て、次の SetForegroundWindow がフォアグラウンドロックで
    // 黙って無視されないようにする。VK_NONAME（0xFC）はどのアプリのキー処理も起動しない。
    const VK_NONAME: u8 = 0xFC;
    unsafe {
        keybd_event(VK_NONAME, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_NONAME, 0, KEYEVENTF_KEYUP, 0);
    }

    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        unsafe {
            if !IsWindow(prior).as_bool() {
                tracing::debug!(target: "launch_uwp", "prior foreground HWND no longer valid");
                return;
            }
            let ok = SetForegroundWindow(prior).as_bool();
            tracing::debug!(
                target: "launch_uwp",
                "SetForegroundWindow attempt {} -> {}",
                attempt + 1,
                ok,
            );
            if ok {
                return;
            }
        }
    }
}

/// Heuristic for "this string looks like an AUMID".
///
/// An AUMID is `{PackageFamilyName}!{ApplicationId}`, e.g.
/// `Microsoft.WindowsNotepad_8wekyb3d8bbwe!App`. The unambiguous
/// marker is the literal `!` separator — no Win32 path or executable
/// name legitimately contains `!`, so its presence is a safe signal
/// the caller intends packaged-app activation.
///
/// 文字列が AUMID の形式に見えるか判定する。
///
/// AUMID は `{PackageFamilyName}!{ApplicationId}` の形式で、例は
/// `Microsoft.WindowsNotepad_8wekyb3d8bbwe!App`。識別の手掛かりは区切りの `!` 文字である。
/// Win32 のパスや実行ファイル名に `!` が使われることはないため、この文字が
/// ある場合は呼び出し元がパッケージアプリのアクティブ化を意図していると判断する。
pub fn is_aumid(s: &str) -> bool {
    // Must contain exactly one `!`, with non-empty halves on each side.
    // `!` がちょうど1つ含まれ、前後のどちらも空でないこと。
    let mut parts = s.split('!');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(pfn), Some(app_id), None) => !pfn.is_empty() && !app_id.is_empty(),
        _ => false,
    }
}

/// How an entry discovered through `shell:AppsFolder` must be launched.
///
/// `PKEY_AppUserModel_ID` is exposed by both packaged and desktop apps. Only
/// packaged IDs have the `{PackageFamilyName}!{ApplicationId}` shape accepted
/// by `IApplicationActivationManager`; desktop IDs must be handed back to the
/// shell namespace that supplied them.
///
/// `shell:AppsFolder` から見つけた項目に使うべき起動方法。
///
/// `PKEY_AppUserModel_ID` はパッケージアプリとデスクトップアプリの両方が公開する。
/// `IApplicationActivationManager` が受理する `{PackageFamilyName}!{ApplicationId}` の
/// 形式を持つのはパッケージの ID だけ。デスクトップアプリの ID は、
/// それを取得したシェル名前空間に戻して処理する必要がある。
// 【補足】Rust の enum は値を持てる（Java の sealed interface + record に近い）。
// PackagedAumid は launch_uwp() で、ShellLaunchPath は ShellExecuteExW で起動する。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AppsFolderLaunchTarget {
    PackagedAumid(String),
    ShellLaunchPath(String),
}

// 【補足】AppsFolder から得た ID を起動方法別に振り分ける。"!" を含む AUMID ならパッケージ起動、
// それ以外（例: "MSEdge"）は `shell:AppsFolder\MSEdge` というシェルのパスにして返す。
fn classify_apps_folder_app_id(app_id: &str) -> AppsFolderLaunchTarget {
    if is_aumid(app_id) {
        AppsFolderLaunchTarget::PackagedAumid(app_id.to_owned())
    } else {
        AppsFolderLaunchTarget::ShellLaunchPath(format!(r"shell:AppsFolder\{app_id}"))
    }
}

/// Single AppsFolder entry: display name + application model ID.
///
/// `lowercase_display_name` is a one-time precomputation of
/// `display_name.to_lowercase()`, populated at enumeration time. The
/// prefix-match pass in [`resolve_apps_folder_target_by_name`] runs over every cached
/// entry on every lookup; without this field the loop would allocate a
/// fresh lowercased `String` per entry per call (~150–300 allocations
/// per resolve on a stock Win11 install). Caching it once turns the hot
/// path into a borrow.
///
/// AppsFolder の1項目。表示名とアプリケーションモデル ID を持つ。
///
/// `lowercase_display_name` は列挙時に `display_name.to_lowercase()` を
/// 1回だけ計算した値。[`resolve_apps_folder_target_by_name`] の前方一致検索は
/// 毎回すべてのキャッシュ項目を調べる。このフィールドがないと検索ごと、項目ごとに
/// 小文字化した `String` が確保される（標準の Win11 環境で1回の解決あたり約150～300回）。
/// 事前計算した値をキャッシュすれば、頻繁に使う経路では参照を借りるだけで済む。
#[derive(Clone)]
struct AppsFolderEntry {
    display_name: String,
    lowercase_display_name: String,
    app_id: String,
}

/// Cached snapshot of all `shell:AppsFolder` entries.
///
/// Enumeration is slow (~200 ms cold on a stock Win11 install — the
/// folder has ~150–300 entries and each `BindToHandler` round-trips
/// through the shell namespace). We cache the result for the lifetime
/// of the driver process. The pid returned by `ActivateApplication`
/// is the real packaged-app pid regardless of cache staleness, so the
/// only correctness cost of cache staleness is: an app installed after
/// the driver started will be invisible to name-based lookup until the
/// driver restarts. That is acceptable — explicit AUMID via
/// `bundle_id` always works regardless of cache state.
///
/// `shell:AppsFolder` の全項目をキャッシュしたスナップショット。
///
/// 標準の Win11 環境では未キャッシュ時の列挙に約200ミリ秒かかる。約150～300件あり、
/// 各 `BindToHandler` がシェル名前空間と通信するため、ドライバーのプロセスが
/// 続く間は結果をキャッシュする。`ActivateApplication` はキャッシュの古さに
/// 関係なく実際のパッケージアプリの PID を返す。古いキャッシュの影響は、起動後に
/// インストールしたアプリがドライバー再起動まで名前検索に出てこないことだけ。
/// `bundle_id` で AUMID を明示すればキャッシュに関係なく使えるので、この制約は許容できる。
// 【補足】OnceLock は「最初の 1 回だけ初期化されるグローバル変数」（Java の遅延初期化
// シングルトンに相当）、RwLock は読み取りは並行・書き込みは排他のロック（Java の
// ReentrantReadWriteLock に相当）。中身が None なら未列挙を表す。
static APPS_FOLDER_CACHE: OnceLock<RwLock<Option<Vec<AppsFolderEntry>>>> = OnceLock::new();

// 【補足】表示名検索の待ち時間の上限（4 秒）と、タイムアウト後に再試行を受け付けない期間（30 秒）。
const APPS_FOLDER_LOOKUP_TIMEOUT: Duration = Duration::from_secs(4);
const APPS_FOLDER_LOOKUP_RECOVERY_COOLDOWN: Duration = Duration::from_secs(30);

/// Why a display-name lookup could not produce a definitive answer.
///
/// 表示名での検索から確定結果を返せなかった理由。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppsFolderLookupError {
    // 【補足】Timeout: 4 秒以内に COM の列挙が終わらなかった。Busy: 前回の検索がまだ実行中か
    // 待機期間中なので実行しなかった。Unavailable: ワーカースレッドがパニック等で失敗した。
    Timeout,
    Busy,
    Unavailable,
}

/// Process-wide bound for the uncancellable `shell:AppsFolder` COM walk.
///
/// A timed-out blocking task keeps this gate until the COM call actually
/// returns. Retries therefore fail fast instead of accumulating abandoned
/// Tokio blocking workers. Once a late worker returns, a short cooldown keeps
/// a hot retry loop from immediately entering the same unhealthy shell broker.
///
/// 取り消せない `shell:AppsFolder` の COM 走査について、
/// 並行実行にプロセス全体の上限を設ける。
///
/// ブロッキングタスクがタイムアウトしても、COM の呼び出しが実際に戻るまで
/// 実行枠を保持する。このため再試行は速やかに失敗し、放置された Tokio の
/// ブロッキングワーカーが増えない。遅れてワーカーが復帰してからも短い待機時間を
/// 設け、同じ不調なシェルブローカーに再試行が立て続けに流れ込むことを防ぐ。
struct AppsFolderLookupSingleFlight {
    in_flight: AtomicBool,
    cooldown_until_ms: AtomicU64,
    cooldown_ms: u64,
}

impl AppsFolderLookupSingleFlight {
    const fn new(cooldown_ms: u64) -> Self {
        Self {
            in_flight: AtomicBool::new(false),
            cooldown_until_ms: AtomicU64::new(0),
            cooldown_ms,
        }
    }

    // 【補足】work を「同時に 1 つだけ」「timeout 付きで」実行する。手順:
    // 1. 待機期間中、または既に実行中（in_flight を false→true にする CAS が失敗）なら即 Busy。
    // 2. tokio::task::spawn_blocking で専用スレッドに work を投げる（COM の同期呼び出しが
    //    非同期ランタイムのスレッドを塞がないようにするため）。
    // 3. timeout 内に終われば結果を返す。超えたら Timeout を返すが、スレッド上の COM 呼び出しは
    //    止められないので、in_flight はワーカーが本当に終わるまで true のまま残る
    //    （AppsFolderLookupInFlightGuard の Drop が解除する）。
    // compare_exchange は Java の AtomicBoolean.compareAndSet に相当する。
    // ジェネリクス `F: FnOnce() -> T + Send + 'static` は「1 回だけ呼べ、別スレッドへ渡せる関数」の意味。
    async fn run<T, F>(
        self: &Arc<Self>,
        timeout: Duration,
        work: F,
    ) -> Result<T, AppsFolderLookupError>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        let now = apps_folder_lookup_now_ms();
        if now < self.cooldown_until_ms.load(Ordering::Acquire)
            || self
                .in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
        {
            return Err(AppsFolderLookupError::Busy);
        }

        let timed_out = Arc::new(AtomicBool::new(false));
        let worker_timed_out = Arc::clone(&timed_out);
        let worker_gate = Arc::clone(self);
        let worker = tokio::task::spawn_blocking(move || {
            let _guard = AppsFolderLookupInFlightGuard {
                gate: worker_gate,
                timed_out: worker_timed_out,
            };
            work()
        });

        match tokio::time::timeout(timeout, worker).await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(error)) => {
                tracing::warn!(
                    target: "launch_uwp",
                    "shell:AppsFolder lookup worker failed: {error}"
                );
                Err(AppsFolderLookupError::Unavailable)
            }
            Err(_) => {
                timed_out.store(true, Ordering::Release);
                // Also arm the cooldown on the caller side. The worker can
                // return between the deadline firing and observing
                // `timed_out`; recording it here closes that race.
                // 呼び出し元でも待機時間を設定する。期限が切れてからワーカーが `timed_out` を
                // 確認するまでの間にワーカーが復帰する可能性があるため、ここでも記録して競合を防ぐ。
                self.cooldown_until_ms.store(
                    apps_folder_lookup_now_ms().saturating_add(self.cooldown_ms),
                    Ordering::Release,
                );
                Err(AppsFolderLookupError::Timeout)
            }
        }
    }
}

// 【補足】ワーカースレッド側で保持するガード。work() が終わる（またはパニックする）と Drop され、
// in_flight を解除する。タイムアウト済みだった場合は再試行の待機期間も設定する。
struct AppsFolderLookupInFlightGuard {
    gate: Arc<AppsFolderLookupSingleFlight>,
    timed_out: Arc<AtomicBool>,
}

impl Drop for AppsFolderLookupInFlightGuard {
    fn drop(&mut self) {
        if self.timed_out.load(Ordering::Acquire) {
            self.gate.cooldown_until_ms.store(
                apps_folder_lookup_now_ms().saturating_add(self.gate.cooldown_ms),
                Ordering::Release,
            );
        }
        self.gate.in_flight.store(false, Ordering::Release);
    }
}

// 【補足】プロセス全体で共有する単一のゲート（シングルトン）を返す。
fn apps_folder_lookup_gate() -> &'static Arc<AppsFolderLookupSingleFlight> {
    static GATE: OnceLock<Arc<AppsFolderLookupSingleFlight>> = OnceLock::new();
    GATE.get_or_init(|| {
        Arc::new(AppsFolderLookupSingleFlight::new(
            APPS_FOLDER_LOOKUP_RECOVERY_COOLDOWN.as_millis() as u64,
        ))
    })
}

// 【補足】プロセス内で最初に呼ばれた時刻からの経過ミリ秒。単調増加する時計（Instant）を
// 使うので、システム時刻の変更に影響されない。AtomicU64 に入れるため u64 にしている。
fn apps_folder_lookup_now_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn cache() -> &'static RwLock<Option<Vec<AppsFolderEntry>>> {
    APPS_FOLDER_CACHE.get_or_init(|| RwLock::new(None))
}

/// Resolve a display name without allowing an unhealthy shell broker to wedge
/// the async tool stream.
///
/// シェルブローカーの不調で非同期ツールの処理が
/// 停止しないようにしながら、表示名を解決する。
// 【補足】LaunchAppTool から呼ばれる非同期版。同期版 resolve_apps_folder_target_by_name() を
// ゲート経由で実行し、結果をログに残して返す。`move ||` は display_name の所有権を
// クロージャ（ラムダ）に移す書き方で、別スレッドで使うために必要。
pub async fn resolve_apps_folder_target_by_name_bounded(
    display_name: String,
) -> Result<Option<AppsFolderLaunchTarget>, AppsFolderLookupError> {
    let result = apps_folder_lookup_gate()
        .run(APPS_FOLDER_LOOKUP_TIMEOUT, move || {
            resolve_apps_folder_target_by_name(&display_name)
        })
        .await;
    match result {
        Err(AppsFolderLookupError::Timeout) => tracing::warn!(
            target: "launch_uwp",
            "shell:AppsFolder name lookup exceeded {}ms; keeping its worker single-flight until COM returns",
            APPS_FOLDER_LOOKUP_TIMEOUT.as_millis()
        ),
        Err(AppsFolderLookupError::Busy) => tracing::debug!(
            target: "launch_uwp",
            "shell:AppsFolder name lookup skipped while a prior lookup is running or cooling down"
        ),
        Err(AppsFolderLookupError::Unavailable) | Ok(_) => {}
    }
    result
}

/// Resolve a packaged-app display name to its AUMID.
///
/// Lookup order, all case-insensitive against the display name shown
/// in the Start Menu:
/// 1. Exact match (e.g. `"Notepad"` → `Microsoft.WindowsNotepad_8wekyb3d8bbwe!App`).
/// 2. Case-insensitive prefix match — picks the shortest display name
///    that starts with the query, so `"calc"` resolves to `"Calculator"`
///    rather than `"Calculator Plus"`.
///
/// `"notepad.exe"` and `"notepad"` both resolve identically — the
/// `.exe` suffix is stripped before matching so callers carrying a
/// Win32 idiom still hit the packaged display name.
///
/// Returns `None` if no AppsFolder entry matches. The caller should fall back
/// to `ShellExecuteExW` PATH/association lookup in that case.
///
/// パッケージアプリの表示名から AUMID を解決する。
///
/// スタートメニューにある表示名について、大文字・小文字を区別せず次の順で検索する。
/// 1. 完全一致。たとえば `"Notepad"` なら `Microsoft.WindowsNotepad_8wekyb3d8bbwe!App`。
/// 2. 大文字・小文字を区別しない前方一致。クエリで始まる最も短い表示名を選ぶので、
/// `"calc"` は `"Calculator Plus"` より短い `"Calculator"` に対応する。
///
/// `"notepad.exe"` と `"notepad"` は同じ結果になる。比較前に `.exe` の接尾辞を取り除き、
/// 従来の Win32 形式の名前を使ってもパッケージの表示名を見つけられるようにする。
///
/// AppsFolder に該当項目がなければ `None` を返す。その場合は呼び出し元で
/// `ShellExecuteExW` の PATH またはファイルの関連付けによる検索を使う。
pub fn resolve_apps_folder_target_by_name(display_name: &str) -> Option<AppsFolderLaunchTarget> {
    // Session 0 short-circuit: `shell:AppsFolder` enumeration goes through
    // the interactive shell broker, which doesn't exist in services /
    // SSH-launched contexts and causes the underlying COM call to hang
    // indefinitely (~no CPU, no progress). Returning None here makes the
    // caller fall through to ShellExecuteExW's PATH-based lookup, which
    // works fine in Session 0 for any app reachable via PATH (notepad,
    // calc, regedit, etc.). Packaged-only apps (Windows 11 Notepad) won't
    // resolve here in Session 0 — explicit `aumid` is the workaround.
    // セッション 0 なら早期に終了する。`shell:AppsFolder` の列挙は対話セッション用の
    // シェルブローカーを経由するが、サービスや SSH 起動の環境にはないため、COM 呼び出し
    // が無期限に戻らない（CPU 使用はほぼなく進捗もない）。ここで None を返すと、
    // 呼び出し元は ShellExecuteExW の PATH 検索に移る。notepad、calc、regedit など PATH から
    // 起動できるものはセッション 0 でも動作する。Windows 11 のメモ帳などパッケージ限定の
    // アプリはこの経路では解決できないので、`aumid` を明示して対処する。
    if matches!(crate::diagnostics::current_session_id(), Some(0)) {
        tracing::debug!(
            target: "launch_uwp",
            "skipping shell:AppsFolder lookup in Session 0 (no interactive shell broker); falling back to ShellExecuteEx PATH lookup"
        );
        return None;
    }
    let entries = load_or_get_cache()?;
    let query = display_name.trim().to_lowercase();
    if query.is_empty() {
        return None;
    }

    // Strip an optional `.exe` suffix so callers passing `"notepad.exe"`
    // (a Win32 idiom) still resolve to the packaged display name `"Notepad"`.
    // `.exe` の接尾辞は省略可能なので取り除く。従来の Win32 形式の `"notepad.exe"` を
    // 渡しても、パッケージの表示名 `"Notepad"` に対応付けられる。
    let query_stripped = query.strip_suffix(".exe").unwrap_or(&query);

    // Pass 1: exact case-insensitive match.
    // 1回目は大文字・小文字を区別しない完全一致で検索する。
    if let Some(hit) = entries
        .iter()
        .find(|e| e.display_name.eq_ignore_ascii_case(query_stripped))
    {
        return Some(classify_apps_folder_app_id(&hit.app_id));
    }

    // Pass 2: shortest case-insensitive prefix match. Uses the
    // precomputed `lowercase_display_name` to avoid a fresh allocation
    // per entry per call (see `AppsFolderEntry` docs for rationale).
    // 2回目は大文字・小文字を区別しない前方一致で、最も短い名前を選ぶ。
    // 事前計算済みの `lowercase_display_name` を使い、呼び出すたびに各項目の
    // 文字列を確保し直すのを避ける。理由は `AppsFolderEntry` の説明を参照。
    let mut best: Option<&AppsFolderEntry> = None;
    for entry in entries.iter() {
        if entry.lowercase_display_name.starts_with(query_stripped) {
            match best {
                None => best = Some(entry),
                Some(current) if entry.display_name.len() < current.display_name.len() => {
                    best = Some(entry)
                }
                _ => {}
            }
        }
    }
    best.map(|e| classify_apps_folder_app_id(&e.app_id))
}

// 【補足】キャッシュがあればその複製を返し、なければ列挙して保存する。最初の `{ ... }` ブロックは
// 読み取りロックのスコープを限定するため（ブロックを抜けるとロックが解放される）。
// 列挙が失敗した場合は空の一覧（unwrap_or_default）がキャッシュされる点に注意。
fn load_or_get_cache() -> Option<Vec<AppsFolderEntry>> {
    {
        let guard = cache().read().ok()?;
        if let Some(cached) = guard.as_ref() {
            return Some(cached.clone());
        }
    }

    // Double-checked init — if two threads race here both enumerate; the
    // second discards its result. AppsFolder enumeration is read-only, so
    // the duplicated work is wasted CPU only, not a correctness hazard.
    // 初期化の前後で二重に確認する。2スレッドが同時に到達した場合は両方が
    // 列挙するが、後から終えた側は結果を破棄する。AppsFolder の列挙は
    // 読み取り専用なので、重複による影響は余分な CPU 処理に限られる。
    let fresh = enumerate_apps_folder().unwrap_or_default();
    if let Ok(mut guard) = cache().write() {
        if guard.is_none() {
            *guard = Some(fresh.clone());
        }
    }
    Some(fresh)
}

/// Walk `shell:AppsFolder` and collect `(display_name, app_id)` for every
/// entry that exposes `PKEY_AppUserModel_ID`. Despite the property name,
/// desktop apps can expose an explicit application model ID here too; those
/// entries remain launchable through their `shell:AppsFolder` parsing path.
///
/// `shell:AppsFolder` をたどり、`PKEY_AppUserModel_ID` を公開する
/// 各項目から `(display_name, app_id)` を収集する。プロパティ名にかかわらず、
/// デスクトップアプリもここで明示的なアプリケーションモデル ID を公開できる。
/// その項目は `shell:AppsFolder` の解析用パスを使って引き続き起動できる。
fn enumerate_apps_folder() -> windows::core::Result<Vec<AppsFolderEntry>> {
    let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };

    // `shell:AppsFolder` is the well-known parsing path for the virtual
    // folder that backs the Start Menu's "all apps" list. It enumerates
    // every activatable app on the system, packaged or not.
    // `shell:AppsFolder` は、スタートメニューの「すべてのアプリ」の
    // 基になる仮想フォルダーの既知の解析用パス。パッケージの有無を
    // 問わず、システム上でアクティブ化できるすべてのアプリを列挙する。
    let folder_path = HSTRING::from("shell:AppsFolder");
    let apps_folder: IShellItem =
        unsafe { SHCreateItemFromParsingName(PCWSTR(folder_path.as_ptr()), None::<&IBindCtx>)? };

    // Bind to the `BHID_EnumItems` handler to iterate children.
    // `BHID_EnumItems` ハンドラーにバインドし、子項目を順に取得する。
    let enumerator: IEnumShellItems =
        unsafe { apps_folder.BindToHandler(None::<&IBindCtx>, &BHID_EnumItems)? };

    let mut entries = Vec::with_capacity(256);
    loop {
        // Request one item at a time. windows-rs surfaces `S_FALSE`
        // (the natural end-of-enumeration HRESULT) as `Err`, so we
        // intentionally ignore the Result and gate on `fetched == 0`
        // — the documented sentinel for "iterator exhausted".
        // 項目を1つずつ要求する。windows-rs は列挙が自然に終わったことを
        // 示す HRESULT `S_FALSE` を `Err` として返す。そこで Result は
        // 意図的に無視し、仕様で定められた終了条件 `fetched == 0` を調べる。
        let mut slot: [Option<IShellItem>; 1] = [None];
        let mut fetched: u32 = 0;
        let _ = unsafe { enumerator.Next(&mut slot, Some(&mut fetched as *mut u32)) };
        if fetched == 0 {
            break;
        }
        let Some(item) = slot[0].take() else {
            break;
        };

        // Cast to IShellItem2 to access PKEY_AppUserModel_ID; if the
        // entry doesn't expose AAM (rare; pure-Win32 shortcut), skip.
        // IShellItem2 にキャストして PKEY_AppUserModel_ID を読む。AAM を
        // 公開しないまれな項目（純粋な Win32 ショートカットなど）は除く。
        let item2: IShellItem2 = match item.cast() {
            Ok(i) => i,
            Err(_) => continue,
        };

        let app_id = match unsafe { item2.GetString(&PKEY_APP_USER_MODEL_ID) } {
            Ok(pwstr) => pwstr_to_string_and_free(pwstr),
            Err(_) => continue, // No app ID → not a packaged/registered app.
                                // アプリ ID がないので、パッケージアプリでも登録済みアプリでもない。
        };
        if app_id.is_empty() {
            continue;
        }

        let display_name = match unsafe { item2.GetDisplayName(SIGDN_NORMALDISPLAY) } {
            Ok(pwstr) => pwstr_to_string_and_free(pwstr),
            Err(_) => String::new(),
        };
        if display_name.is_empty() {
            continue;
        }

        let lowercase_display_name = display_name.to_lowercase();
        entries.push(AppsFolderEntry {
            display_name,
            lowercase_display_name,
            app_id,
        });
    }

    Ok(entries)
}

/// Drain a COM-allocated wide string (`PWSTR` returned by `GetString` /
/// `GetDisplayName`) into a Rust `String`, then free the underlying
/// COM-task-allocated buffer with `CoTaskMemFree` as the shell requires.
///
/// COM が確保したワイド文字列（`GetString` または `GetDisplayName` が
/// 返す `PWSTR`）から Rust の `String` に値を移し、シェルの規約に従って、
/// COM タスクアロケーターが割り当てたバッファを `CoTaskMemFree` で解放する。
fn pwstr_to_string_and_free(p: PWSTR) -> String {
    if p.is_null() {
        return String::new();
    }
    let s = unsafe { p.to_string().unwrap_or_default() };
    unsafe { CoTaskMemFree(Some(p.0 as *const core::ffi::c_void)) };
    s
}

// 【補足】単体テスト。ゲート（AppsFolderLookupSingleFlight）の同時実行制御と、
// AUMID 判定・起動方法の振り分けを検証する。COM は使わないので Windows ランナーの CI で安定して動く。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】次の流れを確認する:
    // 1. チャネルで止めたままの work を 100ms の timeout で実行 → Timeout がすぐ返る。
    // 2. ワーカーが残っている間の再試行 100 回はすべて Busy で、work は一度も実行されない
    //    （放置スレッドが積み上がらないことの確認）。
    // 3. ワーカーを解放すると in_flight は解除されるが、直後はまだ待機期間なので Busy。
    // 4. 待機期間（20ms）経過後は正常に Ok(3) が返る（回復すること）。
    #[tokio::test]
    async fn apps_folder_lookup_timeout_is_single_flight_and_recovers_after_cooldown() {
        let gate = Arc::new(AppsFolderLookupSingleFlight::new(20));
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let work_started = Arc::new(AtomicBool::new(false));
        let worker_started = Arc::clone(&work_started);

        let started = Instant::now();
        let first = gate
            .run(Duration::from_millis(100), move || {
                worker_started.store(true, Ordering::Release);
                release_rx.recv().expect("release timed-out lookup worker");
                1_u8
            })
            .await;
        assert_eq!(first, Err(AppsFolderLookupError::Timeout));
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(work_started.load(Ordering::Acquire));

        let retry_count = Arc::new(AtomicU64::new(0));
        for _ in 0..100 {
            let retry_count = Arc::clone(&retry_count);
            let retry = gate
                .run(Duration::from_millis(10), move || {
                    retry_count.fetch_add(1, Ordering::AcqRel);
                })
                .await;
            assert_eq!(retry, Err(AppsFolderLookupError::Busy));
        }
        assert_eq!(retry_count.load(Ordering::Acquire), 0);

        release_tx.send(()).expect("release first lookup");
        let worker_deadline = Instant::now() + Duration::from_secs(1);
        while gate.in_flight.load(Ordering::Acquire) && Instant::now() < worker_deadline {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert!(!gate.in_flight.load(Ordering::Acquire));

        assert_eq!(
            gate.run(Duration::from_millis(10), || 2_u8).await,
            Err(AppsFolderLookupError::Busy),
            "late worker completion must leave a recovery cooldown"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            gate.run(Duration::from_millis(100), || 3_u8).await,
            Ok(3),
            "lookup should recover after the cooldown"
        );
    }

    #[test]
    fn is_aumid_recognises_canonical_form() {
        assert!(is_aumid("Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"));
        assert!(is_aumid("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"));
    }

    #[test]
    fn is_aumid_rejects_plain_names_and_paths() {
        assert!(!is_aumid("notepad"));
        assert!(!is_aumid("notepad.exe"));
        assert!(!is_aumid(r"C:\Windows\System32\notepad.exe"));
        assert!(!is_aumid(""));
        assert!(!is_aumid("!App")); // empty PFN half
                                    // 区切りの前の PFN が空。
        assert!(!is_aumid("Pkg!")); // empty AppId half
                                    // 区切りの後の AppId が空。
        assert!(!is_aumid("a!b!c")); // two bangs
                                     // 区切りの感嘆符が2つある。
    }

    // 【補足】AUMID 形式の ID はパッケージ起動、そうでない ID はシェルのパス経由で起動されることを確認する。
    #[test]
    fn apps_folder_routes_packaged_ids_to_activation_manager() {
        assert_eq!(
            classify_apps_folder_app_id("Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"),
            AppsFolderLaunchTarget::PackagedAumid(
                "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App".to_owned()
            )
        );
    }

    #[test]
    fn apps_folder_routes_desktop_ids_back_through_shell_namespace() {
        assert_eq!(
            classify_apps_folder_app_id("MSEdge"),
            AppsFolderLaunchTarget::ShellLaunchPath(r"shell:AppsFolder\MSEdge".to_owned())
        );
    }
}
